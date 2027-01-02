// The PR verdict, computed where the source, the extractor and the OBSERVED
// graph already are (ADR-235).
//
// neat-action posts a verdict-first comment on a pull request: what the PR adds
// and removes in the graph, and — against a connected host — what production
// actually runs through the things it touches. Producing it takes the engine:
// the PR's base and head are each extracted, and the two graphs diffed, before
// a host is asked anything. The hosted control plane has no engine and may not
// grow one, so on hosted NEAT the tenant daemon does this work and hands back
// the finished comment.
//
// What this module does for one request:
//   1. clone the base commit and the head commit, depth 1, into temp dirs;
//   2. extract each into its own scratch graph — never the project's graph;
//   3. diff them with the Action's own logic;
//   4. read the OBSERVED half from the project's live graph, which is only read;
//   5. render with the Action's own renderer, and return the markdown.
//
// The diffing, formatting and rendering are imported from the Action's module,
// not reimplemented: the hosted comment and the Action's comment are one
// implementation and cannot disagree.
//
// Bounds: one verdict at a time per daemon, one scratch graph per commit, a
// wall-clock limit, and temp dirs removed whatever happens.

import { bundledWorkspaceDrivers } from './installers/next-hook.js'
import { keptOutOfBundles } from './installers/javascript.js'
import { resolveEnvironment } from './runtime-env.js'
import { prEvidence } from './evidence-line.js'
import { createHash } from 'node:crypto'
import { promises as fs, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SERVICE_FILE_EXTENSIONS } from './extract/shared.js'
import {
  changedFileNodeIds,
  serviceRoots,
  changedNodeIds,
  changedNodesForObservedScan,
  diffGraphs,
  formatDivergences,
  graphFromExport,
  observedBreakFrom,
  renderVerdict,
} from '@neat.is/action/src/graph.mjs'
import {
  EdgeType,
  NodeType,
  Provenance,
  fileId,
  parseFileId,
  parseSymbolId,
  serviceId,
  PrVerdictBodySchema,
  type ErrorEvent,
  type Divergence,
  type SecurityDiff,
  type SecurityDiffEntry,
  type GateCondition,
  type GateFinding,
  type GateFindingLocus,
  type GateInput,
  type BlastRadiusCeiling,
  type NoRegressionGateVerdict,
} from '@neat.is/types'
import { defaultCloneCommit, scrubCloneToken, type CloneCommit } from './connectors/hosted-repos.js'
import { computeDivergences, newDivergences } from './divergences.js'
import { divergenceFindingId, vulnerabilityFindingId, vulnerabilityTarget } from './findings-ledger.js'
import { scanDiffGraphs } from './security-diff.js'
import { forgetTree, leavesRepository, linksNote, treeLinksLeftOut } from './copy-links.js'
import { extractFromDirectory } from './extract.js'
import { refusedCount, refusedNote } from './extract/scan-guard.js'
import { gapNote, packageGaps, passNote, type PackageGaps } from './extract/dependencies/coverage.js'
import { makeGraph, type NeatGraph } from './graph.js'
import { stagedCountForCommit } from './staged.js'
import { getObservedDependencies } from './traverse.js'
import { holdToAnswers, type FileReach } from './gate-answers.js'
import { gateProviders, evaluateGateProviders, type EvaluatedCondition, type GateConditionProvider } from './gate-providers.js'
import { reportStage } from './gate-progress.js'
import { CONDITIONS_FILE, formalGateProviders } from './formal/gate-providers.js'
import type { ProveOptions } from './formal/proofs.js'

/** Two shallow clones and two extractions of a large repo fit comfortably; a wedged clone does not. */
export const DEFAULT_PR_VERDICT_TIMEOUT_MS = 240_000

/**
 * The verdict budget: `NEAT_PR_VERDICT_TIMEOUT_MS` when it's a positive whole number of milliseconds, else
 * the default. A hosted tenant sets it to fit under its own request ceiling, since a large repo's two
 * extractions can outrun 240 s on one CPU (#1995).
 */
export function prVerdictTimeoutFromEnv(env: Record<string, string | undefined> = process.env): number {
  const raw = env.NEAT_PR_VERDICT_TIMEOUT_MS?.trim()
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_PR_VERDICT_TIMEOUT_MS
  const ms = Number(raw)
  return ms > 0 ? ms : DEFAULT_PR_VERDICT_TIMEOUT_MS
}

/** A changed-files list longer than this is a PR nobody reads a comment on; cap what is matched. */
export const MAX_CHANGED_FILES = 3000

export type PrVerdictStage = 'clone-base' | 'clone-head' | 'extract-base' | 'extract-head'

export interface PrVerdictRequest {
  owner: string
  name: string
  baseSha: string
  headSha: string
  /** `https://x-access-token:<token>@github.com/<owner>/<name>.git`. Used for the two clones, then gone. */
  cloneUrl: string
  /**
   * Repo-relative paths the PR changes, from the caller. Absent → the two trees are compared. Both
   * clones are extracted at the repo root, so repo-relative is also graph-relative here.
   */
  changedFiles?: string[]
  tone?: 'loud' | 'professional'
  /** The project's own blast-radius ceilings, each present only when set (ADR-325). */
  gate?: { blastRadius: BlastRadiusCeiling }
}

export interface PrVerdictResult {
  marker: string
  body: string
  base: { sha: string; nodes: number; edges: number }
  head: { sha: string; nodes: number; edges: number }
  changedFiles: number
  observedBreaks: number
  divergences: number
  // Divergences the head introduces over the base (ADR-277), keyed on identity. Raw across all
  // types over the EXTRACTED-only scratch graphs; the gate (G3) decides which types count.
  newDivergences: number
  // The no-regression gate verdict (ADR-277): four tri-state conditions + the findings a
  // PR-Sniper run can target. Additive to the rendered body.
  gate: NoRegressionGateVerdict
  durationMs: number
}

/** Why a verdict's clone failed (action-hosted-seam.md, neat#2486). `timeout` and `aborted` are NEAT's side and retryable. */
export type CloneFailure = 'timeout' | 'aborted' | 'not-found' | 'no-access' | 'bad-ref' | 'other'

const TIMED_OUT = /request timed out|clone timed out after|\bETIMEDOUT\b|\bESOCKETTIMEDOUT\b/i
const CONNECTION = /\baborted\b|\bECONNRESET\b|socket hang up|\bEPIPE\b|\bECONNREFUSED\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bENETUNREACH\b|\bEHOSTUNREACH\b|premature close/i
const MISSING = /not our ref|not available locally|no such|unknown revision|could not find/i

/** Classify a clone error by its kind, then its HTTP status, then its text. Anything unrecognised is `other`. */
export function cloneFailureOf(err: unknown): CloneFailure {
  const e = err as { code?: unknown; name?: unknown; message?: unknown; data?: { statusCode?: unknown } } | null
  const code = typeof e?.code === 'string' ? e.code : typeof e?.name === 'string' ? e.name : ''
  const message = typeof e?.message === 'string' ? e.message : String(err ?? '')
  if (code === 'HttpError') {
    const status = Number(e?.data?.statusCode)
    if (status === 401 || status === 403) return 'no-access'
    if (status === 404) return 'not-found'
    if (status === 429 || status >= 500) return 'aborted'
    return 'other'
  }
  if (code === 'CommitNotFetchedError' || code === 'NotFoundError') return 'not-found'
  if (code === 'InvalidRefNameError' || code === 'InvalidOidError' || code === 'InvalidFilepathError') return 'bad-ref'
  if (TIMED_OUT.test(message) || TIMED_OUT.test(code)) return 'timeout'
  if (CONNECTION.test(message) || CONNECTION.test(code)) return 'aborted'
  if (MISSING.test(message)) return 'not-found'
  return 'other'
}

/** A verdict that could not be produced, carrying the HTTP status the route answers with. */
export class PrVerdictError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 422 | 429 | 504,
    readonly stage?: PrVerdictStage,
    /** For a 400: the schema's issues, returned as `details`. */
    readonly details?: unknown,
    /** For a failed clone: why, beside the unchanged text (neat#2486). */
    readonly cloneFailure?: CloneFailure,
  ) {
    super(message)
    this.name = 'PrVerdictError'
  }
}

/**
 * Validate a request body against `PrVerdictBodySchema` (rest-api.md §Schema validation: every POST body
 * parses through a Zod schema from `@neat.is/types`, failures are 400 with the issues in `details`). Beyond
 * the schema, the changed-files list is capped.
 */
export function parsePrVerdictRequest(body: unknown): PrVerdictRequest {
  const parsed = PrVerdictBodySchema.safeParse(body)
  if (!parsed.success) {
    throw new PrVerdictError('invalid pr-verdict body', 400, undefined, parsed.error.issues)
  }
  const { changedFiles, tone, ...rest } = parsed.data
  return {
    ...rest,
    ...(changedFiles ? { changedFiles: changedFiles.slice(0, MAX_CHANGED_FILES) } : {}),
    ...(tone ? { tone } : {}),
  }
}

export interface PrVerdictDeps {
  /** Test seam: the single-commit clone (defaults to isomorphic-git). */
  cloneCommit?: CloneCommit
  /** Test seam: the extractor (defaults to extractFromDirectory). */
  extract?: typeof extractFromDirectory
  /** Root the temp clone dirs are made under (default os.tmpdir()). */
  tmpRoot?: string
  timeoutMs?: number
  now?: () => number
  /** Test seam: how the head's policy and condition proofs run (the Lean runner). */
  prove?: ProveOptions
}

export interface PrVerdictContext {
  /** The project's live graph. Read for OBSERVED; never written. */
  liveGraph: NeatGraph
  /** The project's recorded incidents, for symbol-grain divergences — the same read `/graph/divergences` does. */
  incidents?: ErrorEvent[]
  /** No-regression gate inputs the gate cannot compute itself (ADR-277): the repo's test outcome
   *  (absent makes the tests condition unknown) and the blast-radius ceiling. */
  gate?: GateInput
  /** The project's production environment (`.neat/environments.json`), for the evidence line and observed breaks. */
  productionEnv?: string
}

export type PrVerdictRunner = (req: PrVerdictRequest, ctx: PrVerdictContext) => Promise<PrVerdictResult>

/** Time kept back from the proofs for what the verdict does after them. */
export const PROVE_RESERVE_MS = 5_000

const PROVER_LATE = "the prover didn't finish within the verdict's deadline on this host"

/** Every proof condition unknown because the prover couldn't run (no-regression-gate.md section 5). */
function proverUnavailable(providers: readonly GateConditionProvider[], detail: string): EvaluatedCondition[] {
  return providers.map((p) => ({
    condition: { name: p.name, status: 'unknown', reason: 'prover-unavailable', detail },
    required: p.required,
    ...(p.section ? { section: p.section } : {}),
  }))
}

/**
 * Run the proof providers that apply to the head within `budgetMs`. Lean's own check is
 * capped at the budget, and the whole run (installing Lean included) is raced against it.
 * Out of time, each proof condition is unknown with `prover-unavailable`, never a failure
 * and never a 504. Lean that ran and couldn't decide, or refuted, keeps its meaning.
 */
async function holdProofs(
  headDir: string,
  ctx: Parameters<typeof evaluateGateProviders>[1],
  budgetMs: number,
  given: ProveOptions | undefined,
): Promise<{ evaluated: EvaluatedCondition[]; notes: string[] }> {
  // The clone is the repository's root, so its conditions file is read there and never
  // from a directory above the checkout.
  const conditionsFile = path.join(headDir, CONDITIONS_FILE)
  const hasConditions = (await fs.stat(conditionsFile).then((st) => st.isFile(), () => false)) || (await leavesRepository(headDir, conditionsFile))
  const budget = Math.floor(budgetMs)
  const capped = given?.timeoutMs === undefined || budget < given.timeoutMs
  const prove: ProveOptions = { ...given, timeoutMs: Math.max(1, Math.min(given?.timeoutMs ?? budget, budget)) }
  const providers = await formalGateProviders({ headDir, baseDir: ctx.baseDir, headConditions: hasConditions ? { file: conditionsFile } : null, prove })
  if (providers.length === 0) return { evaluated: [], notes: [] }
  if (budget <= 0) return { evaluated: proverUnavailable(providers, PROVER_LATE), notes: [] }

  const work = evaluateGateProviders(providers, ctx)
  work.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), budget)
  })
  let out: Awaited<typeof work> | null
  try {
    out = await Promise.race([work, late])
  } catch (err) {
    // evaluateGateProviders turns a provider's throw into an unknown condition, so this is
    // NEAT's own error around them.
    return { evaluated: proverUnavailable(providers, `the proofs couldn't run: ${(err as Error).message}`.slice(0, 300)), notes: [] }
  } finally {
    if (timer) clearTimeout(timer)
  }
  if (out === null) return { evaluated: proverUnavailable(providers, PROVER_LATE), notes: [] }
  // Lean stopped at the deadline's cap is the prover running out of time, not a claim it
  // couldn't decide. A limit the caller set itself keeps its plain `unproven` meaning.
  const evaluated = out.evaluated.map((e) => {
    const timedOut = (e.evidence as { leanTimedOut?: unknown } | undefined)?.leanTimedOut === true
    if (!capped || !timedOut || e.condition.status !== 'unknown') return e
    return { ...e, condition: { ...e.condition, reason: 'prover-unavailable' as const, detail: PROVER_LATE } }
  })
  return { evaluated, notes: out.notes }
}

/**
 * A runner that computes one verdict at a time. A request that arrives while one is running is refused with
 * 429 rather than queued: each verdict holds two checkouts and two graphs, and a tenant is sized for one.
 */
export function createPrVerdictRunner(deps: PrVerdictDeps = {}): PrVerdictRunner {
  let busy = false
  return async (req, ctx) => {
    if (busy) throw new PrVerdictError('a verdict is already being computed on this daemon', 429)
    busy = true
    const timeoutMs = deps.timeoutMs ?? prVerdictTimeoutFromEnv()
    // The work carries the same deadline: every stage gives up when it passes, and the checkouts are removed
    // on the way out. So the work settles at the deadline even when a clone has stalled, `busy` clears, and
    // the next request is served instead of refused until a restart. The timer below is the backstop for
    // the in-memory steps between stages.
    const deadline = (deps.now ?? Date.now)() + timeoutMs
    const work = computePrVerdict(req, ctx, deps, deadline).finally(() => {
      busy = false
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new PrVerdictError(`verdict did not finish within ${timeoutMs}ms`, 504)),
        timeoutMs,
      )
    })
    try {
      return await Promise.race([work, timeout])
    } finally {
      if (timer) clearTimeout(timer)
      work.catch(() => {})
    }
  }
}

async function computePrVerdict(
  req: PrVerdictRequest,
  ctx: PrVerdictContext,
  deps: PrVerdictDeps,
  deadline: number,
): Promise<PrVerdictResult> {
  const now = deps.now ?? Date.now
  const startedAt = now()
  const cloneCommit = deps.cloneCommit ?? defaultCloneCommit
  const extract = deps.extract ?? extractFromDirectory
  const root = await fs.mkdtemp(path.join(deps.tmpRoot ?? os.tmpdir(), 'neat-pr-'))
  // Both checkouts sit in a directory named after the repository, as a plain
  // clone would, under different parents. A package.json with no name is a
  // service named after its directory (#1557), so the same leaf name keeps it
  // the same service on both sides instead of reading as one removed and one added.
  const baseDir = path.join(root, 'base', req.name)
  const headDir = path.join(root, 'head', req.name)

  // Run one stage against what is left of the deadline. A stage that can't be cancelled — a fetch, an
  // extraction — is abandoned, not stopped: it finishes or fails on its own, against checkouts that the
  // `finally` below has already removed.
  const stage = async <T>(name: PrVerdictStage, run: () => Promise<T>): Promise<T> => {
    const left = deadline - now()
    if (left <= 0) throw new PrVerdictError(`verdict ran out of time before ${name}`, 504, name)
    const work = run()
    work.catch(() => {})
    let timer: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PrVerdictError(`verdict ran out of time during ${name}`, 504, name)), left)
    })
    try {
      return await Promise.race([work, expired])
    } catch (err) {
      if (err instanceof PrVerdictError) throw err
      const why = scrubCloneToken((err as Error).message ?? String(err)).slice(0, 300)
      const cloning = name === 'clone-base' || name === 'clone-head'
      throw new PrVerdictError(`${name} failed: ${why}`, 422, name, undefined, cloning ? cloneFailureOf(err) : undefined)
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  // The pass names its source like a repo-sync pass does (ADR-233) and stays quiet: these graphs belong to
  // no project, so there is no extraction for anyone to be told about.
  const extractOpts = { source: `${req.owner}/${req.name}`, announce: false }

  try {
    await fs.mkdir(baseDir, { recursive: true })
    await fs.mkdir(headDir, { recursive: true })
    await stage('clone-base', () => cloneCommit(req.cloneUrl, req.baseSha, baseDir))
    await stage('clone-head', () => cloneCommit(req.cloneUrl, req.headSha, headDir))

    // One scratch graph per commit. Neither is registered under a project name, so nothing that serves the
    // project — REST, MCP, the persist loop, the event bus — can reach them.
    const baseGraph = makeGraph()
    const headGraph = makeGraph()
    const baseRead = await stage('extract-base', () => extract(baseGraph, baseDir, extractOpts))
    const headRead = await stage('extract-head', () => extract(headGraph, headDir, extractOpts))

    const base = graphFromExport(baseGraph.export())
    const head = graphFromExport(headGraph.export())
    // Base-versus-head divergence delta (ADR-277): the divergences the head introduces over the
    // base, keyed on identity so a moved line is not new. This is the raw primitive across all
    // types over the EXTRACTED-only scratch graphs; the gate verdict (G3) decides which types
    // count for "no new divergence".
    const introducedDivergences = newDivergences(
      computeDivergences(baseGraph).divergences,
      computeDivergences(headGraph).divergences,
    )
    const delta = diffGraphs(base, head)
    const changedPaths = req.changedFiles ?? (await changedPathsBetween(baseDir, headDir))
    const changedFiles = changedFileNodeIds(head, changedPaths)

    // The OBSERVED half, from the live graph — the same two questions the Action asks a host over HTTP
    // (action-hosted-seam.md), asked in process and handed to the same formatters.
    const divergences = formatDivergences(
      computeDivergences(ctx.liveGraph, { incidents: ctx.incidents ?? [] }),
      changedNodeIds(base, head),
    )
    const observedBreaks = []
    // Production calling what the change removes (ADR-280: the production
    // environment, else the only one present). A project with several and none
    // of them production is asked once per environment, one break per node.
    const resolved = resolveEnvironment(ctx.liveGraph, ctx.productionEnv !== undefined ? { productionEnv: ctx.productionEnv } : {})
    const envs = 'refused' in resolved ? resolved.environments : [resolved.env]
    for (const node of changedNodesForObservedScan(base, head)) {
      if (!ctx.liveGraph.hasNode(node.id)) continue
      for (const env of envs) {
        const found = observedBreakFrom(node, getObservedDependencies(ctx.liveGraph, node.id, { env }))
        if (found) {
          observedBreaks.push(found)
          break
        }
      }
    }

    // No-regression gate (ADR-277): the four conditions + the Sniper-targetable findings, from the same
    // base/head graphs. security is computed here (scanDiffGraphs over the two graphs), never an input;
    // the advisory lookup is the one I/O step, so a failure or advisories-off makes security `unknown`,
    // never pass. tests is an input via ctx.gate (absent => unknown). Additive to the rendered body.
    let securityDiff: SecurityDiff | null
    try {
      securityDiff = await scanDiffGraphs(baseGraph, headGraph, { base: req.baseSha, head: req.headSha })
    } catch {
      securityDiff = null
    }
    const reach = blastReach(headGraph, changedFiles)
    const touched = [...changedFiles, ...reach.services.map((x) => serviceId(x))]
    const unlinkedNote = unlinkedImportsNote(unlinkedWorkspaceImports(headGraph, changedFiles))
    // A database driver a Next app in reach gets only through a workspace package, which webpack will bundle so its
    // calls go unseen (neat#2692): a note, never a reason to block, once per driver.
    const bundledNotes = await bundledDriverNotes(headDir, headGraph, reach.services)

    // The head's policies and stated conditions (ADR-297 decision 6), held the way `neat gate`
    // holds them: the proof providers that apply to the head, over the same two scratch graphs.
    // The proofs get what is left of the deadline less a reserve for the rest of the verdict.
    // A prover that can't run in that time, whether installing Lean or checking, leaves each
    // proof condition unknown with `prover-unavailable`, and the verdict is still answered:
    // the other conditions ran and stand (#2193).
    const { evaluated: extra, notes: providerNotes } = await holdProofs(headDir, {
      baseDir,
      headDir,
      baseGraph,
      headGraph,
      changedPaths,
    }, deadline - now() - PROVE_RESERVE_MS, deps.prove)
    const refused = await refusedIn(baseRead, headRead)
    const built = buildGateVerdict({
      introducedDivergences,
      securityDiff,
      observedBreaks,
      affectedFiles: changedFiles.length,
      dependentFiles: reach.dependents.length,
      affectedServices: reach.services.length,
      // The daemon is right here: its OBSERVED edges into the changed files and their
      // services ride the findings (ADR-291 ruling 3).
      observedEdges: observedEdgesAt(ctx.liveGraph, touched),
      uncoveredPaths: uncoveredSourcePaths(changedPaths, [head, base], checkoutDirProbe([headDir, baseDir])),
      // Two single commits: which of them came first isn't known, so nothing is said to be fixed.
      ...refused,
      packageGaps: packageGaps(baseRead, headRead),
      gate: ctx.gate,
      extra,
    })
    // How many edges the candidate built from this PR's head has staged (ADR-310). Only the
    // count reaches a verdict, which may be posted on a public PR.
    const stagedCount = stagedCountForCommit(ctx.liveGraph, req.headSha)
    const withStaged = stagedCount > 0 ? { ...built, stagedCount } : built
    // The PR scope's evidence line (evidence-line.md §3): the same touched set, counted on the
    // live graph in the production environment. Shown, never read by `passed`.
    const evidence = prEvidence(ctx.liveGraph, touched, ctx.productionEnv)
    const withEvidence = { ...withStaged, ...evidence }
    // Run notes: the providers' and the unlinked workspace imports (ADR-291). Notes never affect `passed`.
    const links = linksNote([...new Set([...treeLinksLeftOut(baseDir), ...treeLinksLeftOut(headDir)])])
    const notes = [...providerNotes, ...(unlinkedNote ? [unlinkedNote] : []), ...bundledNotes, ...(links ? [links] : [])]
    const gate = notes.length > 0 ? { ...withEvidence, coverage: { complete: true, notes } } : withEvidence

    const { marker, body: rendered } = renderVerdict({
      graph: head,
      delta,
      changedFiles,
      divergences,
      observedBreaks,
      tone: req.tone ?? 'loud',
      // The comment prints the same evidence line the gate carries (evidence-line.md §4), so it
      // says static-only, and never all clear, when no production traffic is in this PR's scope.
      ...evidence,
      evidenceScope: 'pr',
      unreadFiles: refused.refusedFiles,
    })
    // The Action finds its own sticky comment by this marker. A hosted comment that carried it would be taken
    // for the Action's on a repo running both, and the two would overwrite each other. The caller stamps its
    // own marker; `marker` stays in the response so a caller can recognise an Action comment.
    const body = rendered.startsWith(marker) ? rendered.slice(marker.length).replace(/^(?:\r?\n)+/, '') : rendered
    return {
      marker,
      body,
      base: { sha: req.baseSha, nodes: baseGraph.order, edges: baseGraph.size },
      head: { sha: req.headSha, nodes: headGraph.order, edges: headGraph.size },
      changedFiles: changedFiles.length,
      observedBreaks: observedBreaks.length,
      divergences: divergences.length,
      newDivergences: introducedDivergences.length,
      gate,
      durationMs: now() - startedAt,
    }
  } finally {
    forgetTree(root)
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

const SKIP_DIRS: ReadonlySet<string> = new Set(['.git', 'node_modules', 'neat-out'])

/** Every file under `dir`, repo-relative with forward slashes, mapped to a content hash. */
async function hashTree(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const walk = async (rel: string): Promise<void> => {
    const entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(child)
      } else if (entry.isFile()) {
        const bytes = await fs.readFile(path.join(dir, child)).catch(() => null)
        if (bytes) out.set(child, createHash('sha1').update(bytes).digest('hex'))
      }
    }
  }
  await walk('')
  return out
}

/**
 * The paths that differ between two checkouts — added, removed or changed. The fallback when the caller
 * sent no changed-files list. It is a direct comparison of the two commits: with depth-1 clones there is no
 * merge base, so files that moved on the base branch after the PR branched show up here too. The caller's
 * list, taken from the PR itself, is the better source.
 */
export async function changedPathsBetween(baseDir: string, headDir: string): Promise<string[]> {
  const [base, head] = await Promise.all([hashTree(baseDir), hashTree(headDir)])
  const changed: string[] = []
  for (const [file, hash] of head) if (base.get(file) !== hash) changed.push(file)
  for (const file of base.keys()) if (!head.has(file)) changed.push(file)
  return changed.sort().slice(0, MAX_CHANGED_FILES)
}

// ── the no-regression gate verdict (ADR-277) ─────────────────────────────────

// The blast-radius ceiling for each limit the caller doesn't set. Exceeding one of these only
// warns (ADR-325); a limit set through GateInput.blastRadius blocks.
const DEFAULT_BLAST_RADIUS = { maxFiles: 50, maxServices: 10 }

// What the security condition measures, said wherever it is shown (ADR-291 ruling 1).
export const SECURITY_SCOPE = 'dependency advisories only'

// OBSERVED-edge findings ride the list; past this many the rest are dropped, since they
// inform and never decide.
const MAX_OBSERVED_EDGE_FINDINGS = 50

// Divergence types the gate counts for "no new divergence". missing-observed and
// missing-extracted are the declared-versus-observed edge family: over the EXTRACTED-only
// scratch graphs they fire for every declared edge as "not seen yet", so counting them would
// fail the gate on any PR that adds a call. They do not count; the remaining types (a new
// config mismatch, a compat violation, a host mismatch, ...) are real regressions.
const UNCOUNTED_DIVERGENCE_TYPES: ReadonlySet<string> = new Set(['missing-observed', 'missing-extracted'])

/** Whether a divergence counts for "no new divergence". Recon's `recon-divergences` reads the same rule (recon-oracles.md §3). */
export function isCountedDivergence(d: Divergence): boolean {
  return !UNCOUNTED_DIVERGENCE_TYPES.has(d.type)
}

function sha256Hex(canonical: string): string {
  return createHash('sha256').update(canonical).digest('hex')
}

// A `file:line` or bare-`file` string into a repo-relative locus. Strips a leading slash and
// rejects a path with a `..` segment (Sniper rejects those at admission); null when unusable.
function parseLocusString(loc: string): GateFindingLocus | null {
  const m = /^(.*):(\d+)$/.exec(loc)
  const file = (m ? m[1]! : loc).replace(/^\/+/, '')
  if (file.length === 0 || file.split('/').includes('..')) return null
  return m ? { file, line: Number(m[2]) } : { file }
}

function divergenceFinding(d: Divergence): GateFinding {
  const provenance = 'provenance' in d && d.provenance ? d.provenance : Provenance.EXTRACTED
  const locus = 'location' in d && typeof d.location === 'string' ? parseLocusString(d.location) : null
  return {
    findingId: divergenceFindingId(d),
    kind: 'divergence',
    // The declaring side is the one an agent edits (the target is often an external entity).
    affectedNode: d.source,
    locus,
    provenance,
  }
}

function vulnerabilityFinding(entry: SecurityDiffEntry): GateFinding | null {
  const card = entry.after
  if (!card) return null
  // Where it points depends on how it is fixed (ruled 2026-11-21, #1751): the
  // manifest for a bump, the first first-party caller otherwise.
  const target = vulnerabilityTarget(card)
  const fixedIn =
    card.fix.action?.kind === 'bump-to-fixedIn' ? card.fix.action.to : (card.fix.fixedIn?.[0] ?? undefined)
  return {
    findingId: vulnerabilityFindingId({ advisoryId: entry.advisoryId, package: entry.package, version: card.dependency.version }),
    kind: 'vulnerability',
    affectedNode: target.affectedNode,
    locus: target.locus,
    provenance: card.reachability.observed.length > 0 ? Provenance.OBSERVED : Provenance.EXTRACTED,
    advisoryId: entry.advisoryId,
    ...(fixedIn ? { fixedIn } : {}),
  }
}

// ── what the gate measures (ADR-291) ────────────────────────────────────────────

// The FileNode a node belongs to: itself for a file, its file for a symbol, else null.
function owningFile(graph: NeatGraph, id: string): string | null {
  if (!graph.hasNode(id)) return null
  const type = (graph.getNodeAttributes(id) as { type?: string }).type
  if (type === NodeType.FileNode) return id
  if (type === NodeType.SymbolNode) {
    const sym = parseSymbolId(id)
    return sym ? fileId(sym.service, sym.relPath) : null
  }
  return null
}

const REACH_EDGES: ReadonlySet<string> = new Set([EdgeType.IMPORTS, EdgeType.CALLS])

/**
 * The blast radius ADR-291 rules on: the changed files plus one hop of EXTRACTED
 * dependents, the files with an EXTRACTED `IMPORTS` or `CALLS` edge into a changed file or
 * into one of its symbols, the changed files excluded. OBSERVED edges don't count. Returns
 * the dependent files and every service the changed and dependent files belong to.
 */
export function blastReach(graph: NeatGraph, changedFiles: readonly string[]): { dependents: string[]; services: string[] } {
  const changed = new Set(changedFiles)
  const dependents = new Set<string>()
  const into = (target: string): void => {
    for (const e of graph.inboundEdges(target)) {
      const edge = graph.getEdgeAttributes(e) as { type?: string; provenance?: string }
      if (!REACH_EDGES.has(edge.type ?? '') || edge.provenance !== Provenance.EXTRACTED) continue
      const from = owningFile(graph, graph.source(e))
      if (from && !changed.has(from)) dependents.add(from)
    }
  }
  for (const file of changed) {
    if (!graph.hasNode(file)) continue
    into(file)
    for (const e of graph.outboundEdges(file)) {
      if ((graph.getEdgeAttributes(e) as { type?: string }).type !== EdgeType.CONTAINS) continue
      const child = graph.target(e)
      if ((graph.getNodeAttributes(child) as { type?: string }).type === NodeType.SymbolNode) into(child)
    }
  }
  const services = new Set(
    [...changed, ...dependents].map((id) => parseFileId(id)?.service).filter((s): s is string => Boolean(s)),
  )
  return { dependents: [...dependents].sort(), services: [...services].sort() }
}

/** What gate-answers.ts asks of the two graphs. A graph is exported once, for matching paths to its files. */
function fileReach(): FileReach {
  const exported = new Map<NeatGraph, ReturnType<typeof graphFromExport>>()
  return {
    nodesOf: (graph, changedPath) => {
      let g = exported.get(graph)
      if (!g) exported.set(graph, (g = graphFromExport(graph.export())))
      return changedFileNodeIds(g, [changedPath])
    },
    dependentsOf: (graph, files) => blastReach(graph, files).dependents,
  }
}

const WORKSPACE_VERSION = /^(?:workspace:|file:|link:|portal:)/

/**
 * Workspace packages a changed service declares that NEAT didn't link (ADR-291 ruling 4):
 * a dependency whose version is a workspace reference (`workspace:`, `file:`, `link:`,
 * `portal:`) or whose name is another service in the graph, with no EXTRACTED `IMPORTS` or
 * `CALLS` edge from the service's files into that service. Its dependents can't be
 * counted, so the radius may be larger; the gate says so as a coverage note.
 */
export function unlinkedWorkspaceImports(graph: NeatGraph, changedFiles: readonly string[]): string[] {
  const out = new Set<string>()
  const changedServices = new Set(changedFiles.map((id) => parseFileId(id)?.service).filter((s): s is string => Boolean(s)))
  for (const name of changedServices) {
    const sid = serviceId(name)
    if (!graph.hasNode(sid)) continue
    const deps = ((graph.getNodeAttributes(sid) as { dependencies?: Record<string, string> }).dependencies) ?? {}
    // Services this one's files reach through an EXTRACTED import or call.
    const reached = new Set<string>()
    for (const e of graph.outboundEdges(sid)) {
      if ((graph.getEdgeAttributes(e) as { type?: string }).type !== EdgeType.CONTAINS) continue
      const file = graph.target(e)
      // The file and its own symbols only: a file's other outbound neighbours are what it
      // imports or calls, whose edges are not this service's.
      const owned = [file]
      for (const ce of graph.outboundEdges(file)) {
        if ((graph.getEdgeAttributes(ce) as { type?: string }).type !== EdgeType.CONTAINS) continue
        const child = graph.target(ce)
        if ((graph.getNodeAttributes(child) as { type?: string }).type === NodeType.SymbolNode) owned.push(child)
      }
      for (const node of owned) {
        for (const oe of graph.outboundEdges(node)) {
          const edge = graph.getEdgeAttributes(oe) as { type?: string; provenance?: string }
          if (!REACH_EDGES.has(edge.type ?? '') || edge.provenance !== Provenance.EXTRACTED) continue
          const to = graph.target(oe)
          const toService = parseFileId(to)?.service ?? parseSymbolId(to)?.service
          if (toService && toService !== name) reached.add(toService)
        }
      }
    }
    for (const [dep, version] of Object.entries(deps)) {
      if (dep === name) continue
      const workspace = WORKSPACE_VERSION.test(String(version)) || graph.hasNode(serviceId(dep))
      if (workspace && !reached.has(dep)) out.add(dep)
    }
  }
  return [...out].sort()
}

/** The coverage note ADR-291 ruling 4 names, or null when every workspace import is linked. */
export function unlinkedImportsNote(unlinked: readonly string[]): string | null {
  return unlinked.length === 0 ? null : `${unlinked.length} imports couldn't be linked; radius may be larger (${unlinked.join(', ')})`
}

/** An OBSERVED edge a reachable daemon holds into a changed file or its service (ADR-291 ruling 3). */
export interface ObservedEdgeEvidence {
  id: string
  // The changed file or service the edge touches.
  node: string
}

/** The OBSERVED edges into each node a graph holds (ADR-291 ruling 3), one per edge id. */
export function observedEdgesAt(graph: NeatGraph, nodeIds: readonly string[]): ObservedEdgeEvidence[] {
  const out = new Map<string, ObservedEdgeEvidence>()
  for (const node of nodeIds) {
    if (!graph.hasNode(node)) continue
    for (const e of graph.inboundEdges(node)) {
      if ((graph.getEdgeAttributes(e) as { provenance?: string }).provenance !== Provenance.OBSERVED) continue
      if (!out.has(e)) out.set(e, { id: e, node })
    }
  }
  return [...out.values()]
}

function observedEdgeFinding(e: ObservedEdgeEvidence): GateFinding {
  return {
    findingId: sha256Hex(`observed-edge\u0000${e.id}`),
    kind: 'observed-edge',
    affectedNode: e.node,
    locus: null,
    provenance: Provenance.OBSERVED,
  }
}

// A broken node as a Sniper work order. The locus is null unless the caller knows one (a
// Recon failure's card, incident-card.md section 7); it never changes the finding's id.
export function observedBreakFinding(b: { id: string }, locus: GateFindingLocus | null = null): GateFinding {
  return {
    findingId: sha256Hex(`observed-break\u0000${b.id}`),
    kind: 'observed-break',
    affectedNode: b.id,
    locus,
    provenance: Provenance.OBSERVED,
  }
}

export interface GateVerdictInput {
  introducedDivergences: Divergence[]
  // null when the scan could not run at all; its `asOf` is null when advisories are off or unavailable.
  securityDiff: SecurityDiff | null
  observedBreaks: Array<{ id: string }>
  // Changed files NEAT has a node for, and (ADR-291) the files that depend on them one
  // EXTRACTED hop away. affectedServices covers both. With dependentFiles absent the
  // count is changed files alone, as before ADR-291.
  affectedFiles: number
  dependentFiles?: number
  affectedServices: number
  // OBSERVED edges a reachable daemon holds into the changed files and their services
  // (ADR-291 ruling 3). Findings only: they never decide a condition.
  observedEdges?: ObservedEdgeEvidence[]
  // Changed source files (an extension NEAT extracts) that match no file in either
  // graph, so the change reaches code NEAT can't see (#1855). Absent or empty: none.
  uncoveredPaths?: string[]
  // Files either extraction could not read in full: past a limit in safe-parse.ts, or holding a
  // pattern repo-globs.ts doesn't read. With any, a condition that would pass is `unknown`,
  // except `tests`, which doesn't read the graph.
  refusedFiles?: string[]
  // Those of them the change itself put right. They count all the same.
  refusedAndFixed?: string[]
  // What of head's packages isn't known (dependency-inventory.md section 3). A passing `security` is `unknown` with any.
  packageGaps?: PackageGaps
  gate?: GateInput
  // Conditions from gate providers (gate-providers.ts). One named after a built-in
  // replaces it in place and always counts; the rest follow the four, and only the
  // required ones count toward `passed`.
  extra?: EvaluatedCondition[]
}

/**
 * Assemble the tri-state conditions and the parallel findings list (ADR-277). A condition
 * that cannot be evaluated is `unknown`, and `passed` is true only when every one that counts is
 * `pass` (fail-closed). `tests` is left out only when the caller asks for it by name and no provider
 * takes its place: a repository's own tests are its CI's (ADR-348). observed-break findings ride the list but never affect a condition or `passed`.
 */
/** The four built-in conditions' names. A provider under one of them replaces it and always counts. */
export const BUILTIN_CONDITION_NAMES: readonly string[] = ['blast-radius', 'tests', 'no-new-divergence', 'security']

/**
 * The conditions a run listed without counting toward `passed`: non-required providers that
 * added a condition of their own (no-regression-gate.md section 5). A provider that replaced a
 * built-in always counts, whatever its `required` says.
 */
export function advisoryConditionNames(evaluated: readonly EvaluatedCondition[]): string[] {
  return [...new Set(evaluated.filter((e) => !e.required && !BUILTIN_CONDITION_NAMES.includes(e.condition.name)).map((e) => e.condition.name))]
}

// The files either side's extraction could not read in full. An injected extractor may return nothing.
type Read = { refusedFiles?: string[] } | undefined
async function refusedIn(base: Read, head: Read, headHoldsBase?: () => Promise<boolean>): Promise<{ refusedFiles: string[]; refusedAndFixed: string[] }> {
  const onHead = new Set(head?.refusedFiles ?? [])
  const onBase = base?.refusedFiles ?? []
  const gone = onBase.filter((f) => !onHead.has(f))
  const fixed = gone.length > 0 && headHoldsBase !== undefined && (await headHoldsBase().catch(() => false))
  return { refusedFiles: [...new Set([...onBase, ...onHead])].sort(), refusedAndFixed: fixed ? gone : [] }
}

export function buildGateVerdict(input: GateVerdictInput): NoRegressionGateVerdict {
  // Each ceiling is set or not set on its own (ADR-325). An unset one is measured at its default.
  const set = input.gate?.blastRadius
  const ceiling = { maxFiles: set?.maxFiles ?? DEFAULT_BLAST_RADIUS.maxFiles, maxServices: set?.maxServices ?? DEFAULT_BLAST_RADIUS.maxServices }
  const counted = input.introducedDivergences.filter(isCountedDivergence)
  // A card whose every call site fails the fix's option precondition (security-card.md
  // §2d, ADR-292), or whose advisory is limited to an OS this service doesn't build for
  // (§2e), is shown, never a gate fail.
  const introducedVulns = (input.securityDiff?.introduced ?? []).filter(
    (e) => e.after?.reachability.level !== 'precondition-unmet' && e.after?.reachability.platform?.applies !== false,
  )

  // A count over the ceiling fails on what NEAT can see. Under it, a changed source file
  // NEAT has no node for makes the count a lower bound, so the condition can't be
  // evaluated: unknown, which fails closed (ADR-277), naming the files (#1855).
  const uncovered = input.uncoveredPaths ?? []
  const reachFiles = input.affectedFiles + (input.dependentFiles ?? 0)
  const overFiles = reachFiles > ceiling.maxFiles
  const overServices = input.affectedServices > ceiling.maxServices
  const over = overFiles || overServices
  const fileCount =
    input.dependentFiles === undefined
      ? `${input.affectedFiles} file(s)`
      : `${reachFiles} file(s) (${input.affectedFiles} changed, ${input.dependentFiles} depend on them)`
  const seenCount = `${fileCount}, ${input.affectedServices} service(s) (ceiling ${ceiling.maxFiles}/${ceiling.maxServices})`
  // Every unknown carries a reason and a side (no-regression-gate.md section 5, ADR-315).
  const blastUnknown = !over && uncovered.length > 0
  const blastRadius: GateCondition = {
    name: 'blast-radius',
    status: over ? 'fail' : blastUnknown ? 'unknown' : 'pass',
    ...(blastUnknown ? { reason: 'graph-uncovered' as const } : {}),
    detail:
      !over && uncovered.length > 0
        ? `${seenCount}; ${uncovered.length} changed source file(s) are not in NEAT's graph, so the reach is unknown: ${uncovered.slice(0, 5).join(', ')}${uncovered.length > 5 ? `, and ${uncovered.length - 5} more` : ''}`
        : seenCount,
  }
  // An outcome handed in by the caller is attested, not run by NEAT. Saying so keeps a
  // flag from reading as a test run NEAT made (a 'tests' gate provider replaces this).
  const handedIn = input.gate?.tests
  const replaced = (input.extra ?? []).some((e) => e.condition.name === 'tests')
  const tests: GateCondition[] =
    handedIn === 'none'
      ? replaced ? [{ name: 'tests', status: 'unknown', reason: 'tests-not-run', detail: '' }] : []
      : handedIn
        ? [{ name: 'tests', status: handedIn, detail: `test suite: ${handedIn} (attested by caller, not run by NEAT)` }]
        : [{ name: 'tests', status: 'unknown', reason: 'tests-not-run', detail: 'no test outcome provided' }]
  const noNewDivergence: GateCondition = {
    name: 'no-new-divergence',
    status: counted.length === 0 ? 'pass' : 'fail',
    detail: counted.length === 0 ? 'no new divergence' : `${counted.length} new divergence(s)`,
  }
  let security: GateCondition
  if (!input.securityDiff || input.securityDiff.asOf === null) {
    const off = input.securityDiff?.advisories === 'disabled'
    security = {
      name: 'security',
      status: 'unknown',
      // Disabled is the repo's choice; a lookup that failed is NEAT's (ADR-315).
      reason: off ? 'advisories-off' : 'advisories-unavailable',
      detail: off ? 'advisories disabled' : 'advisory lookup unavailable',
    }
  } else {
    security = {
      name: 'security',
      status: introducedVulns.length === 0 ? 'pass' : 'fail',
      detail:
        introducedVulns.length === 0
          ? `no known-vulnerable dependency introduced (${SECURITY_SCOPE}; the change's own code is not analysed)`
          : `${introducedVulns.length} known-vulnerable dependenc${introducedVulns.length === 1 ? 'y' : 'ies'} introduced (${SECURITY_SCOPE})`,
    }
  }

  if (security.status === 'pass' && input.packageGaps) {
    const gap = gapNote(input.packageGaps)
    const note = gap ?? passNote(input.packageGaps)
    if (gap) security = { name: 'security', status: 'unknown', reason: 'graph-uncovered', detail: gap, coverage: { note: gap } }
    else if (note) security = { ...security, detail: `${security.detail}; ${note}`, coverage: { note } }
  }

  // Blast radius warns instead of blocking when it is not unknown and exceeds no ceiling the
  // caller set (ADR-325). graph-uncovered stays blocking: that is missing coverage, not size.
  const blastAdvisory =
    !blastUnknown &&
    (over || (input.refusedFiles ?? []).length === 0) &&
    !(set?.maxFiles !== undefined && set?.maxServices !== undefined) &&
    !(overFiles && set?.maxFiles !== undefined) &&
    !(overServices && set?.maxServices !== undefined)

  const refused = input.refusedFiles ?? []
  const unread = (c: GateCondition): GateCondition =>
    refused.length === 0 || c.status !== 'pass' || c.name === 'tests'
      ? c
      : { name: c.name, status: 'unknown', reason: 'graph-uncovered', detail: `${c.detail}; ${refusedNote(refused, input.refusedAndFixed)}`, coverage: { note: refusedCount(refused, input.refusedAndFixed) } }
  const builtins = [blastRadius, ...tests, noNewDivergence, security].map(unread)
  const extra = (input.extra ?? []).map((e) => ({ ...e, condition: unread(e.condition) }))
  // One name, one condition (no-regression-gate.md section 5), whichever entry point
  // built `extra`: runGateProviders refuses duplicates, and so does this, so a direct
  // caller can't have two conditions under one name decide the verdict differently.
  // A built-in's name may appear once, to replace it.
  const names = new Set<string>()
  for (const e of extra) {
    if (names.has(e.condition.name)) throw new Error(`gate verdict: condition "${e.condition.name}" given more than once`)
    names.add(e.condition.name)
  }
  const byName = new Map(extra.map((e) => [e.condition.name, e]))
  const conditions = builtins.map((c) => byName.get(c.name)?.condition ?? c)
  const builtinNames = new Set(builtins.map((c) => c.name))
  const added = extra.filter((e) => !builtinNames.has(e.condition.name))
  conditions.push(...added.map((e) => e.condition))
  // A provider that replaced the built-in blast radius always counts (section 5).
  const advisoryBlast = blastAdvisory && !byName.has(blastRadius.name)
  const counting = [
    ...conditions.slice(0, builtins.length).filter((c) => !(advisoryBlast && c.name === blastRadius.name)),
    ...added.filter((e) => e.required).map((e) => e.condition),
  ]
  const advisory = [...(advisoryBlast ? [blastRadius.name] : []), ...advisoryConditionNames(extra)]
  const findings: GateFinding[] = [
    ...counted.map(divergenceFinding),
    ...introducedVulns.map(vulnerabilityFinding).filter((f): f is GateFinding => f !== null),
    ...input.observedBreaks.map((b) => observedBreakFinding(b)),
    ...(input.observedEdges ?? []).slice(0, MAX_OBSERVED_EDGE_FINDINGS).map(observedEdgeFinding),
  ]
  return { conditions, findings, passed: counting.every((c) => c.status === 'pass'), ...(advisory.length > 0 ? { advisory } : {}) }
}

// ── the no-regression gate over two checkouts, for the CI path (ADR-277) ──────
//
// The hosted verdict (computePrVerdict) assembles the gate from the base and head
// graphs it already extracts. The action has no host in CI, so the hidden `neat
// gate` verb does the same assembly from two checkouts on disk. This is that
// assembly, factored out so the two paths compute one gate the same way.

export interface GateCheckoutsDeps {
  extract?: typeof extractFromDirectory
  scanDiff?: typeof scanDiffGraphs
}

export interface GateCheckoutsInput {
  // The PR's base commit and its head commit, each checked out on disk. The caller
  // gives them the same leaf directory name, so a package.json with no name is the
  // same service on both sides (#1557) rather than one removed and one added.
  baseDir: string
  headDir: string
  // Names the extraction source. Cosmetic here (the graphs are scratch), kept so a
  // nameless package resolves to the same service name on both sides.
  source?: string
  // What the gate can't read from the two graphs: the test outcome (absent => the
  // tests condition is unknown) and the blast-radius ceiling.
  gate?: GateInput
  // Whether base is a commit head contains, so whatever differs between them is the change. When it
  // isn't, or that can't be told, a file only base holds may have come to the branch later.
  headHoldsBase?: () => Promise<boolean>
  // Gate providers to run after extraction. Defaults to the process-wide registry's
  // providers; pass [] to run the four built-ins alone.
  providers?: readonly GateConditionProvider[]
  // Called with the providers' outcomes before the verdict is built, so a caller
  // can file their evidence (gateEvidence) and tell which ones ran.
  onEvaluated?: (evaluated: EvaluatedCondition[]) => void
  // Asks a reachable daemon for the OBSERVED edges into these nodes (the changed files
  // and their services). Best-effort: absent, or failing, means no runtime findings and
  // the verdict is what it would be without them (ADR-291 ruling 3).
  observedInto?: (nodeIds: string[]) => Promise<ObservedEdgeEvidence[]>
  deps?: GateCheckoutsDeps
  // The run's deadline (epoch ms, neat#2208): checks not started in time, or still running at it,
  // are unknown with `budget`, and the verdict is still built. Absent, checks run to their own limits.
  deadline?: number
}

/**
 * The no-regression gate verdict (ADR-277) for a pull request, computed from two checkouts: extract the
 * base and the head into scratch graphs and assemble the four conditions and the findings exactly as the
 * hosted verdict does, minus the live OBSERVED graph. A CI run has no connected daemon, so observed
 * breaks are empty here. A runtime break is a Sniper target found on the hosted path, never a gate
 * condition. Security is the one network step (the advisory lookup); a failure leaves it `unknown`, never
 * pass. Nothing is persisted: both graphs are scratch and dropped when the process exits.
 */
export async function gateFromCheckouts(input: GateCheckoutsInput): Promise<NoRegressionGateVerdict> {
  const extract = input.deps?.extract ?? extractFromDirectory
  const scanDiff = input.deps?.scanDiff ?? scanDiffGraphs
  const extractOpts = { source: input.source ?? 'pr-gate', announce: false }

  const baseGraph = makeGraph()
  const headGraph = makeGraph()
  reportStage('extract:base')
  const baseRead = await extract(baseGraph, input.baseDir, extractOpts)
  reportStage('extract:head')
  const headRead = await extract(headGraph, input.headDir, extractOpts)
  reportStage('compare')

  const introducedDivergences = newDivergences(
    computeDivergences(baseGraph).divergences,
    computeDivergences(headGraph).divergences,
  )
  const changedPaths = await changedPathsBetween(input.baseDir, input.headDir)
  const { changedFiles, uncoveredPaths } = mapChangedPaths({ baseGraph, headGraph, changedPaths, baseDir: input.baseDir, headDir: input.headDir })
  const reach = blastReach(headGraph, changedFiles)
  const unlinked = unlinkedWorkspaceImports(headGraph, changedFiles)

  // The advisory lookup is the one I/O step; a failure or advisories-off makes the
  // security condition `unknown` (via buildGateVerdict), never a silent pass.
  let securityDiff: SecurityDiff | null
  try {
    securityDiff = await scanDiff(baseGraph, headGraph, { base: 'base', head: 'head' })
  } catch {
    securityDiff = null
  }

  const providers = input.providers ?? gateProviders.list()
  const ctx = { baseDir: input.baseDir, headDir: input.headDir, baseGraph, headGraph, changedPaths }
  const { evaluated: answered, notes: providerNotes } = await evaluateGateProviders(
    providers,
    ctx,
    input.deadline !== undefined ? { deadline: input.deadline } : {},
  )
  const evaluated = await holdToAnswers(answered, providers, ctx, fileReach())
  reportStage('verdict')
  const noApp = ranNoApp(evaluated, providers)
  const extra = noApp ? evaluated.map(asNoApp) : evaluated
  input.onEvaluated?.(extra)

  let observedEdges: ObservedEdgeEvidence[] = []
  if (input.observedInto && changedFiles.length > 0) {
    const nodes = [...changedFiles, ...reach.services.map((s) => serviceId(s))]
    observedEdges = await input.observedInto(nodes).catch(() => [])
  }

  const verdict = buildGateVerdict({
    introducedDivergences,
    securityDiff,
    observedBreaks: [],
    affectedFiles: changedFiles.length,
    dependentFiles: reach.dependents.length,
    affectedServices: reach.services.length,
    observedEdges,
    uncoveredPaths,
    ...(await refusedIn(baseRead, headRead, input.headHoldsBase)),
    packageGaps: packageGaps(baseRead, headRead),
    gate: input.gate,
    extra,
  })
  // A CI run holds no live graph, so there is no evidence line to count, and the
  // verdict says why rather than reading as static-only (evidence-line.md §4).
  const withReason = { ...verdict, evidenceAbsent: 'no-live-graph' as const }
  // Run notes: the providers' (a check left out and why, no-regression-gate.md section 5) and the
  // unlinked workspace imports (ADR-291). Notes never affect `passed`.
  const note = unlinkedImportsNote(unlinked)
  // A driver a Next app in reach gets only through a workspace package, which webpack will bundle (neat#2692).
  const bundled = await bundledDriverNotes(input.headDir, headGraph, reach.services)
  const notes = [...providerNotes, ...(noApp ? [NO_APP_FOUND] : []), ...(note ? [note] : []), ...bundled]
  return notes.length > 0 ? { ...withReason, coverage: { complete: true, notes } } : withReason
}

/** Said once when neither side has an app and no check found anything else to run (sandbox-qa.md section 5, ADR-348). */
export const NO_APP_FOUND = "App Not Runnable: NEAT found no app to run here. This doesn't block the merge. If there is one, set app.start in neat.json"

/** `routes` carries the code a host reads for it, `coverage.empty: 'no-app'` (no-regression-gate.md section 5). */
function asNoApp(e: EvaluatedCondition): EvaluatedCondition {
  const { condition: c } = e
  return c.name === 'routes' && c.coverage ? { ...e, condition: { ...c, coverage: { ...c.coverage, empty: 'no-app' } } } : e
}

/** Whether `routes` found no app on either side and every sandboxed check of the run had nothing to check. */
function ranNoApp(evaluated: readonly EvaluatedCondition[], providers: readonly GateConditionProvider[]): boolean {
  const sandboxed = new Set(providers.filter((p) => p.section === 'sandbox').map((p) => p.name))
  const ran = evaluated.filter((e) => sandboxed.has(e.condition.name))
  return (
    ran.some((e) => e.condition.name === 'routes' && (e.evidence as { noApp?: true } | undefined)?.noApp === true) &&
    ran.every((e) => e.condition.status === 'pass' && e.condition.coverage?.empty !== undefined)
  )
}

// Files that mark a directory as an app or service in some language: a manifest, a
// lockfile, a container build. A directory holding one is code someone runs, so a
// changed source file under it that NEAT has no node for is a gap in what NEAT saw.
const APP_MANIFESTS = new Set([
  'package.json', 'pyproject.toml', 'requirements.txt', 'setup.py', 'setup.cfg', 'Pipfile', 'uv.lock', 'poetry.lock',
  'go.mod', 'Cargo.toml', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'Gemfile', 'composer.json', 'mix.exs', 'Dockerfile',
])
// An entry point beside the code: `main.py`, `main.go`, `__main__.py`.
const isEntryPoint = (name: string): boolean => /^(main|__main__)\.[A-Za-z0-9]+$/.test(name)
// Build output and repository tooling: never a service's own code.
const OUTPUT_SEGMENTS = new Set(['dist', 'build', 'out', 'node_modules', 'vendor', '.next', 'coverage'])

/** What a directory (repo-relative, '' for the root) holds: its file names in either checkout. */
export type DirProbe = (dir: string) => ReadonlySet<string>

/**
 * A change's paths in the graph: the file nodes they map to, and the changed source paths
 * NEAT couldn't map to any (the gate's coverage note, and Recon selection's fallback,
 * recon-selection.md section 2). The one place both read it.
 */
export function mapChangedPaths(input: {
  baseGraph: NeatGraph
  headGraph: NeatGraph
  changedPaths: readonly string[]
  baseDir: string
  headDir: string
}): { changedFiles: string[]; uncoveredPaths: string[] } {
  const head = graphFromExport(input.headGraph.export())
  const base = graphFromExport(input.baseGraph.export())
  return {
    changedFiles: changedFileNodeIds(head, [...input.changedPaths]),
    uncoveredPaths: uncoveredSourcePaths(input.changedPaths, [head, base], checkoutDirProbe([input.headDir, input.baseDir])),
  }
}

/** A DirProbe over checkouts on disk, cached per directory. */
export function checkoutDirProbe(checkouts: readonly string[]): DirProbe {
  const cache = new Map<string, Set<string>>()
  return (dir) => {
    let names = cache.get(dir)
    if (!names) {
      names = new Set()
      for (const root of checkouts) {
        try {
          for (const n of readdirSync(path.join(root, dir))) names.add(n)
        } catch {
          // Not in this checkout.
        }
      }
      cache.set(dir, names)
    }
    return names
  }
}

/**
 * Changed paths with an extension NEAT extracts that match a file in neither graph (the
 * head's for a changed or added file, the base's for a deleted one) and sit in code
 * someone runs that NEAT didn't extract (#1855). Matched the way changedFileNodeIds
 * matches: at the service's own root, by suffix only for a service with no repoPath.
 *
 * A path counts only when a directory between it and the repository root marks an app
 * (a manifest, a lockfile, a Dockerfile, or a `main.*` entry point) and no extracted
 * service's root is nearer. So a change to repository tooling (a root config, a root
 * `scripts/`, `.github/`), to build output (`dist/`, `build/`, `out/`) or to a file an
 * extracted service chose not to read leaves the count as it is.
 */
export function uncoveredSourcePaths(
  changedPaths: readonly string[],
  graphs: ReadonlyArray<Parameters<typeof changedFileNodeIds>[0]>,
  probe: DirProbe,
): string[] {
  const covered = new Set<string>()
  const roots = new Set<string>()
  for (const graph of graphs) {
    const byName = serviceRoots(graph)
    for (const r of byName.values()) roots.add(r)
    for (const [, attrs] of graph.nodes) {
      const a = attrs as { type?: string; path?: string; service?: string }
      if (a.type !== 'FileNode' || !a.path || !a.service) continue
      const root = byName.get(a.service)
      if (root !== undefined) covered.add(root ? `${root}/${a.path}` : a.path)
      else for (const c of changedPaths) if (c === a.path || c.endsWith(`/${a.path}`)) covered.add(c)
    }
  }
  const inUnextractedApp = (p: string): boolean => {
    const parts = p.split('/')
    if (parts.length < 2 || parts[0] === '.github' || (parts[0] === 'scripts' && !roots.has('scripts'))) return false
    if (parts.slice(0, -1).some((seg) => OUTPUT_SEGMENTS.has(seg))) return false
    // From the file's own directory up to, not including, the repository root.
    for (let depth = parts.length - 1; depth >= 1; depth--) {
      const dir = parts.slice(0, depth).join('/')
      if (roots.has(dir)) return false
      // Under a service at the repository root, an entry point is that service's own
      // layout; only a manifest marks a separate app inside it.
      for (const n of probe(dir)) if (APP_MANIFESTS.has(n) || (!roots.has('') && isEntryPoint(n))) return true
    }
    return false
  }
  return changedPaths
    .filter((p) => SERVICE_FILE_EXTENSIONS.has(path.posix.extname(p)) && !covered.has(p) && inUnextractedApp(p))
    .sort()
}

/** The bundled-driver sentences (installers/next-hook.ts bundledWorkspaceDrivers) for the named services, once each. */
export async function bundledDriverNotes(headDir: string, graph: NeatGraph, services: readonly string[]): Promise<string[]> {
  const out = new Set<string>()
  for (const name of services) {
    const id = serviceId(name)
    if (!graph.hasNode(id)) continue
    const repoPath = (graph.getNodeAttributes(id) as { repoPath?: unknown }).repoPath
    const appDir = path.join(headDir, typeof repoPath === 'string' && repoPath !== '' ? repoPath : '.')
    try {
      for (const d of await bundledWorkspaceDrivers(headDir, appDir, keptOutOfBundles)) out.add(d.sentence)
    } catch {
      // A manifest that can't be read says nothing, as the check does whenever it isn't sure.
    }
  }
  return [...out]
}
