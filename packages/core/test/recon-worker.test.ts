import { describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateRunRecord } from '@neat.is/types'
import { advisoryConditionNames } from '../src/pr-verdict.js'
import { reconFindingId } from '../src/sandbox/recon-repro.js'
import { failedTests } from '../src/sandbox/failed-tests.js'
import { CONDITIONS_DROPPED, FINDINGS_MAX_BYTES, findingOutcomesOf, splitCloneUrl, conditionsOf, coverageOf, casesOf, workflowsOf, uiFlowsOf, runReconWorker, runReconWorkerCommand, testDataAsk, CALLBACK_RESERVE_MS, GATE_STOP_MARGIN_MS, progressWatch, STALLED_PREFIX, type ExecFn, type ReconDispatch } from '../src/recon-worker.js'

const HEAD = 'a'.repeat(40)
const BASE = 'b'.repeat(40)
const T0 = Date.parse('2026-12-14T12:00:00Z')

function dispatch(over: Partial<ReconDispatch> = {}): ReconDispatch {
  return {
    runId: 'rcn_abc',
    attempt: 1,
    repo: { owner: 'acme', name: 'shop' },
    commit: HEAD,
    subjectDigest: 'sha256:dig',
    baseCommit: BASE,
    scope: 'full',
    budgets: { deadlineAt: new Date(T0 + 30 * 60_000).toISOString() },
    secrets: false,
    testData: { database: 'none', url: 'https://cp.test/internal/recon/runs/rcn_abc/test-data' },
    callbackUrl: 'https://cp.test/internal/recon/runs/rcn_abc',
    revision: 3,
    ...over,
  }
}

function record(over: Partial<GateRunRecord> = {}): GateRunRecord {
  return {
    verdict: {
      conditions: [
        { name: 'blast-radius', status: 'pass', detail: 'x' },
        { name: 'recon-errors', status: 'fail', detail: 'x' },
        { name: 'visual', status: 'unknown', detail: 'x' },
      ],
      findings: [],
      passed: false,
    },
    advisory: ['visual'],
    sandbox: { requests: [{ path: '/x', header: 'Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz0123456789' }] },
    ...over,
  } as GateRunRecord
}

interface Call { url: string; method: string; headers: Record<string, string>; body: string }

/** A fake control plane: records every request and answers from `answer`. */
function fakeCp(answer: (c: Call, n: number) => { status: number; body?: unknown } = () => ({ status: 200, body: {} })) {
  const calls: Call[] = []
  let rev = 3
  const doFetch = (async (url: string, init: RequestInit) => {
    const c: Call = { url, method: String(init.method), headers: init.headers as Record<string, string>, body: init.body instanceof Buffer ? init.body.toString('utf8') : String(init.body ?? '') }
    calls.push(c)
    const a = answer(c, calls.length)
    let body = a.body
    if (url.endsWith('rcn_abc') && a.status === 200 && body && typeof body === 'object' && !('revision' in body)) body = { ...body, revision: ++rev }
    return new Response(body === undefined ? null : JSON.stringify(body), { status: a.status })
  }) as unknown as typeof fetch
  return { calls, doFetch, callbacks: () => calls.filter((c) => c.url.endsWith('rcn_abc')).map((c) => JSON.parse(c.body)) }
}

function gitAndGate(gateOut: { code?: number; stdout?: string; timedOut?: boolean } | null, seen: Array<{ cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = []): ExecFn {
  return async (cmd, args, opts) => {
    seen.push({ cmd, args, env: opts.env })
    if (cmd === 'git') {
      if (args[0] === 'show') return { code: 0, stdout: 'testData:\n  accounts: [shopper]\n', timedOut: false }
      return { code: 0, stdout: '', timedOut: false }
    }
    if (!gateOut) return { code: null, stdout: '', timedOut: false }
    return { code: gateOut.code ?? 1, stdout: gateOut.stdout ?? '', timedOut: gateOut.timedOut ?? false }
  }
}

const subjectOk = async () => ({ owner: 'acme', name: 'shop', commit: HEAD, subjectDigest: 'sha256:dig' }) as never
const base = { now: () => T0, cliEntry: '/neat/cli.cjs', readSubject: subjectOk, err: () => {} }

describe('recon worker (recon-worker.md)', () => {
  it('reports required conditions as oracle and advisory ones as agent (rule 6)', () => {
    expect(conditionsOf(record())).toEqual([
      { name: 'blast-radius', status: 'pass', source: 'oracle' },
      { name: 'recon-errors', status: 'fail', source: 'oracle' },
      { name: 'visual', status: 'unknown', source: 'agent' },
    ])
  })

  // The tests check's closed fields reach the callback the control plane reads (neat#2441).
  const withTestsFields = (): GateRunRecord =>
    record({
      verdict: {
        conditions: [
          { name: 'tests', status: 'unknown', detail: 'the test command ran (python -m pytest), but it collected no tests', reason: 'no-tests-ran', testRunner: 'pytest' },
          { name: 'recon-errors', status: 'unknown', detail: 'x', reason: 'base-unrun', testNeeds: 'database' },
          // A pair the schema doesn't allow is never sent.
          { name: 'visual', status: 'unknown', detail: 'x', reason: 'build-failed', testRunner: 'pytest', testNeeds: 'database' } as never,
        ],
        findings: [],
        passed: false,
      },
    })

  it("carries the tests check's testRunner and testNeeds onto callback conditions, beside the reasons that allow them (rule 6)", () => {
    expect(conditionsOf(withTestsFields())).toEqual([
      { name: 'tests', status: 'unknown', source: 'oracle', reason: 'no-tests-ran', testRunner: 'pytest' },
      { name: 'recon-errors', status: 'unknown', source: 'oracle', reason: 'base-unrun', testNeeds: 'database' },
      { name: 'visual', status: 'unknown', source: 'agent', reason: 'build-failed' },
    ])
  })

  it('sends them on the terminal callback, and leaves them off with the reason when the control plane answers 400 (rule 7)', async () => {
    const cp = fakeCp((c) => {
      if (!c.url.endsWith('rcn_abc')) return { status: 200, body: {} }
      return /"testRunner"|"testNeeds"/.test(c.body) ? { status: 400, body: { error: 'invalid recon request' } } : { status: 200, body: {} }
    })
    // What the gate emits: only allowed pairs (gate-providers.ts holds them to the schema).
    const gateRecord = withTestsFields()
    gateRecord.verdict.conditions[2] = { name: 'visual', status: 'unknown', detail: 'x', reason: 'build-failed' }
    const code = await runReconWorker(dispatch(), 'rcw_secret', { ...base, fetch: cp.doFetch, exec: gitAndGate({ stdout: JSON.stringify(gateRecord) }) })
    expect(code).toBe(0)
    const terminal = cp.callbacks().filter((b) => b.completed)
    expect(terminal).toHaveLength(2)
    expect(terminal[0]).toMatchObject({ conditions: [{ name: 'tests', testRunner: 'pytest' }, { name: 'recon-errors', testNeeds: 'database' }, { name: 'visual' }] })
    expect(terminal[1].conditions).toEqual([
      { name: 'tests', status: 'unknown', source: 'oracle' },
      { name: 'recon-errors', status: 'unknown', source: 'oracle' },
      { name: 'visual', status: 'unknown', source: 'agent' },
    ])
  })

  // An advisory blast radius (ADR-325): a built-in the gate listed in `advisory` stays oracle and says so.
  const advisoryBlast = (): GateRunRecord =>
    record({
      verdict: {
        conditions: [
          { name: 'blast-radius', status: 'fail', detail: '63 file(s) (41 changed, 22 depend on them), 4 service(s) (ceiling 50/10)' },
          { name: 'recon-errors', status: 'pass', detail: 'x' },
          { name: 'visual', status: 'fail', detail: 'x' },
        ],
        findings: [],
        passed: true,
        advisory: ['blast-radius', 'visual'],
      },
      advisory: ['blast-radius', 'visual'],
    })

  it('marks an advisory blast radius advisory: true on an oracle condition, and keeps a non-required provider agent (rule 6, ADR-325)', () => {
    expect(conditionsOf(advisoryBlast())).toEqual([
      { name: 'blast-radius', status: 'fail', source: 'oracle', advisory: true },
      { name: 'recon-errors', status: 'pass', source: 'oracle' },
      { name: 'visual', status: 'fail', source: 'agent' },
    ])
  })

  it('flags a passing advisory blast radius with nothing, so a control plane without the field takes it (rule 6)', () => {
    const passing = advisoryBlast()
    passing.verdict.conditions[0] = { name: 'blast-radius', status: 'pass', detail: '3 file(s), 1 service(s) (ceiling 50/10)' }
    expect(conditionsOf(passing)[0]).toEqual({ name: 'blast-radius', status: 'pass', source: 'oracle' })
  })

  it('sends advisory on the terminal callback, and resends it as agent when the control plane answers 400 (rule 7, ADR-325)', async () => {
    const cp = fakeCp((c) => {
      if (!c.url.endsWith('rcn_abc')) return { status: 200, body: {} }
      return /"advisory"/.test(c.body) ? { status: 400, body: { error: 'invalid recon request' } } : { status: 200, body: {} }
    })
    const code = await runReconWorker(dispatch(), 'rcw_secret', { ...base, fetch: cp.doFetch, exec: gitAndGate({ code: 0, stdout: JSON.stringify(advisoryBlast()) }) })
    expect(code).toBe(0)
    const terminal = cp.callbacks().filter((b) => b.completed)
    expect(terminal).toHaveLength(2)
    expect(terminal[0].conditions[0]).toEqual({ name: 'blast-radius', status: 'fail', source: 'oracle', advisory: true })
    // A control plane that doesn't take `advisory` already never fails a run on an `agent` condition.
    expect(terminal[1].conditions).toEqual([
      { name: 'blast-radius', status: 'fail', source: 'agent' },
      { name: 'recon-errors', status: 'pass', source: 'oracle' },
      { name: 'visual', status: 'fail', source: 'agent' },
    ])
  })

  it("passes only the ceilings the dispatch set to neat gate --sandbox (rule 1, ADR-325)", async () => {
    const argsOf = async (d: ReconDispatch) => {
      const seen: Array<{ cmd: string; args: readonly string[] }> = []
      await runReconWorker(d, 't', { ...base, fetch: fakeCp().doFetch, exec: gitAndGate({ stdout: JSON.stringify(record()) }, seen) })
      return seen.find((s) => s.args.includes('gate'))!.args
    }
    const none = await argsOf(dispatch())
    expect(none).not.toContain('--max-files')
    expect(none).not.toContain('--max-services')
    const files = await argsOf(dispatch({ blastRadius: { maxFiles: 80 } }))
    expect(files.slice(files.indexOf('--max-files'), files.indexOf('--max-files') + 2)).toEqual(['--max-files', '80'])
    expect(files).not.toContain('--max-services')
    const both = await argsOf(dispatch({ blastRadius: { maxFiles: 80, maxServices: 3 } }))
    expect(both).toEqual(expect.arrayContaining(['--max-files', '80', '--max-services', '3']))
  })

  it('reads a dispatch blastRadius, and still parses one without it', async () => {
    const { ReconDispatchSchema } = await import('../src/recon-worker.js')
    expect(ReconDispatchSchema.parse({ ...dispatch(), blastRadius: { maxServices: 4 } }).blastRadius).toEqual({ maxServices: 4 })
    expect(ReconDispatchSchema.parse(dispatch()).blastRadius).toBeUndefined()
  })

  it('deletes the dispatch and credential files before it starts anything, and goes on when it cannot (rule 1)', async () => {
    for (const mode of [0o700, 0o500]) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-worker-files-'))
      const files = ['dispatch.json', 'token'].map((f) => path.join(dir, f)) as [string, string]
      await fs.writeFile(files[0], JSON.stringify(dispatch()))
      await fs.writeFile(files[1], 'rcw_secret\n')
      await fs.chmod(dir, mode)
      const cp = fakeCp()
      const leftAtStart: string[][] = []
      const inner = gitAndGate({ stdout: JSON.stringify(record()) })
      const exec: ExecFn = async (...a) => {
        leftAtStart.push(await fs.readdir(dir))
        return inner(...a)
      }
      try {
        expect(await runReconWorkerCommand(['--dispatch', files[0], '--token-file', files[1]], { ...base, exec, fetch: cp.doFetch })).toBe(0)
        expect(leftAtStart.length).toBeGreaterThan(0)
        // Read-only, as a mount can be: both stay, and the run still finishes.
        for (const left of leftAtStart) expect(left).toEqual(mode === 0o700 ? [] : ['dispatch.json', 'token'])
        expect(cp.calls[0]!.headers.authorization ?? cp.calls[0]!.headers.Authorization).toBe('Bearer rcw_secret')
      } finally {
        await fs.chmod(dir, 0o700)
        await fs.rm(dir, { recursive: true, force: true })
      }
    }
  })

  it('runs the gate on base and head and completes with its conditions, revision chained (rules 5-7)', async () => {
    const cp = fakeCp()
    const seen: Array<{ cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = []
    const code = await runReconWorker(dispatch(), 'rcw_secret', { ...base, fetch: cp.doFetch, exec: gitAndGate({ stdout: JSON.stringify(record()) + '\n' }, seen) })
    expect(code).toBe(0)
    const cbs = cp.callbacks()
    expect(cbs.map((b) => b.phase ?? 'done')).toEqual(['plan', 'exercise', 'judge', 'done'])
    expect(cbs[0].revision).toBe(3)
    expect(cbs[1].revision).toBe(4)
    expect(cbs.at(-1)).toMatchObject({ completed: true, conditions: [{ name: 'blast-radius' }, { name: 'recon-errors', source: 'oracle' }, { name: 'visual', source: 'agent' }] })
    expect(cbs.at(-1)).not.toHaveProperty('verdict')
    const gate = seen.find((s) => s.cmd === process.execPath)!
    expect(gate.args).toEqual(['/neat/cli.cjs', 'gate', '--sandbox', '--base', BASE, '--head', HEAD, '--json'])
    // The gate's environment carries no credential of the run.
    expect(JSON.stringify(gate.env)).not.toContain('rcw_secret')
    for (const c of cp.calls) expect(c.headers.Authorization).toBe('Bearer rcw_secret')
  })

  it('uploads the sandbox evidence scrubbed, as request-evidence (rule 8)', async () => {
    const cp = fakeCp()
    await runReconWorker(dispatch(), 'rcw_secret', { ...base, fetch: cp.doFetch, exec: gitAndGate({ stdout: JSON.stringify(record()) }) })
    const up = cp.calls.find((c) => c.url.endsWith('/artifacts'))!
    expect(up.headers['x-neat-artifact-kind']).toBe('request-evidence')
    expect(up.body).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789')
  })

  it('ends with budget when the gate runs past the deadline (rule 5)', async () => {
    const cp = fakeCp()
    const code = await runReconWorker(dispatch(), 't', { ...base, fetch: cp.doFetch, exec: gitAndGate({ timedOut: true }) })
    expect(code).toBe(0)
    expect(cp.callbacks().at(-1)).toEqual({ revision: expect.any(Number), completed: true, reason: 'budget' })
  })

  it('ends with budget at once when the deadline leaves no room', async () => {
    const cp = fakeCp()
    await runReconWorker(dispatch({ budgets: { deadlineAt: new Date(T0 + CALLBACK_RESERVE_MS - 1).toISOString() } }), 't', { ...base, fetch: cp.doFetch, exec: gitAndGate(null) })
    expect(cp.callbacks()).toEqual([{ revision: 3, completed: true, reason: 'budget' }])
  })

  it('ends with sandbox-unavailable when the gate prints no run record', async () => {
    const cp = fakeCp()
    await runReconWorker(dispatch(), 't', { ...base, fetch: cp.doFetch, exec: gitAndGate({ stdout: 'not json' }) })
    expect(cp.callbacks().at(-1)).toMatchObject({ completed: true, reason: 'sandbox-unavailable' })
  })

  it('reports an unknown subject condition when the checkout is not the dispatched subject (rule 3)', async () => {
    const cp = fakeCp()
    const other = async () => ({ owner: 'acme', name: 'shop', commit: HEAD, subjectDigest: 'sha256:other' }) as never
    await runReconWorker(dispatch(), 't', { ...base, readSubject: other, fetch: cp.doFetch, exec: gitAndGate({ stdout: JSON.stringify(record()) }) })
    expect(cp.callbacks().at(-1)).toMatchObject({ completed: true, conditions: [{ name: 'subject', status: 'unknown', source: 'oracle', reason: 'sandbox-unavailable' }] })
    // NEAT's side (neat#2293): a reasonless unknown would conclude the hosted check as failure.
    expect(cp.callbacks().at(-1).conditions[0].reason).toBe('sandbox-unavailable')
  })

  it('retries a 409 once at the revision the control plane names (rule 7)', async () => {
    const cp = fakeCp((c, n) => (n === 1 ? { status: 409, body: { revision: 9 } } : { status: 200, body: {} }))
    await runReconWorker(dispatch(), 't', { ...base, fetch: cp.doFetch, exec: gitAndGate({ stdout: JSON.stringify(record()) }) })
    const cbs = cp.callbacks()
    expect(cbs[0]).toEqual({ revision: 3, phase: 'plan' })
    expect(cbs[1]).toEqual({ revision: 9, phase: 'plan' })
  })

  it('asks for test data only when the run may have it, with exactly base\'s names (rule 4)', async () => {
    const none = fakeCp()
    await runReconWorker(dispatch(), 't', { ...base, fetch: none.doFetch, exec: gitAndGate({ stdout: JSON.stringify(record()) }) })
    expect(none.calls.some((c) => c.url.endsWith('/test-data'))).toBe(false)

    const yes = fakeCp()
    await runReconWorker(dispatch({ secrets: true }), 't', { ...base, fetch: yes.doFetch, exec: gitAndGate({ stdout: JSON.stringify(record()) }) })
    const td = yes.calls.find((c) => c.url.endsWith('/test-data'))!
    expect(JSON.parse(td.body)).toEqual({ names: ['shopper'], database: false })
  })

  it('sends nothing more after a 422 from the test-data route: the control plane ended the run (rule 4)', async () => {
    const cp = fakeCp((c) => (c.url.endsWith('/test-data') ? { status: 422 } : { status: 200, body: {} }))
    const code = await runReconWorker(dispatch({ secrets: true }), 't', { ...base, fetch: cp.doFetch, exec: gitAndGate({ stdout: JSON.stringify(record()) }) })
    expect(code).toBe(0)
    expect(cp.callbacks().map((b) => b.phase ?? 'done')).toEqual(['plan'])
  })

  it('reads the test-data ask from base\'s suite', () => {
    expect(testDataAsk('testData:\n  accounts: [a]\n  seeds: [b, a]\n  database: branch\n')).toEqual({ names: ['a', 'b'], database: true })
    expect(testDataAsk('testData:\n  database: seeded\n')).toEqual({ names: [], database: false })
    expect(testDataAsk(null)).toEqual({ names: [], database: false })
  })

  it('exits 1 when the terminal callback is refused', async () => {
    const cp = fakeCp((c) => (JSON.parse(c.body || '{}').completed ? { status: 500 } : { status: 200, body: {} }))
    const code = await runReconWorker(dispatch(), 't', { ...base, fetch: cp.doFetch, exec: gitAndGate({ stdout: JSON.stringify(record()) }) })
    expect(code).toBe(1)
  })

  it('lists non-required added conditions as advisory, never a replaced built-in (no-regression-gate.md section 5)', () => {
    const c = (name: string) => ({ name, status: 'unknown' as const, detail: 'x' })
    expect(advisoryConditionNames([
      { condition: c('visual'), required: false },
      { condition: c('tests'), required: false },
      { condition: c('recon-errors'), required: true },
    ])).toEqual(['visual'])
  })

  it('never lets a condition it cannot send leave a pass behind (rule 6)', () => {
    const c = (name: string, status: 'pass' | 'fail' = 'pass') => ({ name, status, detail: 'x' })
    // A failing condition with a name the control plane would refuse: an unknown oracle condition takes its place.
    const refused = conditionsOf(record({ advisory: [], verdict: { conditions: [c('blast-radius'), c('bad name\n', 'fail')], findings: [], passed: false } as never }))
    expect(refused).toEqual([
      { name: 'blast-radius', status: 'pass', source: 'oracle' },
      { name: CONDITIONS_DROPPED, status: 'unknown', source: 'oracle', reason: 'sandbox-unavailable' },
    ])
    // Past the cap: 199 kept and the stand-in last, so the cut-off ones can't read as passing.
    const many = Array.from({ length: 205 }, (_, i) => c(`check-${i}`, i === 204 ? 'fail' : 'pass'))
    const capped = conditionsOf(record({ advisory: [], verdict: { conditions: many, findings: [], passed: false } as never }))
    expect(capped).toHaveLength(200)
    expect(capped.at(-1)).toEqual({ name: CONDITIONS_DROPPED, status: 'unknown', source: 'oracle', reason: 'sandbox-unavailable' })
    // The control plane's ident() takes these names as they are.
    expect(conditionsOf(record({ advisory: [], verdict: { conditions: [c('Recon/UI@web+1:a.b-c')], findings: [], passed: true } as never }))).toHaveLength(1)
  })

  it('keeps the clone token off the command line, in an extraHeader for the fetch only (rule 2)', async () => {
    expect(splitCloneUrl('https://x-access-token:ghs_abc@github.com/acme/shop.git')).toEqual({
      url: 'https://github.com/acme/shop.git',
      header: `Authorization: Basic ${Buffer.from('x-access-token:ghs_abc').toString('base64')}`,
      key: 'http.https://github.com/.extraheader',
    })
    expect(splitCloneUrl('https://github.com/acme/shop.git')).toEqual({ url: 'https://github.com/acme/shop.git', header: null, key: null })

    const cp = fakeCp((c) => (c.url.endsWith('/clone') ? { status: 200, body: { cloneUrl: 'https://x-access-token:ghs_abc@github.com/acme/shop.git' } } : { status: 200, body: {} }))
    const seen: Array<{ cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = []
    await runReconWorker(dispatch(), 't', { ...base, fetch: cp.doFetch, exec: gitAndGate({ stdout: JSON.stringify(record()) }, seen) })
    for (const s of seen) expect(JSON.stringify(s.args)).not.toContain('ghs_abc')
    const fetch = seen.find((s) => s.args.includes('fetch'))!
    expect(fetch.args).toContain('https://github.com/acme/shop.git')
    expect(fetch.env?.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraheader')
    // Nothing writes a remote or config, so the token can't land in .git/config.
    for (const s of seen.filter((x) => x.cmd === 'git')) expect(['remote', 'config', 'clone']).not.toContain(s.args.find((a) => !a.startsWith('-') && !a.includes('=')))
    // Only the fetch carries it: neither the gate nor any other git call does.
    for (const s of seen.filter((x) => x !== fetch)) expect(JSON.stringify(s.env ?? {})).not.toContain('Basic ')
  })

  // What the run page shows (recon-worker.md rules 6 and 7): the coverage note on each condition, and the n8n and
  // cases checks' evidence on the terminal callback.
  const WORKFLOWS = {
    workflows: [
      {
        key: 'wf-1', name: 'Rows to Slack', outcome: 'regressed', base: 'success', head: 'error', erroredAt: 'Post',
        nodes: [
          { name: 'Post', covered: true, outcome: 'regressed', base: { ran: true, items: 2 }, head: { ran: false, items: 0 } },
          { name: 'Read rows', covered: true, outcome: 'held', base: { ran: true, items: 2 }, head: { ran: true, items: 2 } },
        ],
        nodesLeftOut: 0,
      },
    ],
    workflowsLeftOut: 0,
  }
  const CASES = {
    outcome: 'failed',
    cases: [{ name: 'checkout pays', status: 'fail', detail: 'POST /pay answered 500 (prose the control plane drops)', target: { kind: 'service', service: 'api' } }],
    hosts: { served: 2, unservable: 0 },
  }
  const withEvidence = () =>
    record({
      verdict: {
        conditions: [
          { name: 'n8n-workflows', status: 'fail', detail: 'x', coverage: { note: '2 of 2 nodes covered', covered: 2, total: 2 } },
          { name: 'cases', status: 'fail', detail: 'x', coverage: { note: '1 case ran' } },
        ],
        findings: [],
        passed: false,
      } as never,
      advisory: [],
      sandbox: { 'n8n-workflows': WORKFLOWS, cases: CASES },
    })

  it('sends each condition\'s coverage note and the n8n and cases evidence on the terminal callback (rules 6, 7)', async () => {
    const cp = fakeCp()
    const code = await runReconWorker(dispatch(), 'rcw_secret', { ...base, fetch: cp.doFetch, exec: gitAndGate({ stdout: JSON.stringify(withEvidence()) }) })
    expect(code).toBe(0)
    const done = cp.callbacks().at(-1)
    expect(done.conditions).toEqual([
      { name: 'n8n-workflows', status: 'fail', source: 'oracle', coverage: { note: '2 of 2 nodes covered', covered: 2, total: 2 } },
      { name: 'cases', status: 'fail', source: 'oracle', coverage: { note: '1 case ran' } },
    ])
    expect(done.workflows).toEqual(WORKFLOWS)
    expect(done.cases).toEqual({ outcome: 'failed', cases: [{ name: 'checkout pays', status: 'fail', target: { kind: 'service', service: 'api' } }], hosts: { served: 2, unservable: 0 } })
    expect(JSON.stringify(done)).not.toContain('prose the control plane drops')
    // Only the terminal callback carries evidence.
    for (const cb of cp.callbacks().slice(0, -1)) expect(cb).not.toHaveProperty('workflows')
  })

  it('leaves off a coverage note the control plane would refuse, never the condition', () => {
    expect(coverageOf({ note: 'two\nlines' })).toBeUndefined()
    expect(coverageOf({ note: 'x'.repeat(201) })).toBeUndefined()
    expect(coverageOf({ note: 'ok', covered: 3, total: 2 })).toBeUndefined()
    expect(coverageOf({ note: 'ok', covered: 1.5 })).toBeUndefined()
    expect(coverageOf({ note: 'ok', covered: 1, total: 2 })).toEqual({ note: 'ok', covered: 1, total: 2 })
    // `empty` rides only on a pass, and only from the closed set (neat-infra#757).
    expect(coverageOf({ note: 'pages visited', covered: 0, total: 0, empty: 'nothing-to-check' }, 'pass')).toEqual({ note: 'pages visited', covered: 0, total: 0, empty: 'nothing-to-check' })
    expect(coverageOf({ note: 'pages visited', covered: 0, total: 0, empty: 'nothing-to-check' }, 'unknown')).toEqual({ note: 'pages visited', covered: 0, total: 0 })
    expect(coverageOf({ note: 'x', empty: 'made-up' }, 'pass')).toEqual({ note: 'x' })
    const sent = conditionsOf(record({ advisory: [], verdict: { conditions: [{ name: 'recon-observed-breaks', status: 'pass', detail: 'x', coverage: { note: 'no production graph: production edges not checked', empty: 'no-production-graph' } }], findings: [], passed: true } as never }))
    expect(sent).toEqual([{ name: 'recon-observed-breaks', status: 'pass', source: 'oracle', coverage: { note: 'no production graph: production edges not checked', empty: 'no-production-graph' } }])
    const conds = conditionsOf(record({ advisory: [], verdict: { conditions: [{ name: 'cases', status: 'pass', detail: 'x', coverage: { note: 'a\u0007b' } }], findings: [], passed: true } as never }))
    expect(conds).toEqual([{ name: 'cases', status: 'pass', source: 'oracle' }])
  })

  it('leaves evidence off whole, and says so, when the control plane would refuse it, and the conditions still land', async () => {
    const tooMany = { workflows: [{ ...WORKFLOWS.workflows[0], nodes: Array.from({ length: 501 }, (_, i) => ({ name: `n${i}`, covered: true, outcome: 'held' })) }], workflowsLeftOut: 0 }
    expect(workflowsOf(record({ sandbox: { 'n8n-workflows': tooMany } })).workflows).toBeUndefined()
    const badName = { workflows: [{ ...WORKFLOWS.workflows[0], name: 'a\nb' }], workflowsLeftOut: 0 }
    expect(workflowsOf(record({ sandbox: { 'n8n-workflows': badName } })).why).toMatch(/name/)
    expect(casesOf(record({ sandbox: { cases: { ...CASES, cases: Array.from({ length: 201 }, (_, i) => ({ name: `c${i}`, status: 'pass', detail: '' })) } } })).cases).toBeUndefined()
    expect(workflowsOf(record({ sandbox: {} }))).toEqual({})
    const said: string[] = []
    const cp = fakeCp()
    const rec = { ...withEvidence(), sandbox: { 'n8n-workflows': badName, cases: CASES } }
    await runReconWorker(dispatch(), 'rcw_secret', { ...base, err: (l: string) => said.push(l), fetch: cp.doFetch, exec: gitAndGate({ stdout: JSON.stringify(rec) }) })
    const done = cp.callbacks().at(-1)
    expect(done).not.toHaveProperty('workflows')
    expect(done.cases).toBeDefined()
    expect(done.conditions).toHaveLength(2)
    expect(said.some((l) => /n8n-workflows evidence has a name/.test(l))).toBe(true)
  })

  it('holds counts to the control plane\'s cap, and sends why and reason only where it takes them', () => {
    expect(coverageOf({ note: 'ok', covered: 1, total: 1_000_001 })).toBeUndefined()
    const big = { workflows: [{ ...WORKFLOWS.workflows[0], nodesLeftOut: 1_000_001 }], workflowsLeftOut: 0 }
    expect(workflowsOf(record({ sandbox: { 'n8n-workflows': big } })).why).toMatch(/count/)
    const items = { workflows: [{ ...WORKFLOWS.workflows[0], nodes: [{ name: 'x', covered: true, outcome: 'held', head: { ran: true, items: 2_000_000 } }] }], workflowsLeftOut: 0 }
    expect(workflowsOf(record({ sandbox: { 'n8n-workflows': items } })).workflows).toBeUndefined()
    // `why` on a judged workflow is not sent; on a not-judged one it is.
    const judged = { workflows: [{ ...WORKFLOWS.workflows[0], outcome: 'held', why: 'not-started' }], workflowsLeftOut: 0 }
    expect(workflowsOf(record({ sandbox: { 'n8n-workflows': judged } })).workflows!.workflows[0]).not.toHaveProperty('why')
    const notJudged = { workflows: [{ ...WORKFLOWS.workflows[0], outcome: 'not-judged', why: 'not-started' }], workflowsLeftOut: 0 }
    expect(workflowsOf(record({ sandbox: { 'n8n-workflows': notJudged } })).workflows!.workflows[0]!.why).toBe('not-started')
    // A case's reason on a failed case is not sent; on an unknown one it is.
    const cases = { ...CASES, cases: [{ name: 'a', status: 'fail', reason: 'capacity', detail: '' }, { name: 'b', status: 'unknown', reason: 'capacity', detail: '' }] }
    const sent = casesOf(record({ sandbox: { cases } })).cases!.cases
    expect(sent[0]).not.toHaveProperty('reason')
    expect(sent[1]!.reason).toBe('capacity')
    expect(casesOf(record({ sandbox: { cases: { ...CASES, hosts: { served: 1_000_001, unservable: 0 } } } })).cases).toBeUndefined()
  })

  it('sends the conditions alone, once, when the control plane answers 400 to the evidence, so the verdict lands', async () => {
    const said: string[] = []
    const cp = fakeCp((c) => {
      if (!c.url.endsWith('rcn_abc')) return { status: 200, body: {} }
      const body = JSON.parse(c.body) as Record<string, unknown>
      return body.completed && ('workflows' in body || 'cases' in body) ? { status: 400, body: { error: 'invalid recon request' } } : { status: 200, body: {} }
    })
    const code = await runReconWorker(dispatch(), 'rcw_secret', { ...base, err: (l: string) => said.push(l), fetch: cp.doFetch, exec: gitAndGate({ stdout: JSON.stringify(withEvidence()) }) })
    expect(code).toBe(0)
    const terminal = cp.callbacks().filter((b) => b.completed)
    expect(terminal).toHaveLength(2)
    expect(terminal[1]).toEqual({
      revision: expect.any(Number),
      completed: true,
      conditions: [
        { name: 'n8n-workflows', status: 'fail', source: 'oracle' },
        { name: 'cases', status: 'fail', source: 'oracle' },
      ],
    })
    expect(said.some((l) => /refused the evidence/.test(l))).toBe(true)
  })

  it("sends a case's faults by kind, and first drops only those when the control plane doesn't take them", async () => {
    const faults = [{ fault: '429', host: 'api.mail.test', path: '/v1/send', served: true }]
    const cases = { ...CASES, cases: [{ ...CASES.cases[0], faults, base: { status: 'pass' } }] }
    expect(casesOf(record({ sandbox: { cases } })).cases!.cases[0]).toEqual({ name: 'checkout pays', status: 'fail', target: { kind: 'service', service: 'api' }, faults: [{ fault: '429', served: true }] })
    const cp = fakeCp((c) => (c.url.endsWith('rcn_abc') && /"faults"/.test(c.body) ? { status: 400, body: { error: 'invalid recon request' } } : { status: 200, body: {} }))
    const run = { ...withEvidence(), sandbox: { ...withEvidence().sandbox, cases } }
    expect(await runReconWorker(dispatch(), 'rcw_secret', { ...base, fetch: cp.doFetch, exec: gitAndGate({ stdout: JSON.stringify(run) }) })).toBe(0)
    const terminal = cp.callbacks().filter((b) => b.completed)
    expect(terminal).toHaveLength(2)
    expect(terminal[1].cases.cases).toEqual([{ name: 'checkout pays', status: 'fail', target: { kind: 'service', service: 'api' } }])
    expect(terminal[1]).toHaveProperty('workflows')
  })

  // ui-replay's per-flow evidence (recon-worker.md rule 7, neat-infra#701).
  const UI_FLOWS = {
    flows: [
      {
        name: 'add-todo', platform: 'web', steps: 3, start: '/', reach: ['POST /api/todos'], picked: 'selected', outcome: 'regressed',
        base: { status: 'passed' }, head: { status: 'anchor-failed' },
        anchors: [{ index: 0, kind: 'present', role: 'link', label: 'Active', base: 'held', head: 'failed' }],
      },
    ],
    flowsLeftOut: 0, skipped: ['settings'], skippedLeftOut: 0, drafts: [{ method: 'GET', path: '/about', service: 'web' }], draftsLeftOut: 0,
  }

  it("sends ui-replay's evidence as uiFlows, and leaves it off, saying why, when a name would be refused", () => {
    expect(uiFlowsOf(record({ sandbox: { 'ui-replay': UI_FLOWS } }))).toEqual({ uiFlows: UI_FLOWS })
    expect(uiFlowsOf(record({ sandbox: {} }))).toEqual({})
    const badLabel = { ...UI_FLOWS, flows: [{ ...UI_FLOWS.flows[0], anchors: [{ ...UI_FLOWS.flows[0]!.anchors[0], label: 'a\nb' }] }] }
    expect(uiFlowsOf(record({ sandbox: { 'ui-replay': badLabel } })).why).toMatch(/name/)
    expect(uiFlowsOf(record({ sandbox: { 'ui-replay': { ...UI_FLOWS, flowsLeftOut: 1_000_001 } } })).why).toMatch(/count/)
    expect(uiFlowsOf(record({ sandbox: { 'ui-replay': { flows: 'x' } } })).why).toMatch(/parse/)
  })

  it("first drops only uiFlows when the control plane doesn't take it yet, keeping the other evidence", async () => {
    const cp = fakeCp((c) => (c.url.endsWith('rcn_abc') && /"uiFlows"/.test(c.body) ? { status: 400, body: { error: 'invalid recon request' } } : { status: 200, body: {} }))
    const run = { ...withEvidence(), sandbox: { ...withEvidence().sandbox, 'ui-replay': UI_FLOWS } }
    expect(await runReconWorker(dispatch(), 'rcw_secret', { ...base, fetch: cp.doFetch, exec: gitAndGate({ stdout: JSON.stringify(run) }) })).toBe(0)
    const terminal = cp.callbacks().filter((b) => b.completed)
    expect(terminal).toHaveLength(2)
    expect(terminal[0]).toHaveProperty('uiFlows')
    expect(terminal[1]).not.toHaveProperty('uiFlows')
    expect(terminal[1]).toHaveProperty('workflows')
    expect(terminal[1]).toHaveProperty('cases')
  })

  it('does not retry a 400 to a terminal callback that carried nothing extra', async () => {
    const cp = fakeCp((c) => (c.url.endsWith('rcn_abc') && JSON.parse(c.body).completed ? { status: 400, body: {} } : { status: 200, body: {} }))
    const code = await runReconWorker(dispatch(), 'rcw_secret', { ...base, fetch: cp.doFetch, exec: gitAndGate({ stdout: JSON.stringify(record()) }) })
    expect(code).toBe(1)
    expect(cp.callbacks().filter((b) => b.completed)).toHaveLength(1)
  })

  describe('progress and the stall guard (neat#2208)', () => {
    /** A gate that writes these stderr lines, then answers with a verdict. */
    const gateWithLines = (lines: string[], seen: Array<{ env?: NodeJS.ProcessEnv }> = []): ExecFn => async (cmd, args, opts) => {
      if (cmd === 'git') return { code: 0, stdout: args[0] === 'show' ? '' : '', timedOut: false }
      seen.push({ env: opts.env })
      for (const l of lines) opts.onStderrLine?.(l)
      return { code: 1, stdout: JSON.stringify(record()) + '\n', timedOut: false }
    }

    it('asks the gate for progress and a deadline that leaves time to print and call back', async () => {
      const cp = fakeCp()
      const seen: Array<{ env?: NodeJS.ProcessEnv }> = []
      await runReconWorker(dispatch(), 't', { ...base, fetch: cp.doFetch, exec: gateWithLines([], seen) })
      const env = seen[0]!.env!
      expect(env.NEAT_GATE_PROGRESS).toBe('1')
      // The run's scope (neat#2217): this dispatch is full; a blast-radius one says so.
      expect(env.NEAT_GATE_SCOPE).toBe('full')
      const narrow: Array<{ env?: NodeJS.ProcessEnv }> = []
      await runReconWorker(dispatch({ scope: 'blast-radius' }), 't', { ...base, fetch: fakeCp().doFetch, exec: gateWithLines([], narrow) })
      expect(narrow[0]!.env!.NEAT_GATE_SCOPE).toBe('blast-radius')
      expect(Number(env.NEAT_GATE_DEADLINE)).toBe(T0 + 30 * 60_000 - CALLBACK_RESERVE_MS - GATE_STOP_MARGIN_MS)
    })

    it('lets the gate relax from base only with a named base and no suiteFrom (neat#2477)', async () => {
      const envFor = async (over: Record<string, unknown>) => {
        const seen: Array<{ env?: NodeJS.ProcessEnv }> = []
        await runReconWorker(dispatch(over as never), 't', { ...base, fetch: fakeCp().doFetch, exec: gateWithLines([], seen) })
        return seen[0]!.env!.NEAT_GATE_SUITE_FROM
      }
      expect(await envFor({})).toBe('base')
      expect(await envFor({ baseCommit: undefined })).toBe('none')
      expect(await envFor({ suiteFrom: 'none' })).toBe('none')
      // A value this worker doesn't know still parses, and relaxes nothing.
      expect(await envFor({ suiteFrom: 'something-new' })).toBe('none')
      const { ReconDispatchSchema } = await import('../src/recon-worker.js')
      expect(ReconDispatchSchema.parse({ ...dispatch(), suiteFrom: 'something-new' }).suiteFrom).toBe('something-new')
    })

    it('sends a progress callback on each change of stage, with counts only when both are sound', async () => {
      const cp = fakeCp()
      const lines = [
        'NEAT-PROGRESS {"stage":"extract:base"}',
        'some other stderr line',
        'NEAT-PROGRESS {"stage":"check:tests","done":1,"total":9}',
        'NEAT-PROGRESS {"stage":"check:tests:build"}',
        'NEAT-PROGRESS {"stage":"check:routes","done":12,"total":9}',
        'NEAT-PROGRESS {"stage":"Not A Stage"}',
        'NEAT-PROGRESS not json',
      ]
      const code = await runReconWorker(dispatch(), 't', { ...base, fetch: cp.doFetch, exec: gateWithLines(lines) })
      expect(code).toBe(0)
      const progress = cp.callbacks().filter((b) => b.progress).map((b) => [b.phase, b.progress])
      expect(progress).toEqual([
        ['exercise', { stage: 'extract:base' }],
        ['exercise', { stage: 'check:tests', done: 1, total: 9 }],
        ['exercise', { stage: 'check:tests:build' }],
        ['exercise', { stage: 'check:routes' }],
      ])
      // Revisions stay chained through the progress callbacks, and the run still completes.
      const revs = cp.callbacks().map((b) => b.revision)
      expect(revs).toEqual(revs.map((_, i) => 3 + i))
      expect(cp.callbacks().at(-1)).toMatchObject({ completed: true })
    })

    it('stops sending progress when the control plane refuses it, and the run goes on', async () => {
      const cp = fakeCp((c) => (JSON.parse(c.body || '{}').progress ? { status: 400, body: { error: 'extra field' } } : { status: 200, body: {} }))
      const lines = ['NEAT-PROGRESS {"stage":"extract:base"}', 'NEAT-PROGRESS {"stage":"extract:head"}', 'NEAT-PROGRESS {"stage":"check:tests","done":1,"total":2}']
      const code = await runReconWorker(dispatch(), 't', { ...base, fetch: cp.doFetch, exec: gateWithLines(lines) })
      expect(code).toBe(0)
      expect(cp.callbacks().filter((b) => b.progress)).toHaveLength(1)
      expect(cp.callbacks().at(-1)).toMatchObject({ completed: true })
      expect(cp.callbacks().at(-1).conditions).toBeDefined()
    })

    it('throttles a stage that keeps reporting, and the stall guard names the last stage', async () => {
      let t = 0
      const sent: string[] = []
      const watch = progressWatch({ now: () => t, send: async (p) => (sent.push(p.stage), true), stallMs: 1_000, everyMs: 100, pollMs: 5 })
      watch.line('NEAT-PROGRESS {"stage":"check:tests:run"}')
      t = 50
      watch.line('NEAT-PROGRESS {"stage":"check:tests:run"}')
      t = 150
      watch.line('NEAT-PROGRESS {"stage":"check:tests:run"}')
      await new Promise((r) => setTimeout(r, 0))
      expect(sent).toEqual(['check:tests:run', 'check:tests:run'])
      t = 1_200
      await new Promise((r) => setTimeout(r, 30))
      expect(watch.stalled.aborted).toBe(true)
      expect(watch.stalledAt()).toBe('check:tests:run')
      await watch.close()
    })

    it('a stalled gate ends the run unknown with worker:stalled:<stage>, never a verdict of its own', async () => {
      let t = T0
      const cp = fakeCp()
      const exec: ExecFn = async (cmd, _args, opts) => {
        if (cmd === 'git') return { code: 0, stdout: '', timedOut: false }
        opts.onStderrLine?.('NEAT-PROGRESS {"stage":"check:tests:build"}')
        t += 17 * 60_000
        await new Promise<void>((resolve) => opts.signal?.addEventListener('abort', () => resolve(), { once: true }))
        return { code: null, stdout: '', timedOut: true }
      }
      const code = await runReconWorker(dispatch({ budgets: { deadlineAt: new Date(T0 + 60 * 60_000).toISOString() } }), 't', { ...base, now: () => t, fetch: cp.doFetch, exec })
      expect(code).toBe(0)
      expect(cp.callbacks().at(-1)).toEqual({
        revision: expect.any(Number),
        completed: true,
        reason: 'sandbox-unavailable',
        conditions: [{ name: `${STALLED_PREFIX}check:tests:build`, status: 'unknown', source: 'oracle', reason: 'sandbox-unavailable' }],
      })
    }, 15_000)
  })

  describe("each condition's reason (neat#2238)", () => {
    it('sends the reason on an unknown condition only, and never the detail', () => {
      const got = conditionsOf(record({
        verdict: {
          conditions: [
            { name: 'tests', status: 'unknown', reason: 'failing-on-base', detail: 'tests fail on base too' },
            { name: 'routes', status: 'unknown', reason: 'no-runtime-plan', detail: 'no start command for this monorepo root' },
            { name: 'blast-radius', status: 'pass', detail: '2 file(s)' },
          ],
          findings: [],
          passed: false,
        },
      } as never))
      expect(got).toEqual([
        { name: 'tests', status: 'unknown', source: 'oracle', reason: 'failing-on-base' },
        { name: 'routes', status: 'unknown', source: 'oracle', reason: 'no-runtime-plan' },
        { name: 'blast-radius', status: 'pass', source: 'oracle' },
      ])
    })

    it('strips the reasons from the retry when the control plane refuses them, so the verdict lands', async () => {
      const cp = fakeCp((c) => {
        if (!c.url.endsWith('rcn_abc')) return { status: 200, body: {} }
        const body = JSON.parse(c.body) as { completed?: boolean; conditions?: Array<Record<string, unknown>> }
        const extra = (body.conditions ?? []).some((x) => 'reason' in x)
        return body.completed && extra ? { status: 400, body: { error: 'extra field' } } : { status: 200, body: {} }
      })
      const withReason = record({ verdict: { conditions: [{ name: 'tests', status: 'unknown', reason: 'failing-on-base', detail: 'x' }], findings: [], passed: false } } as never)
      const code = await runReconWorker(dispatch(), 't', { ...base, fetch: cp.doFetch, exec: gitAndGate({ stdout: JSON.stringify(withReason) }) })
      expect(code).toBe(0)
      const terminal = cp.callbacks().filter((b) => b.completed)
      expect(terminal).toHaveLength(2)
      expect(terminal[0].conditions[0].reason).toBe('failing-on-base')
      expect(terminal[1].conditions).toEqual([{ name: 'tests', status: 'unknown', source: 'oracle' }])
    })
  })
})

describe('an agent pass\'s findings on a hosted run (recon-worker.md rule 12, neat#2460)', () => {
  const FINDINGS_URL = 'https://cp.test/internal/recon/runs/rcn_abc/findings'
  const finding = (path: string) => ({ code: 'server-error' as const, nodes: ['service:api'], steps: [{ name: 'open', request: { method: 'GET', path } }] })
  const pass = { findings: [finding('/orders'), finding('/cart')] }
  const [orders, cart] = pass.findings.map((f) => reconFindingId(f))
  const withRepro = (findings: Array<{ id: string; outcome: string }>): GateRunRecord =>
    record({
      verdict: {
        conditions: [
          { name: 'blast-radius', status: 'pass', detail: 'x' },
          { name: 'recon-agent', status: 'fail', detail: 'x' },
          { name: 'recon-repro', status: 'fail', detail: 'x' },
        ],
        findings: [],
        passed: false,
      },
      advisory: ['recon-agent'],
      sandbox: { 'recon-repro': { outcome: 'judged', findings: findings.map((f) => ({ ...f, code: 'server-error', failing: [] })) } },
    })

  /** A gate that reads the --findings file while the work directory still exists. */
  function gateReadingFindings(out: GateRunRecord, seen: { args?: readonly string[]; cwd?: string; file?: unknown }): ExecFn {
    return async (cmd, args, opts) => {
      if (cmd === 'git') return { code: 0, stdout: '', timedOut: false }
      seen.args = args
      seen.cwd = opts.cwd
      const at = args.indexOf('--findings')
      if (at >= 0) seen.file = JSON.parse(await fs.readFile(args[at + 1]!, 'utf8'))
      return { code: 1, stdout: JSON.stringify(out), timedOut: false }
    }
  }

  it('fetches them with the run credential, hands them to the gate from outside the checkout, and posts each outcome', async () => {
    const cp = fakeCp((c) => (c.url === FINDINGS_URL ? { status: 200, body: pass } : { status: 200, body: {} }))
    const seen: { args?: readonly string[]; cwd?: string; file?: unknown } = {}
    // The gate replayed both, and reports one id the worker never fetched, which is dropped.
    const out = withRepro([{ id: orders!, outcome: 'regressed' }, { id: cart!, outcome: 'pre-existing' }, { id: 'finding:000000000000', outcome: 'regressed' }, { id: orders!, outcome: 'regressed' }])
    const code = await runReconWorker(dispatch({ findings: { count: 2, url: FINDINGS_URL } }), 'rcw_secret', { ...base, fetch: cp.doFetch, exec: gateReadingFindings(out, seen) })
    expect(code).toBe(0)
    const get = cp.calls.find((c) => c.url === FINDINGS_URL)!
    expect(get.headers).toMatchObject({ Authorization: 'Bearer rcw_secret' })
    expect(seen.file).toEqual(pass)
    const file = seen.args![seen.args!.indexOf('--findings') + 1]!
    expect(path.relative(seen.cwd!, file).startsWith('..')).toBe(true)
    const terminal = cp.callbacks().at(-1)
    expect(terminal.findings).toEqual([{ id: orders, outcome: 'regressed' }, { id: cart, outcome: 'pre-existing' }])
    // The control plane files recon-agent and recon-repro from the outcomes; the worker never sends them.
    expect(terminal.conditions.map((c: { name: string }) => c.name)).toEqual(['blast-radius'])
  })

  it('replays nothing, and sends no findings, on a 404, a 410, a refusal or an answer outside the pass shape', async () => {
    for (const answer of [{ status: 404 }, { status: 410 }, { status: 401 }, { status: 200, body: { findings: [{ code: 'made-up' }] } }]) {
      const cp = fakeCp((c) => (c.url === FINDINGS_URL ? answer : { status: 200, body: {} }))
      const seen: { args?: readonly string[] } = {}
      const code = await runReconWorker(dispatch({ findings: { count: 1, url: FINDINGS_URL } }), 't', { ...base, fetch: cp.doFetch, exec: gateReadingFindings(record(), seen) })
      expect(code).toBe(0)
      expect(seen.args).not.toContain('--findings')
      expect(cp.callbacks().at(-1)).not.toHaveProperty('findings')
    }
  })

  it('takes a subject replay set of 100, and replays nothing of 101 (neat-infra#765 caps a subject at 100)', async () => {
    const set = (n: number) => ({ findings: Array.from({ length: n }, (_, i) => finding(`/item/${i}`)) })
    for (const [n, replays] of [[20, true], [21, true], [100, true], [101, false]] as const) {
      const cp = fakeCp((c) => (c.url === FINDINGS_URL ? { status: 200, body: set(n) } : { status: 200, body: {} }))
      const seen: { args?: readonly string[]; file?: unknown } = {}
      expect(await runReconWorker(dispatch({ findings: { count: n, url: FINDINGS_URL } }), 't', { ...base, fetch: cp.doFetch, exec: gateReadingFindings(record(), seen) })).toBe(0)
      if (replays) expect((seen.file as { findings: unknown[] }).findings, String(n)).toHaveLength(n)
      else expect(seen.args, String(n)).not.toContain('--findings')
      expect(cp.callbacks().at(-1)).not.toHaveProperty('findings')
    }
  })

  it('asks for nothing when the dispatch carries no findings, and still parses one that does', async () => {
    const cp = fakeCp()
    const seen: { args?: readonly string[] } = {}
    await runReconWorker(dispatch(), 't', { ...base, fetch: cp.doFetch, exec: gateReadingFindings(record(), seen) })
    expect(cp.calls.some((c) => c.url.endsWith('/findings'))).toBe(false)
    expect(seen.args).not.toContain('--findings')
    const { ReconDispatchSchema } = await import('../src/recon-worker.js')
    expect(ReconDispatchSchema.parse({ ...dispatch(), findings: { count: 3, url: FINDINGS_URL } }).findings).toEqual({ count: 3, url: FINDINGS_URL })
  })

  describe("base's recon-repro: warn (neat#2475)", () => {
    // blast-radius carries a coverage note, which only the conditions-alone fallback strips, so "the rest, whole" shows.
    const advisoryRun = (advisory: string[], findings = [{ id: orders!, outcome: 'regressed' }]) => {
      const run = withRepro(findings)
      const conditions = run.verdict.conditions.map((c) => (c.name === 'blast-radius' ? { ...c, coverage: { note: '3 of 3 files' } } : c))
      return { ...run, verdict: { ...run.verdict, conditions }, advisory } as GateRunRecord
    }

    it('sends findingsAdvisory beside the outcomes only when the gate ran recon-repro as advisory', async () => {
      for (const [advisory, expected] of [[['recon-agent', 'recon-repro'], true], [['recon-agent'], undefined], [[], undefined]] as const) {
        const cp = fakeCp((c) => (c.url === FINDINGS_URL ? { status: 200, body: pass } : { status: 200, body: {} }))
        await runReconWorker(dispatch({ findings: { count: 2, url: FINDINGS_URL } }), 't', { ...base, fetch: cp.doFetch, exec: gateReadingFindings(advisoryRun([...advisory]), {}) })
        const terminal = cp.callbacks().at(-1)
        expect(terminal.findings, String(advisory)).toHaveLength(1)
        expect(terminal.findingsAdvisory, String(advisory)).toBe(expected)
        expect(terminal.conditions.map((c: { name: string }) => c.name)).toEqual(['blast-radius'])
      }
    })

    it('never sends it when the dispatch names no base', async () => {
      const cp = fakeCp((c) => (c.url === FINDINGS_URL ? { status: 200, body: pass } : { status: 200, body: {} }))
      await runReconWorker(dispatch({ baseCommit: undefined, findings: { count: 2, url: FINDINGS_URL } }), 't', { ...base, fetch: cp.doFetch, exec: gateReadingFindings(advisoryRun(['recon-repro']), {}) })
      const terminal = cp.callbacks().at(-1)
      expect(terminal.findings).toHaveLength(1)
      expect(terminal).not.toHaveProperty('findingsAdvisory')
    })

    it('never sends it without outcomes', async () => {
      const cp = fakeCp((c) => (c.url === FINDINGS_URL ? { status: 200, body: pass } : { status: 200, body: {} }))
      await runReconWorker(dispatch({ findings: { count: 2, url: FINDINGS_URL } }), 't', { ...base, fetch: cp.doFetch, exec: gateReadingFindings(advisoryRun(['recon-repro'], []), {}) })
      const terminal = cp.callbacks().at(-1)
      expect(terminal).not.toHaveProperty('findings')
      expect(terminal).not.toHaveProperty('findingsAdvisory')
    })

    it('drops it first on a 400, keeps the rest whole, and no later fallback carries it', async () => {
      // An older control plane: refuses the new field, takes everything else.
      const older = fakeCp((c) => {
        if (c.url === FINDINGS_URL) return { status: 200, body: pass }
        if (c.url.endsWith('rcn_abc') && c.body.includes('"findingsAdvisory"')) return { status: 400, body: {} }
        return { status: 200, body: {} }
      })
      expect(await runReconWorker(dispatch({ findings: { count: 2, url: FINDINGS_URL } }), 't', { ...base, fetch: older.doFetch, exec: gateReadingFindings(advisoryRun(['recon-repro']), {}) })).toBe(0)
      const sent = older.callbacks().filter((b) => b.completed)
      expect(sent).toHaveLength(2)
      expect(sent[0].findingsAdvisory).toBe(true)
      const { findingsAdvisory: _dropped, ...rest } = sent[0]
      expect(sent[1]).toEqual(rest)
      expect(sent[1].conditions[0].coverage).toEqual({ note: '3 of 3 files' })
      // A control plane that refuses more: every fallback after the first goes without it.
      const strict = fakeCp((c) => {
        if (c.url === FINDINGS_URL) return { status: 200, body: pass }
        if (c.url.endsWith('rcn_abc') && c.body.includes('"completed"') && !c.body.includes('"findings"')) return { status: 200, body: {} }
        return c.url.endsWith('rcn_abc') && c.body.includes('"completed"') ? { status: 400, body: {} } : { status: 200, body: {} }
      })
      await runReconWorker(dispatch({ findings: { count: 2, url: FINDINGS_URL } }), 't', { ...base, fetch: strict.doFetch, exec: gateReadingFindings(advisoryRun(['recon-repro']), {}) })
      const tries = strict.callbacks().filter((b) => b.completed)
      expect(tries.length).toBeGreaterThan(2)
      for (const t of tries.slice(1)) expect(t).not.toHaveProperty('findingsAdvisory')
    })
  })

  it('resends the verdict without the outcomes when the control plane answers 400 to them', async () => {
    const cp = fakeCp((c) => {
      if (c.url === FINDINGS_URL) return { status: 200, body: pass }
      if (c.url.endsWith('rcn_abc') && c.body.includes('"findings"')) return { status: 400, body: {} }
      return { status: 200, body: {} }
    })
    const out = withRepro([{ id: orders!, outcome: 'not-reproduced' }])
    const code = await runReconWorker(dispatch({ findings: { count: 2, url: FINDINGS_URL } }), 't', { ...base, fetch: cp.doFetch, exec: gateReadingFindings(out, {}) })
    expect(code).toBe(0)
    const terminals = cp.callbacks().filter((b) => b.completed)
    expect(terminals[0].findings).toEqual([{ id: orders, outcome: 'not-reproduced' }])
    expect(terminals.at(-1)).not.toHaveProperty('findings')
    expect(terminals.at(-1).conditions).toEqual([{ name: 'blast-radius', status: 'pass', source: 'oracle' }])
  })
})

describe('the findings fetch and callback, hardened (recon-worker.md rule 12)', () => {
  const FINDINGS_URL = 'https://cp.test/internal/recon/runs/rcn_abc/findings'
  const finding = (p: string) => ({ code: 'server-error' as const, nodes: [], steps: [{ name: 'open', request: { method: 'GET', path: p } }] })
  const pass = { findings: [finding('/orders')] }
  const id = reconFindingId(pass.findings[0]!)
  const UI_FLOWS = {
    flows: [{ name: 'add-todo', platform: 'web', steps: 3, start: '/', reach: ['POST /api/todos'], picked: 'selected', outcome: 'passed', base: { status: 'passed' }, head: { status: 'passed' }, anchors: [] }],
    flowsLeftOut: 0, skipped: [], skippedLeftOut: 0, drafts: [], draftsLeftOut: 0,
  }
  const gate = (out: GateRunRecord, seen: { args?: readonly string[] } = {}): ExecFn => async (cmd, args) => {
    if (cmd === 'git') return { code: 0, stdout: '', timedOut: false }
    seen.args = args
    return { code: 1, stdout: JSON.stringify(out), timedOut: false }
  }
  const replayed = (extra: Partial<GateRunRecord> = {}) =>
    record({ sandbox: { 'recon-repro': { outcome: 'judged', findings: [{ id, code: 'server-error', outcome: 'regressed', failing: [] }] } }, ...extra })

  it('drops the outcomes last: a control plane that refuses uiFlows still gets them', async () => {
    const cp = fakeCp((c) => {
      if (c.url === FINDINGS_URL) return { status: 200, body: pass }
      if (c.url.endsWith('rcn_abc') && c.body.includes('"completed"') && c.body.includes('uiFlows')) return { status: 400, body: {} }
      return { status: 200, body: {} }
    })
    const out = replayed({ sandbox: { 'ui-replay': UI_FLOWS, 'recon-repro': { outcome: 'judged', findings: [{ id, code: 'server-error', outcome: 'regressed', failing: [] }] } } as never })
    expect(await runReconWorker(dispatch({ findings: { count: 1, url: FINDINGS_URL } }), 't', { ...base, fetch: cp.doFetch, exec: gate(out) })).toBe(0)
    const terminals = cp.callbacks().filter((b) => b.completed)
    expect(terminals[0].uiFlows).toBeDefined()
    expect(terminals.at(-1).uiFlows).toBeUndefined()
    expect(terminals.at(-1).findings).toEqual([{ id, outcome: 'regressed' }])
  })

  it('fetches only from the callback origin, never following a redirect, and with the credential nowhere else', async () => {
    const cp = fakeCp(() => ({ status: 200, body: pass }))
    const seen: { args?: readonly string[] } = {}
    await runReconWorker(dispatch({ findings: { count: 1, url: 'https://elsewhere.test/findings' } }), 'rcw_secret', { ...base, fetch: cp.doFetch, exec: gate(record(), seen) })
    expect(cp.calls.some((c) => c.url.startsWith('https://elsewhere.test'))).toBe(false)
    expect(seen.args).not.toContain('--findings')
    let init: RequestInit | undefined
    const spy = (async (url: string, i: RequestInit) => {
      if (url === FINDINGS_URL) init = i
      return cp.doFetch(url, i)
    }) as unknown as typeof fetch
    await runReconWorker(dispatch({ findings: { count: 1, url: FINDINGS_URL } }), 't', { ...base, fetch: spy, exec: gate(record()) })
    expect(init?.redirect).toBe('error')
  })

  it('replays nothing of an answer over the size cap', async () => {
    const big = { findings: [{ ...finding('/x'), nodes: ['n'.repeat(400)] }] }
    const huge = JSON.stringify(big).padEnd(FINDINGS_MAX_BYTES + 10, ' ')
    const doFetch = (async (url: string, i: RequestInit) => (url === FINDINGS_URL ? new Response(huge, { status: 200 }) : fakeCp().doFetch(url, i))) as unknown as typeof fetch
    const seen: { args?: readonly string[] } = {}
    await runReconWorker(dispatch({ findings: { count: 1, url: FINDINGS_URL } }), 't', { ...base, fetch: doFetch, exec: gate(record(), seen) })
    expect(seen.args).not.toContain('--findings')
  })

  it('still sends a terminal callback for a repository named findings.json', async () => {
    const cp = fakeCp((c) => (c.url === FINDINGS_URL ? { status: 200, body: pass } : { status: 200, body: {} }))
    const seen: { args?: readonly string[] } = {}
    const code = await runReconWorker(dispatch({ repo: { owner: 'acme', name: 'findings.json' }, findings: { count: 1, url: FINDINGS_URL } }), 't', { ...base, fetch: cp.doFetch, exec: gate(replayed(), seen) })
    expect(code).toBe(0)
    expect(seen.args).toContain('--findings')
    expect(cp.callbacks().at(-1)).toMatchObject({ completed: true, findings: [{ id, outcome: 'regressed' }] })
  })
})

describe('findingOutcomesOf (recon-worker.md rule 12)', () => {
  it('keeps fetched ids once, with an outcome from the closed set, and nothing from a run without the replay', () => {
    const r = record({ sandbox: { 'recon-repro': { findings: [{ id: 'finding:aaaaaaaaaaaa', outcome: 'refused' }, { id: 'finding:bbbbbbbbbbbb', outcome: 'flaky' }] } } })
    expect(findingOutcomesOf(r, new Set(['finding:aaaaaaaaaaaa', 'finding:bbbbbbbbbbbb']))).toEqual([{ id: 'finding:aaaaaaaaaaaa', outcome: 'refused' }])
    expect(findingOutcomesOf(record(), new Set(['finding:aaaaaaaaaaaa']))).toEqual([])
  })
})

describe("the failed tests' names on the callback (rule 6, neat#2580)", () => {
  const flipped = { name: 'tests', status: 'unknown', reason: 'quarantined', detail: 'tests failed; run again, they passed. Failed the first time: `x`' }
  const withTests = (evidence: unknown, condition: Record<string, unknown> = flipped) =>
    record({ advisory: [], verdict: { conditions: [condition], findings: [], passed: false } as never, sandbox: { tests: evidence } as never })
  const sent = (evidence: unknown, condition?: Record<string, unknown>) => conditionsOf(withTests(evidence, condition))[0]!.failedTests

  it("names the first run's on a check that failed once and then passed", () => {
    expect(conditionsOf(withTests({ outcome: 'quarantined', failedTests: { names: ['cart > adds an item'] }, rerun: { outcome: 'passed' } }))).toEqual([
      { name: 'tests', status: 'unknown', source: 'oracle', reason: 'quarantined', failedTests: { names: ['cart > adds an item'] } },
    ])
  })

  it('names those that failed both times on a fail, and the first run\'s when the two share none', () => {
    const fail = { name: 'tests', status: 'fail', detail: 'x' }
    expect(sent({ failedTests: { names: ['a', 'b'] }, rerun: { outcome: 'failed', failedTests: { names: ['b', 'c'] } } }, fail)).toEqual({ names: ['b'] })
    expect(sent({ failedTests: { names: ['a'] }, rerun: { outcome: 'failed', failedTests: { names: ['c'] } } }, fail)).toEqual({ names: ['a'] })
    // Names left out count too, as many as both runs left out.
    expect(sent({ failedTests: { names: ['a', 'b'], leftOut: 2 }, rerun: { outcome: 'failed', failedTests: { names: ['b'], leftOut: 1 } } }, fail)).toEqual({ names: ['b'], more: 1 })
    expect(sent({ failedTests: { names: ['b'], leftOut: 1 }, rerun: { outcome: 'failed', failedTests: { names: ['b'] } } }, fail)).toEqual({ names: ['b'] })
  })

  it('sends 3 names of 80 characters with nothing in them that could link, mention or format, and counts the rest', () => {
    const got = sent({ failedTests: { names: ['x'.repeat(200), 'by @octocat `<b>` https://evil.test', 'c', 'd', 'e'], leftOut: 2, cut: true } })!
    expect(got).toEqual({ names: [`${'x'.repeat(77)}...`, 'by octocat b> https evil.test', 'c'], more: 4, cut: true })
  })

  it('leaves out whole, and counts, a name that may hold a credential, whether the evidence was checked before or not', async () => {
    const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
    const body = 'a1B2'.repeat(9)
    const secrets: [string, string][] = [
      [`logs in with ghp_${body}`, body],
      [`uses ${'AKIA'}ABCDEFGHIJKLMNOP`, 'ABCDEFGHIJKLMNOP'],
      [`reads ${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: '1234567890' })}.c2lnbmF0dXJlc2lnbmF0dXJl`, 'eyJ'],
      ['opens postgres://admin:hunter2secret@db.internal/x', 'hunter2'],
      ['opens admin:hunter2@db/x', 'hunter2'],
      ['logs in as admin:hunter2secret', 'hunter2'],
      ['sends DB_PASSWORD=hunter2secret', 'hunter2'],
      ['logs in as `admin:hunter2secret`', 'hunter2'],
      ['logs in as [admin:hunter2secret]', 'hunter2'],
      ['logs in as {admin:hunter2secret}', 'hunter2'],
      ['logs in as <admin:hunter2secret>', 'hunter2'],
      ['logs in,admin:hunter2secret', 'hunter2'],
      ['logs in as admin:letmein', 'letmein'],
      ['logs in as admin:p/ss:w0rd', 'w0rd'],
      ['logs in as admin%3Ahunter2', 'hunter2'],
      ['connects to redis://:hunter2secret@cache.internal:6379', 'hunter2'],
      ['connects to redis://:hunter2@cache', 'hunter2'],
      ['connects to postgres://admin:p@ss/w0rd@db/x', 'w0rd'],
      ['calls https://hunter2secret@host/x', 'hunter2'],
      ['posts to /login:hunter2', 'hunter2'],
      ['posts to /login:Summer-2024', 'Summer'],
      ['posts to /login:hunter-2', 'hunter'],
      ['posts to /login:correct(horse)9', 'horse'],
      ['posts to /admin:Hunter~2secret', '2secret'],
      ['sends DB_PASS=hunter2', 'hunter2'],
      ['sends user=admin pass=hunter2', 'hunter2'],
      ['sends {"user": "admin", "pass": "hunter2"}', 'hunter2'],
      ['sends dbPass=hunter2', 'hunter2'],
      ['sends pw=hunter2', 'hunter2'],
      ['runs at 12:30:hunter2', 'hunter2'],
      ['runs localhost:hunter2', 'hunter2'],
      ['tests/a.py::test_x:hunter2', 'hunter2'],
      ['signs in with password: hunter2', 'hunter2'],
      [`reads x_ghp_${body}`, body],
    ]
    for (const [name, secret] of secrets) {
      // As a runner prints it, through NEAT's own reading, and straight into the record.
      for (const evidence of [failedTests(`not ok 1 - ${name}\n`), { names: [name] }]) {
        const cp = fakeCp()
        await runReconWorker(dispatch(), 't', {
          fetch: cp.doFetch, now: () => T0, cliEntry: '/cli.js', err: () => undefined,
          readSubject: async () => ({ commit: HEAD, subjectDigest: 'sha256:dig' }) as never, exec: gitAndGate({ stdout: JSON.stringify(withTests({ failedTests: evidence })) }),
        })
        const { conditions } = cp.callbacks().find((b) => b.completed)
        expect(conditions[0].failedTests, name).toEqual({ names: [], more: 1 })
        expect(JSON.stringify(cp.callbacks()), name).not.toContain(secret)
      }
    }
  })

  it('keeps the names tests really have', () => {
    for (const n of ['tests/test_cart.py::test_adds_item_2_times', 'src/cart.test.ts > cart > adds 2 items', 'GET /orders/:id returns 404', 'node:test runs', 'listens on localhost:3000', 'GET /users:id', 'cart: adds an item', 'opens at 12:30', 'parses 2026-12-28T12:30:00Z', 'fails at src/cart.ts:12:5', 'password: must be long', 'GET /orders/:id/items/:itemId', 'GET /flights/:from-:to', 'GET /files/:name.json', 'GET /v1/:id/v2/x', 'bypass: 3 ways', 'passes: 2 items', 'हिन्दी में दिखाता है'])
      expect(sent({ failedTests: { names: [n] } }), n).toEqual({ names: [n] })
    expect(sent({ failedTests: { names: ['admin:hunter2', 'cart: adds an item', 'c', 'd', 'e'], leftOut: 1 } })).toEqual({ names: ['cart: adds an item', 'c', 'd'], more: 3 })
    expect(sent({ failedTests: { names: ['\u3164\u3164'] } })).toBeUndefined()
  })

  it('sends none on a pass, on another check, or when the evidence names none or is not that shape', () => {
    const named = { failedTests: { names: ['a'] } }
    expect(sent(named, { name: 'tests', status: 'pass', detail: 'x' })).toBeUndefined()
    expect(sent(named, { name: 'routes', status: 'fail', detail: 'x' })).toBeUndefined()
    for (const e of [undefined, null, {}, { failedTests: { names: [] } }, { failedTests: { names: ['@@'] } }, { failedTests: { names: [1] } }, { failedTests: 'a' }]) expect(sent(e), JSON.stringify(e)).toBeUndefined()
  })

  it('reaches the control plane, and an older one that refuses it still gets the reason and the verdict', async () => {
    const run = withTests({ failedTests: { names: ['cart > adds an item'] }, rerun: { outcome: 'passed' } })
    const deliver = async (cp: ReturnType<typeof fakeCp>) => {
      const code = await runReconWorker(dispatch(), 't', {
        fetch: cp.doFetch, now: () => T0, cliEntry: '/cli.js', err: () => undefined,
        readSubject: async () => ({ commit: HEAD, subjectDigest: 'sha256:dig' }) as never, exec: gitAndGate({ stdout: JSON.stringify(run) }),
      })
      expect(code).toBe(0)
      return cp.callbacks().filter((b) => b.completed)
    }
    expect((await deliver(fakeCp())).at(-1).conditions).toEqual([{ name: 'tests', status: 'unknown', source: 'oracle', reason: 'quarantined', failedTests: { names: ['cart > adds an item'] } }])
    const older = await deliver(fakeCp((c) => (/"failedTests"/.test(c.body) && c.url.endsWith('rcn_abc') ? { status: 400, body: { error: 'invalid recon request' } } : { status: 200, body: {} })))
    expect(older).toHaveLength(2)
    expect(older.at(-1).conditions).toEqual([{ name: 'tests', status: 'unknown', source: 'oracle', reason: 'quarantined' }])
  })
})
