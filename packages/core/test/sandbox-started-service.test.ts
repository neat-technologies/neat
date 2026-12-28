import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType } from '@neat.is/types'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import type { Exec } from '../src/sandbox/docker.js'
import { oracleTraffic } from '../src/sandbox/recon-oracle-run.js'
import { sandboxRoutesProvider, type SandboxRoutesEvidence } from '../src/sandbox/routes-provider.js'
import { serviceInFolder, startedServices } from '../src/sandbox/started-service.js'

// `routes` calls only the routes of the service it started, and a run that got nothing but 404s
// checked nothing (sandbox-qa.md section 5, neat#2546), with Docker scripted.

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

async function checkout(o: { app?: string; script?: string; compose?: string } = {}): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-started-'))
  dirs.push(dir)
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'root', scripts: { ...(o.script ? { start: o.script } : {}) } }))
  await fs.mkdir(path.join(dir, '.neat'))
  if (o.app) await fs.writeFile(path.join(dir, '.neat/qa.json'), JSON.stringify({ app: { start: o.app } }))
  if (o.compose) await fs.writeFile(path.join(dir, 'compose.yaml'), o.compose)
  return dir
}

async function run(services: Record<string, Service>, o: Parameters<typeof checkout>[0], answers: (p: string) => number, onBase = services) {
  const sent: string[] = []
  const exec: Exec = async (_cmd, args) => {
    const ok = (stdout = '') => ({ code: 0, timedOut: false, stdout, stderr: '', durationMs: 1 })
    if (args[0] === 'inspect') return ok('true 0\n')
    if (args[0] !== 'run' || args.includes('--detach')) return ok()
    const requests = JSON.parse(args.at(-1)!) as Array<{ path: string }>
    sent.push(...requests.map((r) => r.path))
    return ok(`${JSON.stringify(requests.map((r) => (r.path === '/' ? 200 : answers(r.path))))}\n`)
  }
  const ctx = { baseDir: await checkout(o), headDir: await checkout(o), baseGraph: graphOf(onBase), headGraph: graphOf(services), changedPaths: [] } as unknown as GateContext
  const r = await sandboxRoutesProvider({ exec }).run(ctx)
  return { ...r, evidence: r.evidence as SandboxRoutesEvidence, sent: sent.filter((p) => p !== '/') }
}

const web: Service = { folder: 'packages/web', routes: ['/home'] }
const api: Service = { folder: 'packages/api', routes: ['/orders', '/orders/:id'] }

describe('which service the app is', () => {
  const services = { root: { folder: '', routes: ['/r'] }, '@x/web': web, api }
  const told = async (o: Parameters<typeof checkout>[0], s: Record<string, Service> = services) => {
    const set = await startedServices(await checkout(o), graphOf(s))
    return set && [...set].sort()
  }

  it.each([
    ['node packages/web/server.js', ['@x/web']],
    ['node ./packages/web/server.js', ['@x/web']],
    ['npx turbo build --filter=api && node packages/web/server.js', ['@x/web']],
    ['cd packages/web && npm start', ['@x/web']],
    ['npm start -w @x/web', ['@x/web']],
    ['pnpm --filter @x/web... start', ['@x/web']],
    ['yarn workspace api start', ['api']],
    ['node packages/web/s.js & node packages/api/s.js', ['@x/web', 'api']],
    ['node server.js', ['root']],
    ['npm run build -w api && node server.js', ['root']],
    ['node packages/website/server.js', ['root']],
    ['npx turbo start', null],
    ['npm run start:web', null],
  ])('%s', async (start, expected) => {
    expect(await told({ app: start })).toEqual(expected)
    expect(await told({ script: start })).toEqual(expected)
  })

  it('takes app.start over the start script, and the root service for a Dockerfile', async () => {
    expect(await told({ app: 'node packages/web/s.js', script: 'node packages/api/s.js' })).toEqual(['@x/web'])
    expect(await told({})).toEqual(['root'])
  })

  it('cannot tell when the root service has no routes, or there is none', async () => {
    expect(await told({ app: 'node server.js' }, { root: { folder: '', routes: [] }, api })).toBeNull()
    expect(await told({ app: 'node server.js' }, { api })).toBeNull()
  })
})

describe('routes asks the app only for its own routes', () => {
  it('leaves the other services out and says so in the detail and the note', async () => {
    const r = await run({ web, api }, { app: 'node packages/web/s.js' }, () => 200)
    expect(r.sent).toEqual(['/home'])
    expect(r).toMatchObject({ status: 'pass', evidence: { called: 1, otherServices: { routes: 2, services: ['api'] } } })
    expect(r.coverage).toEqual({ note: '2 routes of api not called: NEAT started another service' })
    expect(r.detail).toContain('called 1 route in the sandbox, none errored; 2 routes of api not called')
  })

  it('is unknown, and boots nothing, when only other services have routes', async () => {
    const r = await run({ web: { ...web, routes: [] }, api }, { app: 'node packages/web/s.js' }, () => 404)
    expect(r).toMatchObject({ status: 'unknown', reason: 'nothing-judged', evidence: { outcome: 'none-callable' } })
    expect(r.detail).toBe('NEAT knows of 2 routes it could read and called none: 2 of api, and NEAT started another service')
    expect(r.sent).toEqual([])
  })

  it('still passes as not applicable when the app’s own routes only write', async () => {
    const r = await run({ web: { ...web, routes: [['POST', '/buy']] }, api }, { app: 'node packages/web/s.js' }, () => 200)
    expect(r).toMatchObject({ status: 'pass', coverage: { empty: 'nothing-to-check', note: "1 route only writes, so NEAT didn't call it; 2 routes of api not called: NEAT started another service" } })
  })

  it('calls the app’s own route when another service has the same path', async () => {
    const r = await run({ api: { ...api, routes: ['/health', ['GET', '/v']] }, web: { ...web, routes: ['/health', ['ALL', '/v']] } }, { app: 'node packages/web/s.js' }, () => 200)
    expect(r.sent).toEqual(['/health', '/v'])
    expect(r.evidence.called).toBe(2)
  })
})

describe('a 404 from an app that has no such route is no evidence', () => {
  const unsure = { app: 'npx turbo start' }

  it('is unknown when every call got a 404', async () => {
    const r = await run({ web, api }, unsure, () => 404)
    expect(r).toMatchObject({ status: 'unknown', reason: 'nothing-judged', evidence: { outcome: 'all-not-found', called: 3 } })
    expect(r.detail).toContain('called 3 routes in the sandbox and each answered 404')
  })

  it('does not count a service that answered only 404', async () => {
    const r = await run({ web, api }, unsure, (p) => (p === '/home' ? 200 : 404))
    expect(r).toMatchObject({ status: 'pass', evidence: { notRunning: ['api'] }, coverage: { note: "2 routes of api answered only 404, so they don't count" } })
  })

  it('counts a path both services have for the one that is running', async () => {
    const r = await run({ web: { ...web, routes: ['/health'] }, api: { ...api, routes: ['/health', '/orders'] } }, unsure, (p) => (p === '/health' ? 200 : 404))
    expect(r.status).toBe('pass')
    expect(r.evidence.notRunning).toBeUndefined()
  })

  it('still takes one 404 beside other answers as an answer, with no note', async () => {
    const r = await run({ api }, { app: 'node packages/api/s.js' }, (p) => (p === '/orders' ? 200 : 404))
    expect(r.status).toBe('pass')
    expect(r.coverage).toBeUndefined()
  })

  it('does not hold a new handler that serves every method to it', async () => {
    const one = { web: { ...web, routes: [['ALL', '/hook']] as Service['routes'] } }
    expect((await run(one, { app: 'node packages/web/s.js' }, () => 404, {})).status).toBe('pass')
    expect((await run(one, { app: 'node packages/web/s.js' }, () => 404)).status).toBe('unknown')
  })

  it('judges a service that gave an error, whatever the others answered', async () => {
    const r = await run({ web, api }, unsure, (p) => (p === '/home' ? 500 : 404))
    expect(r.evidence).toMatchObject({ outcome: 'passed', alreadyErroring: 1, notRunning: ['api'] })
  })
})

describe('the oracles send the same routes', () => {
  const traffic = async (o: Parameters<typeof checkout>[0]) => {
    const dir = await checkout(o)
    const t = await oracleTraffic({ baseDir: dir, headDir: dir, baseGraph: graphOf({ web, api }), headGraph: graphOf({ web, api }), changedPaths: [] } as unknown as GateContext, {})
    return Array.isArray(t) ? t.map((r) => r.path) : t
  }

  it('to the one app', async () => {
    expect(await traffic({ app: 'node packages/web/s.js' })).toEqual(['/home'])
  })

  it('to the compose root, by its build folder, and all of them when no service is there', async () => {
    const compose = (build: string) => `services:\n  db:\n    image: redis\n  front:\n    build: ${build}\n`
    expect(await traffic({ compose: compose('./packages/web/') })).toEqual(['/home'])
    expect(await traffic({ compose: compose('./elsewhere') })).toEqual(['/home', '/orders', '/orders/1'])
    expect([...serviceInFolder(graphOf({ root: { folder: '', routes: [] }, web }), '.')!]).toEqual(['root'])
  })
})
