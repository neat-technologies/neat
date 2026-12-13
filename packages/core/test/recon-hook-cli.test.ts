import { describe, expect, it } from 'vitest'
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

  it('could not run: no daemon, or a daemon that refuses; a hosted project is handed back', async () => {
    const none = await reconHookDecision('push', 'git push', { daemonFor: () => { throw new Error("shop's daemon isn't running") } })
    expect(none).toEqual({ decision: 'could-not-run', why: "shop's daemon isn't running" })
    // A hosted project goes back to the plain gate (the hook's job), never a permanent deny.
    const hosted = await reconHookDecision('push', 'git push', { daemonFor: () => ({ endpoint: 'https://x', binding: 'hosted' }) })
    expect(hosted).toEqual({ decision: 'hosted' })
    const { opts } = deps({ '/recon/subject': { status: 409, body: { error: 'no scan path' } } })
    expect((await reconHookDecision('push', 'git push', opts)).decision).toBe('could-not-run')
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
