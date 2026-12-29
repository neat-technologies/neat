import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { defaultTrigger, pullRequestHead, pullRequestNumber, runReconCommand, workflowBranch, type ReconCommandDeps } from '../src/recon-cli.js'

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

/** The run API's rule for a start's trigger (neat-infra `recon-api.md`): the stand-in refuses what it refuses. */
function takesTrigger(t: Record<string, unknown>): boolean {
  const { kind, branch, pullRequest, ...rest } = t
  if (Object.keys(rest).length > 0) return false
  const named = typeof branch === 'string' && /^(?!.*\.\.)[A-Za-z0-9._/-]{1,255}$/.test(branch)
  if (kind === 'pull-request') return branch === undefined && Number.isSafeInteger(pullRequest) && (pullRequest as number) > 0
  if (pullRequest !== undefined) return false
  return kind === 'push' ? named : branch === undefined || named
}

function cp(script: Array<{ status: number; body?: unknown; headers?: Record<string, string> } | Error>) {
  const calls: Array<{ url: string; method: string; body?: unknown }> = []
  let i = 0
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? 'GET', ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) })
    if (init.method === 'POST' && !takesTrigger((JSON.parse(String(init.body)) as { trigger: Record<string, unknown> }).trigger)) {
      return new Response(JSON.stringify({ error: 'invalid recon request' }), { status: 400 })
    }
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

/** A GitHub Actions pull_request job, at the pull request's head. */
const pullRequestJob = (pr: Record<string, unknown> = {}, sha = head) => ({
  env: { ...ENV, CI: 'true', GITHUB_BASE_REF: 'main', GITHUB_REF: 'refs/pull/12/merge', GITHUB_REF_NAME: '12/merge', GITHUB_EVENT_PATH: '/event.json' },
  readFile: async () => JSON.stringify({ pull_request: { number: 12, head: { sha }, ...pr } }),
})
const pushJob = (ref: string) => ({ env: { ...ENV, CI: 'true', GITHUB_REF: ref, GITHUB_REF_NAME: ref.replace(/^refs\/[a-z]+\//, '') } })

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
    expect(await runReconCommand(['--base', 'HEAD~1'], deps({ fetchImpl: f.fetchImpl, ...pullRequestJob() }).d)).toBe(4)
    expect(f.calls[0]!.body).toMatchObject({ baseCommit: base, trigger: { kind: 'pull-request', pullRequest: 12 } })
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
    const at = deps({ fetchImpl: ok.fetchImpl, env: { ...ENV, CI: 'true', GITHUB_BASE_REF: 'main', GITHUB_EVENT_PATH: '/event.json' }, readFile: async () => JSON.stringify({ pull_request: { number: 12, head: { sha: head } } }) })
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

describe('neat recon: what a CI run names (#2609)', () => {
  const start = () => cp([{ status: 201, body: hostedRun('queued') }])

  it('sends the branch a GitHub push workflow runs on, slashes included', async () => {
    const f = start()
    expect(await runReconCommand(['--base', base], deps({ fetchImpl: f.fetchImpl, ...pushJob('refs/heads/feature/cart') }).d)).toBe(4)
    expect(f.calls[0]!.body).toEqual({ owner: 'acme', name: 'shop', commit: head, baseCommit: base, scope: 'blast-radius', trigger: { kind: 'push', branch: 'feature/cart' } })
  })

  it("starts a fork's pull request by its number, though no branch here holds its head", async () => {
    const work = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-recon-fork-'))
    try {
      await git('git', ['clone', '-q', repo, work])
      const g = async (...args: string[]) => (await git('git', args, { cwd: work })).stdout.trim()
      await g('remote', 'set-url', 'origin', 'https://github.com/acme/shop.git')
      await g('checkout', '-q', '--detach')
      await g('-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'from a fork')
      const forkHead = await g('rev-parse', 'HEAD')
      expect(await g('branch', '-r', '--contains', forkHead)).toBe('')
      const f = start()
      const job = pullRequestJob({ head: { sha: forkHead, repo: { full_name: 'someone/shop', fork: true } } })
      expect(await runReconCommand([], deps({ cwd: work, fetchImpl: f.fetchImpl, ...job }).d)).toBe(4)
      expect(f.calls[0]!.body).toMatchObject({ owner: 'acme', name: 'shop', commit: forkHead, baseCommit: head, trigger: { kind: 'pull-request', pullRequest: 12 } })
      // Without the event to vouch for it, the same commit is still one nobody pushed.
      const none = start()
      const { d, err } = deps({ cwd: work, fetchImpl: none.fetchImpl, ...pushJob('refs/heads/main') })
      expect(await runReconCommand(['--base', base], d)).toBe(2)
      expect(err.join('')).toContain('not on the remote')
      expect(none.calls).toHaveLength(0)
    } finally {
      await fs.rm(work, { recursive: true, force: true })
    }
  })

  it('refuses a tag build as a push, naming the tag and --branch, and takes --branch', async () => {
    const f = start()
    const { d, err } = deps({ fetchImpl: f.fetchImpl, ...pushJob('refs/tags/v1.2.0') })
    expect(await runReconCommand(['--base', base], d)).toBe(2)
    expect(err.join('')).toContain('this build is for the tag v1.2.0, not a branch; pass --branch <name>')
    expect(f.calls).toHaveLength(0)
    expect(await runReconCommand(['--base', base, '--branch', 'main'], deps({ fetchImpl: f.fetchImpl, ...pushJob('refs/tags/v1.2.0') }).d)).toBe(4)
    expect(f.calls[0]!.body).toMatchObject({ trigger: { kind: 'push', branch: 'main' } })
  })

  it('on a detached checkout, reads the branch from GitHub, and elsewhere names all that is missing', async () => {
    await git('git', ['checkout', '-q', '--detach'], { cwd: repo })
    try {
      const f = start()
      expect(await runReconCommand(['--base', base], deps({ fetchImpl: f.fetchImpl, ...pushJob('refs/heads/main') }).d)).toBe(4)
      expect(f.calls[0]!.body).toMatchObject({ trigger: { kind: 'push', branch: 'main' } })
      const other = start()
      const { d, err } = deps({ fetchImpl: other.fetchImpl, env: { ...ENV, CI: 'true' } })
      expect(await runReconCommand([], d)).toBe(2)
      expect(err.join('')).toContain('pass --base <ref>')
      expect(err.join('')).toContain('pass --branch <name>')
      expect(other.calls).toHaveLength(0)
      expect(await runReconCommand(['--base', base, '--branch', 'main'], deps({ fetchImpl: other.fetchImpl, env: { ...ENV, CI: 'true' } }).d)).toBe(4)
      expect(other.calls[0]!.body).toMatchObject({ trigger: { kind: 'push', branch: 'main' } })
    } finally {
      await git('git', ['checkout', '-q', 'main'], { cwd: repo })
    }
  })

  it('says the pull request has moved on, not that the control plane is down, when its head is another commit', async () => {
    const f = cp([{ status: 409, body: { error: "the pull request's head is not that commit" } }])
    const { d, err } = deps({ fetchImpl: f.fetchImpl, ...pullRequestJob() })
    expect(await runReconCommand([], d)).toBe(1)
    expect(err.join('')).toContain('no longer the head of the pull request')
  })

  it('takes --pull-request in another CI, and says so when the number is nowhere', async () => {
    const f = start()
    const other = { env: { ...ENV, CI: 'true' } }
    expect(await runReconCommand(['--base', base, '--pull-request', '7'], deps({ fetchImpl: f.fetchImpl, ...other }).d)).toBe(4)
    expect(f.calls[0]!.body).toMatchObject({ trigger: { kind: 'pull-request', pullRequest: 7 } })
    const { d, err } = deps({ fetchImpl: f.fetchImpl, ...other })
    expect(await runReconCommand(['--base', base, '--trigger', 'pull-request'], d)).toBe(2)
    expect(err.join('')).toContain('pass --pull-request <number>')
    expect(f.calls).toHaveLength(1)
  })

  it('refuses a flag that does not go with the trigger, or an empty or malformed value', async () => {
    for (const argv of [['--branch', ''], ['--branch'], ['--pull-request', '0'], ['--pull-request', 'false'], ['--pull-request', '7', '--trigger', 'push'], ['--pull-request', '7', '--branch', 'main']]) {
      const f = start()
      expect(await runReconCommand(argv, deps({ fetchImpl: f.fetchImpl }).d), argv.join(' ')).toBe(2)
      expect(f.calls).toHaveLength(0)
    }
  })

  it("reads no branch from a tag's or a pull request's ref, and no number from another event", () => {
    expect(workflowBranch({ GITHUB_REF: 'refs/heads/a/b' })).toBe('a/b')
    expect(workflowBranch({ GITHUB_REF: 'refs/pull/12/merge', GITHUB_REF_NAME: '12/merge' })).toBeNull()
    expect(workflowBranch({ GITHUB_REF: 'refs/tags/v1', GITHUB_REF_NAME: 'v1' })).toBeNull()
    expect(workflowBranch({})).toBeNull()
    for (const e of ['not json', 'null', '{"ref":"refs/heads/main"}', '{"pull_request":{"number":"12"}}']) expect(pullRequestNumber(e)).toBeNull()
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
