import path from 'node:path'
import type { GateCoverageNote, UiFlowPickReason, UiFlowRecording, UiReplayEvidence } from '@neat.is/types'
import type { GateContext } from '../gate-providers.js'
import { MAX_CHANGED_FILES } from '../pr-verdict.js'
import { selectFlows, type Selection } from '../recon-selection.js'
import { canonicalJson } from '../spec-diff.js'
import type { GateScope } from './test-scope.js'
import { sameAnchors, UI_FLOW_REF_PREFIX, uiSelectionFlows } from './ui-flows.js'

// Which recorded UI flows a run replays, and how the verdict says it (recon-ui-flows.md §4b,
// neat#2335). A full run replays them all. A blast-radius run replays the ones D4's selection
// picks and the ones the change itself edits. Whenever that can't be decided, all of them run.

/** A recording's own file, relative to the checkout: it picks its flow, never the whole suite. */
const RECORDING_FILE = /^\.neat\/recon\/ui-flows\/[^/]+\.json$/

export type UiReplayPickContext = Pick<GateContext, 'baseDir' | 'headDir' | 'baseGraph' | 'headGraph' | 'changedPaths' | 'liveGraph'>

/** The flows the change edits: added, removed or changed in any field, and whether the anchors moved. */
export function editedUiFlows(base: readonly UiFlowRecording[], head: readonly UiFlowRecording[]): Map<string, UiFlowPickReason> {
  const baseBy = new Map(base.map((r) => [r.name, r]))
  const headBy = new Map(head.map((r) => [r.name, r]))
  const out = new Map<string, UiFlowPickReason>()
  for (const name of new Set([...baseBy.keys(), ...headBy.keys()])) {
    const b = baseBy.get(name)
    const h = headBy.get(name)
    if (b && h && canonicalJson(b) === canonicalJson(h)) continue
    out.set(name, b && h && !sameAnchors(b, h) ? 'anchors edited by this change' : 'recording edited by this change')
  }
  return out
}

/** The pick, as the evidence keeps it. `picked` and `notSelected` together name every recorded flow once, sorted. */
export function pickUiFlows(scope: GateScope, ctx: UiReplayPickContext, base: readonly UiFlowRecording[], head: readonly UiFlowRecording[]): UiReplayEvidence {
  // One recording per flow: head's, else base's for a flow head removed. An edited flow runs whatever its footprint.
  const flows = [...new Map([...base, ...head].map((r) => [r.name, r])).values()].sort((a, b) => (a.name < b.name ? -1 : 1))
  const everyFlow = (because: string): UiReplayEvidence => ({
    mode: 'full',
    fullBecause: because,
    picked: flows.map((f) => ({ flow: f.name, why: 'full suite' })),
    notSelected: [],
    radiusSize: 0,
    staticOnly: false,
  })
  if (scope === 'full') return everyFlow("the run's scope is full")
  if (ctx.changedPaths.length >= MAX_CHANGED_FILES) return everyFlow('the changed-file list was cut at its cap')
  let selection: Selection
  try {
    selection = selectFlows({
      trigger: 'pr',
      changedPaths: ctx.changedPaths.filter((p) => !RECORDING_FILE.test(p)),
      baseGraph: ctx.baseGraph,
      headGraph: ctx.headGraph,
      baseDir: ctx.baseDir,
      headDir: ctx.headDir,
      ...(ctx.liveGraph ? { liveGraph: ctx.liveGraph } : {}),
      repository: path.basename(ctx.headDir),
      flows: uiSelectionFlows(flows),
    })
  } catch {
    // A selection that can't be made never skips a flow.
    return everyFlow('the change could not be mapped to flows')
  }
  if (selection.mode === 'full') return everyFlow(selection.fullBecause ?? 'the change could not be narrowed')
  const why = new Map<string, UiFlowPickReason>(selection.selected.map((s) => [s.ref.slice(UI_FLOW_REF_PREFIX.length), s.reason]))
  for (const [name, reason] of editedUiFlows(base, head)) why.set(name, reason)
  return {
    mode: 'selected',
    picked: flows.filter((f) => why.has(f.name)).map((f) => ({ flow: f.name, why: why.get(f.name)! })),
    notSelected: flows.filter((f) => !why.has(f.name)).map((f) => f.name),
    radiusSize: selection.radiusSize,
    staticOnly: !ctx.liveGraph || selection.extractedOnly === true,
  }
}

/** What a run says when the change reaches none of its recorded flows. */
export const NO_FLOW_REACHED = 'no recorded flow reaches this change'
const LISTED = 10
/** The longest coverage note the hosted worker sends on (recon-worker.md rule 6). */
const NOTE_CAP = 200

const listed = (items: readonly string[]): string => `${items.slice(0, LISTED).join(', ')}${items.length > LISTED ? ` and ${items.length - LISTED} more` : ''}`

/** The detail's lines about the pick: each picked flow with why, then the ones not selected. */
export function pickDetail(pick: UiReplayEvidence): string[] {
  const from = pick.staticOnly ? ' (from static code only)' : ''
  if (pick.mode === 'full') return [`every recorded flow is picked: ${pick.fullBecause}`]
  const total = pick.picked.length + pick.notSelected.length
  return [
    ...(pick.picked.length > 0 ? [`picked ${pick.picked.length} of ${total} recorded flows${from}: ${listed(pick.picked.map((p) => `${p.flow} (${p.why})`))}`] : []),
    ...(pick.notSelected.length > 0 ? [`not selected for this change: ${listed(pick.notSelected)}`] : []),
  ]
}

/**
 * The condition's coverage, on one line the hosted worker takes: which flows were picked, and `ran`,
 * how many of the recorded ones replayed on both sides. A picked flow that never ran isn't covered.
 */
export function pickCoverage(pick: UiReplayEvidence, ran: number): GateCoverageNote {
  const total = pick.picked.length + pick.notSelected.length
  const counts = { covered: ran, total }
  if (pick.picked.length === 0) return { note: `${NO_FLOW_REACHED}${pick.staticOnly ? ' (from static code only)' : ''}`, ...counts }
  if (pick.mode === 'full') return { note: `every recorded flow is picked: ${pick.fullBecause}`.slice(0, NOTE_CAP), ...counts }
  const names = pick.picked.map((p) => `${p.flow} (${p.why})`)
  // Whole entries only, so a name is never cut in half. A flow name is at most 64 characters, so one always fits.
  let n = names.length
  const line = (): string => `picked for this change: ${names.slice(0, n).join(', ')}${n < names.length ? ` and ${names.length - n} more` : ''}`
  while (n > 1 && line().length > NOTE_CAP) n--
  return { note: line(), ...counts }
}
