import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { QaCase } from '@neat.is/types'
import { makeGraph } from '../src/graph.js'
import type { GateContext } from '../src/gate-providers.js'
import { faultsServed, gradeCase } from '../src/sandbox/cases-grade.js'
import { rowsWritten } from '../src/sandbox/case-rows.js'
import { caseHosts, casesForBase, holdAgainstBase, quietLog, readCases, runCase, sandboxCasesProvider, stubCasePayload, LOG_CAP_MS, LOG_EFFECTS_FLOOR_MS } from '../src/sandbox/cases-provider.js'
import { spawnExec, type Exec } from '../src/sandbox/docker.js'
import type { StubLogRow } from '../src/sandbox/stub-server.js'

// The `cases` condition (sandbox-qa.md section 9). The grader is pure; the provider's paths
// that need no boot run here, and the booted run is the Docker e2e.

const base = (over: Partial<QaCase> = {}): QaCase => ({ name: 'charge', request: { method: 'POST', path: '/checkout' }, ...over }) as QaCase
const ok = { status: 200, contains: null } as const
const row = (over: Partial<StubLogRow>): StubLogRow => ({ host: 'api.stripe.com', method: 'POST', path: '/v1/charges', status: 200, ms: 1, ...over })

describe('gradeCase', () => {
  it('passes when the expectation holds and every fault was served', () => {
    const k = base({ faults: [{ host: 'api.stripe.com', method: 'POST', path: '/v1/{x}', fault: '429' }] })
    expect(gradeCase({ kase: k, response: ok, rows: [row({ status: 429, fault: '429' })] })).toMatchObject({ status: 'pass' })
  })

  it('is unknown, fault-unproven, when the log never shows the fault served: never a pass', () => {
    const k = base({ faults: [{ host: 'api.stripe.com', fault: '500' }] })
    expect(gradeCase({ kase: k, response: ok, rows: [] })).toMatchObject({ status: 'unknown', reason: 'fault-unproven' })
    // Served on another host, or another method than narrowed, doesn't count.
    expect(gradeCase({ kase: k, response: ok, rows: [row({ host: 'hooks.slack.com', fault: '500' })] }).status).toBe('unknown')
    const narrowed = base({ faults: [{ host: 'api.stripe.com', method: 'GET', fault: '500' }] })
    expect(gradeCase({ kase: narrowed, response: ok, rows: [row({ fault: '500', status: 500 })] }).status).toBe('unknown')
  })

  it('names the faults a case held under, and lists each with whether it was served', () => {
    const k = base({ faults: [{ host: 'api.stripe.com', method: 'POST', path: '/v1/{x}', fault: '429' }, { host: 'api.mail.test', fault: 'timeout' }] })
    const rows = [row({ fault: '429', status: 429 })]
    expect(faultsServed(k, rows).map((f) => [f.fault, f.served])).toEqual([['429', true], ['timeout', false]])
    const one = base({ faults: [k.faults![0]!] })
    expect(gradeCase({ kase: one, response: ok, rows })).toMatchObject({ status: 'pass', detail: 'held under 429 on POST api.stripe.com /v1/{x}' })
  })

  it('fails on the expectation once the faults were served', () => {
    const k = base({ expect: { status: 503 }, faults: [{ host: 'api.stripe.com', fault: '500' }] })
    expect(gradeCase({ kase: k, response: ok, rows: [row({ status: 500, fault: '500' })] })).toMatchObject({ status: 'fail' })
  })

  it('counts each effect on its own, exactly and atMost', () => {
    const k = base({ effects: [{ host: 'api.stripe.com', method: 'POST', path: '/v1/charges', exactly: 1 }, { host: 'api.stripe.com', method: 'POST', path: '/v1/{x}', atMost: 1 }] })
    const both = row({ effects: [{ effect: 0 }, { effect: 1 }] })
    expect(gradeCase({ kase: k, response: ok, rows: [both] }).status).toBe('pass')
    const twice = gradeCase({ kase: k, response: ok, rows: [both, both] })
    expect(twice).toMatchObject({ status: 'fail' })
    expect(twice.detail).toContain('POST api.stripe.com /v1/charges was called 2 times, expected exactly 1')
    expect(twice.detail).not.toContain('/v1/charges/')
  })

  it('compares recipients as hashes, distinct and exact values, and never echoes one', () => {
    const k = base({ effects: [{ host: 'api.stripe.com', method: 'POST', path: '/v1/charges', recipients: { fields: ['to'], distinct: 2, values: ['a@x.io', 'b@x.io'] } }] })
    const rows = [row({ effects: [{ effect: 0, recipients: ['h1'] }] }), row({ effects: [{ effect: 0, recipients: ['h2', 'h1'] }] })]
    expect(gradeCase({ kase: k, response: ok, rows, expected: new Map([[0, ['h1', 'h2']]]) }).status).toBe('pass')
    const wrong = gradeCase({ kase: k, response: ok, rows, expected: new Map([[0, ['h1', 'h3']]]) })
    expect(wrong).toMatchObject({ status: 'fail' })
    expect(wrong.detail).not.toMatch(/@|h1|h2|h3/)
    expect(gradeCase({ kase: k, response: ok, rows, expected: new Map() }).status).toBe('unknown')
  })

  it('is unknown, stub-unread-body, when a body could not be read, but its call still counts', () => {
    const k = base({ effects: [{ host: 'api.stripe.com', method: 'POST', path: '/v1/charges', exactly: 1, recipients: { fields: ['to'], distinct: 1 } }] })
    expect(gradeCase({ kase: k, response: ok, rows: [row({ effects: [{ effect: 0, recipientsUnread: true }] })] })).toMatchObject({ status: 'unknown', reason: 'stub-unread-body' })
    // The count is still judged: two calls against exactly 1 fails.
    const two = row({ effects: [{ effect: 0, recipientsUnread: true }] })
    expect(gradeCase({ kase: k, response: ok, rows: [two, two] }).status).toBe('fail')
  })
})

describe('sandboxCasesProvider without a boot', () => {
  const dirs: string[] = []
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
  })
  async function checkouts(baseQa: unknown, headQa: unknown): Promise<GateContext> {
    const mk = async (qa: unknown) => {
      const d = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-cases-'))
      dirs.push(d)
      if (qa !== undefined) {
        await fs.mkdir(path.join(d, '.neat'))
        await fs.writeFile(path.join(d, '.neat', 'qa.json'), typeof qa === 'string' ? qa : JSON.stringify(qa))
      }
      return d
    }
    return { baseDir: await mk(baseQa), headDir: await mk(headQa), baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] }
  }
  const neverDocker = async () => { throw new Error('no Docker in this test') }

  it('reads base cases then head ones, so a change can only add', async () => {
    const ctx = await checkouts({ cases: [base({ name: 'a' })] }, { cases: [base({ name: 'a' }), base({ name: 'b' })] })
    const r = await readCases(ctx.baseDir, ctx.headDir)
    expect(r.ok && r.cases.map((c) => c.name)).toEqual(['a', 'b'])
  })

  it('passes with a note when no case is declared, and is unknown on a malformed QA file', async () => {
    const p = sandboxCasesProvider({ exec: neverDocker })
    expect(await p.run(await checkouts(undefined, { steps: [] }))).toMatchObject({ status: 'pass', coverage: { note: 'none declared, not applicable', empty: 'nothing-to-check' } })
    expect((await p.run(await checkouts(undefined, '{ not json'))).status).toBe('unknown')
  })

  it('is unknown, naming the case, when its faults overlap', async () => {
    const k = base({ name: 'double', faults: [{ host: 'api.stripe.com', fault: '500' }, { host: 'API.stripe.com', method: 'POST', fault: '429' }] })
    const r = await sandboxCasesProvider({ exec: neverDocker }).run(await checkouts(undefined, { cases: [k] }))
    expect(r).toMatchObject({ status: 'unknown' })
    expect(r.detail).toContain('double')
  })
})

describe('reading the stub log once quiet (sandbox-qa.md section 9)', () => {
  const clock = () => {
    let t = 0
    return { now: () => t, sleep: async (ms: number) => void (t += ms) }
  }

  it('waits for a call the app makes after responding, then reads', async () => {
    const c = clock()
    // The email arrives 300 ms after the answer.
    const r = await quietLog(async () => (c.now() >= 300 ? [row({})] : []), c)
    expect(r).toMatchObject({ settled: true })
    expect(r!.rows).toHaveLength(1)
    expect(c.now()).toBeGreaterThanOrEqual(800)
  })

  it('gives up at 5 s when rows keep arriving', async () => {
    const c = clock()
    const r = await quietLog(async () => Array.from({ length: Math.floor(c.now() / 100) }, () => row({})), c)
    expect(r).toMatchObject({ settled: false })
    expect(c.now()).toBeLessThanOrEqual(LOG_CAP_MS + 100)
  })

  it("doesn't take its own slow reading for rows still arriving", async () => {
    const c = clock()
    const slow = (rows: () => StubLogRow[]) => async () => {
      await c.sleep(3500)
      return rows()
    }
    expect(await quietLog(slow(() => [row({})]), c, LOG_EFFECTS_FLOOR_MS)).toMatchObject({ settled: true, rows: [row({})] })
    // The same slow machine with rows that do keep arriving is still unsettled.
    expect(await quietLog(slow(() => Array.from({ length: Math.floor(c.now() / 100) }, () => row({}))), c, LOG_EFFECTS_FLOOR_MS)).toMatchObject({ settled: false })
  })
})

describe('recipient values never leave the run on a command line', () => {
  it('strips expected values from the case payload', () => {
    const k = base({ effects: [{ host: 'api.stripe.com', method: 'POST', path: '/v1/emails', recipients: { fields: ['to'], values: ['secret@x.io'] } }] })
    expect(JSON.stringify(stubCasePayload(k))).not.toContain('secret@x.io')
    expect(stubCasePayload(k)).toMatchObject({ effects: [{ recipients: { fields: ['to'] } }] })
  })

  it('sends them to the stub on stdin only, and an unsettled case is unknown, not fail', async () => {
    const calls: Array<{ args: string[]; input?: string }> = []
    let logs = 0
    const exec: Exec = async (_cmd, args, opts) => {
      calls.push({ args, ...(opts.input !== undefined ? { input: opts.input } : {}) })
      const ok = (stdout: string) => ({ code: 0, timedOut: false, stdout, stderr: '', durationMs: 1 })
      if (args.includes('log')) return ok(JSON.stringify({ rows: logs++ < 1 ? [] : [row({ path: '/v1/emails', effects: [{ effect: 0, recipients: ['h'] }] })] }))
      if (args.includes('hash')) return ok(JSON.stringify({ hashes: ['h'] }))
      return ok('{"ok":true}')
    }
    let t = 0
    const k = base({ effects: [{ host: 'api.stripe.com', method: 'POST', path: '/v1/emails', exactly: 1, recipients: { fields: ['to'], values: ['secret@x.io'] } }] })
    const r = await runCase(exec, 'stub', k, async () => ({ status: 200, contains: null }), { now: () => t, sleep: async (ms) => void (t += ms) })
    expect(r.status).toBe('pass')
    for (const c of calls) expect(c.args.join(' ')).not.toContain('secret@x.io')
    const hash = calls.find((c) => c.args.includes('hash'))!
    expect(hash.args).toContain('-i')
    expect(hash.input).toContain('secret@x.io')
  })

  it('spawnExec writes input to stdin', async () => {
    const r = await spawnExec('cat', [], { timeoutMs: 10_000, input: 'on stdin' })
    expect(r.stdout).toBe('on stdin')
  })
})

describe('a truncated stub log (sandbox-qa.md section 9)', () => {
  it('makes the case unknown, never a pass, even when the rows it kept would pass', async () => {
    const exec: Exec = async (_cmd, args) => ({
      code: 0, timedOut: false, stderr: '', durationMs: 1,
      stdout: args.includes('log') ? JSON.stringify({ rows: [row({ status: 500, fault: '500' })], truncated: true }) : '{"ok":true}',
    })
    let t = 0
    const k = base({ faults: [{ host: 'api.stripe.com', fault: '500' }] })
    const r = await runCase(exec, 'stub', k, async () => ({ status: 200, contains: null }), { now: () => t, sleep: async (ms) => void (t += ms) })
    expect(r).toMatchObject({ status: 'unknown', detail: 'the stub log was truncated' })
  })
})

describe('the 2 s floor for side effects (sandbox-qa.md section 9)', () => {
  it('counts a call the app makes 1.2 s after answering', async () => {
    let t = 0
    const r = await quietLog(async () => (t >= 1200 ? [row({})] : []), { now: () => t, sleep: async (ms) => void (t += ms) }, LOG_EFFECTS_FLOOR_MS)
    expect(r).toMatchObject({ settled: true })
    expect(r!.rows).toHaveLength(1)
    expect(t).toBeGreaterThanOrEqual(LOG_EFFECTS_FLOOR_MS + 500)
  })

  it('reads a faults-only case at once, with no wait', async () => {
    let t = 0
    let reads = 0
    const exec: Exec = async (_c, args) => {
      if (args.includes('log')) reads++
      return { code: 0, timedOut: false, stderr: '', durationMs: 1, stdout: args.includes('log') ? JSON.stringify({ rows: [row({ status: 500, fault: '500' })] }) : '{"ok":true}' }
    }
    const k = base({ faults: [{ host: 'api.stripe.com', fault: '500' }] })
    const r = await runCase(exec, 'stub', k, async () => ({ status: 200, contains: null }), { now: () => t, sleep: async (ms) => void (t += ms) })
    expect(r.status).toBe('pass')
    expect(t).toBe(0)
    expect(reads).toBe(1)
  })
})

describe('a case that fails on head is held against base (sandbox-qa.md section 9, neat-infra#485)', () => {
  const judged = (name: string, status: 'pass' | 'fail' | 'unknown', over: Partial<QaCase> = {}) => ({ kase: base({ name, ...over }), result: { name, status, detail: `${name} ${status}` } })

  it('stays a fail only when base passes it', () => {
    const [j] = holdAgainstBase([judged('a', 'fail')], () => ({ name: 'a', status: 'pass', detail: 'held' }))
    expect(j!.result).toEqual({ name: 'a', status: 'fail', detail: 'a fail; it passes on base', base: { status: 'pass' } })
  })

  it('is unknown, failing-on-base, when base fails it too: never a pass, never a fail', () => {
    const [j] = holdAgainstBase([judged('a', 'fail')], () => ({ name: 'a', status: 'fail', detail: 'x' }))
    expect(j!.result).toMatchObject({ status: 'unknown', reason: 'failing-on-base', base: { status: 'fail' } })
  })

  it("takes base's reason when base couldn't decide it", () => {
    const [j] = holdAgainstBase([judged('a', 'fail')], () => ({ name: 'a', status: 'unknown', reason: 'build-failed', detail: 'no image' }))
    expect(j!.result).toMatchObject({ status: 'unknown', reason: 'build-failed', base: { status: 'unknown', reason: 'build-failed' } })
    const [n] = holdAgainstBase([judged('a', 'fail')], () => ({ name: 'a', status: 'unknown', detail: 'no result' }))
    expect(n!.result.reason).toBe('sandbox-unavailable')
  })

  it("never asks base about a case head passed or couldn't decide", () => {
    const head = [judged('a', 'pass'), judged('b', 'unknown')]
    expect(holdAgainstBase(head, () => { throw new Error('base asked') })).toEqual(head)
    expect(casesForBase(head)).toEqual([])
  })

  it('runs every app case on base when one failed, since they share state, and only the failing n8n ones', () => {
    const head = [judged('w1', 'pass', { service: 'n8n' }), judged('w2', 'fail', { service: 'n8n' }), judged('a', 'pass'), judged('b', 'fail')]
    expect(casesForBase(head).map((c) => c.name)).toEqual(['w2', 'a', 'b'])
    expect(casesForBase(head.slice(0, 3)).map((c) => c.name)).toEqual(['w2'])
  })
})

describe('rows a case wrote (sandbox-qa.md section 9, neat-infra#488)', () => {
  const db = { container: 'db', target: { user: 'neat', database: 'neat' } }
  const orders = base({ rows: [{ table: 'orders', exactly: 1 }] })

  it('fails a case that skipped its write or wrote twice, and passes the count it named', () => {
    expect(gradeCase({ kase: orders, response: ok, rows: [], written: [1] }).status).toBe('pass')
    expect(gradeCase({ kase: orders, response: ok, rows: [], written: [0] })).toMatchObject({ status: 'fail', detail: '0 rows were written to orders, expected exactly 1' })
    expect(gradeCase({ kase: orders, response: ok, rows: [], written: [2] }).status).toBe('fail')
    const capped = base({ rows: [{ table: 'orders', atMost: 1 }] })
    expect(gradeCase({ kase: capped, response: ok, rows: [], written: [0] }).status).toBe('pass')
    expect(gradeCase({ kase: capped, response: ok, rows: [], written: [2] }).status).toBe('fail')
  })

  it('never reads a count it could not take as zero', () => {
    const none = base({ rows: [{ table: 'ordrs', atMost: 5 }] })
    expect(gradeCase({ kase: none, response: ok, rows: [], written: ['no-table'] })).toMatchObject({ status: 'unknown', reason: 'no-runtime-plan' })
    expect(gradeCase({ kase: none, response: ok, rows: [], written: ['unreadable'] })).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect(gradeCase({ kase: none, response: ok, rows: [] })).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
  })

  it('is unknown, the repo side, when the run has no seeded database, and never sends the request', async () => {
    const r = await runCase(async () => { throw new Error('nothing to run') }, 'stub', orders, async () => { throw new Error('sent') })
    expect(r).toMatchObject({ status: 'unknown', reason: 'no-runtime-plan' })
    expect(r.detail).toContain('testData.database: seeded')
  })

  it("takes the snapshot before the request, waits for a late write, and keeps psql's SQL on stdin", async () => {
    let t = 0
    const order: string[] = []
    const exec: Exec = async (_cmd, args, opts) => {
      const answer = (stdout: string) => ({ code: 0, timedOut: false, stdout, stderr: '', durationMs: 1 })
      if (args.includes('psql')) {
        expect(args.join(' ')).not.toMatch(/SELECT|orders/)
        if (opts.input!.includes('txid_current_snapshot')) { order.push('snapshot'); return answer('10:12:10\n') }
        expect(opts.input).toContain(`FROM "orders"`)
        expect(opts.input).toContain(`'10:12:10'::txid_snapshot`)
        // The row lands 2.2 s after the answer.
        return answer(t >= 2200 ? '1\n' : '0\n')
      }
      return answer(args.includes('log') ? '{"rows":[]}' : '{"ok":true}')
    }
    const send = async () => { order.push('request'); return { status: 200, contains: null } }
    const r = await runCase(exec, 'stub', orders, send, { now: () => t, sleep: async (ms) => void (t += ms) }, undefined, db)
    expect(r.status, r.detail).toBe('pass')
    expect(order).toEqual(['snapshot', 'request'])
  })

  it('tells a missing table from a count that failed', async () => {
    const answers = (missing: string): Exec => async (_c, _a, opts) => ({ code: opts.input!.includes('to_regclass') ? 0 : 1, timedOut: false, stdout: missing, stderr: '', durationMs: 1 })
    expect(await rowsWritten(answers('t'), db, '1:1:', 'orders')).toBe('no-table')
    expect(await rowsWritten(answers('f'), db, '1:1:', 'orders')).toBe('unreadable')
  })
})

describe('the hosts a case names (sandbox-qa.md section 8, neat-infra#486)', () => {
  it('are the ones its faults and side effects do, once each', () => {
    const cases = [base({ faults: [{ host: 'API.mail.test', fault: '429' }] }), base({ effects: [{ host: 'api.mail.test', method: 'POST', path: '/x', atMost: 1 }, { host: 'hooks.chat.test', method: 'POST', path: '/y', exactly: 0 }] })]
    expect(caseHosts(cases)).toEqual(['api.mail.test', 'hooks.chat.test'])
    expect(caseHosts([base()])).toEqual([])
  })
})
