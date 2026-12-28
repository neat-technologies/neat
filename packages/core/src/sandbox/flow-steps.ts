import type { FlowCutReason, QaStep, StatusClass } from '@neat.is/types'
import { isDestructiveGet } from './destructive-get.js'
import { SAFE_METHODS, fillPathTemplate } from './routes-provider.js'

// A mined flow as sandbox steps (recon-flows.md section 4, neat#1984). Each step is the route's
// method and its template with the routes check's stand-in path values. A flow is cut at its
// first unsafe step, and what's left is a flow only with two or more steps.

export interface FlowStepInput {
  method: string
  pathTemplate: string
  // The class production most often saw at this step.
  statusClass: StatusClass
}

export type FlowSteps =
  | { steps: QaStep[]; cut?: { at: number; reason: FlowCutReason } }
  | { steps: null; cut?: { at: number; reason: FlowCutReason } }

/** Without seeded test data a mined step expects what the routes check accepts: any answer that isn't 5xx. */
export const UNSEEDED_CLASSES: readonly StatusClass[] = ['2xx', '3xx', '4xx']

/**
 * The steps for one flow. `seeded` (`.neat/recon.yml` `testData.database: seeded`) makes each
 * step expect production's class; otherwise every step expects `UNSEEDED_CLASSES`. A step is
 * safe when its method is GET or HEAD and its template is not a destructive GET (core's words
 * plus `denyWords`). Fewer than two steps left, the flow is dropped (`steps: null`). A cut says
 * where and why, so the proposal can count it.
 */
export function flowToSteps(
  flow: readonly FlowStepInput[],
  opts: { seeded?: boolean; denyWords?: readonly string[] } = {},
): FlowSteps {
  const safe = new Set<string>(SAFE_METHODS)
  let cut: { at: number; reason: FlowCutReason } | undefined
  const kept: FlowStepInput[] = []
  for (const [i, s] of flow.entries()) {
    const method = s.method.toUpperCase()
    if (!safe.has(method)) cut = { at: i, reason: 'method' }
    else if (isDestructiveGet(s.pathTemplate, opts.denyWords)) cut = { at: i, reason: 'destructive-get' }
    if (cut) break
    kept.push({ ...s, method })
  }
  if (kept.length < 2) return cut ? { steps: null, cut } : { steps: null }
  const steps: QaStep[] = kept.map((s) => ({
    name: `${s.method} ${s.pathTemplate}`.slice(0, 100),
    request: { method: s.method, path: fillPathTemplate(s.pathTemplate) },
    expect: { class: opts.seeded ? [s.statusClass] : [...UNSEEDED_CLASSES] },
  }))
  return cut ? { steps, cut } : { steps }
}

/**
 * The committed name of step `i` (0-based) of a flow's `k` steps (recon-flows.md section 5):
 * `flow:<id> n/k METHOD template`, cut to a step name's 100 characters. A run finds a flow's
 * steps by the `flow:<id> ` prefix and orders them by `n/k`, so the cut only ever shortens the
 * route text, never the id or the position.
 */
export function flowStepName(ref: string, i: number, k: number, label: string): string {
  return `${ref} ${i + 1}/${k} ${label}`.slice(0, 100)
}

/** A committed flow step's name: `flow:<12 hex> n/k ...`. The prefix is reserved for accepted flows. */
const FLOW_STEP_NAME = /^(flow:[0-9a-f]{12}) ([1-9][0-9]*)\/([1-9][0-9]*) /

/** The flow ref and position a step name carries, or null for a step not named after a flow. */
export function parseFlowStepName(name: string): { ref: string; n: number; k: number } | null {
  const m = FLOW_STEP_NAME.exec(name)
  return m ? { ref: m[1]!, n: Number(m[2]), k: Number(m[3]) } : null
}

export interface SourcedStep<From extends string = string> {
  step: QaStep
  from: From
}

/** A flow or step the deny list, or base's `flows.skip` (`suite-skip`), left out at run time: `flow:<id>`, or `step:<name>` for a step not named after a flow. */
export interface DeniedStep {
  ref: string
  reason: 'destructive-get' | 'suite-skip'
  /** How many steps it covers: a flow's `k`, or 1 for a plain step. */
  steps: number
}

export type QaStepPlan<From extends string> =
  | { ok: true; run: SourcedStep<From>[]; ranFlows: string[]; skippedFlows: string[]; denied: DeniedStep[] }
  | { ok: false; reason: string }

/**
 * Whether a step is a destructive GET under base's deny list (recon-flows.md section 5, ruled
 * 2026-12-13). Only GET and HEAD steps are judged. The match is on the request's path without
 * its query or fragment, never on the step's name, which is cut at 100 characters.
 */
export function isDeniedStep(step: QaStep, denyWords: readonly string[] = []): boolean {
  const method = (step.request.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') return false
  return isDestructiveGet(step.request.path.split(/[?#]/)[0]!, denyWords)
}

/**
 * The QA file's flow-step rule (recon-flows.md section 5). Under sandbox-qa.md section 4 a
 * malformed QA file is malformed for every reader, so each check that reads `qa.json` (`steps`
 * through planQaSteps, and the `cases` provider when it lands) calls this one function rather
 * than re-deriving the rule. Malformed: a step with the reserved prefix whose flow isn't in
 * `accepted`; an accepted flow with no committed steps; or a flow whose steps don't give each of
 * `1/k` to `k/k` exactly once. On a good file it returns each accepted flow's steps.
 */
export function checkFlowSteps<From extends string>(
  sourced: readonly SourcedStep<From>[],
  accepted: readonly string[],
): { ok: true; byFlow: Map<string, Array<{ s: SourcedStep<From>; n: number; k: number }>> } | { ok: false; reason: string } {
  const acceptedSet = new Set(accepted)
  const byFlow = new Map<string, Array<{ s: SourcedStep<From>; n: number; k: number }>>()
  for (const s of sourced) {
    const named = parseFlowStepName(s.step.name)
    if (!named) continue
    if (!acceptedSet.has(named.ref)) return { ok: false, reason: `a QA step is named after ${named.ref}, which flows.add does not accept` }
    byFlow.set(named.ref, [...(byFlow.get(named.ref) ?? []), { s, n: named.n, k: named.k }])
  }
  for (const ref of acceptedSet) {
    const steps = byFlow.get(ref)
    if (!steps) return { ok: false, reason: `${ref} is in flows.add, but no QA step carries it` }
    const k = steps[0]!.k
    const ns = steps.map((x) => x.n).sort((a, b) => a - b)
    const complete = steps.every((x) => x.k === k) && ns.length === k && ns.every((n, i) => n === i + 1)
    if (!complete) {
      return { ok: false, reason: `${ref}'s QA steps are missing or repeat a position (a change that edits an accepted flow's step repeats it)` }
    }
  }
  return { ok: true, byFlow }
}

/**
 * Which QA steps a run sends (recon-flows.md section 5, sandbox-qa.md section 5). `sourced` is
 * the base-then-head step set (and the caller's), in order. A step not named after a flow always
 * runs. An accepted flow's steps run only when the flow is selected; with no selection
 * (`selected` undefined) every accepted flow runs. Each flow runs as one block, in its `n/k`
 * order, where its first step stands.
 *
 * The deny list applies at run time to every step (recon-flows.md section 5): a selected flow
 * with any step that `isDeniedStep` matches is skipped whole, never cut, and a step not named
 * after a flow is skipped alone. Each is listed in `denied`; neither is malformed.
 *
 * Base's `flows.skip` (`skip`, recon-suite.md section 3) leaves out the flows and steps it names,
 * listed the same way as `suite-skip`.
 *
 * A malformed file (checkFlowSteps) comes back as `ok: false` with its reason.
 */
export function planQaSteps<From extends string>(
  sourced: readonly SourcedStep<From>[],
  flows: { accepted: readonly string[]; selected?: readonly string[]; skip?: readonly string[] },
  denyWords: readonly string[] = [],
): QaStepPlan<From> {
  const checked = checkFlowSteps(sourced, flows.accepted)
  if (!checked.ok) return checked
  const byFlow = checked.byFlow
  const accepted = new Set(flows.accepted)
  const selected = (ref: string) => flows.selected === undefined || flows.selected.includes(ref)
  const deniedFlow = (ref: string) => byFlow.get(ref)!.some((x) => isDeniedStep(x.s.step, denyWords))
  const skip = new Set(flows.skip ?? [])
  const run: SourcedStep<From>[] = []
  const denied: DeniedStep[] = []
  const placed = new Set<string>()
  for (const s of sourced) {
    const named = parseFlowStepName(s.step.name)
    if (!named) {
      if (skip.has(`step:${s.step.name}`)) denied.push({ ref: `step:${s.step.name}`, reason: 'suite-skip', steps: 1 })
      else if (isDeniedStep(s.step, denyWords)) denied.push({ ref: `step:${s.step.name}`, reason: 'destructive-get', steps: 1 })
      else run.push(s)
      continue
    }
    if (placed.has(named.ref) || !selected(named.ref)) continue
    placed.add(named.ref)
    const skipped = skip.has(named.ref)
    if (skipped || deniedFlow(named.ref)) {
      denied.push({ ref: named.ref, reason: skipped ? 'suite-skip' : 'destructive-get', steps: byFlow.get(named.ref)!.length })
      continue
    }
    run.push(...byFlow.get(named.ref)!.sort((a, b) => a.n - b.n).map((x) => x.s))
  }
  const ordered = [...accepted]
  const wasDenied = new Set(denied.map((d) => d.ref))
  return {
    ok: true,
    run,
    ranFlows: ordered.filter((r) => selected(r) && !wasDenied.has(r)),
    skippedFlows: ordered.filter((r) => !selected(r)),
    denied,
  }
}
