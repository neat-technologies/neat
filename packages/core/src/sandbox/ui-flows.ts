import { createHash } from 'node:crypto'
import {
  GateUnknownReasonSchema,
  UiFlowRecordingSchema,
  type GateUnknownReason,
  type UiA11yNode,
  type UiCandidate,
  type UiCandidateList,
  type UiDestructiveClass,
  type UiFlowDraft,
  type UiFlowRecording,
  type UiFlowSideResult,
} from '@neat.is/types'
import { emptyPass, type GateProviderResult } from '../gate-providers.js'
import type { NeatGraph } from '../graph.js'
import type { SelectionFlow } from '../recon-selection.js'
import { NodeType, type RouteNode } from '@neat.is/types'
import { redactSecretValues } from '../credential-scrub.js'

// Recorded UI flows (ADR-320, recon-ui-flows.md). Pure: the candidate list a UI step
// answers with, the recording a passing flow leaves in the repo, and `ui-replay`'s
// verdict over base and head. No model is called here, and nothing here drives an app.

// The destructive list (recon-ui-flows.md §1a): a label matching one of these is left
// out of the candidates unless the flow allows its class.
const DESTRUCTIVE: Readonly<Record<UiDestructiveClass, RegExp>> = {
  delete: /\b(delete|remove)\b/i,
  cancel: /\b(cancel|withdraw)\b/i,
  pay: /\b(pay|buy|purchase|checkout|place order|confirm booking|refund|(undo|reverse|cancel) payment)\b/i,
  send: /\b(send|submit payment)\b/i,
  logout: /\b(sign ?out|log ?out)\b/i,
}

// Labels that name a destructive word without doing the destructive thing, matched as the whole
// label so a real action that merely mentions one ("Delete history", "Send payment link",
// "Checkout with promo code") is never let through (neat-c7's review of #2279).
const NOT_DESTRUCTIVE: readonly RegExp[] = [
  /^undo( (delete|deletion|remove|removal|archive))?$/i,
  /^(remove|clear)( all)? filters?$/i,
  /^(purchase|order|payment|search|view) history$/i,
  /^(re)?send( (a|the))?( verification)? (code|link|otp)$/i,
  /^pay[- ]as[- ]you[- ]go$/i,
]

/** The destructive class a label falls in, if any. */
export function destructiveClass(label: string): UiDestructiveClass | undefined {
  const whole = label.trim()
  if (NOT_DESTRUCTIVE.some((re) => re.test(whole))) return undefined
  for (const [cls, re] of Object.entries(DESTRUCTIVE) as [UiDestructiveClass, RegExp][]) if (re.test(label)) return cls
  return undefined
}

const TEXT_FIELD = /text[ -]?field|search[ -]?field|text[ -]?view|edittext|textbox|searchbox|combobox|textarea/i
const KEYBOARD_KEY = /^(.|space|shift|delete|return|next keyboard|dictate|emoji|more|123|abc)$/i

export function isTextField(role: string): boolean {
  return TEXT_FIELD.test(role)
}

/** The screen key: the first 12 hex of the sha256 of the sorted `role|label` lines. */
export function screenKey(nodes: readonly UiA11yNode[]): string {
  const lines = nodes.map((n) => `${n.role}|${n.label}`).sort()
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 12)
}

export interface UiCandidateOptions {
  /** The input names the flow declares. Never their values. */
  inputs?: readonly string[]
  /** Destructive classes the flow may press. */
  allow?: readonly UiDestructiveClass[]
  /** A keyboard is up. */
  keyboard?: boolean
  /** The previous step typed into a field. */
  afterFill?: boolean
}

/** The closed list of what the explorer may do next (recon-ui-flows.md §1). */
export function uiCandidates(nodes: readonly UiA11yNode[], options: UiCandidateOptions = {}): UiCandidateList {
  const inputs = options.inputs ?? []
  const allow = new Set(options.allow ?? [])
  const candidates: UiCandidate[] = []
  let n = 0
  for (const node of nodes) {
    const label = node.label.trim()
    if (!node.role || !label || node.hidden || node.covered) continue
    if (options.keyboard && (/^key$|^keyboard/i.test(node.role) || KEYBOARD_KEY.test(label))) continue
    const cls = destructiveClass(label)
    if (cls && !allow.has(cls)) continue
    if (isTextField(node.role)) {
      for (const input of inputs) candidates.push({ kind: 'fill', id: `el:${n}:${input}`, role: node.role, label, input })
    } else {
      candidates.push({ kind: 'press', id: `el:${n}`, role: node.role, label })
    }
    n++
  }
  if (options.afterFill) candidates.push({ kind: 'operation', id: 'op:enter', op: 'enter' })
  if (options.keyboard) {
    for (const input of inputs) candidates.push({ kind: 'type', id: `op:type:${input}`, input })
    candidates.push({ kind: 'operation', id: 'op:hide-keyboard', op: 'hide-keyboard' })
  }
  for (const op of ['back', 'scroll-down', 'scroll-up', 'wait'] as const) candidates.push({ kind: 'operation', id: `op:${op}`, op })
  return { screen: screenKey(nodes), candidates }
}

export type ParsedRecording = { ok: true; recording: UiFlowRecording } | { ok: false; issues: string[] }

/** A recording file's text, checked whole (recon-ui-flows.md §2). Never a partial recording. */
export function parseUiFlowRecording(text: string): ParsedRecording {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, issues: ['not JSON'] }
  }
  const parsed = UiFlowRecordingSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, issues: parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`) }
  const secrets = Object.entries(parsed.data.inputs)
    .filter(([, v]) => redactSecretValues(v) !== v)
    .map(([k]) => `inputs.${k}: looks like a credential; accounts come from the run, never the recording`)
  if (secrets.length > 0) return { ok: false, issues: secrets }
  return { ok: true, recording: parsed.data }
}

function anchorKey(a: UiFlowRecording['anchors']): string {
  const side = (xs: { role: string; label: string }[]) => xs.map((x) => `${x.role}|${x.label}`).sort()
  return JSON.stringify([side(a.present), side(a.absent)])
}

/** Whether two recordings of one flow expect the same final screen. Order doesn't matter. */
export function sameAnchors(a: UiFlowRecording, b: UiFlowRecording): boolean {
  return anchorKey(a.anchors) === anchorKey(b.anchors)
}

/** One flow to replay: which recording each side runs, and whether head changed the expectation. */
export interface UiReplayPlan {
  name: string
  base: UiFlowRecording
  head: UiFlowRecording
  expectationChanged: boolean
}

/**
 * Which recordings run (recon-ui-flows.md §4): every one base holds, read from base, so
 * deleting a file can't drop a flow; every one head adds, on both sides; a flow both hold
 * runs each side's own recording.
 */
export function planUiReplays(base: readonly UiFlowRecording[], head: readonly UiFlowRecording[]): UiReplayPlan[] {
  const headBy = new Map(head.map((r) => [r.name, r]))
  const plans: UiReplayPlan[] = []
  for (const b of base) {
    const h = headBy.get(b.name)
    plans.push({ name: b.name, base: b, head: h ?? b, expectationChanged: h !== undefined && !sameAnchors(b, h) })
  }
  const baseNames = new Set(base.map((r) => r.name))
  for (const h of head) if (!baseNames.has(h.name)) plans.push({ name: h.name, base: h, head: h, expectationChanged: false })
  return plans.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))
}

/** One flow's outcome on each side. A side's `not-run` reason is a gate reason or a boot's words. */
export interface UiReplayOutcome {
  plan: UiReplayPlan
  base: UiFlowSideResult
  head: UiFlowSideResult
}

// The order an unknown takes its reason in (recon-ui-flows.md §4).
const REASON_ORDER: readonly GateUnknownReason[] = ['expectation-changed', 'platform-unavailable']

function describe(r: UiFlowSideResult): string {
  if (r.status === 'step-missing') return `step ${r.step} missing`
  if (r.status === 'anchor-failed') return `anchor ${r.anchors.map((a) => `${a.index} (${a.kind})`).join(', ')} failed`
  if (r.status === 'not-run') return 'not run'
  return 'passed'
}

/**
 * One flow's verdict (recon-ui-flows.md §4): regressed when base passed and head didn't; unknown,
 * with its reason and why, when it can't be judged; passed otherwise.
 */
export function flowVerdict(o: UiReplayOutcome): { outcome: 'passed' } | { outcome: 'regressed'; why: string } | { outcome: 'unknown'; reason: GateUnknownReason; why: string } {
  if (o.plan.expectationChanged) return { outcome: 'unknown', reason: 'expectation-changed', why: 'head changed its anchors; a person decides' }
  const notRun = o.base.status === 'not-run' ? o.base : o.head.status === 'not-run' ? o.head : undefined
  if (notRun) return { outcome: 'unknown', reason: notRunReason(notRun.reason), why: `not run (${notRun.reason})` }
  if (o.base.status === 'passed' && o.head.status !== 'passed') return { outcome: 'regressed', why: `passed on base, ${describe(o.head)} on head` }
  if (o.base.status === 'step-missing' && o.head.status !== 'passed') return { outcome: 'unknown', reason: 'recording-stale', why: `${describe(o.base)} on base` }
  if (o.base.status === 'anchor-failed' && o.head.status !== 'passed') return { outcome: 'unknown', reason: 'failing-on-base', why: `${describe(o.base)} on base` }
  return { outcome: 'passed' }
}

/** `ui-replay`'s verdict over base and head (recon-ui-flows.md §4). */
export function uiReplayVerdict(outcomes: readonly UiReplayOutcome[]): GateProviderResult {
  if (outcomes.length === 0) {
    // No flow replayed: nothing was checked, never a plain pass (neat-infra#757).
    return emptyPass('ui-replay', 'no flow was replayed', { note: 'recorded flows replayed', covered: 0, total: 0, empty: 'nothing-to-check' })
  }
  const regressed: string[] = []
  const unknowns: { name: string; reason: GateUnknownReason; why: string }[] = []
  for (const o of outcomes) {
    const v = flowVerdict(o)
    if (v.outcome === 'regressed') regressed.push(`${o.plan.name}: ${v.why}`)
    else if (v.outcome === 'unknown') unknowns.push({ name: o.plan.name, reason: v.reason, why: v.why })
  }
  if (regressed.length > 0) {
    return { name: 'ui-replay', status: 'fail', detail: `${regressed.length} of ${outcomes.length} flows regressed: ${regressed.slice(0, 5).join('; ')}` }
  }
  if (unknowns.length > 0) {
    const rank = (r: GateUnknownReason): number => {
      const i = REASON_ORDER.indexOf(r)
      if (i >= 0) return i
      if (r === 'recording-stale') return REASON_ORDER.length + 1
      if (r === 'failing-on-base') return REASON_ORDER.length + 2
      return REASON_ORDER.length // a boot's own reason
    }
    const first = [...unknowns].sort((a, b) => rank(a.reason) - rank(b.reason))[0]!
    return {
      name: 'ui-replay',
      status: 'unknown',
      detail: unknowns.slice(0, 5).map((u) => `${u.name}: ${u.why}`).join('; '),
      reason: first.reason,
    }
  }
  return { name: 'ui-replay', status: 'pass', judged: true, detail: `${outcomes.length} flows replayed with no regression`, answers: [{ ran: true }] }
}

/**
 * A `not-run`'s gate reason: a boot's own reason passes through when it is one of the closed set
 * (`platform-unavailable` among them); anything else is NEAT's `sandbox-unavailable`, so every
 * unknown carries a reason and a side (ADR-315).
 */
export function notRunReason(reason: string): GateUnknownReason {
  const parsed = GateUnknownReasonSchema.safeParse(reason)
  return parsed.success ? parsed.data : 'sandbox-unavailable'
}

/** Platforms a replay can run on today (recon-ui-flows.md §4, ADR-320 decision 6). */
export const UI_REPLAY_BUILT_PLATFORMS: ReadonlySet<UiFlowRecording['platform']> = new Set(['web', 'mobile-web'])

/** The prefix a recorded UI flow's ref takes in a selection, beside D4's HTTP flows (recon-ui-flows.md §4b). */
export const UI_FLOW_REF_PREFIX = 'ui:'

/**
 * Recordings as `selectFlows` input (recon-selection.md §2), so blast radius picks UI flows the way it
 * picks HTTP flows: a flow's footprint is its start route (as a GET) and every route in its `reach`.
 * A native flow starting at `app` with no reach has no footprint, so it always runs.
 */
export function uiSelectionFlows(recordings: readonly UiFlowRecording[]): SelectionFlow[] {
  return recordings.map((r) => ({
    ref: `${UI_FLOW_REF_PREFIX}${r.name}`,
    steps: [...(r.start === 'app' ? [] : [{ method: 'GET', path: r.start }]), ...r.reach.map((x) => ({ method: x.method, path: x.path }))],
  }))
}

/** The recording names a selection picked, from its refs. */
export function selectedUiFlowNames(selectedRefs: readonly string[]): Set<string> {
  return new Set(selectedRefs.filter((r) => r.startsWith(UI_FLOW_REF_PREFIX)).map((r) => r.slice(UI_FLOW_REF_PREFIX.length)))
}

const GET_PAGE = /^GET$/i

/**
 * Drafts from a graph diff (recon-ui-flows.md §4b): each GET route head has that base hasn't, which no
 * recording starts at or reaches. A draft is a prompt for the customer's side to record a flow, listed
 * with the run and never a verdict. Sorted, so a run lists them the same way twice.
 */
export function draftUiFlows(baseGraph: NeatGraph, headGraph: NeatGraph, recordings: readonly UiFlowRecording[]): UiFlowDraft[] {
  const covered = new Set<string>()
  for (const r of recordings) {
    if (r.start !== 'app') covered.add(`GET ${r.start}`)
    for (const x of r.reach) covered.add(`${x.method.toUpperCase()} ${x.path}`)
  }
  const drafts: UiFlowDraft[] = []
  headGraph.forEachNode((id, attrs) => {
    const route = attrs as RouteNode
    if (route.type !== NodeType.RouteNode || !GET_PAGE.test(route.method)) return
    if (baseGraph.hasNode(id)) return
    if (covered.has(`GET ${route.pathTemplate}`)) return
    drafts.push({ method: 'GET', path: route.pathTemplate, service: route.service, reason: 'new-route-without-flow' })
  })
  return drafts.sort((a, b) => (a.service + a.path < b.service + b.path ? -1 : a.service + a.path > b.service + b.path ? 1 : 0))
}
