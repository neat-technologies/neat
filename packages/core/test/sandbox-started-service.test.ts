import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType } from '@neat.is/types'
import type { GateContext } from '../src/gate-providers.js'
import { coverageOf } from '../src/recon-worker.js'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import type { Exec } from '../src/sandbox/docker.js'
import { NOWHERE } from '../src/sandbox/routes-both-sides.js'
import { sandboxRoutesProvider, type SandboxRoutesEvidence } from '../src/sandbox/routes-provider.js'
import { startedServices } from '../src/sandbox/started-service.js'

// `routes` calls every service's routes, those of the started one first, and doesn't take nothing but
// 404s for an answer (sandbox-qa.md section 5, neat#2546), with Docker scripted.

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

type Service = { folder: string; routes: Array<string | [method: string, path: string]> }
function graphOf(services: Record<string, Service>): NeatGraph {
  const g = makeGraph()
  for (const [name, { folder, routes }] of Object.entries(services)) {
    g.addNode(`service:${name}`, { id: `service:${name}`, type: NodeType.ServiceNode, name, language: 'javascript', repoPath: folder })
    for (const r of routes) {
      const [method, pathTemplate] = typeof r === 'string' ? ['GET', r] : r
      g.addNode(`route:${name}:${method}:${pathTemplate}`, { id: `route:${name}:${method}:${pathTemplate}`, type: NodeType.RouteNode, name: pathTemplate, service: name, method, pathTemplate, path: 's.js' } as never)
    }
  }
  return g
}

async function checkout(o: { app?: string; script?: string; } = {}): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-started-'))
  dirs.push(dir)
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'root', scripts: { ...(o.script ? { start: o.script } : {}) } }))
  await fs.mkdir(path.join(dir, '.neat'))
  if (o.app) await fs.writeFile(path.join(dir, '.neat/qa.json'), JSON.stringify({ app: { start: o.app } }))
  return dir
}

async function run(services: Record<string, Service>, o: Parameters<typeof checkout>[0], answers: (p: string, side: 'base' | 'head') => number, onBase = services) {
  const sent: string[] = []
  const built = new Map<string, 'base' | 'head'>()
  let side: 'base' | 'head' = 'head'
  const exec: Exec = async (_cmd, args) => {
    const ok = (stdout = '') => ({ code: 0, timedOut: false, stdout, stderr: '', durationMs: 1 })
    if (args[0] === 'build') built.set(args[args.indexOf('--tag') + 1]!, (await fs.readFile(path.join(args.at(-1)!, 'side'), 'utf8')) as 'base' | 'head')
    if (args[0] === 'run' && args.includes('--detach')) side = built.get(args.find((a) => built.has(a))!)!
    if (args[0] === 'inspect') return ok('true 0\n')
    if (args[0] !== 'run' || args.includes('--detach')) return ok()
    const requests = JSON.parse(args.at(-1)!) as Array<{ path: string }>
    sent.push(...requests.map((r) => r.path).filter((p) => !p.includes(NOWHERE)))
    return ok(`${JSON.stringify(requests.map((r) => (r.path === '/' ? 200 : r.path.includes(NOWHERE) ? 404 : answers(r.path, side))))}\n`)
  }
  const [baseDir, headDir] = [await checkout(o), await checkout(o)]
  await fs.writeFile(path.join(baseDir, 'side'), 'base')
  await fs.writeFile(path.join(headDir, 'side'), 'head')
  const ctx = { baseDir, headDir, baseGraph: graphOf(onBase), headGraph: graphOf(services), changedPaths: [] } as unknown as GateContext
  const r = await sandboxRoutesProvider({ exec }).run(ctx)
  return { ...r, evidence: r.evidence as SandboxRoutesEvidence, sent: sent.filter((p) => p !== '/') }
}

const web: Service = { folder: 'packages/web', routes: ['/home'] }
const api: Service = { folder: 'packages/api', routes: ['/orders', '/orders/:id'] }

describe('which services the start command names', () => {
  const services = { root: { folder: '', routes: ['/r'] }, '@x/web': web, api }
  const told = async (o: Parameters<typeof checkout>[0], s: Record<string, Service> = services) => [...(await startedServices(await checkout(o), graphOf(s)))].sort()

  it.each([
    ['node packages/web/server.js', ['@x/web']],
    ['node ./packages/web/server.js', ['@x/web']],
    ['npx turbo build --filter=api && node packages/web/server.js', ['@x/web']],
    ['cd packages/web && npm start', ['@x/web']],
    ['npm start -w @x/web', ['@x/web']],
    ['pnpm --filter @x/web... start', ['@x/web']],
    ['yarn workspace api start', ['api']],
    ['node packages/web/s.js & node packages/api/s.js', ['@x/web', 'api']],
    ['npm run build -w api && node server.js', ['root']],
    ['node packages/website/server.js', ['root']],
    ['npx turbo start', ['root']],
  ])('%s', async (start, expected) => {
    expect(await told({ app: start })).toEqual(expected)
    expect(await told({ script: start })).toEqual(expected)
  })

  it('takes app.start over the start script, and can name none', async () => {
    expect(await told({ app: 'node packages/web/s.js', script: 'node packages/api/s.js' })).toEqual(['@x/web'])
    expect(await told({}, { api })).toEqual([])
  })
})

describe('routes calls every service’s routes, whatever the command names', () => {
  it('asks the started service first, and handlers that serve every method last', async () => {
    const services = { api, web: { ...web, routes: ['/z', ['ALL', '/hook']] as Service['routes'] } }
    expect((await run(services, { app: 'node packages/web/s.js' }, () => 200)).sent).toEqual(['/z', '/orders', '/orders/1', '/hook'])
    expect((await run(services, { app: 'node packages/api/s.js' }, () => 200)).sent).toEqual(['/orders', '/orders/1', '/z', '/hook'])
  })

  // The route's service isn't the one the command names, or not only: an error on it still counts.
  it.each([
    ['a package the app mounts', 'node apps/server/index.js', { server: { folder: 'apps/server', routes: ['/up'] }, '@acme/orders': { folder: 'packages/orders', routes: ['/orders'] } }],
    ['a preload in the command', 'node -r ./packages/tracing/index.js server.js', { shop: { folder: '', routes: ['/up', '/orders'] }, tracing: { folder: 'packages/tracing', routes: [] } }],
    ['a static folder in the command', 'node server.js --static packages/web/dist', { shop: { folder: '', routes: ['/up', '/orders'] }, web: { folder: 'packages/web', routes: ['/home'] } }],
    ['no command, as with a Dockerfile', '', { shop: { folder: '', routes: ['/up'] }, api: { folder: 'api', routes: ['/orders'] } }],
  ] as Array<[string, string, Record<string, Service>]>)('fails on a route that breaks behind %s', async (_name, app, services) => {
    const o = app ? { app } : { script: 'node .' }
    const r = await run(services, o, (p, side) => (p === '/orders' && side === 'head' ? 500 : p === '/home' ? 404 : 200))
    expect(r, r.detail).toMatchObject({ status: 'fail', evidence: { errored: [{ pathTemplate: '/orders', status: 500, baseStatus: 200 }] } })
    expect(await run(services, o, (p) => (p === '/home' ? 404 : 200))).toMatchObject({ status: 'pass' })
  })
})

describe('nothing but 404s is no evidence', () => {
  const o = { app: 'node packages/web/s.js' }

  it('is unknown when a route without a parameter was among them', async () => {
    const r = await run({ web, api }, o, () => 404)
    expect(r).toMatchObject({ status: 'unknown', reason: 'nothing-judged', evidence: { outcome: 'all-not-found', called: 3 } })
    expect(r.detail).toContain('called 3 routes in the sandbox and each answered 404')
  })

  it('keeps its status when every route takes one, and says there was no record to open', async () => {
    const r = await run({ api: { ...api, routes: ['/orders/:id'] } }, o, () => 404)
    expect(r).toMatchObject({ status: 'pass', coverage: { note: 'the one declared route answered 404: NEAT had no record to open' } })
    expect(r.coverage?.empty).toBeUndefined()
    expect(r.detail).toContain('NEAT had no record to open')
    expect((await run({ web: { ...web, routes: ['/a/:id'] }, api: { ...api, routes: ['/b/:id'] } }, o, () => 404)).coverage).toEqual({ note: 'all 2 declared routes answered 404: NEAT had no record to open' })
  })

  it('names a service that answered only 404 as not checked', async () => {
    const r = await run({ web, api }, o, (p) => (p === '/home' ? 200 : 404))
    expect(r).toMatchObject({ status: 'pass', evidence: { called: 3, notChecked: { routes: 2, services: ['api'] } }, coverage: { note: '2 routes of api not checked: each answered 404' } })
    expect(r.detail).toContain('none errored; 2 routes of api not checked')
  })

  it('says nothing about a 404 beside another answer of the same service', async () => {
    const r = await run({ api }, o, (p) => (p === '/orders' ? 200 : 404))
    expect(r.status).toBe('pass')
    expect(r.coverage).toBeUndefined()
    const shared = await run({ web: { ...web, routes: ['/health'] }, api: { ...api, routes: ['/health', '/orders'] } }, o, (p) => (p === '/health' ? 200 : 404))
    expect(shared.evidence.notChecked).toBeUndefined()
  })

  it('does not hold a new handler that serves every method to it', async () => {
    const one = { web: { ...web, routes: [['ALL', '/hook']] as Service['routes'] } }
    expect((await run(one, o, () => 404, {})).status).toBe('pass')
    expect((await run(one, o, () => 404)).status).toBe('unknown')
  })

  it.each([200, 404, 500])('does not let a new handler that answers %i speak for the others, in the run or in its service', async (hook) => {
    const only = { api: { ...api, routes: ['/orders', '/items'] } }
    const added = { api: { ...api, routes: ['/orders', '/items', ['ALL', '/hook']] as Service['routes'] } }
    const r = await run(added, o, (p) => (p === '/hook' ? hook : 404), only)
    expect(r).toMatchObject({ status: 'unknown', reason: 'nothing-judged', evidence: { outcome: 'all-not-found' } })
    expect(r.detail).toContain('called 2 routes in the sandbox and each answered 404')
    const beside = await run({ web, ...added }, o, (p) => (p === '/hook' ? hook : p === '/home' ? 200 : 404), { web, ...only })
    expect(beside).toMatchObject({ status: 'pass', evidence: { notChecked: { routes: 2, services: ['api'] } }, coverage: { note: '2 routes of api not checked: each answered 404' } })
  })

  it('still has nothing to check when a new handler is all there is, and it errors', async () => {
    const r = await run({ web: { ...web, routes: [['ALL', '/hook']] as Service['routes'] } }, o, () => 500, {})
    expect(r).toMatchObject({ status: 'pass', coverage: { empty: 'nothing-to-check', note: 'called 1 new route in the sandbox, with no answer to judge' } })
  })

  it('keeps the note within what a hosted run takes, dropping the names first', async () => {
    const long = Object.fromEntries(['a', 'b', 'c', 'd'].map((c) => [`@${c.repeat(60)}/service`, { folder: `packages/${c}`, routes: [`/${c}`] }]))
    const r = await run({ web, ...long }, o, (p) => (p === '/home' ? 200 : 404))
    expect(r.coverage).toEqual({ note: '4 routes of 4 services not checked: each answered 404' })
    expect(coverageOf(r.coverage, 'pass')).toEqual(r.coverage)
    expect(r.detail).toContain('@aaaa')
  })
})
