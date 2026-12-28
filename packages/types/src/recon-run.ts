// A Recon run as an agent or CI reads it, hosted or local (mcp-tools.md, the Recon tools;
// rest-api.md, the Recon run routes; neat#1991). One shape for both paths, so `recon_status`
// and `neat recon` render the same thing wherever the run happened.

import { z } from 'zod'
import { GateCoverageEmptySchema, GateUnknownReasonSchema, ReconScopeSchema, ReconSubjectKeySchema } from './gate.js'
import { ReconDirectiveSchema } from './recon-directive.js'
import { ReconSuiteSchema } from './recon.js'

/** neat-infra recon-runs.md rule 6's lifecycle. A run is finished when `completed` or `cancelled`. */
export const ReconRunStatusSchema = z.enum(['queued', 'running', 'completed', 'cancelled'])
export type ReconRunStatus = z.infer<typeof ReconRunStatusSchema>

/**
 * What a verdict says about a subject. Only `passed` unblocks anything (recon-runs.md rule 8);
 * `in-flight`, `cancelled` and `none` are reported as what they are, never as a pass.
 */
export const ReconVerdictSchema = z.enum(['passed', 'failed', 'unknown', 'in-flight', 'cancelled', 'none'])
export type ReconVerdict = z.infer<typeof ReconVerdictSchema>

export const ReconRunConditionSchema = z
  .object({
    name: z.string().min(1),
    status: z.enum(['pass', 'fail', 'unknown']),
    // `oracle` conditions decide the verdict; `agent` ones are advisory (recon-runs.md rule 7).
    source: z.enum(['oracle', 'agent']),
    reason: GateUnknownReasonSchema.optional(),
    // Only on a pass that checked nothing (no-regression-gate.md section 5, neat-infra#757).
    empty: GateCoverageEmptySchema.optional(),
  })
  .strict()
  .refine((c) => c.empty === undefined || c.status === 'pass', { message: 'empty is only set on a pass', path: ['empty'] })
export type ReconRunCondition = z.infer<typeof ReconRunConditionSchema>

export const ReconRunViewSchema = z
  .object({
    where: z.enum(['hosted', 'local']),
    // Present once a run has started. A hosted start that Recon can't take (no runner yet) has none.
    runId: z.string().min(1).optional(),
    status: ReconRunStatusSchema,
    verdict: ReconVerdictSchema,
    // False only when the verdict is `passed`.
    blocks: z.boolean(),
    // A run-level reason for an `unknown` or `cancelled` run (budget, worker-lost, ...).
    reason: GateUnknownReasonSchema.optional(),
    subject: z
      .object({
        owner: z.string().nullable().optional(),
        name: z.string().nullable().optional(),
        commit: z.string().optional(),
        subjectDigest: z.string().optional(),
        scope: ReconScopeSchema,
      })
      .strict(),
    conditions: z.array(ReconRunConditionSchema),
    counts: z
      .object({
        flows: z.number().int().nonnegative(),
        endpoints: z.number().int().nonnegative(),
        steps: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
        fixed: z.number().int().nonnegative(),
        directives: z.number().int().nonnegative(),
      })
      .partial()
      .optional(),
    directives: z.array(ReconDirectiveSchema),
    // Why hosted Recon couldn't run, from the control plane's own capabilities, when it said.
    blockers: z.array(z.string()).optional(),
    startedAt: z.string().optional(),
    completedAt: z.string().optional(),
  })
  .strict()
export type ReconRunView = z.infer<typeof ReconRunViewSchema>

/** A run is finished, and never changes again, once `completed` or `cancelled` (rule 6). */
export function isReconRunFinished(view: Pick<ReconRunView, 'status'>): boolean {
  return view.status === 'completed' || view.status === 'cancelled'
}

/** The body of POST /recon/runs: the scope only, extra fields refused. */
export const ReconRunStartBodySchema = z.object({ scope: ReconScopeSchema.optional() }).strict()
export type ReconRunStartBody = z.infer<typeof ReconRunStartBodySchema>

/** GET /recon/subject: the checkout's subject. Only the digest leaves the daemon, never a path. */
export const ReconSubjectSchema = z
  .object({
    owner: z.string().min(1).nullable(),
    name: z.string().min(1).nullable(),
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    clean: z.boolean(),
    pushed: z.boolean(),
    subjectDigest: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict()
export type ReconSubject = z.infer<typeof ReconSubjectSchema>

/** GET /recon/verdict: one subject's verdict, the local twin of the control plane's verdict read. */
export const ReconVerdictAnswerSchema = z
  .object({
    verdict: ReconVerdictSchema,
    blocks: z.boolean(),
    runId: z.string().optional(),
    scope: ReconScopeSchema.optional(),
    completedAt: z.string().optional(),
  })
  .strict()
export type ReconVerdictAnswer = z.infer<typeof ReconVerdictAnswerSchema>

/**
 * The query of GET /recon/verdict: exact on repository, commit, digest and scope. `owner` and
 * `name` are left out for a checkout without a GitHub origin, and then match a run that has none.
 */
export const ReconVerdictQuerySchema = ReconSubjectKeySchema.extend({
  owner: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
})
export type ReconVerdictQuery = z.infer<typeof ReconVerdictQuerySchema>

/** GET /recon/suite: the checkout's `.neat/recon.yml` as read. */
export const ReconSuiteReadAnswerSchema = z
  .object({
    present: z.boolean(),
    suite: ReconSuiteSchema.optional(),
    malformed: z.string().optional(),
    reconFileHash: z.string().regex(/^[0-9a-f]{64}$/),
    // With ?dir=: whether that path is inside the daemon's project.
    dirInProject: z.boolean().optional(),
  })
  .strict()
export type ReconSuiteReadAnswer = z.infer<typeof ReconSuiteReadAnswerSchema>
