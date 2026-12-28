import { describe, expect, it } from 'vitest'
import type { GateRunRecord } from '@neat.is/types'
import {
  HttpError,
  ReconSetupError,
  TransportError,
  isFinished,
  readHostedSubjectRun,
  readReconRun,
  reconTarget,
  startReconRun,
  verdictOfConditions,
  viewOfGateRun,
  viewOfHostedRun,
  type ReconTarget,
} from '../src/recon-run.js'

// "Run Recon here" (mcp-tools.md, the Recon tools; neat#1991, neat#1992). The fake control plane
// and daemon below exist in these tests only; the runtime has no mock.

const SHA = 'a'.repeat(40)
const DIGEST = 'b'.repeat(64)
const CP = 'https://cp.test'

type Call = { url: string; init: RequestInit }
function fakeFetch(routes: (url: string, init: RequestInit) => { status: number; body?: unknown; headers?: Record<string, string> }) {
  const calls: Call[] = []
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init })
    const r = routes(url, init)
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status, headers: r.headers ?? {} })
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

const hosted = (projectId?: string): ReconTarget => ({ kind: 'hosted', via: 'credentials', creds: { cpUrl: CP, apiKey: 'neat_pat_x', ...(projectId ? { projectId } : {}) } })
const local: ReconTarget = { kind: 'local', via: 'default', daemon: { endpoint: 'http://127.0.0.1:8080/', authToken: 'tok' } }
const subject = { owner: 'acme', name: 'shop', commit: SHA }

describe('reconTarget', () => {
  it('is hosted with credentials, hosted on a hosted binding, local otherwise, and obeys force', () => {
    expect(reconTarget({ NEAT_API_KEY: 'k', NEAT_CP_PROJECT_ID: 'p1', NEAT_CP_URL: 'https://cp.test/' })).toEqual({
      kind: 'hosted',
      via: 'credentials',
      creds: { cpUrl: 'https://cp.test', apiKey: 'k', projectId: 'p1' },
    })
    expect(reconTarget({}, { binding: 'hosted' })).toEqual({ kind: 'hosted', via: 'binding', creds: null })
    expect(reconTarget({}, { binding: 'local' })).toEqual({ kind: 'local', via: 'default' })
    expect(reconTarget({ NEAT_API_KEY: 'k' }, { force: 'local' })).toEqual({ kind: 'local', via: 'forced' })
    expect(reconTarget({}, { force: 'hosted' })).toMatchObject({ kind: 'hosted', via: 'forced', creds: null })
  })

  it("never needs a daemon: a local target's daemon is optional", () => {
    expect(reconTarget({}).kind).toBe('local')
    expect(reconTarget({}, { daemon: { endpoint: 'http://x' } })).toEqual({ kind: 'local', via: 'default', daemon: { endpoint: 'http://x' } })
  })
})

describe('verdicts', () => {
  it('follows recon-runs.md rule 7: a pass needs an oracle condition and every one passing', () => {
    expect(verdictOfConditions([])).toBe('unknown')
    expect(verdictOfConditions([{ name: 'a', status: 'pass', source: 'agent' }])).toBe('unknown')
    expect(verdictOfConditions([{ name: 'a', status: 'pass', source: 'oracle' }, { name: 'b', status: 'fail', source: 'agent' }])).toBe('passed')
    expect(verdictOfConditions([{ name: 'a', status: 'pass', source: 'oracle' }, { name: 'b', status: 'unknown', source: 'oracle' }])).toBe('unknown')
    expect(verdictOfConditions([{ name: 'a', status: 'fail', source: 'oracle' }])).toBe('failed')
  })

  it('reads a stored local gate run: its passed decides, a fail is failed, the rest unknown, all as full', () => {
    const record = (passed: boolean, statuses: Array<'pass' | 'fail' | 'unknown'>): GateRunRecord => ({
      verdict: { conditions: statuses.map((status, i) => ({ name: `c${i}`, status, detail: '', ...(status === 'unknown' ? { reason: 'sandbox-unavailable' as const } : {}) })), findings: [], passed },
      computedAt: '2026-12-13T00:00:00.000Z',
      reconRunId: '0123456789abcdef',
      subject: { owner: 'acme', name: 'shop', commit: SHA, subjectDigest: DIGEST, scope: 'full' },
    })
    const passed = viewOfGateRun(record(true, ['pass']))
    expect(passed).toMatchObject({ where: 'local', runId: '0123456789abcdef', status: 'completed', verdict: 'passed', blocks: false, subject: { scope: 'full', commit: SHA } })
    expect(viewOfGateRun(record(false, ['pass', 'fail'])).verdict).toBe('failed')
    const unknown = viewOfGateRun(record(false, ['pass', 'unknown']))
    expect(unknown).toMatchObject({ verdict: 'unknown', blocks: true })
    expect(unknown.conditions[1]).toEqual({ name: 'c1', status: 'unknown', source: 'oracle', reason: 'sandbox-unavailable' })
  })

  it('keeps coverage.empty on a pass that checked nothing, local and hosted, and nowhere else (neat-infra#757)', () => {
    const local = viewOfGateRun({
      verdict: {
        conditions: [
          { name: 'ui', status: 'pass', detail: 'no pages to visit', coverage: { note: 'pages visited', covered: 0, total: 0, empty: 'nothing-to-check' } },
          { name: 'routes', status: 'pass', detail: 'called 3 routes', coverage: { note: 'routes called', covered: 3, total: 3 } },
        ],
        findings: [],
        passed: true,
      },
    })
    expect(local.conditions).toEqual([
      { name: 'ui', status: 'pass', source: 'oracle', empty: 'nothing-to-check' },
      { name: 'routes', status: 'pass', source: 'oracle' },
    ])
    const hosted = viewOfHostedRun({
      id: 'run_2',
      status: 'completed',
      verdict: 'passed',
      conditions: [
        { name: 'recon-observed-breaks', status: 'pass', source: 'oracle', coverage: { note: 'x', empty: 'no-production-graph' } },
        { name: 'steps', status: 'unknown', source: 'oracle', coverage: { note: 'x', empty: 'nothing-to-check' } },
        { name: 'cases', status: 'pass', source: 'oracle', coverage: { note: 'x', empty: 'made-up' } },
      ],
    } as never)
    expect(hosted.conditions.map((c) => c.empty)).toEqual(['no-production-graph', undefined, undefined])
  })

  it("maps K1's run, and keeps only the fields the view carries", () => {
    const v = viewOfHostedRun({
      id: 'run_1',
      repo: { owner: 'acme', name: 'shop' },
      commit: SHA,
      scope: 'full',
      status: 'completed',
      verdict: 'failed',
      conditions: [{ name: 'routes', status: 'fail', source: 'oracle' }],
      directives: [{ code: 'dns', nodes: ['service:api'], locus: null }],
      artifacts: [{ id: 'secret-artifact', kind: 'screenshot' }],
    } as never)
    expect(v).toMatchObject({ where: 'hosted', runId: 'run_1', verdict: 'failed', blocks: true, subject: { owner: 'acme', scope: 'full' } })
    expect(JSON.stringify(v)).not.toContain('secret-artifact')
    expect(viewOfHostedRun({ id: 'r', status: 'running' }).verdict).toBe('in-flight')
    expect(viewOfHostedRun({ id: 'r', status: 'cancelled', reason: 'superseded' })).toMatchObject({ verdict: 'cancelled', reason: 'superseded', blocks: true })
    expect(isFinished(viewOfHostedRun({ id: 'r', status: 'queued' }))).toBe(false)
    expect(isFinished(viewOfHostedRun({ id: 'r', status: 'cancelled' }))).toBe(true)
  })
})

describe('startReconRun and readReconRun, hosted', () => {
  it('starts with the run API start body and nothing else, and answers the run', async () => {
    const { calls, fetchImpl } = fakeFetch(() => ({ status: 201, body: { id: 'run_1', status: 'queued', scope: 'blast-radius' } }))
    const v = await startReconRun(hosted('p1'), { scope: 'blast-radius', subject, baseCommit: 'c'.repeat(40), trigger: 'pull-request' }, { fetchImpl })
    expect(v).toMatchObject({ where: 'hosted', runId: 'run_1', status: 'queued', verdict: 'in-flight' })
    expect(calls[0]!.url).toBe(`${CP}/me/projects/p1/recon/runs`)
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ owner: 'acme', name: 'shop', commit: SHA, baseCommit: 'c'.repeat(40), scope: 'blast-radius', trigger: { kind: 'pull-request' } })
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer neat_pat_x')
  })

  it('reads hosted Recon that is not there as unknown sandbox-unavailable, never a pass', async () => {
    for (const r of [
      { status: 503, body: { capabilities: { available: false, blockers: ['no runner configured'] } } },
      { status: 404, body: { message: 'Route POST:/me/projects/p1/recon/runs not found' } },
    ]) {
      const { fetchImpl } = fakeFetch(() => r)
      const v = await startReconRun(hosted('p1'), { scope: 'full', subject }, { fetchImpl })
      expect(v).toMatchObject({ where: 'hosted', verdict: 'unknown', reason: 'sandbox-unavailable', blocks: true })
      expect(v.runId).toBeUndefined()
    }
    const { fetchImpl } = fakeFetch(() => ({ status: 200, body: { capabilities: { available: false, blockers: ['no runner'] }, runs: [] } }))
    expect(await readReconRun(hosted('p1'), undefined, { fetchImpl })).toMatchObject({ verdict: 'unknown', reason: 'sandbox-unavailable', blockers: ['no runner'] })
  })

  it('throws, never folds into a verdict, when the control plane is down or refuses the key', async () => {
    const down = (async () => {
      throw new Error('connect ECONNREFUSED')
    }) as unknown as typeof fetch
    await expect(startReconRun(hosted('p1'), { scope: 'full', subject }, { fetchImpl: down })).rejects.toBeInstanceOf(TransportError)
    const { fetchImpl } = fakeFetch(() => ({ status: 401, body: { error: 'bad key' } }))
    await expect(readReconRun(hosted('p1'), 'run_1', { fetchImpl })).rejects.toMatchObject({ status: 401 })
  })

  it('throws the control plane error for a 404 that is not a missing route, a 409 and a 429', async () => {
    for (const status of [404, 409, 429]) {
      const { fetchImpl } = fakeFetch(() => ({ status, body: { error: 'nope' }, headers: { 'retry-after': '7' } }))
      const err = await startReconRun(hosted('p1'), { scope: 'full', subject }, { fetchImpl }).catch((e) => e)
      expect(err).toBeInstanceOf(HttpError)
      expect(err.status).toBe(status)
      expect(err.retryAfterSeconds).toBe(7)
    }
  })

  it('resolves the sole project, and refuses several, or a hosted binding without credentials', async () => {
    const { calls, fetchImpl } = fakeFetch((url) => (url.endsWith('/me') ? { status: 200, body: { projects: [{ id: 'only' }] } } : { status: 200, body: { runs: [{ id: 'r9', status: 'completed', verdict: 'passed', conditions: [{ name: 'routes', status: 'pass', source: 'oracle' }] }] } }))
    expect(await readReconRun(hosted(), undefined, { fetchImpl })).toMatchObject({ runId: 'r9', verdict: 'passed', blocks: false })
    expect(calls[1]!.url).toBe(`${CP}/me/projects/only/recon`)
    const several = fakeFetch(() => ({ status: 200, body: { projects: [{ id: 'a' }, { id: 'b' }] } }))
    await expect(readReconRun(hosted(), undefined, { fetchImpl: several.fetchImpl })).rejects.toBeInstanceOf(ReconSetupError)
    await expect(readReconRun({ kind: 'hosted', via: 'binding', creds: null })).rejects.toBeInstanceOf(ReconSetupError)
  })

  it('a personal key with no NEAT_CP_PROJECT_ID, on a hosted binding, still finds its project through GET /me', async () => {
    // The binding's own id (.neat/project.json) is NEAT's ULID, not the control plane's prj_ id, so it is never sent.
    const target = reconTarget({ NEAT_API_KEY: 'neat_pat_x', NEAT_CP_URL: CP }, { binding: 'hosted' })
    expect(target).toEqual({ kind: 'hosted', via: 'credentials', creds: { cpUrl: CP, apiKey: 'neat_pat_x' } })
    const { calls, fetchImpl } = fakeFetch((url) => (url.endsWith('/me') ? { status: 200, body: { projects: [{ id: 'prj_0123456789abcdef0123' }] } } : { status: 200, body: { id: 'rcn_1', status: 'queued' } }))
    await readReconRun(target, 'rcn_1', { fetchImpl })
    expect(calls.map((c) => c.url)).toEqual([`${CP}/me`, `${CP}/me/projects/prj_0123456789abcdef0123/recon/runs/rcn_1`])
  })

  it('says to set NEAT_CP_PROJECT_ID when the key cannot list projects (a project key)', async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 403, body: { error: 'a project key reaches only ...' } }))
    const err = await readReconRun(hosted(), 'run_1', { fetchImpl }).catch((e) => e)
    expect(err).toBeInstanceOf(ReconSetupError)
    expect(err.message).toContain('NEAT_CP_PROJECT_ID')
  })

  it("reads the subject's run through the verdict route when a project key can't list runs (recon-runs rule 12)", async () => {
    const { calls, fetchImpl } = fakeFetch((url) => {
      if (url === `${CP}/me/projects/p1/recon`) return { status: 403, body: { error: 'refused' } }
      if (url.startsWith(`${CP}/me/projects/p1/recon/verdict?`)) return { status: 200, body: { verdict: 'failed', blocks: true, runId: 'rcn_1' } }
      if (url === `${CP}/me/projects/p1/recon/runs/rcn_1`) return { status: 200, body: { id: 'rcn_1', status: 'completed', verdict: 'failed', conditions: [] } }
      return { status: 500 }
    })
    const v = await readReconRun(hosted('p1'), undefined, { fetchImpl }, { subject })
    expect(v).toMatchObject({ runId: 'rcn_1', verdict: 'failed', blocks: true })
    const q = new URL(calls[1]!.url).searchParams
    expect(Object.fromEntries(q)).toEqual({ owner: 'acme', name: 'shop', commit: SHA, scope: 'blast-radius' })

    // No run for the subject yet: none, never a pass.
    const none = fakeFetch((url) => (url.endsWith('/recon') ? { status: 403 } : { status: 200, body: { verdict: 'none', blocks: true } }))
    expect(await readReconRun(hosted('p1'), undefined, { fetchImpl: none.fetchImpl }, { subject })).toBeNull()

    // No subject either: a set-up error that says what to pass.
    const bare = fakeFetch(() => ({ status: 403 }))
    const err = await readReconRun(hosted('p1'), undefined, { fetchImpl: bare.fetchImpl }).catch((e) => e)
    expect(err).toBeInstanceOf(ReconSetupError)
    expect(err.message).toContain('run id')
  })

  it("reads one subject's hosted run, never the newest, and tells no run from no answer (cli-surface.md, the ship gate)", async () => {
    const target = hosted('p1') as Extract<ReconTarget, { kind: 'hosted' }>
    const { calls, fetchImpl } = fakeFetch((url) => {
      if (url.startsWith(`${CP}/me/projects/p1/recon/verdict?`)) return { status: 200, body: { verdict: 'failed', blocks: true, runId: 'rcn_1' } }
      if (url === `${CP}/me/projects/p1/recon/runs/rcn_1`) return { status: 200, body: { id: 'rcn_1', commit: SHA, status: 'completed', verdict: 'failed', conditions: [] } }
      return { status: 500 }
    })
    expect(await readHostedSubjectRun(target, subject, 'full', { fetchImpl })).toMatchObject({ run: { runId: 'rcn_1', verdict: 'failed' } })
    expect(calls.map((c) => c.url.split('?')[0])).toEqual([`${CP}/me/projects/p1/recon/verdict`, `${CP}/me/projects/p1/recon/runs/rcn_1`])
    expect(new URL(calls[0]!.url).searchParams.get('scope')).toBe('full')

    const none = fakeFetch(() => ({ status: 200, body: { verdict: 'none', blocks: true } }))
    expect(await readHostedSubjectRun(target, subject, 'blast-radius', { fetchImpl: none.fetchImpl })).toEqual({ run: null })
    const noRoute = fakeFetch(() => ({ status: 404, body: { message: 'Route GET:/me/projects/p1/recon/verdict not found' } }))
    expect(await readHostedSubjectRun(target, subject, 'blast-radius', { fetchImpl: noRoute.fetchImpl })).toEqual({ unavailable: [] })
    const down = fakeFetch(() => ({ status: 503, body: { capabilities: { blockers: ['no runner'] } } }))
    expect(await readHostedSubjectRun(target, subject, 'blast-radius', { fetchImpl: down.fetchImpl })).toEqual({ unavailable: ['no runner'] })
    // A 404 for this repository (not a missing route) is a refusal, never "no run".
    const unbound = fakeFetch(() => ({ status: 404, body: { error: 'repository not bound' } }))
    await expect(readHostedSubjectRun(target, subject, 'blast-radius', { fetchImpl: unbound.fetchImpl })).rejects.toBeInstanceOf(HttpError)
    await expect(readHostedSubjectRun(target, { ...subject, owner: null, name: null }, 'blast-radius', { fetchImpl })).rejects.toBeInstanceOf(ReconSetupError)
  })

  it('needs a GitHub repository and a full commit to start', async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 201, body: {} }))
    await expect(startReconRun(hosted('p1'), { scope: 'full', subject: { owner: null, name: null, commit: SHA } }, { fetchImpl })).rejects.toBeInstanceOf(ReconSetupError)
  })
})

describe('startReconRun and readReconRun, local', () => {
  const running = { where: 'local', runId: '0123456789abcdef', status: 'running', verdict: 'in-flight', blocks: true, subject: { scope: 'full' }, conditions: [], directives: [] }

  it('posts the scope to the daemon and answers the run, or the one already in flight', async () => {
    const { calls, fetchImpl } = fakeFetch(() => ({ status: 202, body: running }))
    expect(await startReconRun(local, { scope: 'blast-radius' }, { fetchImpl })).toMatchObject({ runId: '0123456789abcdef', verdict: 'in-flight' })
    expect(calls[0]!.url).toBe('http://127.0.0.1:8080/recon/runs')
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ scope: 'blast-radius' })
    const busy = fakeFetch(() => ({ status: 409, body: { error: 'in flight', run: running } }))
    expect(await startReconRun(local, { scope: 'full' }, { fetchImpl: busy.fetchImpl })).toMatchObject({ status: 'running' })
  })

  it('reads the current run, null when there is none or the id is no longer the newest', async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 200, body: running }))
    expect(await readReconRun(local, undefined, { fetchImpl })).toMatchObject({ runId: '0123456789abcdef' })
    expect(await readReconRun(local, 'ffffffffffffffff', { fetchImpl })).toBeNull()
    const none = fakeFetch(() => ({ status: 404, body: { error: 'no Recon run yet' } }))
    expect(await readReconRun(local, undefined, { fetchImpl: none.fetchImpl })).toBeNull()
  })

  it('says to start the daemon when a local target has none', async () => {
    await expect(startReconRun({ kind: 'local', via: 'default' }, { scope: 'full' })).rejects.toBeInstanceOf(ReconSetupError)
  })
})
