import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType } from '@neat.is/types'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { appArgs, DEFAULT_LIMITS, type Exec, type ExecResult } from '../src/sandbox/docker.js'
import { NOWHERE } from '../src/sandbox/routes-both-sides.js'
import { readQaConfig } from '../src/sandbox/qa-config.js'
import {
  fillPathTemplate,
  routeCalls,
  routePlan,
  sandboxRoutesProvider,
  type SandboxRoutesEvidence,
} from '../src/sandbox/routes-provider.js'

// The sandboxed route calls (#1777), with Docker stood in for by a scripted `Exec`. The app
// "answers" through `statusFor`; everything else about the fake succeeds unless overridden.

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 5, ...over })

// `statusFor` is told which checkout is running: the fake remembers which each image was built from.
function fakeDocker(
  opts: {
    statusFor?: (path: string, side: 'base' | 'head') => number | null
    // When set, the driver answers in its current form, with the media type.
    typeFor?: (path: string) => string | null
    // The Location a path's redirect names.
    locationFor?: (path: string) => string | undefined
    running?: boolean
    // The exit code `docker inspect` reports after `running`.
    exitCode?: number
    fail?: string[]
    failBaseBuild?: boolean
  } = {},
) {
  const calls: string[][] = []
  let side: 'base' | 'head' = 'head'
  const sides = new Map<string, 'base' | 'head'>()
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args])
    if (args[0] === 'build') {
      // The build reads a copy of the checkout; the marker file says which one.
      side = readFileSync(path.join(args[args.length - 1]!, 'side'), 'utf8') === 'base' ? 'base' : 'head'
      sides.set(args[args.indexOf('--tag') + 1]!, side)
      if (side === 'base' && opts.failBaseBuild) return ok({ code: 1 })
    }
    if (opts.fail?.includes(args[0]!)) return ok({ code: 1 })
    if (args[0] === 'inspect') return ok({ stdout: `${opts.running ?? true}${opts.exitCode !== undefined ? ` ${opts.exitCode}` : ''}\n` })
    // Head's image outlives base's, so a start is told by its image, not by the last build.
    if (args[0] === 'run' && args.includes('--detach')) side = sides.get(args.find((a) => sides.has(a)) ?? '') ?? side
    // The driver is the `run` that is not detached: its last argument is the request list.
    if (args[0] === 'run' && !args.includes('--detach')) {
      const requests = JSON.parse(args[args.length - 1]!) as Array<{ path: string }>
      // Nothing stands behind the addresses nobody declared (sandbox-catch-all.test.ts covers an app where something does).
      const status = (p: string) => (p.includes(NOWHERE) ? 404 : (opts.statusFor ?? (() => 200))(p, side))
      const answer = (p: string) => (opts.typeFor || opts.locationFor ? { status: status(p), type: opts.typeFor?.(p) ?? null, location: opts.locationFor?.(p) } : status(p))
      return ok({ stdout: JSON.stringify(requests.map((r) => answer(r.path))) + '\n' })
    }
    return ok()
  }
  const driven = (): string[] =>
    calls
      .filter((c) => c[1] === 'run' && !c.includes('--detach'))
      .flatMap((c) => (JSON.parse(c[c.length - 1]!) as Array<{ method: string; path: string }>).map((r) => `${r.method} ${r.path}`))
      .filter((c) => !c.includes(NOWHERE))
  return { exec, calls, driven }
}

function graphOf(routes: Array<[string, string]>): NeatGraph {
  const g = makeGraph()
  for (const [method, pathTemplate] of routes) {
    const id = `route:svc:${method} ${pathTemplate}`
    g.addNode(id, { id, type: NodeType.RouteNode, name: pathTemplate, service: 'svc', method, pathTemplate, declaredBy: 'code' } as never)
  }
  return g
}

let dir: string
let baseDir: string
const ctx = (routes: Array<[string, string]>, onBase: Array<[string, string]> = []): GateContext => ({
  baseDir,
  headDir: dir,
  baseGraph: graphOf(onBase),
  headGraph: graphOf(routes),
  changedPaths: [],
})
const startable = async (): Promise<void> => {
  for (const d of [dir, baseDir]) {
    await fs.writeFile(path.join(d, 'package.json'), JSON.stringify({ scripts: { start: 'node server.js' } }))
  }
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sandbox-test-'))
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sandbox-test-base-'))
  await fs.writeFile(path.join(baseDir, 'side'), 'base')
  await fs.writeFile(path.join(dir, 'side'), 'head')
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
  await fs.rm(baseDir, { recursive: true, force: true })
})

describe('the sandboxed routes provider', () => {
  it('passes when every route answers below 500, counting a 404 as an answer', async () => {
    await startable()
    const docker = fakeDocker({ statusFor: (p) => (p.startsWith('/users/') ? 404 : 200) })
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['GET', '/'], ['GET', '/users/:id']]))
    expect(r.status).toBe('pass')
    expect((r.evidence as SandboxRoutesEvidence).called).toBe(2)
  })

  it('fails on a route that errors on head and answered on base, and names it by template', async () => {
    await startable()
    const docker = fakeDocker({
      statusFor: (p, side) => (side === 'base' ? (p === '/new' ? 404 : 200) : p === '/boom' ? 500 : p === '/hang' ? null : p === '/new' ? 500 : 200),
    })
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['GET', '/'], ['GET', '/boom'], ['GET', '/hang'], ['GET', '/new']]))
    expect(r.status).toBe('fail')
    expect((r.evidence as SandboxRoutesEvidence).errored).toEqual([
      { method: 'GET', pathTemplate: '/boom', status: 500, baseStatus: 200, standIn: false },
      { method: 'GET', pathTemplate: '/hang', status: null, baseStatus: 200, standIn: false },
      { method: 'GET', pathTemplate: '/new', status: 500, baseStatus: 404, standIn: false },
    ])
  })

  it('passes when the only erroring routes already errored on base, and counts them', async () => {
    await startable()
    const docker = fakeDocker({ statusFor: (p) => (p === '/boom' ? 500 : 200) })
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['GET', '/'], ['GET', '/boom']]))
    expect(r.status).toBe('pass')
    expect(r.evidence as SandboxRoutesEvidence).toMatchObject({ errored: [], alreadyErroring: 1, outcome: 'passed' })
    // A route that fails on both sides is no answer, so a pass can't rest on it (ADR-348, gate-answers.ts).
    expect(r.answers).toEqual([{ ran: true, method: 'GET', path: '/', services: [expect.any(String)] }])
  })

  describe('a route that errors on head and that base never answered', () => {
    const check = async (statusFor: (p: string, side: 'base' | 'head') => number | null, paths = ['/a', '/z']) => {
      await startable()
      const routes = paths.map((p): [string, string] => ['GET', p])
      return sandboxRoutesProvider({ exec: fakeDocker({ statusFor }).exec }).run(ctx(routes, routes))
    }
    it.each<[string, number | null]>([['a 500', 500], ['no answer either', null]])('is unknown and named, never "on base and head alike": %s', async (_name, status) => {
      const r = await check((p, side) => (p !== '/z' ? 200 : side === 'head' ? status : null))
      expect(r).toMatchObject({ status: 'unknown', reason: 'nothing-judged', evidence: { outcome: 'not-compared', alreadyErroring: 0, notCompared: [{ pathTemplate: '/z', status, baseStatus: null }], notComparedCount: 1 } })
      expect(r.detail).toBe("1 of 2 routes errors on head and got no answer at all on base, so NEAT can't say whether this change broke it: GET /z")
    })
    it('is unknown when base answered nothing at all', async () => {
      const r = await check((p, side) => (p === '/' ? 200 : side === 'head' ? 500 : null))
      expect(r).toMatchObject({ status: 'unknown', reason: 'nothing-judged', evidence: { alreadyErroring: 0, notComparedCount: 2 } })
      expect(r.detail).toContain('2 of 2 routes error on head and got no answer at all on base')
    })
    it('is counted apart from one that errors on both sides', async () => {
      const r = await check((p, side) => (p === '/a' ? 500 : p === '/z' ? (side === 'head' ? 500 : null) : 200))
      expect(r).toMatchObject({ status: 'unknown', evidence: { alreadyErroring: 1, notComparedCount: 1 } })
      expect(r.detail).toContain('1 other errors on base and head alike')
    })
    it("doesn't hide another route's break", async () => {
      const r = await check((p, side) => (side === 'head' && p !== '/' ? 500 : p === '/z' ? null : 200))
      expect(r).toMatchObject({ status: 'fail', evidence: { errored: [{ pathTemplate: '/a' }], notCompared: [{ pathTemplate: '/z' }] } })
      expect(r.detail).toMatch(/: GET \/a; 1 of 2 routes errors on head and got no answer at all on base/)
    })
    it('is still a pass when head answers it', async () => {
      expect((await check((p, side) => (p === '/z' && side === 'base' ? null : 200))).status).toBe('pass')
    })
  })

  describe('a handler that serves every method and gives no answer', () => {
    const check = async (statusFor: (p: string, side: 'base' | 'head') => number | null, others: Array<[string, string]> = [['GET', '/a']], fresh: Array<[string, string]> = []) => {
      await startable()
      const both: Array<[string, string]> = [...others, ['ALL', '/api/hook']]
      return sandboxRoutesProvider({ exec: fakeDocker({ statusFor }).exec }).run(ctx([...both, ...fresh], both))
    }
    const hook = (rest: number | null) => (p: string) => (p === '/api/hook' ? null : p === '/' ? 200 : rest)
    const NOTE = "/api/hook (serves every method; NEAT called it with GET) gave no answer on head or on base, which doesn't count: nobody declared a GET for it"
    it('is named and not counted when neither side answers', async () => {
      const r = await check(hook(200))
      expect(r).toMatchObject({ status: 'pass', judged: true, detail: `called 1 route in the sandbox, none errored; ${NOTE}`, coverage: { note: NOTE }, evidence: { called: 1, unanswered: [{ pathTemplate: '/api/hook' }], unansweredCount: 1 } })
      expect(r.evidence).not.toHaveProperty('notCompared')
    })
    it('is unknown when it gives a 500 on head and base never answered', async () => {
      const r = await check((p, side) => (p === '/api/hook' && side === 'head' ? 500 : hook(200)(p)))
      expect(r).toMatchObject({ status: 'unknown', reason: 'nothing-judged', evidence: { outcome: 'not-compared', notCompared: [{ pathTemplate: '/api/hook', status: 500 }] } })
      expect(r.evidence).not.toHaveProperty('unanswered')
    })
    it.each<[string, Array<[string, string]>, number | null, Array<[string, string]>]>([
      ['it is the only route', [], 200, []],
      ['a declared route answers nothing either', [['GET', '/a']], null, []],
      ['the others answer only 404', [['GET', '/a'], ['GET', '/users/:id']], 404, []],
      ['the others are records that do not exist', [['GET', '/users/:id']], 404, []],
      ['only a new handler answers', [], 200, [['ALL', '/api/new']]],
    ])('never makes a pass in which no route was checked: %s', async (_name, others, rest, fresh) => {
      const r = await check(hook(rest), others, fresh)
      expect(r).toMatchObject({ status: 'unknown', reason: 'nothing-judged', evidence: { unansweredCount: 1 } })
      expect(r.detail).toContain(NOTE)
    })
    it("doesn't hide another route's break", async () => {
      const r = await check((p, side) => (p === '/a' && side === 'head' ? null : hook(200)(p)))
      expect(r).toMatchObject({ status: 'fail', evidence: { errored: [{ pathTemplate: '/a' }] } })
    })
  })

  it('boots base only when head has an erroring route, and asks it only those calls', async () => {
    await startable()
    const clean = fakeDocker()
    await sandboxRoutesProvider({ exec: clean.exec }).run(ctx([['GET', '/'], ['GET', '/a']]))
    expect(clean.calls.filter((c) => c[1] === 'build')).toHaveLength(1)
    const broken = fakeDocker({ statusFor: (p, side) => (side === 'head' && p === '/a' ? 500 : 200) })
    await sandboxRoutesProvider({ exec: broken.exec }).run(ctx([['GET', '/'], ['GET', '/a']]))
    expect(broken.calls.filter((c) => c[1] === 'build')).toHaveLength(2)
    expect(broken.driven().slice(-1)).toEqual(['GET /a'])
  })

  it('is unknown when head has an erroring route and base cannot be booted', async () => {
    await startable()
    const docker = fakeDocker({ statusFor: (p) => (p === '/boom' ? 500 : 200), failBaseBuild: true })
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['GET', '/boom']]))
    expect(r.status).toBe('unknown')
    expect(r.evidence as SandboxRoutesEvidence).toMatchObject({ outcome: 'base-not-bootable', baseFailure: 'build-failed' })
  })

  it('marks the calls made with stand-in path parameters', async () => {
    await startable()
    const docker = fakeDocker({ statusFor: (p, side) => (side === 'head' && p === '/users/1' ? 500 : 200) })
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['GET', '/'], ['GET', '/users/:id']]))
    expect(r.evidence as SandboxRoutesEvidence).toMatchObject({ calledWithStandIns: 1, errored: [{ pathTemplate: '/users/:id', standIn: true }] })
  })

  it('calls only GET and HEAD unless other methods are asked for', async () => {
    await startable()
    const routes: Array<[string, string]> = [['GET', '/a'], ['POST', '/a'], ['DELETE', '/a'], ['HEAD', '/a']]
    const safe = fakeDocker()
    await sandboxRoutesProvider({ exec: safe.exec }).run(ctx(routes))
    expect(safe.driven().filter((c) => c.endsWith(' /a'))).toEqual(['GET /a', 'HEAD /a'])
    const all = fakeDocker()
    await sandboxRoutesProvider({ exec: all.exec, methods: ['GET', 'POST'] }).run(ctx(routes))
    expect(all.driven()).toContain('POST /a')
  })

  it('never calls a route on the destructive-GET list, and counts it with the reason', async () => {
    await startable()
    const docker = fakeDocker()
    const routes: Array<[string, string]> = [['GET', '/'], ['GET', '/logout'], ['GET', '/users/:id/delete'], ['GET', '/deleted-items'], ['GET', '/cache/archive']]
    const r = await sandboxRoutesProvider({ exec: docker.exec, denyWords: ['archive'] }).run(ctx(routes))
    expect(r.status).toBe('pass')
    // The driver also sends the boot probe, so read what reached it by route.
    const driven = new Set(docker.driven())
    expect(driven).toEqual(new Set(['GET /', 'GET /deleted-items']))
    const ev = r.evidence as SandboxRoutesEvidence
    expect(ev.called).toBe(2)
    expect(ev.skippedCount).toBe(3)
    expect(ev.skipped).toEqual([
      { method: 'GET', pathTemplate: '/cache/archive', reason: 'destructive-get' },
      { method: 'GET', pathTemplate: '/logout', reason: 'destructive-get' },
      { method: 'GET', pathTemplate: '/users/:id/delete', reason: 'destructive-get' },
    ])
  })

  describe('routes that serve every method', () => {
    it('calls them with GET, and fails on one the change broke', async () => {
      await startable()
      const docker = fakeDocker({ statusFor: (p, side) => (side === 'head' && p === '/api/orders' ? 500 : 200) })
      const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['ALL', '/api/orders'], ['ALL', '/api/health']], [['ALL', '/api/orders']]))
      expect(new Set(docker.driven())).toEqual(new Set(['GET /', 'GET /api/orders', 'GET /api/health']))
      expect(r.status).toBe('fail')
      expect((r.evidence as SandboxRoutesEvidence).errored).toMatchObject([{ method: 'GET', pathTemplate: '/api/orders', everyMethod: true }])
      expect(r.detail).toContain('/api/orders (serves every method; NEAT called it with GET)')
      expect(r.detail).not.toContain('GET /api/orders')
    })
    it('passes when they answer, a 405 to GET included', async () => {
      await startable()
      const docker = fakeDocker({ statusFor: (p) => (p === '/api/orders' ? 405 : 200) })
      const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['ALL', '/api/orders']]))
      expect(r).toMatchObject({ status: 'pass', judged: true, detail: 'called 1 route in the sandbox, none errored' })
    })
    it('keeps the destructive-GET rule for them, and calls a path once when GET is declared too', () => {
      const plan = routePlan(graphOf([['ALL', '/users/:id/delete'], ['ALL', '/a'], ['GET', '/a'], ['ALL', '/logout']]))
      expect(plan.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /a'])
      expect(plan.skipped.map((s) => s.pathTemplate)).toEqual(['/logout', '/users/:id/delete'])
    })
    it("leaves out an nginx location, which isn't the app's", () => {
      const g = graphOf([])
      g.addNode('n', { id: 'n', type: NodeType.RouteNode, name: 'ALL /api', service: 'web', method: 'ALL', pathTemplate: '/api', framework: 'nginx' } as never)
      expect(routePlan(g)).toMatchObject({ calls: [], skipped: [], pages: 0, others: [] })
    })
  })

  describe('routes it knows of and may not call', () => {
    it.each<[string, Array<[string, string]>, string]>([
      ['only destructive GETs', [['GET', '/logout'], ['ALL', '/cache/purge']], 'NEAT knows of 2 routes it could read and called none: 2 skipped as destructive GETs (/cache/purge (serves every method), GET /logout)'],
      ['a destructive GET beside a write', [['GET', '/logout'], ['POST', '/hook']], 'NEAT knows of 1 route it could read and called none: 1 skipped as destructive GETs (GET /logout)'],
    ])('is unknown, never a pass, and boots nothing: %s', async (_name, routes, detail) => {
      await startable()
      const docker = fakeDocker()
      const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx(routes))
      expect(r).toMatchObject({ status: 'unknown', reason: 'nothing-judged', detail, evidence: { outcome: 'none-callable', called: 0 } })
      expect(docker.calls).toEqual([])
    })
    it.each<[Array<[string, string]>, string, string]>([
      [[['POST', '/hook'], ['PUT', '/a'], ['PATCH', '/a'], ['DELETE', '/a']], "4 routes only write, so NEAT didn't call them", "4 writes weren't tested: DELETE /a, PATCH /a, PUT /a, POST /hook. To test them, declare a case"],
      [[['POST', '/hook']], "1 route only writes, so NEAT didn't call it", "1 write wasn't tested: POST /hook. To test it, declare a case"],
      [[['OPTIONS', '/a'], ['POST', '/a']], "2 routes answer neither GET nor HEAD, so NEAT didn't call them", "1 write wasn't tested: POST /a. To test it, declare a case"],
    ])('starts an app with only write routes, calls none of them, and says so first: %j', async (routes, why, first) => {
      await startable()
      const docker = fakeDocker()
      const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx(routes))
      expect(r).toMatchObject({ status: 'pass', detail: `${first}. The app started and answered. NEAT called no route of it; ${why}`, judged: true, evidence: { called: 0, outcome: 'stays-up' } })
      expect(docker.driven().filter((d) => d !== 'GET /')).toEqual([])
    })
    it('calls a write once base allows its method', async () => {
      await startable()
      const docker = fakeDocker()
      const r = await sandboxRoutesProvider({ exec: docker.exec, methods: ['GET', 'POST'] }).run(ctx([['POST', '/hook']]))
      expect(r.status).toBe('pass')
      expect(docker.driven()).toContain('POST /hook')
    })
  })

  describe('writes nobody declared a request for (neat#2671)', () => {
    const routes: Array<[string, string]> = [['GET', '/'], ['POST', '/loans'], ['DELETE', '/loans/:id']]
    const untested = "2 writes weren't tested"
    it('are named beside a pass, in the detail and the coverage note', async () => {
      await startable()
      const r = await sandboxRoutesProvider({ exec: fakeDocker().exec }).run(ctx(routes))
      expect(r).toMatchObject({ status: 'pass', coverage: { note: `${untested}: POST /loans, DELETE /loans/:id. To test them, declare a case`, untested: `${untested}: POST /loans, DELETE /loans/:id` }, evidence: { called: 1, untestedWriteCount: 2 } })
      expect(r.detail).toBe(`${untested}: POST /loans, DELETE /loans/:id. To test them, declare a case. Called 1 route in the sandbox, none errored`)
      expect(r.coverage).not.toHaveProperty('empty')
    })
    it('leave out one that a declared case or step sends', async () => {
      await startable()
      await fs.mkdir(path.join(baseDir, '.neat'))
      await fs.writeFile(path.join(baseDir, '.neat/qa.json'), JSON.stringify({ steps: [{ name: 'return it', request: { method: 'DELETE', path: '/loans/7?now=1' }, expect: { status: 204 } }] }))
      const r = await sandboxRoutesProvider({ exec: fakeDocker().exec }).run(ctx(routes))
      expect((r.evidence as SandboxRoutesEvidence).untestedWrites).toEqual([{ method: 'POST', pathTemplate: '/loans' }])
    })
    it('count one the app refused, and nothing but refusals is unknown', async () => {
      await startable()
      const statusFor = (p: string): number => (p === '/' ? 200 : 400)
      const mixed = await sandboxRoutesProvider({ exec: fakeDocker({ statusFor }).exec, methods: ['GET', 'POST'] }).run(ctx([['GET', '/'], ['POST', '/loans']]))
      expect(mixed).toMatchObject({ status: 'pass', evidence: { untestedWrites: [{ method: 'POST', pathTemplate: '/loans' }] } })
      const only = await sandboxRoutesProvider({ exec: fakeDocker({ statusFor }).exec, methods: ['GET', 'POST'] }).run(ctx([['POST', '/loans']]))
      expect(only).toMatchObject({ status: 'unknown', reason: 'nothing-judged', evidence: { outcome: 'only-refused-writes' } })
    })
  })

  describe('with a seeded database (neat#2671)', () => {
    const seeded = async (seed = 'CREATE TABLE loans (id int);\n'): Promise<void> => {
      await startable()
      await fs.mkdir(path.join(baseDir, '.neat'))
      await fs.mkdir(path.join(baseDir, 'db'))
      await fs.writeFile(path.join(baseDir, '.neat/recon.yml'), 'testData:\n  database: seeded\n  seed: db/seed.sql\n')
      await fs.writeFile(path.join(baseDir, 'db/seed.sql'), seed)
    }
    // The fake's `exec` answers the readiness probe as an app's driver would, so it is answered here.
    const withDatabase = (docker: ReturnType<typeof fakeDocker>, seedCode = 0): { exec: Exec; log: string[] } => {
      const log: string[] = []
      const exec: Exec = async (cmd, args, o) => {
        if (args[0] === 'run' && args.includes('--detach')) log.push(args.some((a) => a.startsWith('postgres:')) ? 'database' : 'app')
        if (args[0] === 'exec' && args.includes('psql')) {
          log.push('seed')
          return ok({ code: seedCode })
        }
        if (args[0] === 'run' && args.includes('-e') && !args[args.length - 1]!.startsWith('[')) return ok()
        return docker.exec(cmd, args, o)
      }
      return { exec, log }
    }
    it('starts and fills one before each app, and a new one before the second start', async () => {
      await seeded()
      const docker = fakeDocker({ statusFor: (p, side) => (p === '/loans' && side === 'head' ? 500 : 200) })
      const { exec, log } = withDatabase(docker)
      const r = await sandboxRoutesProvider({ exec }).run(ctx([['GET', '/loans']], [['GET', '/loans']]))
      expect(r.status, r.detail).toBe('fail')
      expect(log).toEqual(['database', 'seed', 'app', 'database', 'seed', 'app', 'database', 'seed', 'app'])
    })
    it('is unknown, with no app started, when the seed does not load', async () => {
      await seeded()
      const { exec, log } = withDatabase(fakeDocker(), 1)
      const r = await sandboxRoutesProvider({ exec }).run(ctx([['GET', '/loans']]))
      expect(r).toMatchObject({ status: 'unknown', reason: 'test-data-unavailable' })
      expect(r.detail).toContain("the seed didn't load")
      expect(log).toEqual(['database', 'seed'])
    })
    it('starts none when base asks for none', async () => {
      await startable()
      const { exec, log } = withDatabase(fakeDocker())
      await sandboxRoutesProvider({ exec }).run(ctx([['GET', '/loans']]))
      expect(log).toEqual(['app'])
    })
  })

  describe('a route whose prefix NEAT cannot read', () => {
    const unplaced = (...known: Array<[string, string]>) => {
      const g = graphOf([...known, ['ALL', '/databases']])
      g.mergeNodeAttributes('route:svc:ALL /databases', { prefixUnresolved: true } as never)
      return g
    }
    const check = async (statusFor: (p: string, side: 'base' | 'head') => number | null, known: Array<[string, string]> = [['GET', '/a']], base = unplaced(...known)) => {
      await startable()
      return sandboxRoutesProvider({ exec: fakeDocker({ statusFor }).exec }).run({ ...ctx([]), baseGraph: base, headGraph: unplaced(...known) })
    }
    const NOTE = "1 not checked for certain, because NEAT can't read the prefix it is served under (/databases (serves every method))"
    const on = (head: number, base = 200) => (p: string, side: string) => (p === '/databases' ? (side === 'head' ? head : base) : 200)

    it.each([200, 302, 401, 404])('is named and never counted as opened when it answers %i', async (status) => {
      const r = await check(on(status))
      expect(r).toMatchObject({ status: 'pass', judged: true, evidence: { called: 1, locked: [], uncertain: [{ pathTemplate: '/databases', status }], uncertainCount: 1 } })
      expect(r.detail).toBe(`called 1 route in the sandbox, none errored; ${NOTE}`)
    })
    it.each<[string, number]>([['answers', 404], ['gives an error', 500]])('says nothing when it is alone and base %s too', async (_name, status) => {
      const r = await check(on(status, status), [])
      expect(r).toMatchObject({ status: 'pass', detail: `called no route it can judge: ${NOTE}`, coverage: { empty: 'nothing-to-check' }, evidence: { called: 0, alreadyErroring: 0 } })
      expect(r).not.toHaveProperty('judged')
    })
    it('fails on an error base does not have, naming the address it called', async () => {
      const r = await check(on(500))
      expect(r).toMatchObject({ status: 'fail', evidence: { errored: [{ pathTemplate: '/databases', path: '/databases', prefixUnknown: true, status: 500, baseStatus: 200 }] } })
      expect(r.detail).toContain("/databases (called at /databases, because NEAT can't read the prefix it is served under)")
      expect(r.evidence).not.toHaveProperty('uncertain')
    })
    it('keeps each answer with its route when one of several errors is on both sides', async () => {
      const r = await check((p, side) => (p === '/databases' ? 500 : p === '/z' && side === 'head' ? 500 : 200), [['GET', '/a'], ['ALL', '/z']])
      expect(r).toMatchObject({ status: 'fail', evidence: { called: 2, errored: [{ pathTemplate: '/z', baseStatus: 200 }], alreadyErroring: 0, uncertainCount: 1 } })
    })
    it('never fails one that is new', async () => {
      const r = await check(on(500), [['GET', '/a']], graphOf([['GET', '/a']]))
      expect(r).toMatchObject({ status: 'pass', evidence: { errored: [], uncertainCount: 1 } })
      expect(r.evidence).not.toHaveProperty('uncounted')
    })
    it.each([200, 302, 404])("doesn't make a run of nothing but 404s a pass when it answers %i", async (status) => {
      const r = await check((p) => (p === '/databases' ? status : p === '/' ? 200 : 404))
      expect(r).toMatchObject({ status: 'unknown', reason: 'nothing-judged', evidence: { outcome: 'all-not-found', called: 1, uncertainCount: 1 } })
      expect(r.detail).toContain('called 1 route in the sandbox and it answered 404')
    })
    it("doesn't make 404s to routes that take an id unknown", async () => {
      const r = await check((p) => (p === '/' ? 200 : 404), [['GET', '/users/:id']])
      expect(r).toMatchObject({ status: 'pass', evidence: { called: 1, uncertainCount: 1 } })
      expect(r.detail).toContain('the one declared route answered 404: NEAT had no record to open')
    })
    it('still fails on its own break beside nothing but 404s', async () => {
      const r = await check((p, side) => (p === '/databases' ? (side === 'head' ? 500 : 200) : p === '/' ? 200 : 404))
      expect(r).toMatchObject({ status: 'fail', evidence: { errored: [{ pathTemplate: '/databases' }] } })
    })
    it("gives its service no part in the answer of a route whose path is known", async () => {
      const g = unplaced(['GET', '/databases'], ['GET', '/a'])
      g.addNode('other', { id: 'other', type: NodeType.RouteNode, name: '/databases', service: 'other', method: 'ALL', pathTemplate: '/databases', prefixUnresolved: true, declaredBy: 'code' } as never)
      await startable()
      const r = await sandboxRoutesProvider({ exec: fakeDocker({ statusFor: (p) => (p === '/databases' ? 404 : 200) }).exec }).run({ ...ctx([]), baseGraph: g, headGraph: g })
      expect(r.status).toBe('pass')
      expect(r.evidence).not.toHaveProperty('notChecked')
    })
    it('stays not certain when base never answered it', async () => {
      const r = await check((p, side) => (p === '/databases' ? (side === 'head' ? 500 : null) : 200))
      expect(r).toMatchObject({ status: 'pass', evidence: { uncertain: [{ pathTemplate: '/databases', status: 500 }] } })
      expect(r.evidence).not.toHaveProperty('notCompared')
    })
    it('gives the call to a route whose path is known', () => {
      const g = graphOf([['ALL', '/databases'], ['GET', '/databases']])
      g.mergeNodeAttributes('route:svc:ALL /databases', { prefixUnresolved: true } as never)
      const { calls } = routePlan(g)
      expect(calls).toHaveLength(1)
      expect(calls[0]).not.toHaveProperty('prefixUnknown')
    })
  })

  describe('a handler that serves every method and is new', () => {
    const bad = (p: string, side: string) => (side === 'base' ? 404 : p === '/api/hook' ? 500 : 200)
    it('never fails the check, and is named as not counting', async () => {
      await startable()
      const docker = fakeDocker({ statusFor: bad })
      const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['ALL', '/api/hook'], ['GET', '/a']], [['GET', '/a']]))
      expect(r).toMatchObject({ status: 'pass', judged: true, evidence: { errored: [], uncounted: [{ pathTemplate: '/api/hook', status: 500 }] } })
      expect(r.detail).toBe("called 2 routes in the sandbox, the other answered; /api/hook (serves every method; NEAT called it with GET) gave an error, which doesn't count: the route is new, and nobody declared a GET for it")
      // Base has nothing to compare it with, so it isn't started.
      expect(docker.calls.filter((c) => c[1] === 'build')).toHaveLength(1)
    })
    it('claims no evidence when it was the only route', async () => {
      await startable()
      const r = await sandboxRoutesProvider({ exec: fakeDocker({ statusFor: bad }).exec }).run(ctx([['ALL', '/api/hook']]))
      expect(r).toMatchObject({ status: 'pass', coverage: { empty: 'nothing-to-check' } })
      expect(r.judged).toBeUndefined()
      expect(r.detail).toContain("which doesn't count")
    })
    it("doesn't hide another route's break", async () => {
      await startable()
      const docker = fakeDocker({ statusFor: (_p, side) => (side === 'head' ? 500 : 200) })
      const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['ALL', '/api/hook'], ['GET', '/a']], [['GET', '/a']]))
      expect(r.status).toBe('fail')
      expect((r.evidence as SandboxRoutesEvidence).errored.map((e) => e.pathTemplate)).toEqual(['/a'])
    })
    it("fails on a new GET at the same path under another parameter name", async () => {
      await startable()
      const docker = fakeDocker({ statusFor: (p, side) => (p === '/' ? 200 : side === 'base' ? 404 : 500) })
      const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['ALL', '/users/:id'], ['GET', '/users/:userId']]))
      expect(r.status).toBe('fail')
    })
    it('is called last, so one that takes the app down leaves the other answers standing', async () => {
      await startable()
      let down = false
      const docker = fakeDocker({ statusFor: (p) => (p === '/api/hook' && (down = true), down ? null : 200) })
      const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['ALL', '/api/hook'], ['ALL', '/api/orders'], ['GET', '/z']], [['ALL', '/api/orders'], ['GET', '/z']]))
      expect(docker.driven().filter((c) => c !== 'GET /')).toEqual(['GET /z', 'GET /api/orders', 'GET /api/hook'])
      expect(r).toMatchObject({ status: 'pass', judged: true, evidence: { uncounted: [{ pathTemplate: '/api/hook', status: null }] } })
    })
    it("on both sides and taking the app down, never hides another route's break", async () => {
      await startable()
      let down = false
      const docker = fakeDocker({ statusFor: (p, side) => (p === '/api/hook' && (down = true), down ? null : p === '/orders' && side === 'head' ? 500 : 200) })
      // It is up again only in a fresh container.
      const exec: Exec = (cmd, args, o) => (args.includes('--detach') && (down = false), docker.exec(cmd, args, o))
      const both: Array<[string, string]> = [['ALL', '/api/hook'], ['GET', '/orders']]
      const r = await sandboxRoutesProvider({ exec }).run(ctx(both, both))
      expect(r).toMatchObject({ status: 'fail', evidence: { errored: [{ pathTemplate: '/orders' }], alreadyErroring: 0, notCompared: [{ pathTemplate: '/api/hook' }] } })
      expect(r.evidence).not.toHaveProperty('unanswered')
      expect(r.detail).toContain('the app stopped answering before /api/hook')
    })
    it.each<[string, Array<[string, string]>]>([['new', []], ['on both sides', [['ALL', '/api/hook']]]])("%s and taking the app down, waits for a declared route's slash redirect", async (_name, hook) => {
      await startable()
      let down = false
      const docker = fakeDocker({
        statusFor: (p, side) => (p === '/' ? ((down = false), 200) : p === '/api/hook' && (down = true), down ? null : p === '/orders' ? 301 : p === '/orders/' && side === 'head' ? 500 : 200),
        locationFor: (p) => (p === '/orders' ? '/orders/' : undefined),
      })
      const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['ALL', '/api/hook'], ['GET', '/orders']], [...hook, ['GET', '/orders']]))
      expect(r).toMatchObject({ status: 'fail', evidence: { errored: [{ pathTemplate: '/orders' }] } })
    })
    it.each<[string, Array<[string, string]>, Array<[string, string]>]>([
      ['a GET declared beside it', [['ALL', '/api/hook'], ['GET', '/api/hook']], []],
      ['a GET at the path on base', [['ALL', '/api/hook']], [['GET', '/api/hook']]],
      ['a renamed parameter', [['ALL', '/api/:id']], [['ALL', '/api/:orderId']]],
    ])('still fails with %s', async (_name, head, base) => {
      await startable()
      const docker = fakeDocker({ statusFor: (_p, side) => (side === 'head' ? 500 : 200) })
      expect((await sandboxRoutesProvider({ exec: docker.exec }).run(ctx(head, base))).status).toBe('fail')
    })
  })

  describe('a redirect that only adds the trailing slash', () => {
    const slash = (p: string) => (p === '/orders' ? '/orders/' : undefined)
    const both: Array<[string, string]> = [['ALL', '/orders']]
    it('is followed once, on head, base and head again, so a view that throws fails', async () => {
      await startable()
      const docker = fakeDocker({ locationFor: slash, statusFor: (p, side) => (p === '/orders' ? 301 : p === '/orders/' && side === 'head' ? 500 : 200) })
      const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx(both, both))
      expect(r.status).toBe('fail')
      expect((r.evidence as SandboxRoutesEvidence).errored).toMatchObject([{ method: 'GET', pathTemplate: '/orders', status: 500, baseStatus: 200, standIn: false }])
      expect(docker.driven().filter((c) => c !== 'GET /')).toEqual(['GET /orders', 'GET /orders/', 'GET /orders', 'GET /orders/', 'GET /orders', 'GET /orders/'])
    })
    // A view that is 500 on both sides, while the change moves the slash.
    it.each<[string, 'GET' | 'ALL', { base: string; head: string; other: number }]>([
      ['the slash is turned on', 'GET', { base: '/orders', head: '/orders/', other: 301 }],
      ['the slash is turned on, every method', 'ALL', { base: '/orders', head: '/orders/', other: 301 }],
      ['a Django path gains the slash', 'ALL', { base: '/orders', head: '/orders/', other: 404 }],
      ['the slash is turned off', 'GET', { base: '/orders/', head: '/orders', other: 301 }],
    ])('compares the view on both sides when %s', async (_name, method, at) => {
      await startable()
      let side: 'base' | 'head' = 'head'
      const docker = fakeDocker({
        // `/orders` always leads to where the view is, except on a base that has it there.
        statusFor: (p, s) => ((side = s), p === at[s] ? 500 : p === '/' ? 200 : s === 'base' ? at.other : 301),
        locationFor: (p) => (p === '/' || p === at[side] || (side === 'base' && at.other === 404) ? undefined : at[side]),
      })
      const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([[method, '/orders']], [[method, '/orders']]))
      expect(r).toMatchObject({ status: 'pass', evidence: { errored: [], alreadyErroring: 1 } })
    })
    it.each(['/login', '/orders/?next=1', 'http://elsewhere.example/orders/', '//elsewhere.example/orders/'])('no other redirect is followed: %s', async (to) => {
      await startable()
      const docker = fakeDocker({ locationFor: () => to, statusFor: (p) => (p === '/orders' ? 302 : 200) })
      const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['GET', '/orders']]))
      expect(r.status).toBe('pass')
      expect(docker.driven().filter((c) => c !== 'GET /')).toEqual(['GET /orders'])
    })
  })

  it('does not apply with no routes: it passes, says so, and boots nothing', async () => {
    await startable()
    const docker = fakeDocker()
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([]))
    expect(r.status).toBe('pass')
    expect(r.detail).toBe('NEAT found no app to run')
    expect(r.coverage).toEqual({ note: 'NEAT found no app to run', empty: 'nothing-to-check' })
    expect(docker.calls).toEqual([])
  })

  it("never boots a monorepo root's Dockerfile: it says to set app.start (neat#2217)", async () => {
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'root', workspaces: ['packages/*'] }))
    await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:20\nCMD ["neatd", "start"]\n')
    const docker = fakeDocker()
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['GET', '/']]))
    expect(r.status).toBe('unknown')
    expect((r.evidence as SandboxRoutesEvidence).outcome).toBe('no-start-command')
    expect(r.detail).toMatch(/no start command for this monorepo root: set app.start in .neat\/qa.json/)
    expect(docker.calls.some((c) => c[1] === 'build')).toBe(false)
  })

  it('is unknown when there is no way to start the app', async () => {
    await fs.writeFile(path.join(dir, 'package.json'), '{}')
    const r = await sandboxRoutesProvider({ exec: fakeDocker().exec }).run(ctx([['GET', '/']]))
    expect(r.status).toBe('unknown')
    expect((r.evidence as SandboxRoutesEvidence).outcome).toBe('no-start-command')
  })

  it('is unknown when the app exits before it answers, and still cleans up', async () => {
    await startable()
    const docker = fakeDocker({ running: false })
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['GET', '/']]))
    expect(r.status).toBe('unknown')
    // The repo's app exited: the repo's side (neat#2214).
    expect((r.evidence as SandboxRoutesEvidence).outcome).toBe('app-exited')
    expect(r.reason).toBe('service-exited')
    expect(docker.calls.some((c) => c[1] === 'network' && c[2] === 'rm')).toBe(true)
    expect(docker.calls.some((c) => c[1] === 'rmi')).toBe(true)
  })

  it("says what started the app and its exit code when it exits early: a repo Dockerfile's own command", async () => {
    await fs.writeFile(path.join(dir, 'package.json'), '{}')
    await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:20\nEXPOSE 8080\nCMD ["node", "server.js"]\n')
    const r = await sandboxRoutesProvider({ exec: fakeDocker({ running: false, exitCode: 1 }).exec }).run(ctx([['GET', '/']]))
    expect(r.status).toBe('unknown')
    expect(r.detail).toMatch(/the app exited with code 1 before it answered \(the repo's Dockerfile's own command.*no start script or \.neat\/qa\.json start was found\)/)
  })

  it("is the repo's side when Docker can't run the image's command (exit 126 or 127)", async () => {
    await fs.writeFile(path.join(dir, 'package.json'), '{}')
    await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:20\nCMD ["./missing"]\n')
    const base = fakeDocker()
    const exec: Exec = async (cmd, args, o) => (args[0] === 'run' && args.includes('--detach') ? ok({ code: 127 }) : base.exec(cmd, args, o))
    const r = await sandboxRoutesProvider({ exec }).run(ctx([['GET', '/']]))
    expect(r).toMatchObject({ status: 'unknown', reason: 'service-exited' })
    expect(r.detail).toMatch(/the app's command could not be run in its image \(docker exit 127/)
  })

  it("is NEAT's side when the sandbox network can't be made", async () => {
    await startable()
    const r = await sandboxRoutesProvider({ exec: fakeDocker({ fail: ['network'] }).exec }).run(ctx([['GET', '/']]))
    expect(r).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect((r.evidence as SandboxRoutesEvidence).outcome).toBe('sandbox-failed')
  })

  it('is unknown when Docker is missing or the image does not build', async () => {
    await startable()
    const noDocker = await sandboxRoutesProvider({ exec: fakeDocker({ fail: ['version'] }).exec }).run(ctx([['GET', '/']]))
    const noBuild = await sandboxRoutesProvider({ exec: fakeDocker({ fail: ['build'] }).exec }).run(ctx([['GET', '/']]))
    expect((noDocker.evidence as SandboxRoutesEvidence).outcome).toBe('no-docker')
    expect((noBuild.evidence as SandboxRoutesEvidence).outcome).toBe('build-failed')
    expect([noDocker.status, noBuild.status]).toEqual(['unknown', 'unknown'])
  })

  it('puts the app on an internal network and publishes nothing', async () => {
    await startable()
    const docker = fakeDocker()
    await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['GET', '/']]))
    expect(docker.calls.some((c) => c[1] === 'network' && c[2] === 'create' && c.includes('--internal'))).toBe(true)
    for (const call of docker.calls) {
      for (const flag of ['-p', '--publish', '-P', '--publish-all', '-v', '--volume', '--mount', '--env-file', '--privileged']) {
        expect(call).not.toContain(flag)
      }
    }
  })
})

describe('the app container flags', () => {
  it('passes only the declared environment', () => {
    const args = appArgs({ image: 'i', name: 'n', network: 'net', command: null, env: { PORT: '3000' }, limits: DEFAULT_LIMITS })
    expect(args.filter((a) => a === '--env')).toHaveLength(1)
    expect(args).toContain('PORT=3000')
    expect(args.slice(args.indexOf('--network'), args.indexOf('--network') + 2)).toEqual(['--network', 'net'])
  })
})

describe('turning extracted routes into calls', () => {
  it('fills path parameters in each template style', () => {
    expect(fillPathTemplate('/users/:id')).toBe('/users/1')
    expect(fillPathTemplate('/users/{userId}/posts/{postId}')).toBe('/users/1/posts/1')
    expect(fillPathTemplate('/blog/[slug]')).toBe('/blog/1')
    expect(fillPathTemplate('/docs/[...path]')).toBe('/docs/x')
    expect(fillPathTemplate('/items/<int:item_id>')).toBe('/items/1')
    expect(fillPathTemplate('/files/*')).toBe('/files/x')
    expect(fillPathTemplate('health')).toBe('/health')
  })

  it('calls each distinct method and path once', () => {
    const calls = routeCalls(graphOf([['GET', '/users/:id'], ['GET', '/users/{id}'], ['get', '/']]))
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /', 'GET /users/1'])
  })

  it('plans no call for a graph with no route it would call', () => {
    expect(routeCalls(graphOf([]))).toHaveLength(0)
    expect(routeCalls(graphOf([['POST', '/a']]))).toHaveLength(0)
    expect(routeCalls(graphOf([['GET', '/a']]))).toHaveLength(1)
  })
})

describe('locked routes (neat#2173)', () => {
  it('lists the routes that answered 401 or 403 with no credentials, sorted, without changing the verdict', async () => {
    await startable()
    const docker = fakeDocker({
      statusFor: (p) => (p === '/admin' ? 403 : p === '/account' || p.startsWith('/orders/') ? 401 : p === '/gone' ? 404 : 200),
    })
    const r = await sandboxRoutesProvider({ exec: docker.exec, methods: ['GET', 'HEAD'] }).run(
      ctx([['GET', '/'], ['GET', '/admin'], ['HEAD', '/account'], ['GET', '/account'], ['GET', '/orders/:id'], ['GET', '/gone']]),
    )
    expect(r.status).toBe('pass')
    expect(r.evidence).toMatchObject({
      locked: [
        { method: 'GET', pathTemplate: '/account', status: 401, standIn: false },
        { method: 'HEAD', pathTemplate: '/account', status: 401, standIn: false },
        { method: 'GET', pathTemplate: '/admin', status: 403, standIn: false },
        { method: 'GET', pathTemplate: '/orders/:id', status: 401, standIn: true },
      ],
      lockedCount: 4,
    })
  })

  it('keeps the list beside a failing route, and counts past the cap', async () => {
    await startable()
    const many = Array.from({ length: 60 }, (_, i): [string, string] => ['GET', `/locked/${String(i).padStart(2, '0')}`])
    const docker = fakeDocker({
      statusFor: (p, side) => (p === '/boom' ? (side === 'head' ? 500 : 200) : p.startsWith('/locked/') ? 401 : 200),
    })
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([...many, ['GET', '/boom']]))
    expect(r.status).toBe('fail')
    const evidence = r.evidence as SandboxRoutesEvidence
    expect(evidence.lockedCount).toBe(60)
    expect(evidence.locked).toHaveLength(50)
    expect(evidence.locked?.[0]).toEqual({ method: 'GET', pathTemplate: '/locked/00', status: 401, standIn: false })
  })

  it('records none when nothing answered locked, and has no list when head could not be called', async () => {
    await startable()
    const open = await sandboxRoutesProvider({ exec: fakeDocker().exec }).run(ctx([['GET', '/']]))
    expect(open.evidence).toMatchObject({ locked: [], lockedCount: 0 })
    const down = await sandboxRoutesProvider({ exec: fakeDocker({ fail: ['build'] }).exec }).run(ctx([['GET', '/']]))
    expect(down.status).toBe('unknown')
    expect(down.evidence).not.toHaveProperty('locked')
    expect(down.evidence).not.toHaveProperty('lockedCount')
  })
})

describe('the QA file', () => {
  it('is empty when missing, and rejected when malformed', async () => {
    expect(await readQaConfig(dir)).toEqual({ ok: true, config: {} })
    await fs.mkdir(path.join(dir, '.neat'))
    await fs.writeFile(path.join(dir, '.neat/qa.json'), '{ not json')
    expect(await readQaConfig(dir)).toMatchObject({ ok: false })
    await fs.writeFile(path.join(dir, '.neat/qa.json'), JSON.stringify({ app: { port: 'eighty' } }))
    expect(await readQaConfig(dir)).toMatchObject({ ok: false })
    await fs.writeFile(path.join(dir, '.neat/qa.json'), JSON.stringify({ app: { start: 'node s.js', port: 4000 } }))
    expect(await readQaConfig(dir)).toMatchObject({ ok: true, config: { app: { port: 4000 } } })
  })

  it('records the GET templates that answered 2xx HTML on head, for a UI run (recon-ui.md section 3)', async () => {
    await startable()
    const docker = fakeDocker({
      statusFor: (p) => (p === '/gone' ? 404 : 200),
      typeFor: (p) => (p.startsWith('/api') ? 'application/json' : p === '/plain' ? null : 'text/html'),
    })
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run(
      ctx([['GET', '/shop'], ['GET', '/'], ['GET', '/api/items'], ['GET', '/gone'], ['GET', '/plain'], ['HEAD', '/head-only']]),
    )
    expect(r.status).toBe('pass')
    expect(r.evidence).toMatchObject({ pageTemplates: ['/', '/shop'], pageTemplateCount: 2 })
  })

  it('records no page templates from a driver that answers statuses only', async () => {
    await startable()
    const docker = fakeDocker()
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['GET', '/']]))
    expect(r.evidence).toMatchObject({ pageTemplates: [], pageTemplateCount: 0 })
  })
})

describe('declared pages are left to the ui check (neat#2452)', () => {
  const withPages = (routes: Array<[string, string]>, pages: string[]): NeatGraph => {
    const g = graphOf(routes)
    for (const p of pages) {
      const id = `route:svc:GET ${p}`
      g.addNode(id, { id, type: NodeType.RouteNode, name: p, service: 'svc', method: 'GET', pathTemplate: p, page: true } as never)
    }
    return g
  }
  let dir = ''
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-routes-pages-'))
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { start: 'node server.js' } }))
    await fs.writeFile(path.join(dir, 'side'), 'head')
  })
  afterEach(async () => fs.rm(dir, { recursive: true, force: true }))

  it('never calls a page, so a broken one cannot fail the check', async () => {
    const g = withPages([['GET', '/api/ping']], ['/about', '/pricing'])
    const docker = fakeDocker({ statusFor: (p) => (p === '/api/ping' ? 200 : 500) })
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run({ baseDir: dir, headDir: dir, baseGraph: g, headGraph: g, changedPaths: [] } as GateContext)
    // `GET /` is the readiness call every boot makes.
    expect(docker.driven()).toEqual(['GET /', 'GET /api/ping'])
    expect(r).toMatchObject({ status: 'pass', detail: 'called 1 route in the sandbox, none errored; 2 pages left to the ui check' })
  })

  it('starts an app that declares only pages and leaves the pages to ui (ADR-348)', async () => {
    const g = withPages([], ['/'])
    const docker = fakeDocker()
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run({ baseDir: dir, headDir: dir, baseGraph: g, headGraph: g, changedPaths: [] } as GateContext)
    expect(r).toMatchObject({ status: 'pass', evidence: { outcome: 'stays-up' }, detail: 'the app started and answered. NEAT called no route of it; 1 page left to the ui check' })
    expect(routeCalls(g)).toEqual([])
  })
})
