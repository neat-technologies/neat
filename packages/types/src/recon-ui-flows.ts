import { z } from 'zod'

// Recorded UI flows (ADR-320, recon-ui-flows.md). A UI step's result is a closed
// candidate list; a passing flow is recorded as its choices plus anchors; `ui-replay`
// replays recordings on base and head with no model.

/** One accessibility node as a driver reads it: role and label, and whether a tap could land. */
export const UiA11yNodeSchema = z.object({
  role: z.string(),
  label: z.string(),
  hidden: z.boolean().optional(),
  covered: z.boolean().optional(),
})
export type UiA11yNode = z.infer<typeof UiA11yNodeSchema>

/** The destructive classes a flow may allow (recon-ui-flows.md §1a). */
export const UiDestructiveClassSchema = z.enum(['delete', 'cancel', 'pay', 'send', 'logout'])
export type UiDestructiveClass = z.infer<typeof UiDestructiveClassSchema>

export const UiOperationSchema = z.enum(['back', 'scroll-down', 'scroll-up', 'wait', 'enter', 'hide-keyboard'])
export type UiOperation = z.infer<typeof UiOperationSchema>

/** One thing the explorer may choose (recon-ui-flows.md §1). */
export const UiCandidateSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('press'), id: z.string(), role: z.string(), label: z.string() }),
  z.object({ kind: z.literal('fill'), id: z.string(), role: z.string(), label: z.string(), input: z.string() }),
  z.object({ kind: z.literal('type'), id: z.string(), input: z.string() }),
  z.object({ kind: z.literal('operation'), id: z.string(), op: UiOperationSchema }),
])
export type UiCandidate = z.infer<typeof UiCandidateSchema>

export const UiCandidateListSchema = z.object({
  /** First 12 hex of the sha256 of the screen's sorted `role|label` lines. */
  screen: z.string().regex(/^[0-9a-f]{12}$/),
  candidates: z.array(UiCandidateSchema),
})
export type UiCandidateList = z.infer<typeof UiCandidateListSchema>

const ROLE = z.string().min(1).max(64)
const LABEL = z.string().min(1).max(200)
const INPUT = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/)
const ELEMENT = z.object({ role: ROLE, label: LABEL }).strict()

export const UiFlowStepSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('press'), role: ROLE, label: LABEL }).strict(),
  z.object({ op: z.literal('fill'), role: ROLE, label: LABEL, input: INPUT }).strict(),
  z.object({ op: z.literal('type'), input: INPUT }).strict(),
  z.object({ op: UiOperationSchema }).strict(),
])
export type UiFlowStep = z.infer<typeof UiFlowStepSchema>

/** Recon's client platforms (recon-ui.md §1) plus the native ones a recording may name. */
export const UiFlowPlatformSchema = z.enum(['web', 'mobile-web', 'electron', 'android', 'ios'])
export type UiFlowPlatform = z.infer<typeof UiFlowPlatformSchema>

export const UiFlowRecordingSchema = z
  .object({
    version: z.literal(1),
    name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
    platform: UiFlowPlatformSchema,
    /** A route template to open, or `app` for a native app's launch screen. */
    start: z.union([z.literal('app'), z.string().regex(/^\/\S{0,199}$/)]),
    inputs: z.record(INPUT, z.string().max(200)).default({}),
    /** Names of the inputs the run's seed hook supplies (recon-ui-flows.md §4c). Never a value. */
    accounts: z.array(INPUT).max(20).default([]),
    allow: z.array(UiDestructiveClassSchema).default([]),
    /**
     * The routes the flow reaches beyond its start, as `METHOD /template` (recon-ui-flows.md §4b), so
     * blast radius can pick it. Optional: a flow that names none is picked by its start route, and one
     * with no footprint in the graph always runs.
     */
    reach: z.array(z.object({ method: z.string().regex(/^[A-Z]+$/), path: z.string().regex(/^\/\S{0,199}$/) }).strict()).max(40).default([]),
    steps: z.array(UiFlowStepSchema).max(60),
    anchors: z
      .object({ present: z.array(ELEMENT).default([]), absent: z.array(ELEMENT).default([]) })
      .strict()
      .refine((a) => a.present.length + a.absent.length >= 1 && a.present.length + a.absent.length <= 20, {
        message: 'a recording has between 1 and 20 anchors',
      }),
  })
  .strict()
  .refine((r) => r.steps.every((s) => !('input' in s) || Object.hasOwn(r.inputs, s.input) || r.accounts.includes(s.input)), {
    message: 'every step input is declared in inputs or accounts',
  })
  .refine((r) => r.accounts.every((a) => !Object.hasOwn(r.inputs, a)), { message: 'a name is in inputs or accounts, not both' })
export type UiFlowRecording = z.infer<typeof UiFlowRecordingSchema>

/** The most characters one account value may have (recon-ui-flows.md §4c). */
export const UI_ACCOUNT_VALUE_MAX = 2000

/** The seed hook's answer, the last line of its stdout: every value a string. Never stored. */
export const UiSeedHookOutputSchema = z.object({ accounts: z.record(z.string().min(1).max(UI_ACCOUNT_VALUE_MAX)) }).strict()

/** One side's replay of one flow (recon-ui-flows.md §3). */
export const UiFlowSideResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('passed') }),
  z.object({ status: z.literal('step-missing'), step: z.number().int().positive() }),
  z.object({
    status: z.literal('anchor-failed'),
    anchors: z.array(z.object({ index: z.number().int().nonnegative(), kind: z.enum(['present', 'absent']) })).min(1),
  }),
  z.object({ status: z.literal('not-run'), reason: z.string() }),
])
export type UiFlowSideResult = z.infer<typeof UiFlowSideResultSchema>

/** The UI driver's answer to a replay plan (recon-ui-flows.md §3): one result per flow, by name. */
export const UiDriverReplayOutputSchema = z
  .object({
    replays: z.array(z.object({ name: z.string(), result: UiFlowSideResultSchema }).strict()),
  })
  .strict()
export type UiDriverReplayOutput = z.infer<typeof UiDriverReplayOutputSchema>

/** A flow the graph says is missing: a new route no recording starts at or reaches (recon-ui-flows.md §4b). Never a verdict. */
export const UiFlowDraftSchema = z.object({
  method: z.string(),
  path: z.string(),
  service: z.string(),
  reason: z.literal('new-route-without-flow'),
})
export type UiFlowDraft = z.infer<typeof UiFlowDraftSchema>

/** Why a flow was replayed (recon-ui-flows.md §4b): selection's own words, or what the change edited. */
export const UiFlowPickReasonSchema = z.enum([
  'route handler in the change radius',
  'route service in the change radius',
  'changed file has no inbound edge in the graph',
  'no footprint in the graph',
  'recording edited by this change',
  'anchors edited by this change',
  'full suite',
])
export type UiFlowPickReason = z.infer<typeof UiFlowPickReasonSchema>

/** Which recorded flows a run replays, and why (recon-ui-flows.md §4b). What the run keeps of it is `UiReplayEvidence` (recon-evidence.ts). */
export const UiFlowPickSchema = z
  .object({
    mode: z.enum(['full', 'selected']),
    /** Why every flow ran: the scope, or the change selection couldn't narrow. */
    fullBecause: z.string().optional(),
    picked: z.array(z.object({ flow: z.string(), why: UiFlowPickReasonSchema }).strict()),
    notSelected: z.array(z.string()),
    /** Nodes in the change's radius; 0 when no selection was made. */
    radiusSize: z.number().int().nonnegative(),
    /** The radius had no production runtime evidence. */
    staticOnly: z.boolean(),
  })
  .strict()
export type UiFlowPick = z.infer<typeof UiFlowPickSchema>
