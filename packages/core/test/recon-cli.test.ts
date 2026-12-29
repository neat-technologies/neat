import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { DEFAULT_WAIT_MINUTES, SHIP_WAIT_MINUTES, defaultTrigger, pullRequestHead, runReconCommand, type ReconCommandDeps } from '../src/recon-cli.js'

// `neat recon` (cli-surface.md; neat#1992). A temp git checkout gives readSubject a real clean,
// pushed subject; the control plane is a fake fetch, and the local path a fake gate. Tests only.

const git = promisify(execFile)
const CP = 'https://cp.test'
const ENV = { NEAT_API_KEY: 'neat_pat_x', NEAT_CP_PROJECT_ID: 'p1', NEAT_CP_URL: CP }

let repo = ''
let head = ''
let base = ''
beforeAll(async () => {
  repo = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-recon-cli-'))
  const g = (...args: string[]) => git('git', args, { cwd: repo })
  await g('init', '-q', '-b', 'main')
  await g('config', 'user.email', 't@example.invalid')
  await g('config', 'user.name', 't')
  await g('remote', 'add', 'origin', 'https://github.com/acme/shop.git')
  await fs.writeFile(path.join(repo, 'a.txt'), 'one\n')
  await g('add', '.')
  await g('commit', '-q', '-m', 'one')
  base = (await g('rev-parse', 'HEAD')).stdout.trim()
  await fs.writeFile(path.join(repo, 'a.txt'), 'two\n')
  await g('commit', '-q', '-am', 'two')
  head = (await g('rev-parse', 'HEAD')).stdout.trim()
  // "Pushed": the remote branch holds HEAD.
  await g('update-ref', 'refs/remotes/origin/main', head)
})
afterAll(async () => {
  await fs.rm(repo, { recursive: true, force: true })
})

const hostedRun = (status: string, verdict?: string) => ({
  id: 'run_1', repo: { owner: 'acme', name: 'shop' }, commit: head, scope: 'blast-radius', status,
  ...(verdict ? { verdict, conditions: [{ name: 'routes', status: verdict === 'passed' ? 'pass' : 'fail', source: 'oracle' }] } : {}),
})

function cp(script: Array<{ status: number; body?: unknown; headers?: Record<string, string> } | Error>) {
  const calls: Array<{ url: string; method: string; body?: unknown }> = []
  let i = 0
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? 'GET', ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) })
    const r = script[Math.min(i++, script.length - 1)]!
    if (r instanceof Error) throw r
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status, headers: r.headers ?? {} })
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

function deps(over: Partial<ReconCommandDeps> = {}) {
  const out: string[] = []
  const err: string[] = []
  let t = 0
  const d: ReconCommandDeps = {
    env: ENV,
    cwd: repo,
    out: (s) => void out.push(s),
    err: (s) => void err.push(s),
    sleep: async (ms) => void (t += ms),
    now: () => t,
    pollMs: 1000,
    binding: async () => undefined,
    ...over,
  }
  return { d, out, err }
}

describe('defaultTrigger', () => {
  it('is pull-request in a GitHub pull request workflow, push in other CI, agent outside CI', () => {
    expect(defaultTrigger({ CI: 'true', GITHUB_BASE_REF: 'main' })).toBe('pull-request')
    expect(defaultTrigger({ CI: 'true' })).toBe('push')
    expect(defaultTrigger({})).toBe('agent')
  })
})

describe('neat recon: misuse', () => {
  it('exits 2 on an unknown or repeated flag, a bad value, or --timeout without --wait', async () => {
    for (const argv of [['--nope'], ['--wait', '--wait'], ['--scope', 'all'], ['--timeout', '5'], ['--wait', '--timeout', 'x']]) {
      const { d } = deps()
      expect(await runReconCommand(argv, d)).toBe(2)
    }
  })
})

describe('neat recon: hosted', () => {
  it('starts the run with the start body only, prints its id and exits 4 without --wait', async () => {
    const f = cp([{ status: 201, body: hostedRun('queued') }])
    const { d, out } = deps({ fetchImpl: f.fetchImpl })
    expect(await runReconCommand([], d)).toBe(4)
    expect(f.calls[0]).toEqual({
      url: `${CP}/me/projects/p1/recon/runs`,
      method: 'POST',
      body: { owner: 'acme', name: 'shop', commit: head, scope: 'blast-radius', trigger: { kind: 'agent' } },
    })
    expect(out.join('')).toContain('run_1')
  })

  it('with --wait polls until completed, honours Retry-After, keeps polling through a 503, and exits by verdict', async () => {
    const f = cp([
      { status: 201, body: hostedRun('queued') },
      { status: 429, body: {}, headers: { 'retry-after': '7' } },
      { status: 503, body: {} },
      { status: 200, body: hostedRun('running') },
      { status: 200, body: hostedRun('completed', 'passed') },
    ])
    const { d } = deps({ fetchImpl: f.fetchImpl })
    expect(await runReconCommand(['--wait', '--json'], d)).toBe(0)
    expect(f.calls.slice(1).every((c) => c.url === `${CP}/me/projects/p1/recon/runs/run_1`)).toBe(true)
  })

  it('exits 1 on a failed verdict and on no verdict in time, leaving the run alone', async () => {
    const failed = cp([{ status: 201, body: hostedRun('queued') }, { status: 200, body: hostedRun('completed', 'failed') }])
    expect(await runReconCommand(['--wait'], deps({ fetchImpl: failed.fetchImpl }).d)).toBe(1)
    const slow = cp([{ status: 201, body: hostedRun('queued') }, { status: 200, body: hostedRun('running') }])
    const { d, err } = deps({ fetchImpl: slow.fetchImpl })
    expect(await runReconCommand(['--wait', '--timeout', '1'], d)).toBe(1)
    expect(err.join('')).toContain('no verdict in time')
    expect(slow.calls.some((c) => c.url.endsWith('/cancel'))).toBe(false)
  })

  it('exits 3 when the control plane is down, refuses the key, or is not running; 2 when the repo is not bound', async () => {
    expect(await runReconCommand([], deps({ fetchImpl: cp([new TypeError('fetch failed')]).fetchImpl }).d)).toBe(3)
    expect(await runReconCommand([], deps({ fetchImpl: cp([{ status: 401, body: {} }]).fetchImpl }).d)).toBe(3)
    expect(await runReconCommand([], deps({ fetchImpl: cp([{ status: 409, body: {} }]).fetchImpl }).d)).toBe(3)
    expect(await runReconCommand([], deps({ fetchImpl: cp([{ status: 404, body: { error: 'not bound' } }]).fetchImpl }).d)).toBe(2)
  })

  it('in CI sends pull-request with the merge base, or --base resolved; a push with no base exits 2', async () => {
    const f = cp([{ status: 201, body: hostedRun('queued') }])
    expect(await runReconCommand(['--base', 'HEAD~1'], deps({ fetchImpl: f.fetchImpl, env: { ...ENV, CI: 'true', GITHUB_BASE_REF: 'main' } }).d)).toBe(4)
    expect(f.calls[0]!.body).toMatchObject({ baseCommit: base, trigger: { kind: 'pull-request' } })
    const g = cp([{ status: 201, body: hostedRun('queued') }])
    const { d, err } = deps({ fetchImpl: g.fetchImpl, env: { ...ENV, CI: 'true' } })
    expect(await runReconCommand([], d)).toBe(2)
    expect(err.join('')).toContain('needs a base commit')
    expect(g.calls).toHaveLength(0)
    // A new branch's first push: github.event.before is all zeros.
    expect(await runReconCommand(['--base', '0'.repeat(40)], deps({ env: { ...ENV, CI: 'true' } }).d)).toBe(2)
  })

  it('says the timeout in the JSON, and never lets a 429 wait past --timeout', async () => {
    const f = cp([
      { status: 201, body: hostedRun('queued') },
      { status: 429, body: {}, headers: { 'retry-after': '3600' } },
      { status: 200, body: hostedRun('running') },
    ])
    const slept: number[] = []
    let t = 0
    const { d, out } = deps({ fetchImpl: f.fetchImpl, sleep: async (ms) => { slept.push(ms); t += ms }, now: () => t })
    expect(await runReconCommand(['--wait', '--timeout', '1', '--json'], d)).toBe(1)
    expect(JSON.parse(out.join('').trim())).toMatchObject({ verdict: 'unknown', reason: 'budget', blocks: true })
    expect(t).toBeLessThanOrEqual(60_000)
    expect(Math.max(...slept)).toBeLessThanOrEqual(60_000)
  })

  it("refuses GitHub's merge commit: a pull_request event whose head isn't HEAD exits 2 naming ref:", async () => {
    const event = JSON.stringify({ pull_request: { head: { sha: 'e'.repeat(40) } } })
    const f = cp([{ status: 201, body: hostedRun('queued') }])
    const { d, err } = deps({ fetchImpl: f.fetchImpl, env: { ...ENV, CI: 'true', GITHUB_BASE_REF: 'main', GITHUB_EVENT_PATH: '/event.json' }, readFile: async () => event })
    expect(await runReconCommand([], d)).toBe(2)
    expect(err.join('')).toContain('ref: ${{ github.event.pull_request.head.sha }}')
    expect(f.calls).toHaveLength(0)
    // At the pull request head, it goes ahead.
    const ok = cp([{ status: 201, body: hostedRun('queued') }])
    const at = deps({ fetchImpl: ok.fetchImpl, env: { ...ENV, CI: 'true', GITHUB_BASE_REF: 'main', GITHUB_EVENT_PATH: '/event.json' }, readFile: async () => JSON.stringify({ pull_request: { head: { sha: head } } }) })
    expect(await runReconCommand([], at.d)).toBe(4)
    expect(pullRequestHead('{"push":{}}')).toBeNull()
    expect(pullRequestHead('not json')).toBeNull()
  })

  it('exits 2 naming fetch-depth: 0 in a shallow clone with no merge base', async () => {
    const shallow = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-recon-shallow-'))
    try {
      await git('git', ['clone', '-q', '--depth', '1', `file://${repo}`, shallow])
      const g = (...args: string[]) => git('git', args, { cwd: shallow })
      await g('remote', 'set-url', 'origin', 'https://github.com/acme/shop.git')
      const f = cp([{ status: 201, body: hostedRun('queued') }])
      const { d, err } = deps({ cwd: shallow, fetchImpl: f.fetchImpl, env: { ...ENV, CI: 'true', GITHUB_BASE_REF: 'develop' } })
      expect(await runReconCommand([], d)).toBe(2)
      expect(err.join('')).toContain('fetch-depth: 0')
      expect(f.calls).toHaveLength(0)
    } finally {
      await fs.rm(shallow, { recursive: true, force: true })
    }
  })

  it('refuses a dirty tree with exit 2, before calling the control plane', async () => {
    await fs.writeFile(path.join(repo, 'dirty.txt'), 'x\n')
    try {
      const f = cp([{ status: 201, body: hostedRun('queued') }])
      const { d, err } = deps({ fetchImpl: f.fetchImpl })
      expect(await runReconCommand([], d)).toBe(2)
      expect(err.join('')).toContain('--local')
      expect(f.calls).toHaveLength(0)
    } finally {
      await fs.rm(path.join(repo, 'dirty.txt'))
    }
  })
})

describe('neat recon: local', () => {
  const record = (passed: boolean) => ({
    verdict: { conditions: [{ name: 'routes', status: passed ? 'pass' : 'fail', detail: 'd' }], findings: [], passed },
    computedAt: '2026-12-13T12:00:00Z',
    subject: { owner: 'acme', name: 'shop', commit: 'c'.repeat(40), subjectDigest: 'd'.repeat(64), scope: 'full' },
  })

  it('runs gate --sandbox in-process with --local, and exits by its verdict, whatever --wait says', async () => {
    let argv: string[] = []
    const gate = async (a: string[], io: { out: (s: string) => void }) => {
      argv = a
      io.out(JSON.stringify(record(true)) + '\n')
      return 0
    }
    const { d, out } = deps({ gate })
    expect(await runReconCommand(['--local', '--json'], d)).toBe(0)
    expect(argv).toEqual(['--sandbox', '--json'])
    expect(JSON.parse(out.join(''))).toMatchObject({ where: 'local', verdict: 'passed', subject: { scope: 'full' } })
    expect(await runReconCommand(['--local'], deps({ gate: async (_a, io) => { io.out(JSON.stringify(record(false))); return 1 } }).d)).toBe(1)
  })

  it('takes the local path with no credentials and no hosted binding', async () => {
    const gate = async (_a: string[], io: { out: (s: string) => void }) => { io.out(JSON.stringify(record(true))); return 0 }
    expect(await runReconCommand([], deps({ env: {}, gate }).d)).toBe(0)
  })

  it('names a pass that checked nothing in its output (neat-infra#757)', async () => {
    const empty = {
      ...record(true),
      verdict: { conditions: [{ name: 'ui', status: 'pass', detail: 'no pages to visit', coverage: { note: 'pages visited', covered: 0, total: 0, empty: 'nothing-to-check' } }], findings: [], passed: true },
    }
    const { d, out } = deps({ gate: async (_a: string[], io: { out: (s: string) => void }) => { io.out(JSON.stringify(empty)); return 0 } })
    expect(await runReconCommand(['--local'], d)).toBe(0)
    expect(out.join('')).toContain('empty   ui (no pages were opened)')
  })

  it('exits 1 on no verdict, and 2 when the gate says misuse', async () => {
    expect(await runReconCommand(['--local'], deps({ gate: async () => 1 }).d)).toBe(1)
    expect(await runReconCommand(['--local'], deps({ gate: async () => 2 }).d)).toBe(2)
  })
})

// A publish or a deploy is held to the control plane's own answer, not to the run it finds
// (cli-surface.md, "A publish or a deploy asks its own question"; neat#2587).
describe('neat recon --wait --trigger publish or deploy', () => {
  const override = { by: 'owner', at: '2026-12-28T10:00:00.000Z', expiresAt: '2026-12-29T10:00:00.000Z' }
  type Answer = Record<string, unknown> | number
  /** Answers each verdict question in turn (the last one repeats); a finished run is always a `full` pass unless told. */
  function plane(answers: Answer[], opts: { run?: Record<string, unknown>; polls?: Record<string, unknown>[] } = {}) {
    const calls: Array<{ url: string; method: string; body?: unknown }> = []
    const run = opts.run ?? { ...hostedRun('completed', 'passed'), scope: 'full' }
    let asked = 0
    let polled = 0
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method ?? 'GET', ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) })
      if (url.includes('/recon/verdict?')) {
        const a = answers[Math.min(asked++, answers.length - 1)]!
        return typeof a === 'number' ? new Response('{}', { status: a }) : new Response(JSON.stringify(a), { status: 200 })
      }
      const body = init.method === 'POST' ? run : (opts.polls?.[Math.min(polled++, opts.polls.length - 1)] ?? run)
      return new Response(JSON.stringify(body), { status: init.method === 'POST' ? 201 : 200 })
    }) as unknown as typeof fetch
    return { calls, fetchImpl, starts: () => calls.filter((c) => c.method === 'POST') }
  }
  const ARGS = ['--wait', '--trigger', 'publish']
  const go = async (f: { fetchImpl: typeof fetch }, args = ARGS) => {
    const { d, out, err } = deps({ fetchImpl: f.fetchImpl })
    return { code: await runReconCommand(args, d), out: out.join(''), err: err.join('') }
  }

  it('asks at full scope, for the kind it was given, and passes on a pass that still counts without starting a run', async () => {
    for (const kind of ['publish', 'deploy']) {
      const f = plane([{ verdict: 'passed', blocks: false, runId: 'run_1' }])
      expect((await go(f, ['--wait', '--trigger', kind])).code).toBe(0)
      const q = new URL(f.calls[0]!.url).searchParams
      expect(Object.fromEntries(q)).toEqual({ owner: 'acme', name: 'shop', commit: head, scope: 'full', for: kind })
      expect(f.starts()).toEqual([])
    }
  })

  it('does not pass on a pass too old to count, though the run itself says passed', async () => {
    const f = plane([{ verdict: 'expired', blocks: true, runId: 'run_1' }])
    const r = await go(f)
    expect(r.code).toBe(1)
    expect(r.out).toContain('too old to count for a publish')
    // Starting joined the same finished run: nothing was waited for.
    expect(f.calls.map((c) => c.method)).toEqual(['GET', 'POST', 'GET'])
    const json = JSON.parse((await go(plane([{ verdict: 'expired', blocks: true, runId: 'run_1' }]), [...ARGS, '--json'])).out)
    expect(json).toMatchObject({ blocks: true, ship: { for: 'publish', verdict: 'expired', blocks: true } })
  })

  it('waits for a re-run of an old pass that is already going, instead of asking for one again', async () => {
    // Attempt 1 is still the newest finished one, so the question answers `expired` until attempt 2 finishes.
    const two = (status: string, verdict?: string) => ({ ...hostedRun(status, verdict), scope: 'full', attempt: 2 })
    const expired = { verdict: 'expired', blocks: true, runId: 'run_1', attempt: 1 }
    const f = plane([expired, expired, { verdict: 'passed', blocks: false, runId: 'run_1', attempt: 2 }], {
      run: two('running'), polls: [two('running'), two('completed', 'passed')],
    })
    const r = await go(f)
    expect(r.code).toBe(0)
    expect(r.out).not.toContain('too old to count')
    const failed = plane([expired, expired, { verdict: 'failed', blocks: true, runId: 'run_1', attempt: 2 }], {
      run: two('running'), polls: [two('running'), two('completed', 'failed')],
    })
    expect((await go(failed)).code).toBe(1)
    // Without --wait it says a run is going, never that one is needed.
    expect((await go(plane([expired], { run: two('running') }), ['--trigger', 'publish'])).code).toBe(4)
  })

  it('waits 65 minutes by default, the full suite having 60, and 35 for anything else', async () => {
    expect([SHIP_WAIT_MINUTES, DEFAULT_WAIT_MINUTES]).toEqual([65, 35])
    for (const [args, minutes] of [[ARGS, 65], [['--wait', '--trigger', 'agent'], 35]] as const) {
      const f = plane([{ verdict: 'in-flight', blocks: true }], { run: { ...hostedRun('running'), scope: 'full' } })
      let t = 0
      const { d } = deps({ fetchImpl: f.fetchImpl, pollMs: 60_000, now: () => t, sleep: async (ms) => void (t += ms) })
      expect(await runReconCommand([...args], d)).toBe(1)
      expect(t).toBe(minutes * 60_000)
    }
  })

  it('goes through under an override, says so, and never calls it a pass', async () => {
    for (const verdict of ['failed', 'none', 'in-flight', 'expired']) {
      const f = plane([{ verdict, blocks: false, override }])
      const r = await go(f)
      expect(r.code).toBe(0)
      expect(r.out).toContain('Overridden by an owner or admin. Recon did not pass')
      expect(f.starts()).toEqual([])
    }
  })

  it('starts a full run when there is none, and asks again when it finishes', async () => {
    const f = plane([{ verdict: 'none', blocks: true }, { verdict: 'in-flight', blocks: true }, { verdict: 'passed', blocks: false, runId: 'run_1' }], {
      run: { ...hostedRun('queued'), scope: 'full' },
      polls: [{ ...hostedRun('running'), scope: 'full' }, { ...hostedRun('completed', 'passed'), scope: 'full' }],
    })
    expect((await go(f)).code).toBe(0)
    expect(f.starts().map((c) => c.body)).toEqual([{ owner: 'acme', name: 'shop', commit: head, scope: 'full', trigger: { kind: 'publish' } }])
  })

  it('takes an override made while it waits', async () => {
    const f = plane([{ verdict: 'none', blocks: true }, { verdict: 'in-flight', blocks: true }, { verdict: 'in-flight', blocks: false, override }], {
      run: { ...hostedRun('queued'), scope: 'full' }, polls: [{ ...hostedRun('running'), scope: 'full' }],
    })
    const r = await go(f)
    expect(r.code).toBe(0)
    expect(r.out).toContain('Overridden by an owner or admin')
  })

  it('never passes on an answer it cannot get or read, whatever the run says', async () => {
    const bad: Answer[] = [503, 500, {}, { verdict: 'passed' }, { verdict: 'great', blocks: false }, { verdict: 'failed', blocks: false }, { verdict: 'failed', blocks: false, override: { by: 'member', at: 'x', expiresAt: 'y' } }]
    for (const a of bad) expect((await go(plane([a]))).code).toBe(1)
    expect((await go(plane([401]))).code).toBe(3)
  })

  it('holds without --wait too, when the run it joins has already finished', async () => {
    expect((await go(plane([{ verdict: 'unknown', blocks: true, runId: 'run_1' }]), ['--trigger', 'deploy'])).code).toBe(1)
  })

  it('refuses a narrower scope on the hosted path only', async () => {
    const { d, err } = deps()
    expect(await runReconCommand([...ARGS, '--scope', 'blast-radius'], d)).toBe(2)
    expect(err.join('')).toContain('full suite')
    let ran = 0
    const local = deps({ gate: async () => (ran++, 0) })
    expect(await runReconCommand(['--local', ...ARGS, '--scope', 'blast-radius'], local.d)).not.toBe(2)
    expect(ran).toBe(1)
  })

  it('leaves every other trigger as it was: no question asked, and the run decides', async () => {
    for (const trigger of ['agent', 'pull-request', 'push']) {
      const f = plane([{ verdict: 'failed', blocks: false, override }], { run: hostedRun('completed', 'failed') })
      expect((await go(f, ['--wait', '--trigger', trigger, '--base', 'HEAD~1'])).code).toBe(1)
      expect(f.calls.some((c) => c.url.includes('/recon/verdict'))).toBe(false)
    }
  })
})
