// "Run Recon here": the one owner of the hosted-or-local choice (mcp-tools.md, the Recon tools;
// neat#1991 and neat#1992). The MCP tools (`recon_run`, `recon_status`) and `neat recon` both
// call this module, so the choice and the verdict shape are made once.
//
// Deniz on #1991 (2026-12-13): a run is hosted when the project is connected to hosted, else local
// through `neat gate --sandbox` in the user's Docker, with the same verdict shape either way.
// Connected means the control-plane credentials are set (cp-creds.ts), or the project's ADR-273
// binding is `hosted`. An unreachable control plane, or a 401, throws (TransportError, HttpError):
// it is never folded into a verdict. `unknown` is kept for runs the control plane answered for.

import {
  RECON_YML_STARTER,
  ReconRunViewSchema,
  ReconVerdictSchema,
  isReconRunFinished,
  GateCoverageEmptySchema,
  type GateCoverageEmpty,
  type GateRunRecord,
  type GateUnknownReason,
  type ReconDirective,
  type ReconRunCondition,
  type ReconRunView,
  type ReconScope,
  type ReconSubject,
  type ReconVerdict,
} from '@neat.is/types'
import { HttpError, TransportError } from './cli-client.js'
import { resolveCpCreds, type CpCreds } from './cp-creds.js'
import { editReconSuiteText, type ReconSuiteEdit } from './sandbox/recon-suite-patch.js'
import { parseReconSuite } from './sandbox/recon-suite.js'

export { readSubject, digestOf, NotAGitCheckoutError } from './recon-subject.js'
export { HttpError, TransportError }

/** A daemon this module can reach: its REST endpoint and bearer. */
export interface DaemonRef {
  endpoint: string
  authToken?: string
}

export type ReconTarget =
  | { kind: 'hosted'; via: 'credentials' | 'binding' | 'forced'; creds: CpCreds | null }
  | { kind: 'local'; via: 'default' | 'forced'; daemon?: DaemonRef }

/** A set-up problem the caller can fix (no credentials, no project, no daemon): not a verdict. */
export class ReconSetupError extends Error {}

export interface ReconTargetOptions {
  /** `neat recon --local` forces the local path; a caller may force hosted too. */
  force?: 'local' | 'hosted'
  /** The project's ADR-273 binding, when the caller resolved one. */
  binding?: 'hosted' | 'local'
  /** The local daemon, when the caller has one. `neat recon` in CI has none and runs in-process. */
  daemon?: DaemonRef
}

/** Hosted or local. Never fails for want of a daemon: a local result's `daemon` is optional. */
export function reconTarget(env: NodeJS.ProcessEnv, opts: ReconTargetOptions = {}): ReconTarget {
  const creds = resolveCpCreds(env)
  const local = (via: 'default' | 'forced'): ReconTarget => ({ kind: 'local', via, ...(opts.daemon ? { daemon: opts.daemon } : {}) })
  if (opts.force === 'local') return local('forced')
  if (opts.force === 'hosted') return { kind: 'hosted', via: 'forced', creds }
  if (creds) return { kind: 'hosted', via: 'credentials', creds }
  if (opts.binding === 'hosted') return { kind: 'hosted', via: 'binding', creds: null }
  return local('default')
}

export interface ReconRunDeps {
  fetchImpl?: typeof fetch
}

export interface StartReconRunInput {
  scope: ReconScope
  /** Hosted: the clean, pushed subject (readSubject). Local runs read their own. */
  subject?: Pick<ReconSubject, 'owner' | 'name' | 'commit'>
  /** Hosted: a pull request's or a push's base commit (recon-runs.md rule 1). */
  baseCommit?: string
  /** Hosted: what asked for the run (recon-runs.md rule 4). Defaults to `agent`. */
  trigger?: string
}

/** True once a run is `completed` or `cancelled`; nothing about it changes after that. */
export const isFinished = isReconRunFinished

// ── verdicts ─────────────────────────────────────────────────────────────────────

/**
 * neat-infra recon-runs.md rule 7 over reported conditions: `passed` only when at least one
 * `oracle` condition exists and every one passes, `failed` when any fails, else `unknown`.
 */
export function verdictOfConditions(conditions: readonly ReconRunCondition[]): 'passed' | 'failed' | 'unknown' {
  const oracle = conditions.filter((c) => c.source === 'oracle')
  if (oracle.some((c) => c.status === 'fail')) return 'failed'
  if (oracle.length > 0 && oracle.every((c) => c.status === 'pass')) return 'passed'
  return 'unknown'
}

const view = (v: ReconRunView): ReconRunView => ReconRunViewSchema.parse(v)

/**
 * A stored local gate run as a Recon run. The gate's own `passed` already applies rule 7's split:
 * a required provider is an `oracle` condition and a non-required one never affects `passed`
 * (no-regression-gate.md section 5), so `passed` decides; otherwise any failing condition makes
 * it `failed`, and the rest `unknown`. A local run is recorded as `full` until D4's selection
 * reaches `gate --sandbox` (rest-api.md, the Recon run routes).
 */
export function viewOfGateRun(record: GateRunRecord): ReconRunView {
  const conditions: ReconRunCondition[] = record.verdict.conditions.map((c) => ({
    name: c.name,
    status: c.status,
    source: 'oracle',
    ...(c.reason ? { reason: c.reason } : {}),
    ...(c.status === 'pass' && c.coverage?.empty ? { empty: c.coverage.empty } : {}),
  }))
  const verdict: ReconVerdict = record.verdict.passed ? 'passed' : conditions.some((c) => c.status === 'fail') ? 'failed' : 'unknown'
  const s = record.subject
  return view({
    where: 'local',
    ...(record.reconRunId ? { runId: record.reconRunId } : {}),
    status: 'completed',
    verdict,
    blocks: verdict !== 'passed',
    subject: s
      ? { owner: s.owner, name: s.name, commit: s.commit, subjectDigest: s.subjectDigest, scope: s.scope }
      : { ...(record.headSha ? { commit: record.headSha } : {}), scope: 'full' },
    conditions,
    directives: record.directives ?? [],
    ...(record.computedAt ? { completedAt: record.computedAt } : {}),
  })
}

/** Hosted Recon that can't take a run (no runner, no route yet): `unknown`, NEAT's side, never a pass. */
export function hostedUnavailable(scope: ReconScope, blockers: string[] = []): ReconRunView {
  return view({
    where: 'hosted',
    status: 'completed',
    verdict: 'unknown',
    blocks: true,
    reason: 'sandbox-unavailable',
    subject: { scope },
    conditions: [],
    directives: [],
    ...(blockers.length > 0 ? { blockers } : {}),
  })
}

// K1's run (neat-infra docs/hosting/recon-api.md, "The run"), read defensively: only the fields
// the view carries are taken, so nothing else the control plane adds can reach an agent.
interface HostedRun {
  id?: unknown
  repo?: { owner?: unknown; name?: unknown }
  commit?: unknown
  subjectDigest?: unknown
  scope?: unknown
  status?: unknown
  verdict?: unknown
  reason?: unknown
  conditions?: unknown
  counts?: unknown
  directives?: unknown
  createdAt?: unknown
  startedAt?: unknown
  completedAt?: unknown
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)

/** A hosted condition's `coverage.empty`, kept only on a pass and only from the closed set. */
function hostedEmpty(c: Record<string, unknown>): { empty?: GateCoverageEmpty } {
  if (c.status !== 'pass' || typeof c.coverage !== 'object' || c.coverage === null) return {}
  const empty = GateCoverageEmptySchema.safeParse((c.coverage as Record<string, unknown>).empty)
  return empty.success ? { empty: empty.data } : {}
}

/** K1's run as a Recon run view. A run still in flight is `in-flight`; a cancelled one `cancelled`. */
export function viewOfHostedRun(run: HostedRun): ReconRunView {
  const status = run.status === 'queued' || run.status === 'running' || run.status === 'cancelled' ? run.status : 'completed'
  const conditions: ReconRunCondition[] = Array.isArray(run.conditions)
    ? (run.conditions as Array<Record<string, unknown>>)
        .filter((c) => typeof c?.name === 'string' && ['pass', 'fail', 'unknown'].includes(c.status as string))
        .map((c) => ({
          name: c.name as string,
          status: c.status as 'pass' | 'fail' | 'unknown',
          source: c.source === 'agent' ? ('agent' as const) : ('oracle' as const),
          ...hostedEmpty(c),
        }))
    : []
  const verdict: ReconVerdict =
    status === 'queued' || status === 'running'
      ? 'in-flight'
      : status === 'cancelled'
        ? 'cancelled'
        : // The control plane derives the verdict (rule 7), so its word is taken; a completed run
          // without one is judged from its conditions, which can't make a pass out of nothing.
          run.verdict === 'passed' || run.verdict === 'failed' || run.verdict === 'unknown'
          ? run.verdict
          : verdictOfConditions(conditions)
  const parsedReason = typeof run.reason === 'string' ? (run.reason as GateUnknownReason) : undefined
  const directives = Array.isArray(run.directives) ? (run.directives as ReconDirective[]) : []
  const candidate = {
    where: 'hosted' as const,
    ...(str(run.id) ? { runId: str(run.id) } : {}),
    status,
    verdict,
    blocks: verdict !== 'passed',
    ...(parsedReason && (verdict === 'unknown' || verdict === 'cancelled') ? { reason: parsedReason } : {}),
    subject: {
      ...(str(run.repo?.owner) ? { owner: str(run.repo?.owner) } : {}),
      ...(str(run.repo?.name) ? { name: str(run.repo?.name) } : {}),
      ...(str(run.commit) ? { commit: str(run.commit) } : {}),
      ...(str(run.subjectDigest) ? { subjectDigest: str(run.subjectDigest) } : {}),
      scope: run.scope === 'full' ? ('full' as const) : ('blast-radius' as const),
    },
    conditions,
    ...(run.counts && typeof run.counts === 'object' ? { counts: run.counts as ReconRunView['counts'] } : {}),
    directives,
    ...(str(run.startedAt) ? { startedAt: str(run.startedAt) } : {}),
    ...(str(run.completedAt) ? { completedAt: str(run.completedAt) } : {}),
  }
  const parsed = ReconRunViewSchema.safeParse(candidate)
  if (parsed.success) return parsed.data
  // A field the control plane sent that the view can't hold (an unknown reason or directive code):
  // keep the run, drop the extras, and never upgrade the verdict.
  return view({ ...candidate, directives: [], ...(candidate.reason ? { reason: undefined } : {}), counts: undefined } as ReconRunView)
}

// ── transport ────────────────────────────────────────────────────────────────────

async function call(fetchImpl: typeof fetch, url: string, init: RequestInit): Promise<{ status: number; body: unknown; text: string; retryAfter?: number }> {
  let res: Response
  try {
    res = await fetchImpl(url, init)
  } catch (err) {
    throw new TransportError(`could not reach ${new URL(url).origin}: ${(err as Error).message}`)
  }
  const text = await res.text().catch(() => '')
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }
  const ra = Number(res.headers.get('retry-after'))
  if (res.status === 401) throw new HttpError(401, `${new URL(url).origin} refused the credentials (401)`, text)
  return { status: res.status, body, text, ...(Number.isFinite(ra) && ra > 0 ? { retryAfter: ra } : {}) }
}

const errorText = (r: { status: number; body: unknown }): string => {
  const b = r.body as { error?: unknown; message?: unknown } | null
  return str(b?.error) ?? str(b?.message) ?? `HTTP ${r.status}`
}

const fail = (r: { status: number; body: unknown; text: string; retryAfter?: number }): never => {
  throw new HttpError(r.status, errorText(r), r.text, r.retryAfter)
}

/** A 404 from a server that has no such route (Fastify's own "Route ... not found"), not a missing resource. */
const missingRoute = (r: { status: number; body: unknown }): boolean =>
  r.status === 404 && /^Route /.test(str((r.body as { message?: unknown } | null)?.message) ?? '')

function authHeaders(token?: string, json = false): Record<string, string> {
  return { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(json ? { 'content-type': 'application/json' } : {}) }
}

/** The hosted project id: NEAT_CP_PROJECT_ID, else the only project on GET /me. */
async function hostedProject(target: Extract<ReconTarget, { kind: 'hosted' }>, fetchImpl: typeof fetch): Promise<{ creds: CpCreds; projectId: string }> {
  const creds = target.creds
  if (!creds) {
    throw new ReconSetupError('this project is hosted, but no control-plane credentials are set: run `neat login`, or set NEAT_API_KEY (and NEAT_CP_PROJECT_ID)')
  }
  if (creds.projectId) return { creds, projectId: creds.projectId }
  const r = await call(fetchImpl, `${creds.cpUrl}/me`, { headers: authHeaders(creds.apiKey) })
  // A project key reaches its own project's Recon routes and never GET /me (recon-runs rule 12).
  if (r.status === 403) throw new ReconSetupError('this key can\'t list projects (a project key): set NEAT_CP_PROJECT_ID to its project')
  if (r.status !== 200) fail(r)
  const projects = ((r.body as { projects?: Array<{ id?: unknown }> } | null)?.projects ?? []).map((p) => str(p.id)).filter((id): id is string => !!id)
  if (projects.length !== 1) {
    throw new ReconSetupError(
      projects.length === 0 ? 'the hosted account has no project' : 'the hosted account has several projects: set NEAT_CP_PROJECT_ID to the one to run Recon for',
    )
  }
  return { creds, projectId: projects[0]! }
}

function localDaemon(target: Extract<ReconTarget, { kind: 'local' }>): DaemonRef {
  if (!target.daemon) throw new ReconSetupError("no NEAT daemon for this project: start it with `neat up`, or run `neat recon --local` to run in this process")
  return target.daemon
}

const base = (endpoint: string): string => endpoint.replace(/\/+$/, '')

// ── start and read ───────────────────────────────────────────────────────────────

/** Start a run. Answers at once with the run, in flight; it never waits one out. */
export async function startReconRun(target: ReconTarget, input: StartReconRunInput, deps: ReconRunDeps = {}): Promise<ReconRunView> {
  const fetchImpl = deps.fetchImpl ?? fetch
  if (target.kind === 'local') {
    const daemon = localDaemon(target)
    const r = await call(fetchImpl, `${base(daemon.endpoint)}/recon/runs`, {
      method: 'POST',
      headers: authHeaders(daemon.authToken, true),
      body: JSON.stringify({ scope: input.scope }),
    })
    // 409: one run is in flight already, and the answer is that run.
    const run = (r.body as { run?: unknown } | null)?.run ?? r.body
    if (r.status === 202 || r.status === 200 || r.status === 409) {
      const parsed = ReconRunViewSchema.safeParse(run)
      if (parsed.success) return parsed.data
    }
    return fail(r)
  }
  const { creds, projectId } = await hostedProject(target, fetchImpl)
  const s = input.subject
  if (!s?.owner || !s.name || !s.commit) throw new ReconSetupError('a hosted run needs a GitHub repository (the origin remote) and a full commit')
  const r = await call(fetchImpl, `${creds.cpUrl}/me/projects/${encodeURIComponent(projectId)}/recon/runs`, {
    method: 'POST',
    headers: authHeaders(creds.apiKey, true),
    body: JSON.stringify({
      owner: s.owner,
      name: s.name,
      commit: s.commit,
      ...(input.baseCommit ? { baseCommit: input.baseCommit } : {}),
      scope: input.scope,
      trigger: { kind: input.trigger ?? 'agent' },
    }),
  })
  if (r.status === 200 || r.status === 201) return viewOfHostedRun((r.body ?? {}) as HostedRun)
  if (r.status === 503 || missingRoute(r)) return hostedUnavailable(input.scope, blockersOf(r.body))
  return fail(r)
}

function blockersOf(body: unknown): string[] {
  const b = (body as { capabilities?: { blockers?: unknown } } | null)?.capabilities?.blockers
  return Array.isArray(b) ? b.filter((x): x is string => typeof x === 'string') : []
}

/** Which run a hosted read without a run id means, for a key that can't list runs: the subject's newest. */
export interface ReadReconRunOptions {
  subject?: Pick<ReconSubject, 'owner' | 'name' | 'commit'>
  scope?: ReconScope
}

/**
 * Read a run: the given id, else the newest. Null when there's no run at all. Local reads the run
 * in flight or the newest stored run; an id that is no longer the newest reads as null, and the
 * subject's verdict read (GET /recon/verdict) answers for it. Hosted, a project key can't list the
 * project's runs (recon-runs rule 12), so without an id it reads `opts.subject`'s run through the
 * verdict route; with no subject either, that is a set-up error naming what to pass.
 */
export async function readReconRun(
  target: ReconTarget,
  runId?: string,
  deps: ReconRunDeps = {},
  opts: ReadReconRunOptions = {},
): Promise<ReconRunView | null> {
  const fetchImpl = deps.fetchImpl ?? fetch
  if (target.kind === 'local') {
    const daemon = localDaemon(target)
    const r = await call(fetchImpl, `${base(daemon.endpoint)}/recon/runs/current`, { headers: authHeaders(daemon.authToken) })
    if (r.status === 404 && !missingRoute(r)) return null
    if (r.status !== 200) return fail(r)
    const v = ReconRunViewSchema.parse(r.body)
    return runId && v.runId !== runId ? null : v
  }
  const { creds, projectId } = await hostedProject(target, fetchImpl)
  const root = `${creds.cpUrl}/me/projects/${encodeURIComponent(projectId)}/recon`
  if (runId) {
    const r = await call(fetchImpl, `${root}/runs/${encodeURIComponent(runId)}`, { headers: authHeaders(creds.apiKey) })
    if (r.status === 200) return viewOfHostedRun((r.body ?? {}) as HostedRun)
    if (r.status === 503 || missingRoute(r)) return hostedUnavailable('blast-radius', blockersOf(r.body))
    return fail(r)
  }
  const r = await call(fetchImpl, root, { headers: authHeaders(creds.apiKey) })
  if (r.status === 503 || missingRoute(r)) return hostedUnavailable('blast-radius', blockersOf(r.body))
  if (r.status === 403) return readBySubject(fetchImpl, creds, root, opts)
  if (r.status !== 200) return fail(r)
  const b = r.body as { capabilities?: { available?: unknown }; runs?: unknown } | null
  const runs = Array.isArray(b?.runs) ? (b!.runs as HostedRun[]) : []
  if (runs.length === 0) {
    return b?.capabilities?.available === false ? hostedUnavailable('blast-radius', blockersOf(b)) : null
  }
  return viewOfHostedRun(runs[0]!)
}

/** What hosted holds for one subject: its run, no run, or no answer at all (no runner, no route). */
export type HostedSubjectRun = { run: ReconRunView | null } | { unavailable: string[] }

/** The subject's run through GET /recon/verdict, then the run itself: the read a project key may make. */
async function subjectRun(
  fetchImpl: typeof fetch,
  creds: CpCreds,
  root: string,
  s: { owner: string; name: string; commit: string },
  scope: ReconScope,
): Promise<HostedSubjectRun> {
  const q = new URLSearchParams({ owner: s.owner, name: s.name, commit: s.commit, scope })
  const v = await call(fetchImpl, `${root}/verdict?${q}`, { headers: authHeaders(creds.apiKey) })
  if (v.status === 503 || missingRoute(v)) return { unavailable: blockersOf(v.body) }
  if (v.status !== 200) return fail(v)
  const id = str((v.body as { runId?: unknown } | null)?.runId)
  if (!id) return { run: null }
  const r = await call(fetchImpl, `${root}/runs/${encodeURIComponent(id)}`, { headers: authHeaders(creds.apiKey) })
  if (r.status === 200) return { run: viewOfHostedRun((r.body ?? {}) as HostedRun) }
  return fail(r)
}

async function readBySubject(fetchImpl: typeof fetch, creds: CpCreds, root: string, opts: ReadReconRunOptions): Promise<ReconRunView | null> {
  const s = opts.subject
  if (!s?.owner || !s.name || !s.commit) {
    throw new ReconSetupError("this key can't list the project's runs (a project key): pass the run id recon_run answered with, or the commit the run was for")
  }
  const scope = opts.scope ?? 'blast-radius'
  const got = await subjectRun(fetchImpl, creds, root, { owner: s.owner, name: s.name, commit: s.commit }, scope)
  return 'unavailable' in got ? hostedUnavailable(scope, got.unavailable) : got.run
}

/**
 * One subject's hosted run, never the newest run (cli-surface.md, the ship gate's hosted
 * project): the verdict route for the repository, commit and scope, then that run. The caller
 * checks the run is exactly its subject. `{ run: null }` when hosted has no run for it, and
 * `unavailable` when hosted can't answer, which is never a verdict. Throws as readReconRun does:
 * ReconSetupError without credentials, TransportError when unreachable, HttpError on a refusal.
 */
export async function readHostedSubjectRun(
  target: Extract<ReconTarget, { kind: 'hosted' }>,
  subject: Pick<ReconSubject, 'owner' | 'name' | 'commit'>,
  scope: ReconScope,
  deps: ReconRunDeps = {},
): Promise<HostedSubjectRun> {
  const fetchImpl = deps.fetchImpl ?? fetch
  if (!subject.owner || !subject.name) throw new ReconSetupError("hosted Recon needs a GitHub repository, and this checkout's origin isn't one")
  const { creds, projectId } = await hostedProject(target, fetchImpl)
  const root = `${creds.cpUrl}/me/projects/${encodeURIComponent(projectId)}/recon`
  return subjectRun(fetchImpl, creds, root, { owner: subject.owner, name: subject.name, commit: subject.commit }, scope)
}

/** What a pipeline asks before it ships: a pass has a lifetime there, and an override counts (neat#2587). */
export type ReconShipKind = 'publish' | 'deploy'

/** The control plane's answer to it. `expired` is a pass too old to count. */
export interface ReconShipAnswer {
  for: ReconShipKind
  verdict: ReconVerdict | 'expired'
  blocks: boolean
  override?: { by: 'owner' | 'admin'; at: string; expiresAt: string }
  runId?: string
}

/**
 * Whether one commit may be published or deployed: the verdict route at `full` scope, asked with
 * `for` (cli-surface.md, `neat recon`). `unavailable` when hosted can't answer. An answer this
 * can't read is `unknown` and blocks, and an override counts only when all of it can be read.
 */
export async function readShipAnswer(
  target: Extract<ReconTarget, { kind: 'hosted' }>,
  subject: Pick<ReconSubject, 'owner' | 'name' | 'commit'>,
  kind: ReconShipKind,
  deps: ReconRunDeps = {},
): Promise<ReconShipAnswer | { unavailable: string[] }> {
  const fetchImpl = deps.fetchImpl ?? fetch
  if (!subject.owner || !subject.name) throw new ReconSetupError("hosted Recon needs a GitHub repository, and this checkout's origin isn't one")
  const { creds, projectId } = await hostedProject(target, fetchImpl)
  const q = new URLSearchParams({ owner: subject.owner, name: subject.name, commit: subject.commit, scope: 'full', for: kind })
  const r = await call(fetchImpl, `${creds.cpUrl}/me/projects/${encodeURIComponent(projectId)}/recon/verdict?${q}`, { headers: authHeaders(creds.apiKey) })
  if (r.status === 503 || missingRoute(r)) return { unavailable: blockersOf(r.body) }
  if (r.status !== 200) return fail(r)
  const b = (r.body ?? {}) as { verdict?: unknown; blocks?: unknown; override?: { by?: unknown; at?: unknown; expiresAt?: unknown }; runId?: unknown }
  const known = ReconVerdictSchema.safeParse(b.verdict)
  const verdict = b.verdict === 'expired' ? 'expired' : known.success ? known.data : 'unknown'
  const o = b.override
  const at = str(o?.at)
  const expiresAt = str(o?.expiresAt)
  const by = o?.by === 'owner' || o?.by === 'admin' ? o.by : undefined
  const override: ReconShipAnswer['override'] = by && at && expiresAt ? { by, at, expiresAt } : undefined
  const runId = str(b.runId)
  return {
    for: kind,
    verdict,
    // Only a plain `false` lets it through, and only for a pass or an override.
    blocks: !(b.blocks === false && (verdict === 'passed' || override)),
    ...(override ? { override } : {}),
    ...(runId ? { runId } : {}),
  }
}

// Applying a flow proposal to qa.json and recon.yml (recon_suite_propose), from the module that
// owns recon.yml's format, so the MCP server takes no YAML dependency of its own.
export { patchSuiteFiles, selectPatch, suiteBasisOf, SuitePatchError, type ReconSuiteEdit } from './sandbox/recon-suite-patch.js'

/**
 * A person's own edit to recon.yml (recon_suite_configure, recon-suite.md section 10): `null` (no
 * file) starts from the starter file, and a result that wouldn't parse as a suite is refused.
 */
export function editReconSuite(reconYml: string | null, edits: readonly ReconSuiteEdit[]): string {
  return editReconSuiteText(reconYml, edits, RECON_YML_STARTER, parseReconSuite)
}
export {
  buildSuiteChange,
  checkSuiteTightening,
  findingSteps,
  findingStepName,
  parseFindingStepName,
  proposeCases,
  proposedCaseName,
  parseCaseName,
  caseRef,
  FINDING_STEP_HEADERS,
  type BuildSuiteChangeInput,
  type BuildSuiteChangeResult,
  type FindingStepsInput,
  type FindingStepsResult,
  type ProposeCasesInput,
  type ProposeCasesResult,
  type SuiteFiles,
  type TighteningCheck,
} from './sandbox/recon-suite-change.js'
