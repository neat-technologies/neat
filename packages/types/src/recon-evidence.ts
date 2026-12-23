import { z } from 'zod'
import { GateUnknownReasonSchema } from './gate.js'
import { CaseFaultSchema } from './sandbox.js'

// What the `n8n-workflows` and `cases` checks keep in a stored gate run's `sandbox` section, for a
// reader (sandbox-qa.md section 5, "What `n8n-workflows` and `cases` keep for a reader"). Names,
// outcomes and counts only (sandbox-qa.md section 2): never node output, a credential, a body, a
// recipient or a path a webhook case wrote.

/** At most this many workflows are listed; the rest are counted in `workflowsLeftOut`. */
export const N8N_EVIDENCE_WORKFLOWS_LIMIT = 100
/** At most this many node entries across all workflows; the rest are counted per workflow in `nodesLeftOut`. */
export const N8N_EVIDENCE_NODES_LIMIT = 500

/** One side's run of a workflow: how it ended, as the check read it. */
export const N8nRunStatusSchema = z.enum(['success', 'error', 'not-started', 'not-startable'])
export type N8nRunStatus = z.infer<typeof N8nRunStatusSchema>

const NodeRunSchema = z.object({ ran: z.boolean(), items: z.number().int().nonnegative() }).strict()

export const N8nNodeEvidenceSchema = z
  .object({
    name: z.string(),
    // Whether the stub can serve the node, or it makes no outside call (sandbox-qa.md section 5).
    covered: z.boolean(),
    // held: compared and unchanged; regressed: failed the check; not-judged: the stub can't serve it
    // and it went silent on head; not-run: it ran on neither side.
    outcome: z.enum(['held', 'regressed', 'not-judged', 'not-run']),
    base: NodeRunSchema.optional(),
    head: NodeRunSchema.optional(),
  })
  .strict()
export type N8nNodeEvidence = z.infer<typeof N8nNodeEvidenceSchema>

/** Why a workflow wasn't judged, from a closed set. */
export const N8nNotJudgedWhySchema = z.enum(['not-startable', 'started-by-caller', 'not-started', 'errored-uncovered', 'uncovered-silent'])
export type N8nNotJudgedWhy = z.infer<typeof N8nNotJudgedWhySchema>

export const N8nWorkflowEvidenceSchema = z
  .object({
    key: z.string(),
    name: z.string(),
    outcome: z.enum(['regressed', 'held', 'not-judged']),
    why: N8nNotJudgedWhySchema.optional(),
    base: N8nRunStatusSchema.optional(),
    head: N8nRunStatusSchema.optional(),
    // The node head errored at, when it errored.
    erroredAt: z.string().optional(),
    // Regressed nodes first, then not-judged, then the rest.
    nodes: z.array(N8nNodeEvidenceSchema),
    // Nodes the bound left out of `nodes`.
    nodesLeftOut: z.number().int().nonnegative(),
  })
  .strict()
export type N8nWorkflowEvidence = z.infer<typeof N8nWorkflowEvidenceSchema>

export const N8nWorkflowsEvidenceSchema = z
  .object({
    workflows: z.array(N8nWorkflowEvidenceSchema).max(N8N_EVIDENCE_WORKFLOWS_LIMIT),
    workflowsLeftOut: z.number().int().nonnegative(),
  })
  .strict()
export type N8nWorkflowsEvidence = z.infer<typeof N8nWorkflowsEvidenceSchema>

/** Where a case went (sandbox-qa.md sections 9 and 10). A webhook case's path is never kept. */
export const CaseTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('app') }).strict(),
  z.object({ kind: z.literal('service'), service: z.string() }).strict(),
  z.object({ kind: z.literal('webhook') }).strict(),
  z.object({ kind: z.literal('workflow'), workflow: z.string() }).strict(),
])
export type CaseTarget = z.infer<typeof CaseTargetSchema>

export const CaseEvidenceSchema = z
  .object({
    name: z.string(),
    status: z.enum(['pass', 'fail', 'unknown']),
    reason: GateUnknownReasonSchema.optional(),
    // One line, names and counts only (sandbox-qa.md section 2).
    detail: z.string(),
    // Absent on a run stored before targets were kept.
    target: CaseTargetSchema.optional(),
    // The case's faults, and whether the stub log shows each one served. The path is a template.
    faults: z.array(CaseFaultSchema.extend({ served: z.boolean() })).optional(),
    // What the same case did on base, only when it failed on head (sandbox-qa.md section 9).
    base: z.object({ status: z.enum(['pass', 'fail', 'unknown']), reason: GateUnknownReasonSchema.optional() }).strict().optional(),
  })
  .strict()
export type CaseEvidence = z.infer<typeof CaseEvidenceSchema>

export const CasesEvidenceOutcomeSchema = z.enum([
  'passed',
  'failed',
  'unknown',
  'no-cases',
  'bad-qa-config',
  'bad-stubs',
  'overlapping-faults',
  'no-docker',
  'boot-failed',
  'capacity',
])

export const CasesEvidenceSchema = z
  .object({
    outcome: CasesEvidenceOutcomeSchema,
    cases: z.array(CaseEvidenceSchema),
    hosts: z.object({ served: z.number().int().nonnegative(), unservable: z.number().int().nonnegative() }).strict(),
  })
  .strict()
export type CasesEvidence = z.infer<typeof CasesEvidenceSchema>
