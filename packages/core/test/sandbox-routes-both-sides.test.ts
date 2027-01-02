import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType } from '@neat.is/types'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { sandboxRoutesProvider, type SandboxRoutesEvidence } from '../src/sandbox/routes-provider.js'

// What a repository's own tests used to catch in the running app, and `routes` now does (ADR-348): a change
// that takes routes away, and one that breaks how the app starts. Docker is a stand-in: each side says what
// its app answers, and which start commands come up.

type Routes = Array<[method: string, template: string, service?: string]>
interface Side {
  /** What the code declares. */
  routes?: Routes
  /** What the app answers, by path. A path it isn't given is a 404. */
  serves?: Record<string, number | null>
  /** `app.start` in the settings. */
  start?: string
  scripts?: Record<string, string>
  /** Start commands that exit at once. */
  broken?: string[]
}
const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1, ...over })

function graphOf(routes: Routes = []): NeatGraph {
  const g = makeGraph()
  for (const [method, pathTemplate, service = 'svc'] of routes) {
    const page = method === 'PAGE'
    const id = `route:${service}:${method} ${pathTemplate}`
    g.addNode(id, { id, type: NodeType.RouteNode, name: pathTemplate, service, method: page ? 'GET' : method, pathTemplate, declaredBy: 'code', ...(page ? { page: true } : {}) } as never)
  }
  return g
}

let root: string
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-routes-sides-'))
})
afterEach(() => fs.rm(root, { recursive: true, force: true }))

async function run(base: Side, head: Side, opts: { deadline?: number; methods?: string[]; seed?: (side: 'base' | 'head', nth: number) => boolean } = {}) {
  const sides = { base, head }
  const dirs = { base: path.join(root, 'base'), head: path.join(root, 'head') }
  for (const side of ['base', 'head'] as const) {
    const s = sides[side]
    await fs.mkdir(path.join(dirs[side], '.neat'), { recursive: true })
    await fs.writeFile(path.join(dirs[side], 'side'), side)
    await fs.writeFile(path.join(dirs[side], 'package.json'), JSON.stringify({ scripts: s.scripts ?? { start: 'node server.js' } }))
    await fs.writeFile(path.join(dirs[side], '.neat', 'qa.json'), JSON.stringify({ version: 1, app: { port: 3000, ready: { timeoutSeconds: 1 }, ...(s.start ? { start: s.start } : {}) } }))
  }
  // Base's suite asks for a seeded database. `seed` says whether the seed loads.
  if (opts.seed) {
    await fs.writeFile(path.join(dirs.base, 'seed.sql'), 'CREATE TABLE loans (id int);\n')
    await fs.writeFile(path.join(dirs.base, '.neat', 'recon.yml'), 'testData:\n  database: seeded\n  seed: seed.sql\n')
  }
  let building: 'base' | 'head' = 'head'
  let seeds = 0
  const images = new Map<string, 'base' | 'head'>()
  let up: { side: 'base' | 'head'; ok: boolean } = { side: 'head', ok: true }
  const started: string[] = []
  const exec: Exec = async (_cmd, args) => {
    if (args[0] === 'build') building = readFileSync(path.join(args[args.length - 1]!, 'side'), 'utf8') as 'base' | 'head'
    if (opts.seed && args[0] === 'run' && args.includes('--detach') && args.some((a) => a.startsWith('postgres:'))) {
      started.push('database')
      return ok()
    }
    if (opts.seed && args[0] === 'exec' && args.includes('psql')) return ok({ code: opts.seed(building, ++seeds) ? 0 : 1 })
    // The probe that waits for the database.
    if (opts.seed && args[0] === 'run' && args.includes('-e') && !args[args.length - 1]!.startsWith('[') && !args.includes('--detach')) return ok()
    if (args[0] === 'build') images.set(args[args.indexOf('--tag') + 1]!, readFileSync(path.join(args[args.length - 1]!, 'side'), 'utf8') as 'base' | 'head')
    if (args[0] === 'inspect') return ok({ stdout: up.ok ? 'true 0 false\n' : 'false 1 false\n' })
    if (args[0] === 'run' && args.includes('--detach')) {
      const at = args.findIndex((a) => images.has(a))
      const side = images.get(args[at]!)!
      const said = args.slice(at + 1).join(' ').replace(/^sh -c /, '')
      started.push(`${side}: ${said}`)
      const script = sides[side].scripts?.['start'] ?? 'node server.js'
      up = { side, ok: !(sides[side].broken ?? []).includes(said === 'npm start' ? script : said) }
    } else if (args[0] === 'run') {
      const serves = sides[up.side].serves ?? {}
      return ok({ stdout: JSON.stringify((JSON.parse(args[args.length - 1]!) as Array<{ path: string }>).map((r) => (r.path in serves ? serves[r.path] : r.path === '/' ? 200 : 404))) + '\n' })
    }
    return ok()
  }
  const result = await sandboxRoutesProvider({ exec, staysUpMs: 1, deadline: opts.deadline, methods: opts.methods }).run({ baseDir: dirs.base, headDir: dirs.head, baseGraph: graphOf(base.routes), headGraph: graphOf(head.routes), changedPaths: [] })
  return { result, evidence: result.evidence as SandboxRoutesEvidence, started }
}

const A: Routes = [['GET', '/a']]
const AB: Routes = [['GET', '/a'], ['GET', '/b']]
const both = { '/a': 200, '/b': 200 }

describe('routes: a change that takes routes away', () => {
  it('never passes when it deletes every route, and says so', async () => {
    const { result, evidence } = await run({ routes: AB, serves: both }, { routes: [], serves: {} })
    expect(result).toMatchObject({ status: 'unknown', reason: 'nothing-judged' })
    expect(result.detail).toContain('this change removes every route and page NEAT knew of (2)')
    expect(result.detail).toContain('removed by this change: GET /a, GET /b')
    expect(evidence).toMatchObject({ outcome: 'all-removed', removedCount: 2 })
    expect(evidence.noApp).toBeUndefined()
  })

  it.each<[string, Routes]>([['only write routes', [['POST', '/a']]], ['only pages', [['PAGE', '/a']]]])('never passes when base had %s and head has nothing', async (_name, routes) => {
    const { result } = await run({ routes }, { routes: [] })
    expect(result).toMatchObject({ status: 'unknown', reason: 'nothing-judged', evidence: { outcome: 'all-removed' } })
  })

  it('reports one removed route in plain words, and that alone is no break', async () => {
    const { result, evidence } = await run({ routes: AB, serves: both }, { routes: A, serves: { '/a': 200 } })
    expect(result.status).toBe('pass')
    expect(result.detail).toContain('called 1 route in the sandbox, none errored')
    expect(result.detail).toContain('removed by this change: GET /b')
    expect(evidence.removed).toEqual([{ method: 'GET', pathTemplate: '/b', service: 'svc', status: 404 }])
  })

  it('reports a removed write route and a removed page too', async () => {
    const { result, evidence } = await run({ routes: [...A, ['POST', '/a'], ['PAGE', '/home']], serves: both }, { routes: A, serves: both })
    expect(result.status).toBe('pass')
    expect(result.detail).toContain('removed by this change: POST /a, page /home')
    // NEAT didn't call the write, so it has no status.
    expect(evidence.removed).toEqual([{ method: 'POST', pathTemplate: '/a', service: 'svc' }, { method: 'GET', pathTemplate: '/home', service: 'svc', page: true, status: 404 }])
  })

  it('calls a removed page: one that still answers was only declared elsewhere', async () => {
    const base: Side = { routes: [...A, ['PAGE', '/home']], serves: { '/a': 200, '/home': 200 } }
    const moved = await run(base, { routes: A, serves: { '/a': 200, '/home': 200 } })
    expect(moved.result.status).toBe('pass')
    expect(moved.evidence.removed).toBeUndefined()
    expect((await run(base, { routes: A, serves: { '/a': 200, '/home': 500 } })).result.status).toBe('fail')
  })

  it('reports a removed page that the app answers like any address it does not know', async () => {
    const { result, evidence } = await run({ routes: [...A, ['PAGE', '/home']], serves: both }, { routes: A, serves: { '/a': 200, '/home': 200, '/neat-checks-for-no-such-page': 200 } })
    expect(result.detail).toContain('removed by this change: page /home')
    expect(evidence.removed).toEqual([{ method: 'GET', pathTemplate: '/home', service: 'svc', page: true, status: 200 }])
  })

  it('never opens a removed page on the deny list, and never excuses a broken start because of one', async () => {
    const { evidence } = await run({ routes: [...A, ['PAGE', '/logout']], serves: both }, { routes: A, serves: both })
    expect(evidence.removed).toEqual([{ method: 'GET', pathTemplate: '/logout', service: 'svc', page: true }])
    const broken: string[] = ['node server.js']
    expect((await run({ routes: [['PAGE', '/x'], ['PAGE', '/y']], broken }, { routes: [['PAGE', '/y']], broken })).result.status).toBe('unknown')
  })

  it('names a route once when two services declared it, and lists each', async () => {
    const { result, evidence } = await run({ routes: [...A, ['GET', '/b', 'one'], ['GET', '/b', 'two']], serves: both }, { routes: A, serves: { '/a': 200 } })
    expect(result.detail).toMatch(/removed by this change: GET \/b(?!, GET \/b)/)
    expect(evidence.removed?.map((r) => r.service)).toEqual(['one', 'two'])
  })

  it('counts the app as started when the only routes it could call are gone', async () => {
    const { result } = await run({ routes: [['GET', '/b'], ['POST', '/a']], serves: both }, { routes: [['POST', '/a']], serves: {} })
    expect(result).toMatchObject({ status: 'pass', judged: true, evidence: { outcome: 'stays-up', removedCount: 1 } })
  })

  it('judges a route NEAT can no longer read in the new code by what the app answers', async () => {
    const hidden = await run({ routes: AB, serves: both }, { routes: [], serves: both })
    expect(hidden.result).toMatchObject({ status: 'pass', judged: true })
    expect(hidden.result.detail).toContain('called 2 routes in the sandbox, none errored')
    expect(hidden.result.detail).not.toContain('removed by this change')
    const broken = await run({ routes: AB, serves: both }, { routes: [], serves: { '/a': 200, '/b': 500 } })
    expect(broken.result.status).toBe('fail')
    expect(broken.result.detail).toContain('GET /b')
  })

  it('fails when a route the code still declares is no longer there', async () => {
    const { result, evidence, started } = await run({ routes: AB, serves: both }, { routes: AB, serves: { '/a': 200 } })
    expect(result.status).toBe('fail')
    expect(result.detail).toContain('a 404 where base answered')
    expect(evidence.errored).toEqual([{ method: 'GET', pathTemplate: '/b', status: 404, baseStatus: 200, standIn: false }])
    expect(started).toEqual(['head: npm start', 'base: npm start', 'head: npm start'])
  })

  it('fails when every declared route stops answering', async () => {
    expect((await run({ routes: AB, serves: both }, { routes: AB, serves: {} })).result.status).toBe('fail')
  })

  it.each<[string, Side, Side]>([
    ['it was a 404 before too', { routes: AB, serves: { '/a': 200 } }, { routes: AB, serves: { '/a': 200 } }],
    ['the change adds it', { routes: A, serves: both }, { routes: AB, serves: { '/a': 200 } }],
    ['its path takes a parameter, so the app may just have no record', { routes: [...A, ['GET', '/b/:id']], serves: { '/a': 200, '/b/1': 200 } }, { routes: [...A, ['GET', '/b/:id']], serves: { '/a': 200 } }],
  ])('does not fail on a 404 when %s', async (_name, base, head) => {
    expect((await run(base, head)).result.status).toBe('pass')
  })
})

describe('routes: no app to run', () => {
  it('only when neither side has one', async () => {
    const { result, evidence, started } = await run({ routes: [] }, { routes: [] })
    expect(result).toMatchObject({ status: 'pass', coverage: { empty: 'nothing-to-check' } })
    expect(evidence).toMatchObject({ outcome: 'no-routes', noApp: true })
    expect(started).toEqual([])
  })

  it.each<[string, Routes]>([['only write routes', [['POST', '/a']]], ['only pages', [['PAGE', '/a']]]])('still starts an app with %s, and fails when the change stops it from starting', async (_name, routes) => {
    const up = await run({ routes }, { routes })
    expect(up.result).toMatchObject({ status: 'pass', evidence: { outcome: 'stays-up' } })
    expect(up.evidence.noApp).toBeUndefined()
    expect((await run({ routes }, { routes, broken: ['node server.js'] })).result).toMatchObject({ status: 'fail', evidence: { outcome: 'start-broken' } })
  })
})

describe('routes: the app has to start', () => {
  const WORKER: Side = { routes: [], start: 'node worker.js' }

  it('starts an app the settings name and that has no route, and passes only when it stays up', async () => {
    const up = await run(WORKER, WORKER)
    expect(up.result).toMatchObject({ status: 'pass', judged: true, evidence: { outcome: 'stays-up' } })
    expect(up.result.detail).toContain('the app started and stayed up')
    expect(up.started).toEqual(['head: node worker.js'])
    const broken = await run(WORKER, { ...WORKER, broken: ['node worker.js'] })
    expect(broken.result).toMatchObject({ status: 'fail', evidence: { outcome: 'start-broken' } })
    const never = await run({ ...WORKER, broken: ['node worker.js'] }, { ...WORKER, broken: ['node worker.js'] })
    expect(never.result).toMatchObject({ status: 'unknown', reason: 'service-exited' })
  })

  it("fails when the change breaks the start script, with no start in the settings", async () => {
    const { result } = await run({ routes: A, serves: both }, { routes: A, scripts: { start: 'node gone.js' }, broken: ['node gone.js'] })
    expect(result.status).toBe('fail')
    expect(result.detail).toContain('the app starts without this change and not with it')
  })

  it("starts a changed app.start in its own way: a good one passes, a bad one fails", async () => {
    const good = await run({ routes: A, serves: both, start: 'node old.js' }, { routes: A, serves: both, start: 'node new.js', broken: ['node old.js'] })
    expect(good.result.status).toBe('pass')
    expect(good.result.detail).toContain('this change edits app.start, and NEAT started it that way')
    const bad = await run({ routes: A, serves: both, start: 'node old.js' }, { routes: A, serves: both, start: 'node new.js', broken: ['node new.js'] })
    expect(bad.result).toMatchObject({ status: 'fail', evidence: { outcome: 'start-broken' } })
  })

  it('tries the start script too when the change edits it and the settings name another command', async () => {
    const base: Side = { routes: A, serves: both, start: 'node dist/server.js', scripts: { start: 'node server.js' } }
    const edited: Side = { ...base, scripts: { start: 'node moved.js' } }
    const good = await run(base, edited)
    expect(good.result.status).toBe('pass')
    expect(good.result.detail).toContain('edits how the app starts in package.json, and it starts that way too')
    const bad = await run(base, { ...edited, broken: ['node moved.js'] })
    expect(bad.result).toMatchObject({ status: 'fail', evidence: { outcome: 'start-broken' } })
    // Base never started that way, so nothing was broken.
    const neither = await run({ ...base, broken: ['node server.js'] }, { ...edited, broken: ['node moved.js'] })
    expect(neither.result.status).toBe('pass')
    // An untouched script isn't tried.
    expect((await run(base, base)).started).toEqual(['head: node dist/server.js'])
    // No time to try it is never a pass.
    const late = await run(base, edited, { deadline: Date.now() + 60_000 })
    expect(late.result).toMatchObject({ status: 'unknown', reason: 'budget' })
  })
})

describe('routes: what it asks of a write, and the database beside each start', () => {
  it('fails when a declared write is no longer there, and not when the app only refuses it', async () => {
    const POST: Routes = [['POST', '/loans']]
    const gone = await run({ routes: POST, serves: { '/loans': 400 } }, { routes: POST, serves: {} }, { methods: ['GET', 'POST'] })
    expect(gone.result, gone.result.detail).toMatchObject({ status: 'fail' })
    const refused = await run({ routes: POST, serves: { '/loans': 400 } }, { routes: POST, serves: { '/loans': 400 } }, { methods: ['GET', 'POST'] })
    expect(refused.result).toMatchObject({ status: 'unknown', evidence: { outcome: 'only-refused-writes' } })
  })

  const WORKER: Side = { routes: [], start: 'node worker.js' }
  const OWN: Side = { routes: A, serves: both, start: 'node dist/server.js', scripts: { start: 'node server.js' } }

  it('gives every start its own database', async () => {
    const worker = await run(WORKER, { ...WORKER, broken: ['node worker.js'] }, { seed: () => true })
    expect(worker.result, worker.result.detail).toMatchObject({ status: 'fail', evidence: { outcome: 'start-broken' } })
    expect(worker.started).toEqual(['database', 'head: node worker.js', 'database', 'base: node worker.js', 'database', 'head: node worker.js'])
    const own = await run(OWN, { ...OWN, scripts: { start: 'node moved.js' } }, { seed: () => true })
    expect(own.result.status, own.result.detail).toBe('pass')
    expect(own.started).toEqual(['database', 'head: node dist/server.js', 'database', 'head: npm start'])
  })

  it("never blames the change for a database that couldn't be given", async () => {
    const first = await run(WORKER, WORKER, { seed: (side) => side === 'base' })
    expect(first.result).toMatchObject({ status: 'unknown', reason: 'test-data-unavailable' })
    // The app failed once, and the second try got no database.
    const second = await run(WORKER, { ...WORKER, broken: ['node worker.js'] }, { seed: (_side, nth) => nth < 3 })
    expect(second.result).toMatchObject({ status: 'unknown', reason: 'test-data-unavailable' })
    // Base's own start couldn't be tried, so nobody knows that it never worked.
    const base = await run(OWN, { ...OWN, scripts: { start: 'node moved.js' }, broken: ['node moved.js'] }, { seed: (side) => side === 'head' })
    expect(base.result).toMatchObject({ status: 'unknown', evidence: { outcome: 'start-unchecked' } })
  })
})
