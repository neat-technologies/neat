import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdtempSync, promises as fs, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { NodeType } from '@neat.is/types'
import type { AppAnswer } from '../src/gate-providers.js'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { DRIVER_SCRIPT } from '../src/sandbox/app.js'
import { pathBeside } from '../src/sandbox/catch-all.js'
import type { Exec } from '../src/sandbox/docker.js'
import { sandboxRoutesProvider } from '../src/sandbox/routes-provider.js'

// A 2xx from a catch-all isn't the route's own (sandbox-qa.md section 5, ADR-348). The app is a real server here, and
// the calls are made by the script the sandbox runs; only Docker is stood in for.

type App = (url: string, side: 'base' | 'head', n: number) => { status?: number; type?: string; body: string } | null
let root: string
let server: http.Server | undefined
beforeEach(() => void (root = mkdtempSync(path.join(os.tmpdir(), 'neat-catch-all-'))))
afterEach(async () => {
  await new Promise((done) => (server ? server.close(done) : done(undefined)))
  server = undefined
  rmSync(root, { recursive: true, force: true })
})

const HTML = 'text/html; charset=utf-8'
const page = (words: string): { type: string; body: string } => ({ type: HTML, body: `<html><body>${words}</body></html>` })
const json = (v: unknown): { type: string; body: string } => ({ type: 'application/json', body: JSON.stringify(v) })

async function answersOf(app: App, routes: Array<[string, string]>, fresh: string[] = []): Promise<{ answers: readonly AppAnswer[]; asked: string[]; started: string[]; detail: string }> {
  for (const side of ['base', 'head']) {
    await fs.mkdir(path.join(root, side))
    await fs.writeFile(path.join(root, side, 'package.json'), JSON.stringify({ name: 'svc', scripts: { start: 'node server.js' } }))
    await fs.writeFile(path.join(root, side, 'side'), side)
  }
  let side: 'base' | 'head' = 'head'
  let n = 0
  server = http.createServer((req, res) => {
    const a = app(req.url!, side, n++)
    if (!a) return void res.writeHead(404, { 'content-type': 'text/plain' }).end('no')
    res.writeHead(a.status ?? 200, { 'content-type': a.type ?? HTML }).end(a.body)
  })
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const built = new Map<string, 'base' | 'head'>()
  const started: string[] = []
  const exec: Exec = async (_cmd, args) => {
    const ok = { code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1 }
    if (args[0] === 'build') built.set(args[args.indexOf('--tag') + 1]!, readFileSync(path.join(args.at(-1)!, 'side'), 'utf8') as 'base' | 'head')
    if (args[0] === 'inspect') return { ...ok, stdout: 'true\n' }
    if (args[0] === 'run' && args.includes('--detach')) {
      side = built.get(args.find((a) => built.has(a)) ?? '') ?? side
      started.push(side)
    }
    if (args[0] === 'run' && !args.includes('--detach')) {
      const { stdout } = await promisify(execFile)(process.execPath, ['-e', DRIVER_SCRIPT, url, args.at(-1)!])
      return { ...ok, stdout }
    }
    return ok
  }
  const graph = (on: 'base' | 'head'): NeatGraph => {
    const g = makeGraph()
    for (const [method, pathTemplate] of routes) {
      if (on === 'base' && fresh.includes(pathTemplate)) continue
      const id = `route:svc:${method} ${pathTemplate}`
      g.addNode(id, { id, type: NodeType.RouteNode, name: pathTemplate, service: 'svc', method, pathTemplate, declaredBy: 'code' } as never)
    }
    return g
  }
  const r = await sandboxRoutesProvider({ exec }).run({ baseDir: path.join(root, 'base'), headDir: path.join(root, 'head'), baseGraph: graph('base'), headGraph: graph('head'), changedPaths: ['server.js'] })
  expect(r.status).toBe('pass')
  // No start of base until the pass rule asks for one.
  expect(started).toEqual(['head'])
  const open = (r.answers ?? []).filter((a) => a.askBase)
  const same = open.length > 0 ? await r.sameOnBase!(open) : new Set()
  return { answers: (r.answers ?? []).map((a) => (a.askBase && !same.has(a) ? { ...a, ran: false } : a)), asked: open.map((a) => a.path!), started, detail: r.detail }
}
const ran = (answers: readonly AppAnswer[]): string[] => answers.filter((a) => a.ran).map((a) => a.path!)

describe('a route a catch-all may have answered', () => {
  it("hasn't run when head gives it the page it gives any address, and base's JSON is no help", async () => {
    const app: App = (url, side) => (url === '/' ? page('home') : url === '/api/orders' && side === 'base' ? json({ orders: 1 }) : page('the app'))
    const { answers } = await answersOf(app, [['GET', '/'], ['GET', '/api/orders']])
    expect(answers.find((a) => a.path === '/api/orders')).toMatchObject({ ran: false, anyAddress: true })
    expect(ran(answers)).toEqual(['/'])
  })

  it.each<[string, (url: string, n: number) => string]>([
    ['the time', (_u, n) => `the app at 2027-01-02T10:00:0${n}Z`],
    ['a token', (_u, n) => `the app <meta content="${'abcdefghij'.repeat(2)}${'xyz'[n % 3]}">`],
    ['the address that was asked', (u) => `nothing at ${u}, but here is the app`],
    ['words that change, so it may be either', (_u, n) => `the app says ${['hello', 'good day', 'welcome back', 'hi'][n % 4]}`],
  ])("hasn't run when that page holds %s", async (_name, body) => {
    const { answers } = await answersOf((u, _s, n) => page(body(u, n)), [['GET', '/orders']])
    expect(answers).toEqual([expect.objectContaining({ path: '/orders', ran: false, anyAddress: true })])
  })

  it('reads the catch-all of its own folder', async () => {
    const app: App = (url) => (url.startsWith('/api/') ? json({ see: 'the docs' }) : null)
    expect(ran((await answersOf(app, [['GET', '/api/orders']])).answers)).toEqual([])
  })

  it("has run when it differs, and base gives the same media type, which starts base's app", async () => {
    const app: App = (url) => page(url === '/orders' ? 'your orders' : 'the app')
    const { answers, started } = await answersOf(app, [['GET', '/orders']])
    expect(ran(answers)).toEqual(['/orders'])
    expect(started).toEqual(['head', 'base'])
  })

  it("hasn't run when its media type is another one than base's", async () => {
    const app: App = (url, side) => (url !== '/orders' ? page('the app') : side === 'base' ? json({ orders: 1 }) : page('an error page'))
    expect(ran((await answersOf(app, [['GET', '/orders']])).answers)).toEqual([])
  })

  it('has run when nothing answers other addresses, and base is never asked about its JSON', async () => {
    const { answers, asked } = await answersOf((url) => (url === '/orders' ? json({ orders: 1 }) : null), [['GET', '/orders']])
    expect(ran(answers)).toEqual(['/orders'])
    expect(asked).toEqual([])
  })

  it.each<[string, ReturnType<App>, string[]]>([
    ['has run when base gave a page there too', page('your orders'), ['/orders']],
    ["hasn't run when base gave JSON there: it may be an error page", json({ orders: 1 }), []],
    ["hasn't run when base gave an error there", { ...page('broken'), status: 500 }, []],
  ])('an HTML answer with nothing else at other addresses %s', async (_name, onBase, expected) => {
    const app: App = (url, side) => (url !== '/orders' ? null : side === 'base' ? onBase : page('sorry, or your orders'))
    const { answers, asked, detail } = await answersOf(app, [['GET', '/orders']])
    expect(asked).toEqual(['/orders'])
    expect(ran(answers)).toEqual(expected)
    expect(detail).not.toContain('new route')
  })

  it('takes the page of a route that is new in this change, and says there was nothing to compare it with', async () => {
    const app: App = (url) => (url === '/orders' ? page('your orders') : url === '/api/orders' ? json([]) : null)
    const { answers, asked, detail } = await answersOf(app, [['GET', '/orders'], ['GET', '/api/orders']], ['/orders', '/api/orders'])
    expect([ran(answers), asked]).toEqual([['/api/orders', '/orders'], []])
    expect(detail).toContain('GET /orders: new route, nothing to compare its page with')
  })

  it("has run when its media type isn't the catch-all's", async () => {
    const app: App = (url) => (url === '/orders' ? json({ orders: 1 }) : page('the app'))
    expect(ran((await answersOf(app, [['GET', '/orders']])).answers)).toEqual(['/orders'])
  })
})

it('asks for a path the route itself can never match', () => {
  const at = (pathTemplate: string, p: string): string | null => pathBeside({ path: p, pathTemplate }, '/none')
  expect(at('/api/orders', '/api/orders')).toBe('/api/none')
  expect(at('/users/:id', '/users/1')).toBe('/none')
  expect(at('/:slug', '/1')).toBe('/none/none')
  expect(at('/', '/')).toBe('/none')
  expect(at('/docs/*', '/docs/a')).toBeNull()
})
