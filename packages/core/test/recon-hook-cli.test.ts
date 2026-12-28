import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { ensureProjectIdentity } from '../src/project-identity.js'
import { pushTarget, reconHookDecision, runReconHookCommand, shipScope } from '../src/recon-hook-cli.js'

// The ship-gate hook's Recon helper (cli-surface.md, the ship gate; neat#1991): this subject's
// verdict, the scope a ship asks for, and a run only when the subject has none.

const SHA = 'a'.repeat(40)
const DIGEST = 'd'.repeat(64)
const subject = { owner: 'acme', name: 'shop', commit: SHA, clean: false, pushed: false, subjectDigest: DIGEST }
const view = (over: Record<string, unknown> = {}) => ({ where: 'local', runId: '0123456789abcdef', status: 'running', verdict: 'in-flight', blocks: true, subject: { scope: 'full', commit: SHA, subjectDigest: DIGEST }, conditions: [], directives: [], ...over })

function daemon(routes: Record<string, { status: number; body: unknown }>) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init })
    const key = Object.keys(routes).find((k) => url.includes(k) && (init.method ?? 'GET') === (k.startsWith('POST ') ? 'POST' : 'GET')) ?? Object.keys(routes).find((k) => k.startsWith('POST ') && init.method === 'POST' && url.includes(k.slice(5)))
    const r = key ? routes[key]! : { status: 404, body: { error: 'nope' } }
    return new Response(JSON.stringify(r.body), { status: r.status })
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

const git = (branch: string, def = 'origin/main') => async (_cwd: string, args: string[]) => {
  if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return branch
  if (args[0] === 'symbolic-ref') return def
  throw new Error('no')
}
const deps = (routes: Record<string, { status: number; body: unknown }>, branch = 'feature') => {
  const d = daemon(routes)
  return { d, opts: { cwd: '/repo', env: {}, fetchImpl: d.fetchImpl, git: git(branch), daemonFor: () => ({ endpoint: 'http://127.0.0.1:8080/', authToken: 't' }) } }
}

describe('pushTarget and shipScope', () => {
  it('reads the target branch from a push, or null for the current branch', () => {
    expect(pushTarget('git push')).toBeNull()
    expect(pushTarget('git push origin')).toBeNull()
    expect(pushTarget('git push -u origin feature')).toBe('feature')
    expect(pushTarget('cd app && git push --force-with-lease origin HEAD:refs/heads/main; echo ok')).toBe('main')
    expect(pushTarget('git push origin +topic')).toBe('topic')
  })

  it('asks for full on a merge or a push to the default branch, else blast-radius', async () => {
    expect(await shipScope('merge', 'gh pr merge 3', '/r', git('feature'))).toBe('full')
    expect(await shipScope('push', 'git push', '/r', git('main'))).toBe('full')
    expect(await shipScope('push', 'git push origin main', '/r', git('feature'))).toBe('full')
    expect(await shipScope('push', 'git push', '/r', git('feature'))).toBe('blast-radius')
    expect(await shipScope('push', 'git push', '/r', git('trunk', 'origin/trunk'))).toBe('full')
  })
})

describe('reconHookDecision', () => {
  it("asks for exactly this subject's verdict at the ship's scope, and passes a pass", async () => {
    const { d, opts } = deps({ '/recon/subject': { status: 200, body: subject }, '/recon/verdict': { status: 200, body: { verdict: 'passed', blocks: false, runId: 'r1', scope: 'full' } } })
    expect(await reconHookDecision('push', 'git push', opts)).toEqual({ decision: 'passed', scope: 'blast-radius', runId: 'r1' })
    const q = new URL(d.calls[1]!.url).searchParams
    expect(Object.fromEntries(q)).toEqual({ owner: 'acme', name: 'shop', commit: SHA, digest: DIGEST, scope: 'blast-radius' })
    expect((d.calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer t')
    expect(d.calls.some((c) => c.init.method === 'POST')).toBe(false)
  })

  it('leaves owner and name out for a checkout without a GitHub origin', async () => {
    const { d, opts } = deps({ '/recon/subject': { status: 200, body: { ...subject, owner: null, name: null } }, '/recon/verdict': { status: 200, body: { verdict: 'in-flight', blocks: true } } })
    expect((await reconHookDecision('merge', 'gh pr merge', opts)).decision).toBe('in-flight')
    expect(new URL(d.calls[1]!.url).searchParams.has('owner')).toBe(false)
  })

  it("starts nothing for a change that already failed, and carries that run's view", async () => {
    const failed = view({ runId: 'r3', status: 'completed', verdict: 'failed', conditions: [{ name: 'routes', status: 'fail', source: 'oracle' }] })
    const { d, opts } = deps({
      '/recon/subject': { status: 200, body: subject },
      '/recon/verdict': { status: 200, body: { verdict: 'failed', blocks: true, runId: 'r3' } },
      '/recon/runs/current': { status: 200, body: failed },
    })
    const r = await reconHookDecision('push', 'git push', opts)
    expect(r).toMatchObject({ decision: 'not-passed', verdict: 'failed', runId: 'r3', view: { runId: 'r3' } })
    expect(d.calls.some((c) => c.init.method === 'POST')).toBe(false)
  })

  it('starts a run when the subject has no verdict, or only a cancelled one', async () => {
    for (const verdict of ['none', 'cancelled']) {
      const { d, opts } = deps({
        '/recon/subject': { status: 200, body: subject },
        '/recon/verdict': { status: 200, body: { verdict, blocks: true } },
        'POST /recon/runs': { status: 202, body: view() },
      })
      expect(await reconHookDecision('merge', 'gh pr merge', opts)).toMatchObject({ decision: 'started', scope: 'full' })
      const post = d.calls.find((c) => c.init.method === 'POST')!
      expect(JSON.parse(post.init.body as string)).toEqual({ scope: 'full' })
    }
  })

  it("reads a 409 as in-flight when the run is this subject's, and busy when it's another's", async () => {
    const mine = deps({ '/recon/subject': { status: 200, body: subject }, '/recon/verdict': { status: 200, body: { verdict: 'none', blocks: true } }, 'POST /recon/runs': { status: 409, body: { run: view() } } })
    expect((await reconHookDecision('push', 'git push', mine.opts)).decision).toBe('in-flight')
    const other = deps({ '/recon/subject': { status: 200, body: subject }, '/recon/verdict': { status: 200, body: { verdict: 'none', blocks: true } }, 'POST /recon/runs': { status: 409, body: { run: view({ subject: { scope: 'full', commit: 'b'.repeat(40), subjectDigest: DIGEST } }) } } })
    expect((await reconHookDecision('push', 'git push', other.opts)).decision).toBe('busy')
  })

  it('could not run: no daemon, or a daemon that refuses', async () => {
    const none = await reconHookDecision('push', 'git push', { daemonFor: () => { throw new Error("shop's daemon isn't running") } })
    expect(none).toEqual({ decision: 'could-not-run', why: "shop's daemon isn't running" })
    const { opts } = deps({ '/recon/subject': { status: 409, body: { error: 'no scan path' } } })
    expect((await reconHookDecision('push', 'git push', opts)).decision).toBe('could-not-run')
  })
})

// A hosted-bound project (cli-surface.md, the ship gate's hosted project; Jed on #2294): this
// subject's verdict from hosted, read and never started. Only a run on exactly this subject that
// didn't pass is `not-passed`; every other answer is one the hook lets through.
describe('reconHookDecision on a hosted-bound project', () => {
  const CP = 'https://cp.test'
  const ENV = { NEAT_API_KEY: 'neat_pat_x', NEAT_CP_URL: CP, NEAT_CP_PROJECT_ID: 'p1' }
  const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  const clean = { owner: 'acme', name: 'shop', commit: SHA, clean: true, pushed: true, subjectDigest: EMPTY }
  const hostedRun = (over: Record<string, unknown> = {}) => ({
    id: 'rcn_1',
    repo: { owner: 'acme', name: 'shop' },
    commit: SHA,
    subjectDigest: EMPTY,
    scope: 'full',
    status: 'completed',
    verdict: 'passed',
    conditions: [{ name: 'tests', status: 'pass', source: 'oracle' }],
    directives: [],
    ...over,
  })

  // A fake control plane: the verdict route and one run. `fail` throws for an unreachable host.
  function cp(opts: { verdict?: { status: number; body: unknown }; run?: { status: number; body: unknown }; unreachable?: boolean } = {}) {
    const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = []
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method ?? 'GET', headers: (init.headers ?? {}) as Record<string, string> })
      if (opts.unreachable) throw new Error('getaddrinfo ENOTFOUND cp.test')
      if (url.startsWith(`${CP}/me/projects/p1/recon/verdict?`)) {
        const r = opts.verdict ?? { status: 200, body: { verdict: 'passed', blocks: false, runId: 'rcn_1' } }
        return new Response(JSON.stringify(r.body), { status: r.status })
      }
      if (url === `${CP}/me/projects/p1/recon/runs/rcn_1`) {
        const r = opts.run ?? { status: 200, body: hostedRun() }
        return new Response(JSON.stringify(r.body), { status: r.status })
      }
      return new Response(JSON.stringify({ message: `Route GET:${url} not found` }), { status: 404 })
    }) as unknown as typeof fetch
    return { calls, fetchImpl }
  }

  const hostedDeps = (c: ReturnType<typeof cp>, over: Record<string, unknown> = {}) => ({
    cwd: '/repo',
    env: ENV as NodeJS.ProcessEnv,
    fetchImpl: c.fetchImpl,
    git: git('feature'),
    daemonFor: () => ({ endpoint: 'https://hosted-daemon.test', authToken: 'daemon-token', binding: 'hosted' }),
    readSubject: async () => clean,
    ...over,
  })

  it("asks hosted for exactly this subject's verdict and run, never the daemon, and starts nothing", async () => {
    const c = cp()
    expect(await reconHookDecision('push', 'git push', hostedDeps(c))).toEqual({ decision: 'passed', where: 'hosted', scope: 'blast-radius', runId: 'rcn_1' })
    expect(Object.fromEntries(new URL(c.calls[0]!.url).searchParams)).toEqual({ owner: 'acme', name: 'shop', commit: SHA, scope: 'blast-radius' })
    expect(c.calls[1]!.url).toBe(`${CP}/me/projects/p1/recon/runs/rcn_1`)
    expect(c.calls.every((x) => x.headers.authorization === 'Bearer neat_pat_x')).toBe(true)
    expect(c.calls.every((x) => x.method === 'GET')).toBe(true)
    expect(c.calls.some((x) => x.url.startsWith('https://hosted-daemon.test'))).toBe(false)
  })

  it('a run in flight on this subject is in-flight', async () => {
    const c = cp({ verdict: { status: 200, body: { verdict: 'in-flight', blocks: true, runId: 'rcn_1' } }, run: { status: 200, body: hostedRun({ status: 'running', verdict: undefined }) } })
    expect(await reconHookDecision('push', 'git push', hostedDeps(c))).toEqual({ decision: 'in-flight', where: 'hosted', scope: 'blast-radius', runId: 'rcn_1' })
    expect(c.calls.some((x) => x.method === 'POST')).toBe(false)
  })

  it("a failed or unknown run on this subject is not-passed, with that run's conditions and directives", async () => {
    const failed = hostedRun({
      verdict: 'failed',
      conditions: [{ name: 'routes', status: 'fail', source: 'oracle' }, { name: 'tests', status: 'pass', source: 'oracle' }],
      directives: [{ code: 'dns', nodes: ['service:api'], locus: null }],
    })
    const c = cp({ verdict: { status: 200, body: { verdict: 'failed', blocks: true, runId: 'rcn_1' } }, run: { status: 200, body: failed } })
    const r = await reconHookDecision('merge', 'gh pr merge 4', hostedDeps(c))
    expect(r).toMatchObject({ decision: 'not-passed', where: 'hosted', scope: 'full', verdict: 'failed', runId: 'rcn_1' })
    const v = (r as { view: { conditions: unknown[]; directives: unknown[] } }).view
    expect(v.conditions).toContainEqual({ name: 'routes', status: 'fail', source: 'oracle' })
    expect(v.directives).toEqual([{ code: 'dns', nodes: ['service:api'], locus: null }])
    expect(c.calls.some((x) => x.method === 'POST')).toBe(false)

    const unknown = cp({ verdict: { status: 200, body: { verdict: 'unknown', blocks: true, runId: 'rcn_1' } }, run: { status: 200, body: hostedRun({ verdict: 'unknown', reason: 'budget' }) } })
    expect(await reconHookDecision('push', 'git push', hostedDeps(unknown))).toMatchObject({ decision: 'not-passed', where: 'hosted', verdict: 'unknown', view: { reason: 'budget' } })
  })

  it('no verdict, or only a cancelled run, is none, and nothing is started', async () => {
    const none = cp({ verdict: { status: 200, body: { verdict: 'none', blocks: true } } })
    expect(await reconHookDecision('push', 'git push', hostedDeps(none))).toEqual({ decision: 'none', where: 'hosted', scope: 'blast-radius' })
    expect(none.calls).toHaveLength(1)
    const cancelled = cp({ verdict: { status: 200, body: { verdict: 'cancelled', blocks: true, runId: 'rcn_1' } }, run: { status: 200, body: hostedRun({ status: 'cancelled', verdict: undefined }) } })
    expect(await reconHookDecision('push', 'git push', hostedDeps(cancelled))).toEqual({ decision: 'none', where: 'hosted', scope: 'blast-radius' })
    for (const c of [none, cancelled]) expect(c.calls.some((x) => x.method === 'POST')).toBe(false)
  })

  it("a failed run on another commit, digest, repository or a narrower scope is never this subject's verdict", async () => {
    const others = [
      hostedRun({ verdict: 'failed', commit: 'b'.repeat(40) }),
      hostedRun({ verdict: 'failed', subjectDigest: 'f'.repeat(64) }),
      hostedRun({ verdict: 'failed', repo: { owner: 'acme', name: 'other' } }),
      hostedRun({ verdict: 'failed', repo: undefined }),
    ]
    for (const body of others) {
      const c = cp({ verdict: { status: 200, body: { verdict: 'failed', blocks: true, runId: 'rcn_1' } }, run: { status: 200, body } })
      expect(await reconHookDecision('push', 'git push', hostedDeps(c))).toEqual({ decision: 'none', where: 'hosted', scope: 'blast-radius' })
    }
    // A push to the default branch asks for `full`; a blast-radius run doesn't answer it.
    const narrow = cp({ verdict: { status: 200, body: { verdict: 'failed', blocks: true, runId: 'rcn_1' } }, run: { status: 200, body: hostedRun({ verdict: 'failed', scope: 'blast-radius' }) } })
    expect(await reconHookDecision('push', 'git push origin main', hostedDeps(narrow))).toEqual({ decision: 'none', where: 'hosted', scope: 'full' })
    // Matching owner and name ignores case, as GitHub does.
    const cased = cp({ verdict: { status: 200, body: { verdict: 'failed', blocks: true, runId: 'rcn_1' } }, run: { status: 200, body: hostedRun({ verdict: 'failed', repo: { owner: 'Acme', name: 'Shop' } }) } })
    expect((await reconHookDecision('push', 'git push', hostedDeps(cased))).decision).toBe('not-passed')
  })

  it('a dirty or unpushed tree is not on hosted, so nothing is asked', async () => {
    const dirty = cp()
    expect(await reconHookDecision('push', 'git push', hostedDeps(dirty, { readSubject: async () => ({ ...clean, clean: false, subjectDigest: DIGEST }) }))).toEqual({
      decision: 'not-on-hosted',
      where: 'hosted',
      scope: 'blast-radius',
      why: 'dirty',
    })
    const unpushed = cp()
    expect(await reconHookDecision('push', 'git push', hostedDeps(unpushed, { readSubject: async () => ({ ...clean, pushed: false }) }))).toEqual({
      decision: 'not-on-hosted',
      where: 'hosted',
      scope: 'blast-radius',
      why: 'unpushed',
    })
    expect([...dirty.calls, ...unpushed.calls]).toHaveLength(0)
  })

  it('an error reading hosted is could-not-run, never a verdict', async () => {
    const why = async (c: ReturnType<typeof cp>, over: Record<string, unknown> = {}) => {
      const r = await reconHookDecision('push', 'git push', hostedDeps(c, over))
      expect(r).toMatchObject({ decision: 'could-not-run', where: 'hosted' })
      return (r as { why: string }).why
    }
    expect(await why(cp({ unreachable: true }))).toMatch(/could not reach https:\/\/cp\.test/)
    expect(await why(cp({ verdict: { status: 503, body: { capabilities: { blockers: ['no runner'] } } } }))).toBe("hosted Recon can't answer right now (no runner)")
    expect(await why(cp({ verdict: { status: 401, body: {} } }))).toMatch(/refused the credentials \(401\): run `neat login`/)
    expect(await why(cp({ run: { status: 500, body: { error: 'boom' } } }))).toBe('the control plane answered 500: boom')
    // No credentials at all: nothing is sent, and the note points to `neat login`.
    const bare = cp()
    expect(await why(bare, { env: {} })).toMatch(/no control-plane credentials are set: run `neat login`/)
    expect(bare.calls).toHaveLength(0)
    expect(await why(cp(), { readSubject: async () => ({ ...clean, owner: null, name: null }) })).toMatch(/GitHub repository/)
    expect(await why(cp(), { readSubject: async () => { throw new Error('git exploded') } })).toBe('git exploded')
  })

  describe('a hosted project this machine has no hosted login for', () => {
    let root: string
    let prevHome: string | undefined
    beforeEach(async () => {
      root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-recon-hook-'))
      prevHome = process.env.NEAT_HOME
      process.env.NEAT_HOME = path.join(root, 'home')
      await ensureProjectIdentity(root, { name: 'shop' })
      await fs.writeFile(path.join(root, '.neat/binding.json'), JSON.stringify({ schemaVersion: 1, binding: 'hosted', org: 'org_9' }))
    })
    afterEach(async () => {
      if (prevHome === undefined) delete process.env.NEAT_HOME
      else process.env.NEAT_HOME = prevHome
      await fs.rm(root, { recursive: true, force: true })
    })

    it('still asks hosted, rather than failing closed for want of a daemon', async () => {
      const c = cp()
      const r = await reconHookDecision('push', 'git push', { cwd: root, env: ENV, fetchImpl: c.fetchImpl, git: git('feature'), readSubject: async () => clean })
      expect(r).toEqual({ decision: 'passed', where: 'hosted', scope: 'blast-radius', runId: 'rcn_1' })
      const bare = await reconHookDecision('push', 'git push', { cwd: root, env: {}, fetchImpl: c.fetchImpl, git: git('feature'), readSubject: async () => clean })
      expect(bare).toMatchObject({ decision: 'could-not-run', where: 'hosted', why: expect.stringMatching(/neat login/) })
    })
  })
})

describe('runReconHookCommand', () => {
  it('prints one JSON line and exits 0, or 2 on misuse', async () => {
    const lines: string[] = []
    const { opts } = deps({ '/recon/subject': { status: 200, body: subject }, '/recon/verdict': { status: 200, body: { verdict: 'passed', blocks: false } } })
    expect(await runReconHookCommand(['push', '--command', 'git push'], { ...opts, out: (s) => lines.push(s) })).toBe(0)
    expect(JSON.parse(lines.join(''))).toMatchObject({ decision: 'passed' })
    expect(await runReconHookCommand(['deploy', '--command', 'x'])).toBe(2)
    expect(await runReconHookCommand(['push'])).toBe(2)
  })
})
