import { GateCoverageEmptySchema, gateCoverageFor, gateTestFields, type GateCondition, type GateCoverageEmpty, type GateCoverageNote, type GateEvidenceSection, type GateRunRecord } from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { markDeadlineOverrun, MIN_CHECK_START_MS, reportCheck } from './gate-progress.js'
import { sayingEnvFiles } from './sandbox/context.js'

// The condition-provider seam for the no-regression gate (ADR-277). The gate's four
// built-in conditions are computed from the base and head graphs in pr-verdict.ts.
// A provider is a check that needs more than the two graphs (running the repo's tests,
// booting the app, reading runtime data), and plugs a condition into the same verdict.
//
// Fail closed: a required provider that throws, or that returns `unknown`, makes the
// verdict not pass. A provider named after a built-in condition (say `tests`) replaces
// that condition in place and is always required, because a built-in always counts.

export interface GateContext {
  // The base and head checkouts on disk.
  baseDir: string
  headDir: string
  // The two graphs extracted from them. Read-only for a provider.
  baseGraph: NeatGraph
  headGraph: NeatGraph
  // Repo-relative paths that differ between the two checkouts, forward slashes.
  changedPaths: string[]
  // The project's own graph, where the run has one (the hosted POST /pr-verdict holds
  // it). A provider that needs production evidence reads it, and says so in
  // `coverage.note` when it is absent (no-regression-gate.md section 5).
  liveGraph?: NeatGraph
}

/** One answer the running app gave on head (never base's), and a check judged (sandbox-qa.md section 5, ADR-348). */
export interface AppAnswer {
  /** The app's own code for it ran: not a sign-in, a redirect or a refusal. */
  ran: boolean
  /** What was asked: a route's template or a request's path. Absent for an answer no route stands behind. */
  method?: string
  path?: string
  /** The services whose route it is, when the check knows. */
  services?: readonly string[]
  /** It answered as any address does, so nothing says its own code ran (sandbox/catch-all.ts). Then no check's answer from it counts. */
  anyAddress?: true
  /** It may be a fallback's or an error page with a 200, so no check's answer from it counts until `sameOnBase` has it. */
  askBase?: true
  /** The page went to sign-in while it was open, so its visitor never saw it. Then no check's answer from it counts. */
  signIn?: true
  /** Nothing was asked: the app started and stayed up. */
  stayedUp?: true
}

export interface GateConditionProvider {
  // The condition's name in the verdict. Unique across the providers in one run.
  name: string
  // A required condition must pass for the verdict to pass. A non-required one is
  // reported in the verdict and never affects `passed`.
  required: boolean
  // Where the provider's evidence lands in a stored gate run, if it returns any.
  section?: GateEvidenceSection
  run(ctx: GateContext): Promise<GateProviderResult>
  // Whether the condition is in this run at all, decided from the built graphs. False leaves it
  // out: not run, not listed, never touching `passed`. A throw here is `unknown`, never "left
  // out", so a crash can't drop a check (no-regression-gate.md section 5).
  applies?(ctx: GateContext): boolean | Promise<boolean>
  // One plain-language line for the verdict's coverage notes, or null, asked whether or not the
  // condition applies: how a run says why a check was left out. Never affects `passed`; a throw
  // adds nothing. Names and counts only.
  note?(ctx: GateContext): string | null | Promise<string | null>
  // Set only by a provider whose own contract gives its condition a weight that depends on the
  // run (today only Recon's `visual`, recon-ui.md section 5): its run result's `required`, when
  // present, replaces `required` for that run, and the detail says so. Any other provider's
  // run-result `required` is ignored, and a throw keeps `required` (no-regression-gate.md section 5).
  runWeighted?: boolean
  // One more question about the check's own answer, asked once every check has answered, in the time
  // left: a better result, or null to keep the one it had. A throw or running out of time keeps it too.
  last?(ctx: GateContext, answer: GateProviderResult, leftMs: number): Promise<GateProviderResult | null>
}

// A condition plus an optional evidence blob for the stored gate run. The blob never
// affects the verdict.
//
// A pass says which kind it is (no-regression-gate.md section 5, neat-infra#757): it checked
// nothing, and its coverage note carries `empty`, or it judged something, and carries
// `judged: true`. A pass with neither doesn't type-check, and the condition rebuild turns one
// that gets past the types into `unknown`, so a check that looked at nothing never reads as a
// real pass. `judged` is the provider's word to the rebuild and never reaches the condition.
//
// `answers` is what the running app answered on head for the check, kept beside a pass and dropped with any other
// status (gate-answers.ts). It never reaches the condition. `sameOnBase` starts base's app, so it's asked only when a
// pass rests on an answer marked `askBase`: which of them base gives in the same media type.
type SameOnBase = (answers: readonly AppAnswer[]) => Promise<ReadonlySet<AppAnswer>>
type ProviderExtras = { evidence?: unknown; required?: boolean; answers?: readonly AppAnswer[]; sameOnBase?: SameOnBase }
type ProviderPass = Omit<GateCondition, 'status' | 'coverage'> & { status: 'pass' } & (
  | { coverage: GateCoverageNote & { empty: GateCoverageEmpty }; judged?: never }
  | { coverage?: GateCoverageNote & { empty?: never }; judged: true }
)
type ProviderNotPass = Omit<GateCondition, 'status'> & { status: 'fail' | 'unknown'; judged?: never }
export type GateProviderResult = (ProviderPass | ProviderNotPass) & ProviderExtras
/** A provider result without its name, keeping each pass's kind (a plain `Omit` would merge them). */
export type GateProviderBody = GateProviderResult extends infer R ? (R extends unknown ? Omit<R, 'name'> : never) : never

/**
 * What a provider's result helper takes for its status: `judged` is a pass that judged something.
 * A pass that checked nothing is built with `emptyPass`, never through a helper's status.
 */
export type ProviderStatus = 'fail' | 'unknown' | 'judged'

/** A provider's result helper's status, as the condition's status and its `judged` mark. */
export function providerStatus(s: ProviderStatus): { status: 'pass'; judged: true } | { status: 'fail' | 'unknown' } {
  return s === 'judged' ? { status: 'pass', judged: true } : { status: s }
}

/** A pass that checked nothing, with the coverage note that says why. */
export function emptyPass(
  name: string,
  detail: string,
  coverage: GateCoverageNote & { empty: GateCoverageEmpty },
  extras: ProviderExtras = {},
): GateProviderResult {
  return { name, status: 'pass', detail, coverage, ...extras }
}

// The longest coverage note a hosted run takes (recon-worker.md rule 6): it drops a longer one whole.
const NOTE_CHARS = 200

/** `r` with `say` at the end of its detail and its coverage note. A note without room for it is cut, from the end. */
export function withNote(r: GateProviderResult, say: string): GateProviderResult {
  const before = r.coverage?.note ?? ''
  const room = NOTE_CHARS - say.length - 2
  const kept = before.length <= room ? before : `${before.slice(0, room - 3).trimEnd()}...`
  return { ...r, detail: `${r.detail}; ${say}`, coverage: { ...r.coverage, note: kept === '' ? say : `${kept}; ${say}` } } as GateProviderResult
}

/**
 * True when a provider's pass says neither that it checked nothing nor that it judged something. Only a value
 * from the closed set counts as `empty`: null, '' or a made-up string is no flag, and the worker would drop it.
 */
export function passUnclassified(r: { status: string; coverage?: { empty?: unknown } | null; judged?: unknown }): boolean {
  if (r.status !== 'pass') return false
  if (r.coverage?.empty !== undefined) return !GateCoverageEmptySchema.safeParse(r.coverage.empty).success
  return r.judged !== true
}

// A provider's outcome, ready for buildGateVerdict.
export interface EvaluatedCondition {
  condition: GateCondition
  required: boolean
  section?: GateEvidenceSection
  evidence?: unknown
  /** Only on a pass: what the running app answered (gate-answers.ts). */
  answers?: readonly AppAnswer[]
  sameOnBase?: SameOnBase
}

export class GateProviderRegistry {
  private readonly providers = new Map<string, GateConditionProvider>()

  register(provider: GateConditionProvider): void {
    if (!provider.name) throw new Error('gate provider: name must not be empty')
    if (this.providers.has(provider.name)) throw new Error(`gate provider: "${provider.name}" is already registered`)
    this.providers.set(provider.name, provider)
  }

  unregister(name: string): boolean {
    return this.providers.delete(name)
  }

  list(): GateConditionProvider[] {
    return [...this.providers.values()]
  }
}

// The process-wide registry gateFromCheckouts reads when it isn't handed one.
export const gateProviders = new GateProviderRegistry()

/**
 * Run each provider against the context, in order, one at a time. A provider that throws becomes an
 * `unknown` condition rather than an exception, so one broken check never hides the others. The
 * error's message is left out of the detail on purpose: the verdict is posted on public pull
 * requests, and a message can quote source or a path.
 */
export async function runGateProviders(
  providers: readonly GateConditionProvider[],
  ctx: GateContext,
): Promise<EvaluatedCondition[]> {
  return (await evaluateGateProviders(providers, ctx)).evaluated
}

/**
 * `runGateProviders`, with the providers' run notes (no-regression-gate.md section 5). Each
 * provider is asked for its note, then whether it applies, then run. A provider that doesn't
 * apply is left out; one that throws in `applies` or `run` is `unknown`.
 */
export interface EvaluateOptions {
  /**
   * The run's deadline (epoch ms, neat#2208). A check isn't started with less than a minute left,
   * and one still running when it comes is stopped: each is `unknown` with `budget`, and the
   * checks already done keep their outcomes.
   */
  deadline?: number
  now?: () => number
  /** Below this much time left, no check starts. MIN_CHECK_START_MS unless a test sets it. */
  minStartMs?: number
}

/** Kept back from a check's last question, so its containers and images are gone before the run's deadline. */
const LAST_RESERVE_MS = 20_000

/** A provider's result as the run files it (no-regression-gate.md section 5). */
function filed(p: GateConditionProvider, result: GateProviderResult): EvaluatedCondition {
  const weighted = p.runWeighted === true && typeof result.required === 'boolean'
  // A pass that says neither that it checked nothing nor that it judged something never
  // files as a pass (no-regression-gate.md section 5): the types refuse one, and this holds
  // for any that gets past them. NEAT's own code left it unclassified, so NEAT's side.
  if (passUnclassified(result)) {
    return {
      condition: { name: p.name, status: 'unknown', reason: 'sandbox-unavailable', detail: `the ${p.name} check passed without saying whether it judged anything` },
      required: weighted ? result.required! : p.required,
    }
  }
  // The provider's name wins over whatever `run` returned. Its reason (only on an
  // unknown, as the schema holds), its coverage note, and the tests check's testRunner and
  // testNeeds (beside the reasons that allow them, neat#2441) ride along unchanged.
  const condition: GateCondition = {
    name: p.name,
    status: result.status,
    detail: weighted ? `${result.detail} (${result.required ? 'required' : 'not required'} in this run)` : result.detail,
    ...(result.status === 'unknown' && result.reason ? { reason: result.reason } : {}),
    ...(result.coverage ? { coverage: gateCoverageFor(result.status, result.coverage) } : {}),
    ...(result.status === 'unknown' ? gateTestFields(result) : {}),
  }
  return {
    condition,
    required: weighted ? result.required! : p.required,
    ...(p.section && result.evidence !== undefined ? { section: p.section, evidence: result.evidence } : {}),
    ...(result.status === 'pass' && result.answers && result.answers.length > 0 ? { answers: result.answers, ...(result.sameOnBase ? { sameOnBase: result.sameOnBase } : {}) } : {}),
  }
}

export async function evaluateGateProviders(
  providers: readonly GateConditionProvider[],
  ctx: GateContext,
  opts: EvaluateOptions = {},
): Promise<{ evaluated: EvaluatedCondition[]; notes: string[] }> {
  const now = opts.now ?? Date.now
  const left = (): number => (opts.deadline === undefined ? Infinity : opts.deadline - now())
  let stopped = false
  const outOfTime = (p: GateConditionProvider, detail: string): EvaluatedCondition => ({
    condition: { name: p.name, status: 'unknown', reason: 'budget', detail },
    required: p.required,
  })
  const seen = new Set<string>()
  for (const p of providers) {
    if (seen.has(p.name)) throw new Error(`gate provider: "${p.name}" given more than once`)
    seen.add(p.name)
  }
  const out: EvaluatedCondition[] = []
  const answered: Array<{ at: number; p: GateConditionProvider; result: GateProviderResult }> = []
  const notes: string[] = []
  for (const [i, p] of providers.entries()) {
    reportCheck(p.name, i + 1, providers.length)
    if (p.note) {
      try {
        const line = await p.note(ctx)
        if (typeof line === 'string' && line.trim() !== '') notes.push(line.trim())
      } catch {
        // A note never affects the verdict, so a throw adds nothing.
      }
    }
    try {
      if (p.applies && !(await p.applies(ctx))) continue
    } catch {
      out.push({ condition: { name: p.name, status: 'unknown', reason: 'sandbox-unavailable', detail: `the ${p.name} check errored, so it could not run` }, required: p.required })
      continue
    }
    if (stopped || left() < (opts.minStartMs ?? MIN_CHECK_START_MS)) {
      stopped = true
      markDeadlineOverrun()
      out.push(outOfTime(p, `the ${p.name} check was not started: the run's time ran out`))
      continue
    }
    try {
      const result = await withinDeadline(sayingEnvFiles(() => p.run(ctx)), left())
      if (result === null) {
        stopped = true
        markDeadlineOverrun()
        out.push(outOfTime(p, `the ${p.name} check was stopped at the run's deadline`))
        continue
      }
      out.push(filed(p, result))
      answered.push({ at: out.length - 1, p, result })
    } catch {
      // NEAT's own code threw, so the reason is NEAT's side (no-regression-gate.md section 5, neat#2293).
      const condition: GateCondition = { name: p.name, status: 'unknown', reason: 'sandbox-unavailable', detail: `the ${p.name} check errored, so it could not run` }
      out.push({ condition, required: p.required })
    }
  }
  // Last, so it takes time from no check, and never at the cost of an answer already given.
  for (const { at, p, result } of answered) {
    const room = left() - LAST_RESERVE_MS
    if (!p.last) continue
    if (stopped || room < (opts.minStartMs ?? MIN_CHECK_START_MS)) break
    try {
      const better = await withinDeadline(sayingEnvFiles(async () => (await p.last!(ctx, result, room)) ?? { ...result }), room)
      if (better === null) {
        stopped = true
        markDeadlineOverrun()
        break
      }
      out[at] = filed(p, better)
    } catch {
      // The answer it had stands.
    }
  }
  return { evaluated: out, notes }
}

/** The run's result, or null when the time left runs out first. Infinity means no deadline. */
async function withinDeadline<T>(work: Promise<T>, leftMs: number): Promise<T | null> {
  if (!Number.isFinite(leftMs)) return work
  work.catch(() => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, leftMs))
  })
  try {
    return await Promise.race([work, late])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Group the providers' evidence into the stored gate run's sections, each keyed by provider name.
 * A section with no evidence is left out.
 */
export function gateEvidence(evaluated: readonly EvaluatedCondition[]): Pick<GateRunRecord, GateEvidenceSection> {
  const out: Pick<GateRunRecord, GateEvidenceSection> = {}
  for (const e of evaluated) {
    if (!e.section || e.evidence === undefined) continue
    ;(out[e.section] ??= {})[e.condition.name] = e.evidence
  }
  return out
}
