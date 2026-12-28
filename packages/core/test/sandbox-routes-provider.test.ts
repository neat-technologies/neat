import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType } from '@neat.is/types'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { appArgs, DEFAULT_LIMITS, type Exec, type ExecResult } from '../src/sandbox/docker.js'
import { readQaConfig } from '../src/sandbox/qa-config.js'
import {
  fillPathTemplate,
  routeCalls,
  routesApplicable,
  sandboxRoutesProvider,
  type SandboxRoutesEvidence,
} from '../src/sandbox/routes-provider.js'

// The sandboxed route calls (#1777), with Docker stood in for by a scripted `Exec`. The app
// "answers" through `statusFor`; everything else about the fake succeeds unless overridden.

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 5, ...over })

// `statusFor` is told which checkout is running: the fake remembers the last one built.
function fakeDocker(
  opts: {
    statusFor?: (path: string, side: 'base' | 'head', start: number) => number | null
    // Whether the app has stopped by itself once its routes were called.
    stops?: (side: 'base' | 'head') => boolean
    // Whether starting the app fails, by its place in the side's starts.
    refuse?: (side: 'base' | 'head', start: number) => boolean
    // When set, the driver answers in its current form, with the media type.
    typeFor?: (path: string) => string | null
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
  const starts = { base: 0, head: 0 }
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args])
    if (args[0] === 'build') {
      // The build reads a copy of the checkout; the marker file says which one.
      side = readFileSync(path.join(args[args.length - 1]!, 'side'), 'utf8') === 'base' ? 'base' : 'head'
      sides.set(args[args.indexOf('--tag') + 1]!, side)
      if (side === 'base' && opts.failBaseBuild) return ok({ code: 1 })
    }
    if (opts.fail?.includes(args[0]!)) return ok({ code: 1 })
    if (args[0] === 'inspect' && args[2] === '{{.State.Running}}') return ok({ stdout: `${!(opts.stops?.(side) ?? false)}\n` })
    if (args[0] === 'inspect') return ok({ stdout: `${opts.running ?? true}${opts.exitCode !== undefined ? ` ${opts.exitCode}` : ''}\n` })
    // Head's image outlives base's, so an app is told by its own marker, not the last build.
    if (args[0] === 'run' && args.includes('--detach')) {
      const image = args.find((a) => sides.has(a))
      if (image) side = sides.get(image)!
      starts[side]++
      if (opts.refuse?.(side, starts[side])) return ok({ code: 1 })
    }
    // The driver is the `run` that is not detached: its last argument is the request list.
    if (args[0] === 'run' && !args.includes('--detach')) {
      const requests = JSON.parse(args[args.length - 1]!) as Array<{ path: string }>
      const status = (p: string) => (opts.statusFor ?? (() => 200))(p, side, starts[side])
      const answer = (p: string) => (opts.typeFor ? { status: status(p), type: opts.typeFor(p) } : status(p))
      return ok({ stdout: JSON.stringify(requests.map((r) => answer(r.path))) + '\n' })
    }
    return ok()
  }
  const driven = (): string[] =>
    calls
      .filter((c) => c[1] === 'run' && !c.includes('--detach'))
      .flatMap((c) => (JSON.parse(c[c.length - 1]!) as Array<{ method: string; path: string }>).map((r) => `${r.method} ${r.path}`))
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
const ctx = (routes: Array<[string, string]>): GateContext => ({
  baseDir,
  headDir: dir,
  baseGraph: makeGraph(),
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
  })

  it('boots base only when head has an erroring route, and asks it every call in the same order', async () => {
    await startable()
    const clean = fakeDocker()
    await sandboxRoutesProvider({ exec: clean.exec }).run(ctx([['GET', '/'], ['GET', '/a']]))
    expect(clean.calls.filter((c) => c[1] === 'build')).toHaveLength(1)
    const broken = fakeDocker({ statusFor: (p, side) => (side === 'head' && p === '/a' ? 500 : 200) })
    await sandboxRoutesProvider({ exec: broken.exec }).run(ctx([['GET', '/'], ['GET', '/a']]))
    expect(broken.calls.filter((c) => c[1] === 'build')).toHaveLength(2)
    // Each start is asked for `/` first, until it answers. Head's second start uses the image it has.
    expect(broken.driven()).toEqual(['GET /', 'GET /', 'GET /a', 'GET /', 'GET /', 'GET /a', 'GET /', 'GET /', 'GET /a'])
    expect(broken.calls.filter((c) => c[1] === 'run' && c.includes('--detach'))).toHaveLength(3)
  })

  describe('before it fails, head is called a second time (neat#2510)', () => {
    const routes: Array<[string, string]> = [['GET', '/a'], ['GET', '/b'], ['GET', '/c']]
    const run = async (opts: Parameters<typeof fakeDocker>[0]) => {
      await startable()
      const docker = fakeDocker(opts)
      const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx(routes))
      return { r, ev: r.evidence as SandboxRoutesEvidence, starts: docker.calls.filter((c) => c[1] === 'run' && c.includes('--detach')).length }
    }

    it('names only the routes that error both times', async () => {
      const { r, ev } = await run({ statusFor: (p, side, start) => (side === 'head' && (p === '/a' || (p === '/b' && start === 1)) ? 500 : 200) })
      expect(r.status).toBe('fail')
      expect(ev).toMatchObject({ errored: [{ pathTemplate: '/a' }], rerun: { first: 2, again: 1 } })
      expect(ev.errored).toHaveLength(1)
      expect(r.detail).toBe('1 of 3 routes error on head and did not on base (5xx or no answer), and error again on a second run; 1 more errored the first time only')
    })
    it.each([500, null])('is quarantined when none errors again (%s the first time)', async (status) => {
      const { r, ev } = await run({ statusFor: (p, side, start) => (side === 'head' && start === 1 && p === '/b' ? status : 200) })
      expect(r).toMatchObject({ status: 'unknown', reason: 'quarantined' })
      expect(ev).toMatchObject({ outcome: 'quarantined', errored: [], rerun: { first: 1, again: 0 } })
    })
    it('is quarantined when another route errors the second time', async () => {
      const { r } = await run({ statusFor: (p, side, start) => (side === 'head' && p === (start === 1 ? '/a' : '/b') ? 500 : 200) })
      expect(r).toMatchObject({ status: 'unknown', reason: 'quarantined' })
    })
    it('a break that stops the app is a fail, when base stays up', async () => {
      const { r, ev } = await run({ statusFor: (p, side) => (side === 'head' && p !== '/a' && p !== '/' ? null : 200), stops: (side) => side === 'head' })
      expect(r.status).toBe('fail')
      expect(ev.errored.map((e) => e.pathTemplate)).toEqual(['/b', '/c'])
    })
    it("an app that stops by itself on both sides isn't held against the change, and isn't started again", async () => {
      const { r, ev, starts } = await run({ statusFor: (p, side) => (p === '/c' || (side === 'head' && p === '/b') ? null : 200), stops: () => true })
      expect(r).toMatchObject({ status: 'unknown', reason: 'service-exited' })
      expect(ev).toMatchObject({ outcome: 'stopped-on-both', errored: [], alreadyErroring: 1, notReached: 1 })
      expect(starts).toBe(2)
    })
    it('a 5xx from an app that stops on both sides is still a fail', async () => {
      const { r, ev } = await run({ statusFor: (p, side) => (side === 'head' && p === '/a' ? 500 : side === 'head' && p === '/c' ? null : 200), stops: () => true })
      expect(r.status).toBe('fail')
      expect(ev).toMatchObject({ errored: [{ pathTemplate: '/a', status: 500 }], notReached: 1 })
    })
    it("is unknown when head's app can't be started again", async () => {
      const { r } = await run({ statusFor: (p, side) => (side === 'head' && p === '/a' ? 500 : 200), refuse: (side, start) => side === 'head' && start === 2 })
      expect(r).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
      expect(r.detail).toContain('could not be started a second time')
    })
    it('routes that error on both sides start nothing again', async () => {
      const { r, starts } = await run({ statusFor: (p) => (p === '/a' ? 500 : 200) })
      expect(r.status).toBe('pass')
      expect(starts).toBe(2)
    })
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

  it('with only destructive routes it boots nothing and says why', async () => {
    await startable()
    const docker = fakeDocker()
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([['GET', '/logout'], ['HEAD', '/cache/purge']]))
    expect(r.status).toBe('pass')
    expect(r.detail).toBe('2 skipped as destructive GETs, none left to call')
    expect((r.evidence as SandboxRoutesEvidence).skippedCount).toBe(2)
    expect(docker.calls).toEqual([])
  })

  it('does not apply with no routes: it passes, says so, and boots nothing', async () => {
    await startable()
    const docker = fakeDocker()
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run(ctx([]))
    expect(r.status).toBe('pass')
    expect(r.detail).toBe('none extracted, not applicable')
    expect(r.coverage).toEqual({ note: 'none extracted, not applicable', empty: 'nothing-to-check' })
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

  it('does not apply to a graph with no route it would call', () => {
    expect(routesApplicable(graphOf([]))).toBe(false)
    expect(routesApplicable(graphOf([['POST', '/a']]))).toBe(false)
    expect(routesApplicable(graphOf([['GET', '/a']]))).toBe(true)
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

  it('boots nothing for an app that declares only pages, as before they were read', async () => {
    const g = withPages([], ['/'])
    const docker = fakeDocker()
    const r = await sandboxRoutesProvider({ exec: docker.exec }).run({ baseDir: dir, headDir: dir, baseGraph: g, headGraph: g, changedPaths: [] } as GateContext)
    expect(docker.calls).toEqual([])
    expect(r).toMatchObject({ status: 'pass', evidence: { outcome: 'no-routes' }, detail: 'none extracted, not applicable; 1 page left to the ui check' })
    expect(routesApplicable(g)).toBe(false)
  })
})
