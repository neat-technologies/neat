import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType, type CaseTarget, type CasesEvidence, type GateUnknownReason, type QaCase } from '@neat.is/types'
import type { AppAnswer, GateConditionProvider, GateContext, GateProviderBody, GateProviderResult } from '../gate-providers.js'
import { findComposeFile, readComposeServices } from '../extract/shared.js'
import type { NeatGraph } from '../graph.js'
import { bootFailureReason, withSandboxedApp, type AppRequest, type AppResponse, type BeforeStart } from './app.js'
import { bootCompose, notReadyText, type ServiceState } from './compose-boot.js'
import { composeRootService, planComposeBoot } from './compose-plan.js'
import { COMPOSE_OUTSIDE_REPO, driverSend } from './compose-run.js'
import { leavesRepository } from './context.js'
import { caseFlow } from './case-flow.js'
import { faultsServed, gradeCase, type CaseResult } from './cases-grade.js'
import { rowsSnapshot, rowsWritten, type CaseDatabase, type RowCount } from './case-rows.js'
import { buildImage, createInternalNetwork, DEFAULT_LIMITS, removeBuild, removeNetwork, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { namesAppStart, namesCompose, readQaConfig } from './qa-config.js'
import { overlappingFaults, planStub } from './stub-plan.js'
import { STUB_LIMITS, startStub, stubControlArgs, trustLayerDockerfile } from './stub-container.js'
import type { StubLogRow } from './stub-server.js'
import { readStubFixtures } from './stubs.js'
import { declaredAnswers, toRequest } from './steps-provider.js'
import { isN8nCase, N8N_SERVICE, runN8nCases, type WorkflowTrigger } from './n8n-cases.js'
import { n8nWorkflows } from './n8n-plan.js'
import { loadSeed, POSTGRES_SERVICE, readSeededDatabase, startSeededPostgres, topologyDatabase } from './seeded-postgres.js'

// The `cases` condition (sandbox-qa.md section 9). Cases come from base's QA file then head's,
// so a change can't drop or loosen a base case. The app (or the compose topology, section 7)
// is booted beside the stub (section 8), on one internal network, with the run's CA trusted.
// Cases run one at a time: each starts its faults and effects in the stub, sends its request,
// reads the stub log back, and is graded. A case whose flow has a service that isn't ready is
// unknown with that service's reason. A case that fails on head is then run on base, and fails the
// change only when base passes it (neat-infra#485).

export interface SandboxCasesOptions {
  exec?: Exec
  limits?: SandboxLimits
}

/** What `cases` keeps in the run's `sandbox` section (sandbox-qa.md section 5): `CasesEvidence`. */
export type SandboxCasesEvidence = CasesEvidence

/** Where a case went (sandbox-qa.md sections 9 and 10). A webhook case's path is never kept. */
export function caseTarget(c: QaCase): CaseTarget {
  if (c.workflow !== undefined) return { kind: 'workflow', workflow: c.workflow }
  if (isN8nCase(c)) return { kind: 'webhook' }
  return c.service !== undefined ? { kind: 'service', service: c.service } : { kind: 'app' }
}

const STATE_REASON: Record<Exclude<ServiceState, 'ready'>, GateUnknownReason> = {
  'build-failed': 'build-failed',
  'layer-failed': 'sandbox-unavailable',
  'outside-repo': 'sandbox-unavailable',
  'repo-timeout': 'repo-timeout',
  'service-exited': 'service-exited',
  'user-refused': 'sandbox-unavailable',
  'setup-failed': 'sandbox-unavailable',
  'port-guessed': 'sandbox-unavailable',
}

/** Base's cases, then head's that differ, as the steps check reads steps. */
export async function readCases(baseDir: string, headDir: string): Promise<{ ok: true; cases: QaCase[] } | { ok: false; reason: string }> {
  const out: QaCase[] = []
  const seen = new Set<string>()
  for (const [from, dir] of [['base', baseDir], ['head', headDir]] as const) {
    const qa = await readQaConfig(dir)
    if (!qa.ok) return { ok: false, reason: `${qa.reason} (${from})` }
    for (const c of qa.config.cases ?? []) {
      const key = JSON.stringify(c)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(c)
    }
  }
  return { ok: true, cases: out }
}

function serviceIds(graph: NeatGraph): string[] {
  const ids: string[] = []
  graph.forEachNode((id, a) => {
    if ((a as { type?: string }).type === NodeType.ServiceNode) ids.push(id)
  })
  return ids.sort()
}

async function ctl<T>(exec: Exec, stub: string, action: 'case' | 'log' | 'hash', payload?: unknown): Promise<T | null> {
  // `hash` carries recipient values, so its payload goes on stdin, never argv.
  const r = await exec('docker', stubControlArgs(stub, action, action === 'hash' ? undefined : payload), {
    timeoutMs: 30_000,
    ...(action === 'hash' ? { input: JSON.stringify(payload ?? {}) } : {}),
  })
  if (r.code !== 0) return null
  try {
    return JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as T
  } catch {
    return null
  }
}

/** How long the stub log must stay unchanged before it's read, and the most a case waits (sandbox-qa.md section 9). */
export const LOG_QUIET_MS = 500
export const LOG_CAP_MS = 5000
/** A case with side effects waits at least this long after the answer before the log is read. */
export const LOG_EFFECTS_FLOOR_MS = 2000
const LOG_POLL_MS = 100

export interface CaseClock {
  now: () => number
  sleep: (ms: number) => Promise<void>
}
const realClock: CaseClock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) }

/**
 * The stub log once it has gone `LOG_QUIET_MS` without a new row, at most `LOG_CAP_MS` after the
 * app's answer, so a call the app makes after responding still counts. `settled: false` means rows
 * were still arriving at the cap, seen by comparing readings: a slow reading alone never says so.
 */
export async function quietLog(read: () => Promise<StubLogRow[] | null>, clock: CaseClock = realClock, floorMs = 0): Promise<{ rows: StubLogRow[]; settled: boolean } | null> {
  const got = await quiet(read, (rows) => rows.length, clock, floorMs)
  return got && { rows: got.value, settled: got.settled }
}

/** `quietLog` for any reading: read until `mark` of it has held for `LOG_QUIET_MS`, at most `LOG_CAP_MS`. */
async function quiet<T>(read: () => Promise<T | null>, mark: (value: T) => string | number, clock: CaseClock, floorMs: number): Promise<{ value: T; settled: boolean } | null> {
  const start = clock.now()
  // The floor (sandbox-qa.md section 9): a case with side effects gives a call the app makes after
  // answering time to start before quiet is judged.
  if (floorMs > 0) await clock.sleep(floorMs)
  let value = await read()
  if (value === null) return null
  let changedAt = clock.now()
  let grew = false
  while (clock.now() - changedAt < LOG_QUIET_MS) {
    if (clock.now() - start >= LOG_CAP_MS) {
      if (grew) return { value, settled: false }
      // Nothing was seen arriving: the readings themselves used up the time. One more tells a quiet log from a busy one.
      await clock.sleep(LOG_QUIET_MS)
      const last = await read()
      return last === null ? null : { value, settled: mark(last) === mark(value) }
    }
    await clock.sleep(LOG_POLL_MS)
    const next = await read()
    if (next === null) return null
    if (mark(next) !== mark(value)) {
      value = next
      changedAt = clock.now()
      grew = true
    }
  }
  return { value, settled: true }
}

/** A case's faults and effects for the stub: expected recipient values are stripped, since the stub never needs them. */
export function stubCasePayload(kase: QaCase): unknown {
  const effects = kase.effects?.map((e) => {
    if (!e.recipients?.values) return e
    const { values: _values, ...recipients } = e.recipients
    return { ...e, recipients }
  })
  return { ...(kase.faults ? { faults: kase.faults } : {}), ...(effects ? { effects } : {}) }
}

/** Run one case against `send`: start it in the stub, send its request, read the log once quiet, grade. */
export async function runCase(exec: Exec, stub: string, kase: QaCase, send: (r: AppRequest) => Promise<AppResponse | null>, clock: CaseClock = realClock, workflow?: WorkflowTrigger, rowsIn?: CaseDatabase): Promise<CaseResult> {
  const tables = kase.rows ?? []
  let since = ''
  if (tables.length > 0) {
    if (!rowsIn) {
      return { name: kase.name, status: 'unknown', reason: 'no-runtime-plan', detail: "the case counts rows written, and base's .neat/recon.yml asks for no seeded database (testData.database: seeded)" }
    }
    const snapshot = await rowsSnapshot(exec, rowsIn)
    if (snapshot === null) return { name: kase.name, status: 'unknown', reason: 'sandbox-unavailable', detail: "the run's database couldn't be read before the case" }
    since = snapshot
  }
  const started = await ctl(exec, stub, 'case', stubCasePayload(kase))
  if (!started) return { name: kase.name, status: 'unknown', reason: 'sandbox-unavailable', detail: "the stub couldn't start the case" }
  let judgeRun: ((rows: readonly StubLogRow[]) => CaseResult | null) | undefined
  let response: AppResponse | null = null
  if (kase.request) response = await send(toRequest({ request: kase.request, ...(kase.expect ? { expect: kase.expect } : {}) }))
  else if (workflow) judgeRun = await workflow()
  let truncated = false
  const readLog = async () => {
    const got = await ctl<{ rows: StubLogRow[]; truncated?: boolean }>(exec, stub, 'log')
    if (got?.truncated) truncated = true
    return got?.rows ?? null
  }
  // With side effects: at least 2 s, then 500 ms of quiet, at most 5 s. Faults only: at once, since
  // a fault is served before the answer (sandbox-qa.md section 9).
  const hasEffects = (kase.effects?.length ?? 0) > 0 || tables.length > 0
  // The rows written are read with the log, so a write the app makes after answering counts too.
  let written: RowCount[] = []
  const readBoth = async () => {
    // At once, not in turn: each is a docker call, and the window they're read in is 5 s.
    const [rows, counts] = await Promise.all([readLog(), Promise.all(tables.map((t) => rowsWritten(exec, rowsIn!, since, t.table)))])
    return rows && { rows, counts }
  }
  let log: { rows: StubLogRow[]; settled: boolean } | null
  if (hasEffects) {
    const got = await quiet(readBoth, (v) => JSON.stringify([v.rows.length, v.counts]), clock, LOG_EFFECTS_FLOOR_MS)
    log = got && { rows: got.value.rows, settled: got.settled }
    written = got?.value.counts ?? []
  } else {
    log = await readLog().then((rows) => (rows ? { rows, settled: true } : null))
  }
  if (!log) return { name: kase.name, status: 'unknown', reason: 'sandbox-unavailable', detail: "the stub log couldn't be read" }
  // Rows the stub dropped past its cap could hold the fault or the call that decides the case:
  // never a pass or a fail on missing evidence (sandbox-qa.md section 9).
  if (truncated) return { name: kase.name, status: 'unknown', reason: 'sink-truncated', detail: 'the stub log was truncated' }
  if (!log.settled) {
    return (kase.faults?.length ?? 0) > 0
      ? { name: kase.name, status: 'unknown', reason: 'fault-unproven', detail: 'side effects still arriving at 5 s, so the faults are not proven' }
      // Still arriving at NEAT's fixed 5 s bound, which a polling app never meets however fast it is: NEAT's (neat-c7).
      : { name: kase.name, status: 'unknown', reason: 'budget', detail: 'side effects still arriving at 5 s' }
  }
  const expected = new Map<number, string[]>()
  for (const [i, e] of (kase.effects ?? []).entries()) {
    if (!e.recipients?.values) continue
    const h = await ctl<{ hashes: string[] }>(exec, stub, 'hash', { values: e.recipients.values })
    if (h) expected.set(i, h.hashes)
  }
  const graded = gradeCase({ kase, response: response ?? { status: null, contains: null }, rows: log.rows, expected, ...(judgeRun ? { workflowOutcome: judgeRun(log.rows) } : {}), written })
  return kase.faults?.length ? { ...graded, faults: faultsServed(kase, log.rows) } : graded
}


/** A case beside its result. Base and head can each hold a case of one name, so results go by case, never by name. */
export interface JudgedCase {
  kase: QaCase
  result: CaseResult
}

/** The hosts a case's faults and side effects name: the stub serves them whatever the graph knows (section 8). */
export function caseHosts(cases: readonly QaCase[]): string[] {
  return [...new Set(cases.flatMap((c) => [...(c.faults ?? []), ...(c.effects ?? [])].map((x) => x.host.toLowerCase())))].sort()
}

/** One side's run of the cases, or why none of them could be run there. */
type SideRun = { ok: true; judged: JudgedCase[]; hosts: SandboxCasesEvidence['hosts'] } | { ok: false; result: GateProviderResult }

/** The cases base runs when some failed on head: each failing n8n case alone, and every app case when one failed, since they share one boot. */
export function casesForBase(judged: readonly JudgedCase[]): QaCase[] {
  const failed = judged.filter((j) => j.result.status === 'fail')
  const appFailed = failed.some((j) => !isN8nCase(j.kase))
  return judged.filter((j) => (isN8nCase(j.kase) ? j.result.status === 'fail' : appFailed)).map((j) => j.kase)
}

/**
 * Head's results held against base's (sandbox-qa.md section 9, neat-infra#485): a case that failed on
 * head stays `fail` only when base passed it. One base fails too is `failing-on-base`, and one base
 * couldn't decide takes base's reason: both unknown, never a pass.
 */
export function holdAgainstBase(head: readonly JudgedCase[], base: (kase: QaCase) => CaseResult): JudgedCase[] {
  return head.map(({ kase, result }) => {
    if (result.status !== 'fail') return { kase, result }
    const b = base(kase)
    const kept = { status: b.status, ...(b.reason ? { reason: b.reason } : {}) }
    if (b.status === 'pass') return { kase, result: { ...result, detail: `${result.detail}; it passes on base`, base: kept } }
    if (b.status === 'fail') {
      return { kase, result: { ...result, status: 'unknown', reason: 'failing-on-base', detail: `it fails on base too, so the run can't tell whether this change broke it: ${result.detail}`, base: kept } }
    }
    return { kase, result: { ...result, status: 'unknown', reason: b.reason ?? 'sandbox-unavailable', detail: `it failed on head (${result.detail}), and base's run couldn't decide it: ${b.detail}`, ...(b.mayBeWhy ? { mayBeWhy: b.mayBeWhy } : {}), base: kept } }
  })
}

function summarize(judged: readonly JudgedCase[], hosts: SandboxCasesEvidence['hosts']): GateProviderResult {
  const results = judged.map((j) => j.result)
  const kept = judged.map(({ kase, result: r }) => ({
    name: r.name, status: r.status, ...(r.reason ? { reason: r.reason } : {}), detail: r.detail, target: caseTarget(kase), ...(r.faults ? { faults: r.faults } : {}), ...(r.base ? { base: r.base } : {}),
  }))
  const failed = results.filter((r) => r.status === 'fail')
  const unknown = results.filter((r) => r.status === 'unknown')
  const coverage = { note: 'external hosts stubbed', covered: hosts.served, total: hosts.served + hosts.unservable }
  const evidence: SandboxCasesEvidence = { outcome: failed.length ? 'failed' : unknown.length ? 'unknown' : 'passed', cases: kept, hosts }
  const first = (failed[0] ?? unknown[0])
  const detail = `${results.length} cases: ${results.length - failed.length - unknown.length} passed, ${failed.length} failed, ${unknown.length} unknown${first ? `; ${first.name}: ${first.detail}` : ''}`
  if (failed.length > 0) return { name: 'cases', status: 'fail', detail, coverage, evidence }
  if (unknown.length > 0) {
    const reason = unknown.find((r) => r.reason)?.reason ?? 'sandbox-unavailable'
    const mayBeWhy = unknown.find((r) => r.mayBeWhy)?.mayBeWhy
    return { name: 'cases', status: 'unknown', detail, reason, coverage: mayBeWhy ? { ...coverage, note: `${coverage.note}; ${mayBeWhy}` } : coverage, evidence }
  }
  const answers = judged.flatMap(({ kase }): AppAnswer[] => (kase.request ? declaredAnswers([{ request: kase.request }]) : [{ ran: true }]))
  return { name: 'cases', status: 'pass', judged: true, detail, coverage, evidence, answers }
}

export function sandboxCasesProvider(options: SandboxCasesOptions = {}): GateConditionProvider {
  const exec = options.exec ?? spawnExec
  const limits = options.limits ?? DEFAULT_LIMITS
  return {
    name: 'cases',
    required: true,
    section: 'sandbox',
    async run(ctx: GateContext): Promise<GateProviderResult> {
      return withCasesReason(await runCases(ctx))
    },
  }

  async function runCases(ctx: GateContext): Promise<GateProviderResult> {
      const none = noEvidence
      const read = await readCases(ctx.baseDir, ctx.headDir)
      if (!read.ok) return { name: 'cases', status: 'unknown', detail: `.neat/qa.json: ${read.reason}`, evidence: none('bad-qa-config') }
      const cases = read.cases
      if (cases.length === 0) return { name: 'cases', status: 'pass', detail: 'no cases declared', coverage: { note: 'none declared, not applicable', empty: 'nothing-to-check' }, evidence: none('no-cases') }
      for (const c of cases) {
        if (overlappingFaults(c.faults ?? []).length > 0) {
          return { name: 'cases', status: 'unknown', detail: `case ${c.name} has faults that overlap, so which one a request gets would be a guess`, evidence: none('overlapping-faults') }
        }
      }
      const head = await runSide(ctx, 'head', cases)
      if (!head.ok) return head.result
      const again = casesForBase(head.judged)
      if (again.length === 0) return summarize(head.judged, head.hosts)
      // A fail on head says nothing about the change until base has run the same cases.
      const base = await runSide(ctx, 'base', again)
      const onBase = new Map(base.ok ? base.judged.map((j) => [j.kase, j.result]) : [])
      const whole = base.ok ? null : withCasesReason(base.result)
      return summarize(
        holdAgainstBase(head.judged, (k) => onBase.get(k) ?? { name: k.name, status: 'unknown', ...(whole?.reason ? { reason: whole.reason } : {}), detail: whole?.detail ?? "base's run gave no result for it" }),
        head.hosts,
      )
  }

  /** One side's cases: with base's `app.start`, the ones that name no compose service go to that app (section 5, neat#2548). */
  async function runSide(ctx: GateContext, which: 'base' | 'head', cases: readonly QaCase[]): Promise<SideRun> {
    if (!(await namesAppStart(ctx.baseDir))) return runPart(ctx, which, cases, false)
    const compose = await findComposeFile(which === 'base' ? ctx.baseDir : ctx.headDir)
    const onCompose = compose ? cases.filter((c) => !isN8nCase(c) && namesCompose(c)) : []
    const onApp = cases.filter((c) => !onCompose.includes(c))
    if (onCompose.length === 0) return runPart(ctx, which, onApp, true)
    if (onApp.length === 0) return runPart(ctx, which, onCompose, false)
    const app = await runPart(ctx, which, onApp, true)
    const services = await runPart(ctx, which, onCompose, false)
    if (!app.ok && !services.ok) return app
    // A part that couldn't start leaves its own cases unknown, so a fail in the other still counts.
    const judged = new Map([[app, onApp], [services, onCompose]].flatMap(([part, list]) => {
      const run = part as SideRun
      if (run.ok) return run.judged.map((j) => [j.kase, j] as const)
      const { reason, detail } = withCasesReason(run.result)
      return (list as QaCase[]).map((kase) => [kase, { kase, result: { name: kase.name, status: 'unknown' as const, ...(reason ? { reason } : {}), detail: detail ?? '' } }] as const)
    }))
    const hosts = (k: 'served' | 'unservable'): number => Math.max(app.ok ? app.hosts[k] : 0, services.ok ? services.hosts[k] : 0)
    return { ok: true, judged: cases.map((c) => judged.get(c)!), hosts: { served: hosts('served'), unservable: hosts('unservable') } }
  }

  /**
   * Run `cases` on one side's checkout and graph. The stub's fixtures and the seed are the same on
   * both sides (sandbox-qa.md sections 8 and 10), so the sides differ only in the code under test.
   */
  async function runPart(ctx: GateContext, which: 'base' | 'head', cases: readonly QaCase[], asApp: boolean): Promise<SideRun> {
      const none = noEvidence
      const dir = which === 'base' ? ctx.baseDir : ctx.headDir
      const graph = which === 'base' ? ctx.baseGraph : ctx.headGraph
      const stop = (result: GateProviderBody): SideRun => ({ ok: false, result: { name: 'cases', ...result } as GateProviderResult })
      const fixtures = await readStubFixtures(ctx.baseDir, ctx.headDir)
      if (!fixtures.ok) return stop({ status: 'unknown', detail: fixtures.reason, evidence: none('bad-stubs') })

      // The run's seeded database, from base's suite only (section 10). Absent when base asks for none.
      const seeded = await readSeededDatabase(ctx.baseDir)
      const database: { sql: string } | { unavailable: string } | undefined = !seeded.ok ? { unavailable: seeded.detail } : seeded.seed ? { sql: seeded.seed.sql } : undefined
      const noDatabase = (list: QaCase[], detail: string): CaseResult[] =>
        list.map((c) => ({ name: c.name, status: 'unknown' as const, reason: 'test-data-unavailable' as const, detail }))

      const id = randomBytes(6).toString('hex')
      const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-cases-'))
      try {
        // Cases that reach n8n run on their own instances (section 10); the rest go to the app or
        // the compose topology below, and every result joins one verdict.
        const n8nCases = cases.filter(isN8nCase)
        const appCases = cases.filter((c) => !isN8nCase(c))
        let n8nResults: CaseResult[] = []
        let n8nHosts = { served: 0, unservable: 0 }
        if (n8nCases.length > 0) {
          // `n8n` is reserved for webhook cases: a compose service of that name makes them malformed (section 10).
          const composeFile = await findComposeFile(dir)
          const composeNames = composeFile && !(await leavesRepository(dir, composeFile)) ? Object.keys((await readComposeServices(composeFile).catch(() => null)) ?? {}) : []
          if (n8nWorkflows(graph).length === 0) {
            n8nResults = n8nCases.map((c) => ({ name: c.name, status: 'unknown' as const, reason: 'no-runtime-plan' as const, detail: `case ${c.name} targets n8n, and the checkout has no n8n workflows` }))
          } else if (composeNames.includes(N8N_SERVICE) && n8nCases.some((c) => c.service === N8N_SERVICE)) {
            n8nResults = n8nCases.map((c) => ({ name: c.name, status: 'unknown' as const, reason: 'no-runtime-plan' as const, detail: `the compose file has a service named ${N8N_SERVICE}, which webhook cases reserve` }))
          } else {
            // n8n reads base's fixtures only (section 10).
            const baseFixtures = await readStubFixtures(ctx.baseDir, ctx.baseDir)
            if (!baseFixtures.ok) return stop({ status: 'unknown', detail: baseFixtures.reason, evidence: none('bad-stubs') })
            const ran = await runN8nCases({
              ctx: { ...ctx, headDir: dir, headGraph: graph }, cases: n8nCases, caseHosts: caseHosts(n8nCases), fixtures: baseFixtures.fixtures, exec, limits, scratch,
              runCase: (stub, k, send, workflow, rowsIn) => runCase(exec, stub, k, send, undefined, workflow, rowsIn),
              ...(database ? { database } : {}),
            })
            if ('unknown' in ran) n8nResults = n8nCases.map((c) => ({ name: c.name, status: 'unknown' as const, ...(ran.reason ? { reason: ran.reason } : {}), detail: ran.unknown }))
            else {
              n8nResults = ran.results
              n8nHosts = ran.hosts
            }
          }
          if (appCases.length === 0) return { ok: true, judged: beside(n8nCases, n8nResults), hosts: n8nHosts }
        }
        const withN8n = (results: CaseResult[], hosts: { served: number; unservable: number }): SideRun => ({
          ok: true,
          judged: [...beside(n8nCases, n8nResults), ...beside(appCases, results)],
          hosts: { served: hosts.served + n8nHosts.served, unservable: hosts.unservable + n8nHosts.unservable },
        })
        const compose = asApp ? null : await findComposeFile(dir)
        if (compose) {
          // A compose topology (section 7).
          if (await leavesRepository(dir, compose)) return stop({ status: 'unknown', reason: 'sandbox-unavailable', detail: COMPOSE_OUTSIDE_REPO, evidence: none('boot-failed') })
          const read = await readComposeServices(compose).catch(() => null)
          if (!read) return stop({ status: 'unknown', detail: 'the compose file could not be read', evidence: none('boot-failed') })
          // With a seeded database, the topology's own official Postgres is it; else NEAT's joins as `postgres` (section 10).
          const dbOf = database && !('unavailable' in database) ? topologyDatabase(read) : null
          if (database && 'unavailable' in database) return withN8n(noDatabase(appCases, database.unavailable), { served: 0, unservable: 0 })
          if (dbOf && !dbOf.ok) return withN8n(noDatabase(appCases, dbOf.detail), { served: 0, unservable: 0 })
          const services = dbOf?.ok ? dbOf.services : read
          const profiles = [...new Set(appCases.flatMap((c) => c.profiles ?? []))]
          const plan = planComposeBoot({ services, activeProfiles: profiles })
          if (!plan.ok) {
            return stop({ status: 'unknown', detail: plan.detail, ...(plan.reason === 'capacity' ? { reason: 'capacity' as const } : {}), evidence: none(plan.reason === 'capacity' ? 'capacity' : 'boot-failed') })
          }
          const aliases = plan.services.flatMap((s) => s.aliases)
          const stubPlan = planStub(graph, { services: serviceIds(graph), aliases, fixtures: fixtures.fixtures, extraHosts: caseHosts(appCases) })
          if (!stubPlan.ok) return stop({ status: 'unknown', detail: stubPlan.reason, evidence: none('bad-stubs') })
          const hosts = { served: stubPlan.plan.hosts.length, unservable: stubPlan.plan.unservable.length }
          const network = `neat-cases-net-${id}`
          if (!(await createInternalNetwork(exec, network))) return stop({ status: 'unknown', reason: 'sandbox-unavailable', detail: 'the run network could not be created', evidence: none('no-docker') })
          let stub: Awaited<ReturnType<typeof startStub>> = null
          let boot: Awaited<ReturnType<typeof bootCompose>> | null = null
          try {
            stub = await startStub(exec, network, stubPlan.plan, id, scratch)
            if (!stub) return stop({ status: 'unknown', reason: 'sandbox-unavailable', detail: 'the stub could not be started', evidence: none('boot-failed') })
            boot = await bootCompose({ exec, checkout: dir, services: plan.services, network, caPath: stub.caPath })
            const byName = new Map(boot.services.map((s) => [s.name, s]))
            const root = composeRootService(plan.services).name
            const composeServices = plan.services.map((s) => ({ name: s.name, aliases: s.aliases }))
            let rowsIn: CaseDatabase | undefined
            if (dbOf?.ok && database && 'sql' in database) {
              // Seeded before any case runs, as the service's own literal user into its database.
              const db = byName.get(dbOf.service)
              const target = topologyDatabase(read, plan.services)
              if (!db || db.state !== 'ready') return withN8n(noDatabase(appCases, `the run's database ${dbOf.service} did not become ready${db ? ` (${db.state})` : ''}`), hosts)
              if (!target.ok || !(await loadSeed(exec, db.container, target.target, database.sql))) {
                return withN8n(noDatabase(appCases, `the seed didn't load into the run's database ${dbOf.service}`), hosts)
              }
              rowsIn = { container: db.container, target: target.target }
            }
            const results: CaseResult[] = []
            for (const c of appCases) {
              const flow = caseFlow(graph, { ...(c.service ? { service: c.service } : {}), rootService: root, composeServices })
              if (!flow.ok) {
                results.push({ name: c.name, status: 'unknown', reason: flow.gateReason, detail: flow.reason })
                continue
              }
              const notReady = flow.services.map((n) => byName.get(n)).find((s) => s && s.state !== 'ready')
              const target = byName.get(c.service ?? root)
              if (notReady || !target || target.state !== 'ready' || target.port === undefined) {
                const s = notReady ?? target
                const state = s && s.state !== 'ready' ? s.state : undefined
                // A state says whose; with none, a service the boot never started is NEAT's, one with no port the repo's.
                const reason = state ? STATE_REASON[state] : !s ? 'sandbox-unavailable' : 'no-runtime-plan'
                results.push({ name: c.name, status: 'unknown', reason, detail: notReadyText(s?.name ?? c.service ?? root, state, s?.mayBeWhy), ...(s?.mayBeWhy ? { mayBeWhy: s.mayBeWhy } : {}) })
                continue
              }
              const alias = plan.services.find((s) => s.name === target.name)!.aliases[0]!
              results.push(await runCase(exec, stub.name, c, driverSend(exec, network, `http://${alias}:${target.port}`, id), undefined, undefined, rowsIn))
            }
            return withN8n(results, hosts)
          } finally {
            await boot?.teardown()
            if (stub) await removeBuild(exec, stub.image, id)
            await removeNetwork(exec, network)
          }
        }

        // One app (section 3), with the stub beside it through the boot's beforeStart seam.
        // The seeded database answers under its alias, so the stub never serves that name.
        const stubPlan = planStub(graph, { services: serviceIds(graph), aliases: database ? [POSTGRES_SERVICE] : [], fixtures: fixtures.fixtures, extraHosts: caseHosts(appCases) })
        if (!stubPlan.ok) return stop({ status: 'unknown', detail: stubPlan.reason, evidence: none('bad-stubs') })
        const hosts = { served: stubPlan.plan.hosts.length, unservable: stubPlan.plan.unservable.length }
        if (database && 'unavailable' in database) return withN8n(noDatabase(appCases, database.unavailable), hosts)
        let stubName: string | null = null
        // Why the run's database couldn't be given, once its boot has been tried.
        let databaseFailed: string | null = null
        let rowsIn: CaseDatabase | undefined
        const beforeStart: BeforeStart = async ({ exec: x, network, image, id: appId, scratch: appScratch }) => {
          // NEAT's Postgres first, on the app's network, so the app finds it when it starts (section 10).
          let dropDatabase: () => Promise<void> = async () => undefined
          if (database && 'sql' in database) {
            const db = await startSeededPostgres({ exec: x, network, checkout: dir, sql: database.sql })
            dropDatabase = db.teardown
            if (db.ok) rowsIn = db.database
            else databaseFailed = db.detail
          }
          const stub = await startStub(x, network, stubPlan.plan, appId, appScratch)
          if (!stub) {
            await dropDatabase()
            return null
          }
          stubName = stub.name
          const layer = path.join(appScratch, 'trust')
          await fs.mkdir(layer, { recursive: true })
          await fs.copyFile(stub.caPath, path.join(layer, 'ca.pem'))
          await fs.writeFile(path.join(layer, 'Dockerfile'), trustLayerDockerfile(image))
          const tag = `${image}-trust`
          const built = await buildImage(x, { contextDir: layer, dockerfile: path.join(layer, 'Dockerfile'), tag, id: appId, timeoutMs: 600_000 })
          if (built.code !== 0) {
            await dropDatabase()
            return null
          }
          return { image: tag, teardown: async () => { await removeBuild(x, tag, appId); await removeBuild(x, stub.image, appId); await dropDatabase() } }
        }
        const ran = await withSandboxedApp(dir, { exec, limits, beforeStart, besideMb: STUB_LIMITS.memoryMb, configDir: ctx.baseDir }, async (app) => {
          if (databaseFailed) return noDatabase(appCases, databaseFailed)
          const results: CaseResult[] = []
          for (const c of appCases) results.push(await runCase(exec, stubName!, c, async (r) => (await app.send([r]))?.[0] ?? null, undefined, undefined, rowsIn))
          return results
        })
        if (!ran.ok) {
          return stop({ status: 'unknown', reason: bootFailureReason(ran.failure), detail: `the app could not be booted in the sandbox: ${ran.detail}`, evidence: none(ran.failure === 'no-docker' ? 'no-docker' : 'boot-failed') })
        }
        return withN8n(ran.value, hosts)
      } finally {
        await fs.rm(scratch, { recursive: true, force: true })
      }
  }
}

/** Each case beside its result: every path of a run gives one result per case, in order. */
function beside(cases: readonly QaCase[], results: readonly CaseResult[]): JudgedCase[] {
  return cases.map((kase, i) => ({ kase, result: results[i] ?? { name: kase.name, status: 'unknown', detail: 'the run gave no result for it' } }))
}

const noEvidence = (outcome: SandboxCasesEvidence['outcome']): SandboxCasesEvidence => ({ outcome, cases: [], hosts: { served: 0, unservable: 0 } })

/** What leaves the check unknown with no more precise reason, by its outcome (neat#2238). */
const CASES_OUTCOME_REASON: Partial<Record<SandboxCasesEvidence['outcome'], GateUnknownReason>> = {
  'bad-qa-config': 'no-runtime-plan',
  'bad-stubs': 'no-runtime-plan',
  'overlapping-faults': 'no-runtime-plan',
  'no-cases': 'no-runtime-plan',
  'boot-failed': 'no-runtime-plan',
  'no-docker': 'sandbox-unavailable',
  capacity: 'capacity',
  unknown: 'sandbox-unavailable',
}

/** Every unknown carries a reason (no-regression-gate.md section 5): a precise one stands, else the outcome's. */
function withCasesReason(r: GateProviderResult): GateProviderResult {
  if (r.status !== 'unknown' || r.reason) return r
  const outcome = (r.evidence as SandboxCasesEvidence | undefined)?.outcome
  return { ...r, reason: (outcome && CASES_OUTCOME_REASON[outcome]) || 'sandbox-unavailable' }
}
