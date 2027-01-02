// `neat recon worker`: the process inside a hosted Recon runner VM (recon-worker.md; neat-infra
// recon-runner rule 6, recon-runs rules 6-13, recon-artifacts rule 7, recon-test-data). It reads the
// dispatch the control plane wrote to the VM, clones base and head, runs `neat gate --sandbox` on
// them inside the run's deadline, uploads the scrubbed request evidence, and reports the gate's
// conditions with the run's own credential. It never asserts a verdict: the control plane derives
// it from the conditions (recon-runs rule 7). Every way it can fall short ends in a terminal
// callback with a reason, so a run is never left to read as a pass.
//
// Nothing here writes the credential, a test-data value or a clone token to a log, an error, a
// file or the gate's environment.

import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { PROGRESS_PREFIX, PROGRESS_STAGE, type GateProgress } from './gate-progress.js'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  CaseFault, CasesEvidenceSchema,
  GateRunRecordSchema,
  N8nWorkflowsEvidenceSchema,
  ReconWorkerDispatchSchema as ReconDispatchSchema,
  UiReplayEvidenceSchema,
  type UiReplayEvidence,
  type CasesEvidence,
  type GateRunRecord,
  type N8nWorkflowsEvidence,
  type ReconSubject,
  type ReconWorkerDispatch as ReconDispatch,
  type GateUnknownReason,
  type GateTestRunner,
  type GateTestNeeds,
  gateTestFields,
  GateConditionNameSchema,
  GateCoverageEmptySchema,
  ReconReplaySetSchema,
  ReconReproOutcomeSchema,
  type GateCoverageEmpty,
  type ReconReplaySet,
  type ReconReproOutcome,
  ProductionComparisonSchema,
  ProductionRoutesSchema,
  type ProductionComparison,
  type ProductionInput,
  type ProductionRoutes,
} from '@neat.is/types'
import { scrubRecord } from './credential-scrub.js'
import { parseReconSuite } from './sandbox/recon-suite.js'
import { reconFindingId } from './sandbox/recon-repro.js'
import { readSubject as readSubjectDefault } from './recon-subject.js'

export { ReconDispatchSchema, type ReconDispatch }

/** The reasons a worker may report (neat-infra `RECON_WORKER_REASONS`). */
export type WorkerReason = 'budget' | 'sandbox-unavailable' | 'teardown-failed'
export type WorkerPhase = 'plan' | 'boot' | 'exercise' | 'judge' | 'teardown'

export interface WorkerCoverage {
  note: string
  covered?: number
  total?: number
  /** Only on a pass that checked nothing (no-regression-gate.md section 5, neat-infra#757). */
  empty?: GateCoverageEmpty
}

export interface WorkerCondition {
  name: string
  status: 'pass' | 'fail' | 'unknown'
  source: 'oracle' | 'agent'
  coverage?: WorkerCoverage
  /** On an unknown condition only: why, from the closed list (no-regression-gate.md section 5, neat#2238). */
  reason?: GateUnknownReason
  /** The tests check's, beside the reasons that allow them (neat#2441). */
  testRunner?: GateTestRunner
  testNeeds?: GateTestNeeds
  /** A built-in condition the gate listed in `advisory` (ADR-325): shown, never failing the run. */
  advisory?: true
}

/** A case as the control plane takes it: its `detail` line is prose the control plane drops, so it isn't sent. */
export type WorkerCase = Omit<CasesEvidence['cases'][number], 'detail' | 'faults' | 'base'> & { faults?: Array<{ fault: CaseFault['fault']; served: boolean }> }

export interface TerminalCallback {
  completed: true
  reason?: WorkerReason
  conditions?: WorkerCondition[]
  directives?: Array<{ code: string; nodes: string[] }>
  /** The `n8n-workflows` check's evidence (recon-worker.md rule 7). */
  workflows?: N8nWorkflowsEvidence
  /** The `cases` check's evidence, without each case's prose. */
  cases?: Omit<CasesEvidence, 'cases'> & { cases: WorkerCase[] }
  /** The `ui-replay` check's per-flow evidence (recon-worker.md rule 7, neat-infra#701). */
  uiFlows?: UiReplayEvidence
  /** Each fetched finding the gate replayed, with its outcome (recon-worker.md rule 12). */
  findings?: WorkerFindingOutcome[]
  /** Base's suite set `recon-repro: warn`; only ever beside `findings`, and absent means required (recon-worker.md rule 12). */
  findingsAdvisory?: true
  /** How the change compares with production (recon-worker.md rule 13). Absent when nothing was compared. */
  productionComparison?: ProductionComparison
}

export interface WorkerFindingOutcome {
  id: string
  outcome: ReconReproOutcome
}

/** Filed by the control plane from the findings' outcomes, and refused from the worker (recon-worker.md rule 12). */
const CONTROL_PLANE_CONDITIONS: ReadonlySet<string> = new Set(['recon-agent', 'recon-repro'])

/** Time kept back from the deadline for the terminal callback after the gate is stopped. */
export const CALLBACK_RESERVE_MS = 60_000
/** recon-artifacts rule 6: an artifact over this is refused by the control plane, so it is never sent. */
export const ARTIFACT_MAX_BYTES = 25 * 1024 * 1024
const FETCH_TIMEOUT_MS = 30_000

/** How long the gate is given, past its own deadline, to tear its sandbox down and print its verdict. */
export const GATE_STOP_MARGIN_MS = 90_000
/**
 * No progress from the gate for this long ends the run, naming the stage it was in (neat#2208). Longer
 * than anything that reports only when it starts: extraction (the 15-minute scan budget for both
 * sides) and each capped sandbox step (10 minutes).
 */
export const STALL_MS = 16 * 60_000
/** At most one progress callback this often, plus one on each change of stage. */
export const PROGRESS_EVERY_MS = 15_000
/** The condition a stalled run carries, `worker:stalled:<stage>`: unknown, so the run never passes on it. */
export const STALLED_PREFIX = 'worker:stalled:'

export interface ExecOptions {
  cwd?: string
  timeoutMs: number
  env?: NodeJS.ProcessEnv
  /** Each line the child writes to stderr. Absent, stderr is not read. */
  onStderrLine?: (line: string) => void
  /** Ends the child early, the way a timeout does. */
  signal?: AbortSignal
}
export type ExecFn = (cmd: string, args: readonly string[], opts: ExecOptions) => Promise<{ code: number | null; stdout: string; timedOut: boolean }>
export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

export interface WorkerDeps {
  fetch?: typeof fetch
  exec?: ExecFn
  now?: () => number
  tmpRoot?: string
  cliEntry?: string
  readSubject?: (dir: string) => Promise<ReconSubject>
  err?: (s: string) => void
}

/** The control plane's `ident()` for a condition name (neat-infra `src/recon/schema.ts`). */
export const CONDITION_NAME = /^[A-Za-z0-9._:@/+-]{1,128}$/
/** The control plane's cap on a callback's conditions. */
export const MAX_CONDITIONS = 200
/** Stands in for conditions the control plane couldn't take, so leaving them out never reads as a pass. */
export const CONDITIONS_DROPPED = 'worker:conditions-dropped'

/**
 * The gate's conditions as callback conditions. A condition the gate ran as required is an
 * `oracle` condition and a non-required one an `agent` one, so the control plane's rule 7 reads
 * the same verdict the gate computed (no-regression-gate.md section 5). A condition whose name the
 * control plane would refuse, or one past its cap, can't be sent; when any is left out, an
 * `unknown` oracle condition takes the last place, so the run can't derive `passed` from the
 * conditions that remained (recon-worker.md rule 6).
 */
const BUILTIN_NAMES: ReadonlySet<string> = new Set(GateConditionNameSchema.options)

export function conditionsOf(record: GateRunRecord): WorkerCondition[] {
  const advisory = new Set(record.advisory ?? [])
  const all = record.verdict.conditions
  const sendable = all.filter((c) => CONDITION_NAME.test(c.name) && !CONTROL_PLANE_CONDITIONS.has(c.name))
  const mapped = sendable.map((c): WorkerCondition => {
    const coverage = coverageOf(c.coverage, c.status)
    // The reason, never the detail: the control plane stores no free text (neat-infra recon-runs rule 10).
    // A built-in in `advisory` (an advisory blast radius, ADR-325) stays `oracle`, and says so when it
    // failed: a pass counts either way, so it carries nothing a control plane might not take. A
    // non-required provider's condition is `agent`, as before (recon-worker.md rule 6).
    const builtin = BUILTIN_NAMES.has(c.name)
    return {
      name: c.name,
      status: c.status,
      source: advisory.has(c.name) && !builtin ? 'agent' : 'oracle',
      ...(advisory.has(c.name) && builtin && c.status === 'fail' ? { advisory: true as const } : {}),
      ...(coverage ? { coverage } : {}),
      ...(c.status === 'unknown' && c.reason ? { reason: c.reason } : {}),
      ...(c.status === 'unknown' ? gateTestFields(c) : {}),
    }
  })
  const owned = all.filter((c) => !CONTROL_PLANE_CONDITIONS.has(c.name))
  if (mapped.length === owned.length && mapped.length <= MAX_CONDITIONS) return mapped
  return [...mapped.slice(0, MAX_CONDITIONS - 1), { name: CONDITIONS_DROPPED, status: 'unknown', source: 'oracle', reason: 'sandbox-unavailable' }]
}

/** A directive's nodes the control plane's `name()` takes: 1 to 256 characters, no control characters. */
function sendableNode(n: string): boolean {
  return line(n, 256)
}

/** A string the control plane's `name(max)` takes: 1 to `max` characters, no control characters. */
function line(v: unknown, max = 200): v is string {
  return typeof v === 'string' && v.length >= 1 && v.length <= max && ![...v].some((ch) => {
    const c = ch.charCodeAt(0)
    return c < 0x20 || c === 0x7f
  })
}

/** The control plane's caps on a callback's evidence (neat-infra `src/recon/schema.ts`). */
export const MAX_COUNT = 1_000_000
export const MAX_WORKFLOWS = 100
export const MAX_WORKFLOW_NODES = 500
export const MAX_CASES = 200

/**
 * A condition's coverage note as the control plane takes it (recon-worker.md rule 6): one line of at most 200
 * characters, counts that are whole and `covered` never above `total`, and `empty` only on a pass. Undefined when
 * it couldn't take it.
 */
export function coverageOf(
  c: { note?: unknown; covered?: unknown; total?: unknown; empty?: unknown } | undefined,
  status?: 'pass' | 'fail' | 'unknown',
): WorkerCoverage | undefined {
  if (!c || !line(c.note, 200)) return undefined
  const whole = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= MAX_COUNT
  if ((c.covered !== undefined && !whole(c.covered)) || (c.total !== undefined && !whole(c.total))) return undefined
  if (whole(c.covered) && whole(c.total) && c.covered > c.total) return undefined
  const empty = status === 'pass' ? GateCoverageEmptySchema.safeParse(c.empty) : undefined
  return {
    note: c.note,
    ...(whole(c.covered) ? { covered: c.covered } : {}),
    ...(whole(c.total) ? { total: c.total } : {}),
    ...(empty?.success ? { empty: empty.data } : {}),
  }
}

/**
 * The `n8n-workflows` check's evidence for the terminal callback (recon-worker.md rule 7): the gate run's own, field
 * for field as the control plane takes it. Undefined when the run has none, or when any of it is past what the
 * control plane takes, so the conditions still land; `why` says which.
 */
export function workflowsOf(record: GateRunRecord): { workflows?: N8nWorkflowsEvidence; why?: string } {
  const raw = record.sandbox?.['n8n-workflows']
  if (raw === undefined) return {}
  const parsed = N8nWorkflowsEvidenceSchema.safeParse(raw)
  if (!parsed.success) return { why: 'the n8n-workflows evidence did not parse' }
  const ev = parsed.data
  const nodes = ev.workflows.reduce((n, w) => n + w.nodes.length, 0)
  if (ev.workflows.length > MAX_WORKFLOWS || nodes > MAX_WORKFLOW_NODES) return { why: 'the n8n-workflows evidence is past the control plane\'s caps' }
  const names = ev.workflows.every((w) => line(w.key) && line(w.name) && (w.erroredAt === undefined || line(w.erroredAt)) && w.nodes.every((n) => line(n.name)))
  if (!names) return { why: 'the n8n-workflows evidence has a name the control plane would refuse' }
  const counts = [ev.workflowsLeftOut, ...ev.workflows.flatMap((w) => [w.nodesLeftOut, ...w.nodes.flatMap((n) => [n.base?.items ?? 0, n.head?.items ?? 0])])]
  if (counts.some((n) => n > MAX_COUNT)) return { why: 'the n8n-workflows evidence has a count past the control plane\'s cap' }
  return {
    workflows: {
      workflows: ev.workflows.map((w) => ({
        key: w.key,
        name: w.name,
        outcome: w.outcome,
        // The control plane takes `why` on a workflow that wasn't judged, and only there.
        ...(w.why && w.outcome === 'not-judged' ? { why: w.why } : {}),
        ...(w.base ? { base: w.base } : {}),
        ...(w.head ? { head: w.head } : {}),
        ...(w.erroredAt !== undefined ? { erroredAt: w.erroredAt } : {}),
        nodes: w.nodes.map((n) => ({
          name: n.name,
          covered: n.covered,
          outcome: n.outcome,
          ...(n.base ? { base: { ran: n.base.ran, items: n.base.items } } : {}),
          ...(n.head ? { head: { ran: n.head.ran, items: n.head.items } } : {}),
        })),
        nodesLeftOut: w.nodesLeftOut,
      })),
      workflowsLeftOut: ev.workflowsLeftOut,
    },
  }
}

/**
 * The `ui-replay` check's evidence for the terminal callback (recon-worker.md rule 7, neat-infra#701): the gate run's
 * own, as the control plane takes it. Left off whole, with `why`, when any name or count is past what it takes.
 */
export function uiFlowsOf(record: GateRunRecord): { uiFlows?: UiReplayEvidence; why?: string } {
  const raw = record.sandbox?.['ui-replay']
  if (raw === undefined) return {}
  const parsed = UiReplayEvidenceSchema.safeParse(raw)
  if (!parsed.success) return { why: 'the ui-replay evidence did not parse' }
  const ev = parsed.data
  const names = [
    ...ev.flows.flatMap((f) => [f.name, f.start, ...f.reach, ...f.anchors.flatMap((a) => [a.role, a.label])]),
    ...ev.skipped,
    ...ev.drafts.flatMap((d) => [d.method, d.path, d.service]),
  ]
  if (!names.every((n) => line(n))) return { why: 'the ui-replay evidence has a name the control plane would refuse' }
  const counts = [ev.flowsLeftOut, ev.skippedLeftOut, ev.draftsLeftOut, ...ev.flows.map((f) => f.steps)]
  if (counts.some((n) => n > MAX_COUNT)) return { why: "the ui-replay evidence has a count past the control plane's cap" }
  return { uiFlows: ev }
}

/** The `cases` check's evidence for the terminal callback, without each case's prose. As `workflowsOf`. */
export function casesOf(record: GateRunRecord): { cases?: NonNullable<TerminalCallback['cases']>; why?: string } {
  const raw = record.sandbox?.cases
  if (raw === undefined) return {}
  const parsed = CasesEvidenceSchema.safeParse(raw)
  if (!parsed.success) return { why: 'the cases evidence did not parse' }
  const ev = parsed.data
  if (ev.cases.length > MAX_CASES) return { why: 'the cases evidence is past the control plane\'s caps' }
  const ok = ev.cases.every((c) => line(c.name) && (!c.target || c.target.kind === 'app' || c.target.kind === 'webhook' || line(c.target.kind === 'service' ? c.target.service : c.target.workflow)))
  if (!ok) return { why: 'the cases evidence has a name the control plane would refuse' }
  if (ev.hosts.served > MAX_COUNT || ev.hosts.unservable > MAX_COUNT) return { why: 'the cases evidence has a count past the control plane\'s cap' }
  return {
    cases: {
      outcome: ev.outcome,
      // The control plane takes a case's reason on an unknown case, and only there.
      cases: ev.cases.map((c) => ({ name: c.name, status: c.status, ...(c.reason && c.status === 'unknown' ? { reason: c.reason } : {}), ...(c.target ? { target: c.target } : {}), ...(c.faults ? { faults: c.faults.map((f) => ({ fault: f.fault, served: f.served })) } : {}) })),
      hosts: { served: ev.hosts.served, unservable: ev.hosts.unservable },
    },
  }
}

/**
 * A clone URL's inline credential moved into an `http.extraHeader`, so the token is never on a
 * command line (where `ps` reads it) and never in `.git/config`. Null credential for a public URL.
 */
export function splitCloneUrl(cloneUrl: string): { url: string; header: string | null; key: string | null } {
  const u = new URL(cloneUrl)
  if (!u.username && !u.password) return { url: cloneUrl, header: null, key: null }
  const basic = Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`, 'utf8').toString('base64')
  u.username = ''
  u.password = ''
  // Scoped to the URL's origin (neat-infra recon-runner rule 6), so a redirect elsewhere never carries it.
  return { url: u.toString(), header: `Authorization: Basic ${basic}`, key: `http.${u.origin}/.extraheader` }
}

/** The test-data names base's suite asks for, and whether it asks for a database the control plane provides. */
export function testDataAsk(suiteText: string | null): { names: string[]; database: boolean } {
  if (suiteText === null) return { names: [], database: false }
  const suite = parseReconSuite(suiteText)
  if (!suite.ok) return { names: [], database: false }
  const t = suite.suite.testData
  const names = [...new Set([...(t?.accounts ?? []), ...(t?.seeds ?? [])])]
  return { names, database: t?.database === 'branch' || t?.database === 'staging' }
}

const execDefault: ExecFn = (cmd, args, opts) =>
  new Promise((resolve) => {
    const child = nodeSpawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['ignore', 'pipe', opts.onStderrLine ? 'pipe' : 'ignore'], shell: false })
    let stdout = ''
    let timedOut = false
    child.stdout?.on('data', (d: Buffer) => {
      if (stdout.length < 64 * 1024 * 1024) stdout += d.toString('utf8')
    })
    if (opts.onStderrLine && child.stderr) {
      let partial = ''
      child.stderr.on('data', (d: Buffer) => {
        partial += d.toString('utf8')
        const lines = partial.split('\n')
        partial = lines.pop() ?? ''
        if (partial.length > 64 * 1024) partial = ''
        for (const line of lines) opts.onStderrLine!(line)
      })
    }
    // SIGTERM first, so a gate can remove its sandbox (sandbox/cleanup.ts), then SIGKILL.
    let hard: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      timedOut = true
      child.kill('SIGTERM')
      hard = setTimeout(() => child.kill('SIGKILL'), 15_000)
    }
    const timer = setTimeout(stop, Math.max(1, opts.timeoutMs))
    opts.signal?.addEventListener('abort', stop, { once: true })
    const done = (code: number | null) => {
      clearTimeout(timer)
      if (hard) clearTimeout(hard)
      opts.signal?.removeEventListener('abort', stop)
      resolve({ code, stdout, timedOut })
    }
    child.on('error', () => done(null))
    child.on('close', (code) => done(code))
  })

function defaultCliEntry(): string | undefined {
  const entry = process.argv[1]
  if (!entry) return undefined
  const candidate = path.join(path.dirname(entry), 'cli.cjs')
  return existsSync(candidate) ? candidate : entry
}

/** A git environment that never prompts and never reads a credential helper or the user's config. */
function gitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? os.tmpdir(),
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  }
}

/** Run one dispatched attempt to its terminal callback. Resolves to the process's exit code. */
export async function runReconWorker(dispatch: ReconDispatch, token: string, deps: WorkerDeps = {}): Promise<number> {
  const doFetch = deps.fetch ?? fetch
  const exec = deps.exec ?? execDefault
  const now = deps.now ?? Date.now
  const err = deps.err ?? ((s: string) => void process.stderr.write(s))
  const deadline = Date.parse(dispatch.budgets.deadlineAt)
  const auth = { Authorization: `Bearer ${token}` }
  let revision = dispatch.revision ?? 1
  const left = () => deadline - now()

  // One callback, compare-and-swapped on the run's revision (recon-runs rule 6). A 409 that names
  // the current revision (the run moved underneath, a proposal call) is retried once with it.
  let lastStatus = 0
  const callback = async (body: Record<string, unknown>): Promise<boolean> => {
    lastStatus = 0
    for (let attempt = 0; attempt < 2; attempt++) {
      let res: Response
      try {
        res = await doFetch(dispatch.callbackUrl, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ revision, ...body }),
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        })
      } catch {
        err('neat recon worker: the control plane could not be reached\n')
        return false
      }
      lastStatus = res.status
      const answer = (await res.json().catch(() => null)) as { revision?: unknown } | null
      if (typeof answer?.revision === 'number') revision = answer.revision
      if (res.ok) return true
      if (res.status !== 409 || typeof answer?.revision !== 'number') {
        err(`neat recon worker: the control plane answered ${res.status}\n`)
        return false
      }
    }
    err('neat recon worker: the run kept moving under the callback\n')
    return false
  }
  const phase = (p: WorkerPhase) => callback({ phase: p })
  const finish = async (t: TerminalCallback): Promise<number> => {
    if (await callback(t as unknown as Record<string, unknown>)) return 0
    // The comparison with production is the newest field: dropped first, and no later fallback carries it (rule 13).
    if (lastStatus === 400 && t.productionComparison !== undefined) {
      const { productionComparison: _comparison, ...rest } = t
      if (await callback(rest)) return 0
      t = rest
    }
    // Base's `warn` is the next newest: a control plane that doesn't take it gets the rest whole, and files
    // `recon-repro` required, as it did before. No later fallback carries it (recon-worker.md rule 12).
    if (lastStatus === 400 && t.findingsAdvisory !== undefined) {
      const { findingsAdvisory: _advisory, ...rest } = t
      if (await callback(rest)) return 0
      t = rest
    }
    // ui-replay's per-flow evidence is the next newest thing a callback carries: a control plane that doesn't take it yet
    // keeps the rest (neat-infra#701).
    if (lastStatus === 400 && t.uiFlows !== undefined) {
      const { uiFlows: _uiFlows, ...rest } = t
      if (await callback(rest)) return 0
      t = rest
    }
    // Case faults are the newest thing the evidence carries before that: a control plane that doesn't take them yet keeps the rest.
    if (lastStatus === 400 && t.cases?.cases.some((c) => c.faults)) {
      const cases = { ...t.cases, cases: t.cases.cases.map(({ faults: _faults, ...c }) => c) }
      if (await callback({ ...t, cases })) return 0
    }
    // A 400 to a callback that carried evidence, coverage notes or reasons: the verdict must still land, so
    // it is sent once more with the conditions alone (name, status, source) and the directives (recon-worker.md rule 7).
    const extras =
      t.workflows !== undefined ||
      t.cases !== undefined ||
      t.uiFlows !== undefined ||
      t.findings !== undefined ||
      (t.conditions ?? []).some((c) => c.coverage !== undefined || c.reason !== undefined || c.testRunner !== undefined || c.testNeeds !== undefined || c.advisory !== undefined)
    if (lastStatus !== 400 || !extras) return 1
    err('neat recon worker: the control plane refused the evidence, so the conditions are sent without it\n')
    const plain = {
      completed: true as const,
      ...(t.reason ? { reason: t.reason } : {}),
      // A control plane that doesn't take a condition's reason yet still gets the verdict (neat#2238).
      // One that doesn't take `advisory` yet already never fails a run on an `agent` condition (ADR-325).
      ...(t.conditions
        ? { conditions: t.conditions.map(({ coverage: _coverage, reason: _reason, testRunner: _runner, testNeeds: _needs, advisory, ...c }) => (advisory ? { ...c, source: 'agent' as const } : c)) }
        : {}),
      ...(t.directives ? { directives: t.directives } : {}),
    }
    // The outcomes are dropped last: only a control plane that takes them dispatches findings, so a 400 is more
    // likely about something else, and without them the control plane files `recon-repro` unknown (rule 12).
    if (t.findings !== undefined) {
      if (await callback({ ...plain, findings: t.findings })) return 0
      if (lastStatus !== 400) return 1
    }
    return (await callback(plain)) ? 0 : 1
  }

  if (left() <= CALLBACK_RESERVE_MS) return finish({ completed: true, reason: 'budget' })
  await phase('plan')

  const work = await fs.mkdtemp(path.join(deps.tmpRoot ?? os.tmpdir(), 'neat-recon-worker-'))
  try {
    // Clone: one repository, the two commits, nothing else. Base is the dispatch's, else head's parent.
    const repo = path.join(work, dispatch.repo.name)
    const cloneUrl = await resolveCloneUrl(dispatch, auth, doFetch)
    const git = (args: string[], timeoutMs = Math.min(300_000, Math.max(1, left() - CALLBACK_RESERVE_MS))) => exec('git', args, { cwd: repo, timeoutMs, env: gitEnv() })
    await fs.mkdir(repo, { recursive: true })
    const wants = dispatch.baseCommit ? [dispatch.commit, dispatch.baseCommit] : [dispatch.commit]
    const source = splitCloneUrl(cloneUrl)
    // The credential reaches this one fetch through the environment, never argv or the repo's config.
    const fetchEnv = { ...gitEnv(), ...(source.header ? { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: source.key!, GIT_CONFIG_VALUE_0: source.header } : {}) }
    const cloned =
      (await git(['init', '--quiet'])).code === 0 &&
      (await exec('git', ['-c', 'protocol.version=2', 'fetch', '--quiet', '--no-tags', `--depth=${dispatch.baseCommit ? 1 : 2}`, source.url, ...wants], { cwd: repo, timeoutMs: Math.min(300_000, Math.max(1, left() - CALLBACK_RESERVE_MS)), env: fetchEnv })).code === 0 &&
      (await git(['checkout', '--quiet', '--detach', dispatch.commit])).code === 0
    // FETCH_HEAD names the remote it came from; nothing of the fetch stays in the checkout the gate reads.
    await fs.rm(path.join(repo, '.git', 'FETCH_HEAD'), { force: true }).catch(() => undefined)
    if (!cloned) {
      err('neat recon worker: the repository could not be cloned at the dispatched commits\n')
      return finish({ completed: true, reason: left() <= CALLBACK_RESERVE_MS ? 'budget' : 'sandbox-unavailable' })
    }
    const base = dispatch.baseCommit ?? `${dispatch.commit}~1`

    // The run is bound to one subject (recon-runs rule 1): a checkout whose digest differs from the
    // dispatched one is not the subject, so nothing is reported against it.
    const subject = await (deps.readSubject ?? readSubjectDefault)(repo).catch(() => null)
    if (!subject || subject.commit !== dispatch.commit || subject.subjectDigest !== dispatch.subjectDigest) {
      err('neat recon worker: the checkout is not the dispatched subject\n')
      return finish({ completed: true, conditions: [{ name: 'subject', status: 'unknown', source: 'oracle', reason: 'sandbox-unavailable' }] })
    }

    // Test data (recon-test-data): only when the run may have it, and only what base's suite names.
    // The values are checked for and then dropped: the sandbox has no route out and no input for
    // them yet (recon-worker.md, "Test data"), so nothing here hands them to code under test.
    if (dispatch.secrets) {
      const baseSuite = await git(['show', `${base}:.neat/recon.yml`], 30_000)
      const ask = testDataAsk(baseSuite.code === 0 ? baseSuite.stdout : null)
      if (ask.names.length > 0 || ask.database) {
        const got = await fetchTestData(dispatch, auth, ask, doFetch)
        // A 422 is the control plane ending the run itself as `test-data-unavailable`: the run is
        // finished, so nothing more is sent (neat-infra recon-test-data).
        if (got === 'ended') {
          err('neat recon worker: the run\'s test data was not available, and the control plane ended the run\n')
          return 0
        }
        if (got === 'failed') {
          err('neat recon worker: the run\'s test data could not be fetched\n')
          return finish({ completed: true, reason: 'sandbox-unavailable' })
        }
      }
    }

    // An agent pass's findings, when the attempt holds any (recon-worker.md rule 12). Written outside the
    // checkout, so code under test never reads them. Nothing fetched means nothing replayed, never a fault.
    const findingsArgs: string[] = []
    let fetchedIds: ReadonlySet<string> = new Set()
    if (dispatch.findings) {
      // Only from the control plane's own origin: the run's credential goes nowhere else (rule 12).
      const got = sameOrigin(dispatch.findings.url, dispatch.callbackUrl)
        ? await fetchFindings(dispatch.findings.url, auth, doFetch)
        : "their address is not the control plane's"
      if (typeof got === 'string') {
        err(`neat recon worker: the agent's findings were not replayed: ${got}\n`)
      } else {
        // A name with a space, which no repository name has: the checkout sits beside it, named after the repository.
        const file = path.join(work, 'agent findings.json')
        const written = await fs.writeFile(file, JSON.stringify(got), { mode: 0o600 }).then(() => true, () => false)
        if (written) {
          findingsArgs.push('--findings', file)
          fetchedIds = new Set(got.findings.map((f) => reconFindingId(f)))
        } else {
          err("neat recon worker: the agent's findings were not replayed: they could not be written\n")
        }
      }
    }

    // What production used, when the dispatch says where to read it (rule 13). Beside the findings, for the same reasons.
    const productionArgs: string[] = []
    let production: ProductionInput | undefined
    if (dispatch.production) {
      const got = sameOrigin(dispatch.production.url, dispatch.callbackUrl)
        ? await fetchProduction(dispatch.production.url, auth, doFetch)
        : "its address is not the control plane's"
      if (typeof got === 'string') err(`neat recon worker: production's routes could not be read: ${got}\n`)
      production = typeof got === 'string' ? { state: 'unreadable' } : got
      const file = path.join(work, 'production routes.json')
      const written = await fs.writeFile(file, JSON.stringify(production), { mode: 0o600 }).then(() => true, () => false)
      if (written) productionArgs.push('--production', file, ...(dispatch.production.privateRepository === true ? ['--private-repository'] : []))
      else {
        err("neat recon worker: production's routes could not be written, so nothing is compared with them\n")
        production = { state: 'unreadable' }
      }
    }

    await phase('exercise')
    const cli = deps.cliEntry ?? defaultCliEntry()
    if (!cli) return finish({ completed: true, reason: 'sandbox-unavailable' })
    const budget = left() - CALLBACK_RESERVE_MS
    if (budget <= 0) return finish({ completed: true, reason: 'budget' })
    // Fixed arguments, no shell. The gate's environment carries no credential of the run.
    // The gate reports where it is (NEAT_GATE_PROGRESS) and stops its checks at its own deadline
    // (NEAT_GATE_DEADLINE), early enough to print a verdict before this process has to stop it.
    const gateDeadline = deadline - CALLBACK_RESERVE_MS - GATE_STOP_MARGIN_MS
    const env = {
      ...gitEnv(),
      ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
      NEAT_TELEMETRY: '0',
      NEAT_GATE_PROGRESS: '1',
      NEAT_GATE_DEADLINE: String(gateDeadline),
      // A relaxation is taken only from a known base, and never when the dispatch says otherwise (rule 5).
      NEAT_GATE_SUITE_FROM: dispatch.baseCommit && dispatch.suiteFrom === undefined ? 'base' : 'none',
    }
    const watch = progressWatch({ now, send: (p) => callback({ phase: 'exercise', progress: p }) })
    // The project's own ceilings, only those it set: an unset one is measured at its default and warns (ADR-325).
    const ceilings = [
      ...(dispatch.blastRadius?.maxFiles !== undefined ? ['--max-files', String(dispatch.blastRadius.maxFiles)] : []),
      ...(dispatch.blastRadius?.maxServices !== undefined ? ['--max-services', String(dispatch.blastRadius.maxServices)] : []),
    ]
    const gate = await exec(process.execPath, [cli, 'gate', '--sandbox', '--base', base, '--head', dispatch.commit, ...ceilings, ...findingsArgs, ...productionArgs, '--json'], {
      cwd: repo,
      timeoutMs: budget,
      env,
      onStderrLine: watch.line,
      signal: watch.stalled,
    })
    await watch.close()
    if (watch.stalledAt() !== null) {
      // No progress for STALL_MS: the run ends unknown, naming the stage the gate was in.
      return finish({
        completed: true,
        reason: 'sandbox-unavailable',
        conditions: [{ name: `${STALLED_PREFIX}${watch.stalledAt()}`, status: 'unknown', source: 'oracle', reason: 'sandbox-unavailable' }],
      })
    }
    if (gate.timedOut) return finish({ completed: true, reason: 'budget' })
    const line = gate.stdout.trim().split('\n').at(-1) ?? ''
    let parsed: GateRunRecord
    try {
      parsed = GateRunRecordSchema.parse(JSON.parse(line))
    } catch {
      err('neat recon worker: the gate gave no verdict\n')
      return finish({ completed: true, reason: 'sandbox-unavailable' })
    }

    await phase('judge')
    await uploadEvidence(dispatch, auth, parsed, doFetch, err)
    const directives = (parsed.directives ?? [])
      .map((d) => ({ code: d.code, nodes: d.nodes.filter(sendableNode).slice(0, 50) }))
      .filter((d) => d.nodes.length > 0)
      .slice(0, 200)
    // What the n8n and cases checks read, for the run page (recon-worker.md rule 7). Left off whole, and said, when
    // the control plane couldn't take it, so the conditions and the verdict still land.
    const workflows = workflowsOf(parsed)
    const cases = casesOf(parsed)
    const uiFlows = uiFlowsOf(parsed)
    for (const why of [workflows.why, cases.why, uiFlows.why]) if (why) err(`neat recon worker: ${why}, so it was not sent\n`)
    const findings = findingOutcomesOf(parsed, fetchedIds)
    const productionComparison = comparisonOf(parsed, production)
    return finish({
      completed: true,
      conditions: conditionsOf(parsed),
      ...(directives.length ? { directives } : {}),
      ...(workflows.workflows ? { workflows: workflows.workflows } : {}),
      ...(cases.cases ? { cases: cases.cases } : {}),
      ...(uiFlows.uiFlows ? { uiFlows: uiFlows.uiFlows } : {}),
      // A relaxation is taken only from a known base: one the dispatch names (rule 12).
      ...(findings.length > 0 ? { findings, ...(dispatch.baseCommit ? findingsAdvisoryOf(parsed) : {}) } : {}),
      ...(productionComparison ? { productionComparison } : {}),
    })
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * The gate's progress, read from its stderr (`NEAT-PROGRESS {json}`, gate-progress.ts), sent on as
 * progress callbacks: one on each change of stage, and at most one per PROGRESS_EVERY_MS otherwise.
 * A callback the control plane refuses turns progress off for the run; the run goes on. With no
 * progress for STALL_MS, `stalled` aborts, and `stalledAt` names the last stage.
 */
export function progressWatch(opts: {
  now: () => number
  send: (p: GateProgress) => Promise<boolean>
  stallMs?: number
  everyMs?: number
  pollMs?: number
}): { line: (l: string) => void; stalled: AbortSignal; stalledAt: () => string | null; close: () => Promise<void> } {
  const stallMs = opts.stallMs ?? STALL_MS
  const everyMs = opts.everyMs ?? PROGRESS_EVERY_MS
  const abort = new AbortController()
  let on = true
  let stage = 'exercise'
  let heardAt = opts.now()
  let sentAt = -Infinity
  let sentStage: string | null = null
  let latest: GateProgress | null = null
  let chain: Promise<void> = Promise.resolve()
  let stalledAt: string | null = null
  const flush = (): void => {
    if (!on || !latest) return
    const p = latest
    latest = null
    sentAt = opts.now()
    sentStage = p.stage
    chain = chain.then(async () => {
      if (on && !(await opts.send(p))) on = false
    })
  }
  const poll = setInterval(() => {
    if (opts.now() - heardAt >= stallMs && stalledAt === null) {
      stalledAt = stage
      abort.abort()
    } else if (latest && opts.now() - sentAt >= everyMs) {
      flush()
    }
  }, opts.pollMs ?? 5_000)
  poll.unref?.()
  return {
    line: (l) => {
      if (!l.startsWith(PROGRESS_PREFIX)) return
      let p: GateProgress
      try {
        p = JSON.parse(l.slice(PROGRESS_PREFIX.length)) as GateProgress
      } catch {
        return
      }
      if (typeof p?.stage !== 'string' || !PROGRESS_STAGE.test(p.stage)) return
      const counted = Number.isInteger(p.done) && Number.isInteger(p.total) && p.done! >= 0 && p.done! <= p.total!
      latest = counted ? { stage: p.stage, done: p.done!, total: p.total! } : { stage: p.stage }
      stage = p.stage
      heardAt = opts.now()
      if (p.stage !== sentStage || opts.now() - sentAt >= everyMs) flush()
    },
    stalled: abort.signal,
    stalledAt: () => stalledAt,
    close: async () => {
      clearInterval(poll)
      await chain
    },
  }
}

/**
 * Where to clone from. The control plane may hand a short-lived read-only clone URL for the run's
 * repository at `<callbackUrl>/clone` with the run's credential; with none (404), the public URL.
 */
async function resolveCloneUrl(dispatch: ReconDispatch, auth: Record<string, string>, doFetch: typeof fetch): Promise<string> {
  const publicUrl = `https://github.com/${dispatch.repo.owner}/${dispatch.repo.name}.git`
  try {
    const res = await doFetch(`${dispatch.callbackUrl}/clone`, { method: 'POST', headers: auth, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!res.ok) return publicUrl
    const body = (await res.json().catch(() => null)) as { cloneUrl?: unknown } | null
    const url = typeof body?.cloneUrl === 'string' ? body.cloneUrl : ''
    return /^https:\/\/[^/]+\//.test(url) ? url : publicUrl
  } catch {
    return publicUrl
  }
}

/**
 * The subject's findings as a replay set (at most 100), or why there are none to replay (recon-worker.md rule 12):
 * 404 none held, 410 the steps were released, anything else a refusal or an answer outside the shape.
 */
export async function fetchFindings(url: string, auth: Record<string, string>, doFetch: typeof fetch): Promise<ReconReplaySet | string> {
  try {
    // A redirect is refused, so the run's credential is never sent on to another address.
    const res = await doFetch(url, { headers: auth, redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (res.status === 404) return 'the control plane holds none for this attempt'
    if (res.status === 410) return 'their steps were released'
    if (!res.ok) return `the control plane answered ${res.status}`
    const text = await readCapped(res, FINDINGS_MAX_BYTES)
    if (text === null) return `the answer was over ${FINDINGS_MAX_BYTES / (1024 * 1024)} MB`
    let body: unknown = null
    try {
      body = JSON.parse(text)
    } catch {
      body = null
    }
    const parsed = ReconReplaySetSchema.safeParse(body)
    return parsed.success ? parsed.data : 'the answer was not a replay set of at most 100 findings'
  } catch {
    return 'the control plane could not be reached'
  }
}

/** What production used, or why it couldn't be read (rule 13). Parsed, so nothing beyond the shape is written down. */
export async function fetchProduction(url: string, auth: Record<string, string>, doFetch: typeof fetch): Promise<ProductionRoutes | string> {
  try {
    const res = await doFetch(url, { headers: auth, redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!res.ok) return `the control plane answered ${res.status}`
    const text = await readCapped(res, PRODUCTION_MAX_BYTES)
    if (text === null) return `the answer was over ${PRODUCTION_MAX_BYTES / (1024 * 1024)} MB`
    let body: unknown = null
    try {
      body = JSON.parse(text)
    } catch {
      body = null
    }
    const parsed = ProductionRoutesSchema.safeParse(body)
    return parsed.success ? parsed.data : 'the answer was not a list of routes'
  } catch {
    return 'the control plane could not be reached'
  }
}

/** The comparison to send: the gate's own when it made one, else why there was nothing to compare. */
export function comparisonOf(record: GateRunRecord, production: ProductionInput | undefined): ProductionComparison | undefined {
  if (!production) return undefined
  if (production.state === 'unreadable') return { state: 'unreadable' }
  if (production.state === 'none') return { state: 'no-data', reason: production.reason }
  const parsed = ProductionComparisonSchema.safeParse(record.sandbox?.['recon-observed-breaks'])
  return parsed.success ? parsed.data : undefined
}

/** The most of production's list the worker reads. */
export const PRODUCTION_MAX_BYTES = 2 * 1024 * 1024

/** `findingsAdvisory` when the gate ran `recon-repro` as advisory, which only base's suite can set (rule 12). */
export function findingsAdvisoryOf(record: GateRunRecord): { findingsAdvisory?: true } {
  return Array.isArray(record.advisory) && record.advisory.includes('recon-repro') ? { findingsAdvisory: true } : {}
}

/**
 * Each fetched finding the gate replayed, with its outcome, from `recon-repro`'s evidence (recon-worker.md rule 12).
 * Only ids the worker fetched, each once.
 */
export function findingOutcomesOf(record: GateRunRecord, fetched: ReadonlySet<string>): WorkerFindingOutcome[] {
  const evidence = record.sandbox?.['recon-repro'] as { findings?: Array<{ id?: unknown; outcome?: unknown }> } | undefined
  const out: WorkerFindingOutcome[] = []
  const seen = new Set<string>()
  for (const f of evidence?.findings ?? []) {
    const outcome = ReconReproOutcomeSchema.safeParse(f.outcome)
    if (typeof f.id !== 'string' || !fetched.has(f.id) || seen.has(f.id) || !outcome.success) continue
    seen.add(f.id)
    out.push({ id: f.id, outcome: outcome.data })
  }
  return out
}

/** The most of a findings answer the worker reads: 100 findings of 50 steps each, with room for request bodies. */
export const FINDINGS_MAX_BYTES = 16 * 1024 * 1024

/** A response body as text, or null once it passes `max` bytes (read no further). */
async function readCapped(res: Response, max: number): Promise<string | null> {
  const declared = Number(res.headers.get('content-length') ?? NaN)
  if (Number.isFinite(declared) && declared > max) return null
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

async function fetchTestData(dispatch: ReconDispatch, auth: Record<string, string>, ask: { names: string[]; database: boolean }, doFetch: typeof fetch): Promise<'ok' | 'ended' | 'failed'> {
  try {
    const res = await doFetch(dispatch.testData.url, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ names: ask.names, database: ask.database }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    // Read and dropped (see the caller): only whether it was delivered is kept.
    await res.arrayBuffer().catch(() => undefined)
    return res.ok ? 'ok' : res.status === 422 ? 'ended' : 'failed'
  } catch {
    return 'failed'
  }
}

/** The run's request evidence (recon-artifacts rule 1), scrubbed (rule 6), under the size cap. Best effort. */
async function uploadEvidence(dispatch: ReconDispatch, auth: Record<string, string>, record: GateRunRecord, doFetch: typeof fetch, err: (s: string) => void): Promise<void> {
  if (!record.sandbox || Object.keys(record.sandbox).length === 0) return
  const body = Buffer.from(JSON.stringify(scrubRecord(record.sandbox)), 'utf8')
  if (body.length > ARTIFACT_MAX_BYTES) {
    err('neat recon worker: the request evidence is over the artifact cap, so it was not uploaded\n')
    return
  }
  try {
    const res = await doFetch(`${dispatch.callbackUrl}/artifacts`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json', 'x-neat-artifact-kind': 'request-evidence' },
      body,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS * 4),
    })
    if (!res.ok) err(`neat recon worker: the evidence upload was answered ${res.status}\n`)
  } catch {
    err('neat recon worker: the evidence upload could not reach the control plane\n')
  }
}

const USAGE = [
  'usage: neat recon worker --dispatch <file> --token-file <file>',
  '',
  '  The process inside a hosted Recon runner VM. Reads the control plane\'s dispatch, runs',
  '  `neat gate --sandbox` on base and head within the run\'s deadline, and reports the',
  '  conditions to the run\'s callback with the run\'s own credential.',
  '',
].join('\n')

/** `neat recon worker` argv (after `recon worker`). Exit 0 when the terminal callback was taken. */
export async function runReconWorkerCommand(argv: string[], deps: WorkerDeps = {}): Promise<number> {
  const out = (s: string) => void process.stdout.write(s)
  const err = deps.err ?? ((s: string) => void process.stderr.write(s))
  if (argv.includes('--help') || argv.includes('-h')) {
    out(USAGE)
    return 0
  }
  const flag = (name: string) => {
    const i = argv.indexOf(name)
    return i >= 0 && argv[i + 1] && !argv[i + 1]!.startsWith('--') ? argv[i + 1] : undefined
  }
  const dispatchFile = flag('--dispatch')
  const tokenFile = flag('--token-file')
  if (!dispatchFile) {
    err(USAGE)
    return 2
  }
  let dispatch: ReconDispatch
  try {
    dispatch = ReconDispatchSchema.parse(JSON.parse(await fs.readFile(dispatchFile, 'utf8')))
  } catch {
    // Never echo the file: it may hold the credential.
    err('neat recon worker: the dispatch could not be read\n')
    return 64
  }
  const token = tokenFile ? (await fs.readFile(tokenFile, 'utf8').catch(() => '')).trim() : (dispatch.callbackToken ?? '')
  if (!token) {
    err('neat recon worker: no run credential\n')
    return 64
  }
  // The dispatch and the credential are in memory now, and nothing reads the files again, so they are
  // removed before any container is built. A file on a read-only mount stays, and the run goes on.
  for (const file of [tokenFile, dispatchFile]) if (file) await fs.rm(file, { force: true }).catch(() => undefined)
  return runReconWorker(dispatch, token, { ...deps, err })
}
