import { z } from 'zod'
import { QaStepSchema, StatusClassSchema } from './sandbox.js'

// Recon flows (recon-flows.md, neat#1984): the sequence ledger's row and a mined flow.

/** One served request with a session key (recon-flows.md section 2). Never a path, body or user id. */
export const SessionStepSchema = z
  .object({
    // The salted hash of the OTel session.id, never the id itself.
    session: z.string().min(1),
    method: z.string().min(1),
    // The route node id findRouteNodeByRequestPath / findRouteNodeByHttpRoute matched.
    route: z.string().min(1),
    statusClass: StatusClassSchema,
    time: z.string().datetime(),
    env: z.string().min(1),
  })
  .strict()
export type SessionStep = z.infer<typeof SessionStepSchema>

/** Why a mined sequence was cut short (recon-flows.md section 4). */
export const FlowCutReasonSchema = z.enum(['method', 'destructive-get'])

/** A flow the miner found (recon-flows.md section 3): ordered steps, how many sessions walked them. */
export const MinedFlowSchema = z.object({
  id: z.string().regex(/^flow:[0-9a-f]{12}$/),
  steps: z.array(z.object({ method: z.string(), route: z.string(), statusClass: StatusClassSchema })),
  sessions: z.number().int().positive(),
})
export type MinedFlow = z.infer<typeof MinedFlowSchema>
export type FlowCutReason = z.infer<typeof FlowCutReasonSchema>

const FlowRefSchema = z.string().regex(/^flow:[0-9a-f]{12}$/)

/**
 * What core proposes for `.neat/recon.yml` (recon-flows.md section 5). Core builds it and never
 * writes the file; J1's `recon_suite_propose` and S5 consume it. It holds only what section 6
 * allows: flow ids, methods, route templates, status classes and session counts.
 */
export const FlowProposalSchema = z
  .object({
    env: z.string().min(1),
    add: z.array(
      z
        .object({
          ref: FlowRefSchema,
          steps: z.array(z.object({ method: z.string().min(1), template: z.string().min(1), statusClass: StatusClassSchema }).strict()).min(2),
          sessions: z.number().int().positive(),
          qaSteps: z.array(QaStepSchema).min(2),
        })
        .strict(),
    ),
    // Both files' changes for accepting every proposed flow (recon-flows.md section 5): the
    // steps to append to `.neat/qa.json`, named `flow:<id> n/k ...`, and the refs to append to
    // `.neat/recon.yml` `flows.add`.
    patch: z
      .object({
        qa: z.object({ steps: z.array(QaStepSchema) }).strict(),
        recon: z.object({ flows: z.object({ add: z.array(FlowRefSchema) }).strict() }).strict(),
      })
      .strict(),
    listed: z.array(FlowRefSchema),
    // Flows left out so qa.json stays within STEPS_LIMIT, filled in rank order, never split.
    deferred: z.array(z.object({ ref: FlowRefSchema, reason: z.literal('qa-steps-cap') }).strict()),
    cut: z.array(z.object({ ref: FlowRefSchema, at: z.number().int().nonnegative(), reason: FlowCutReasonSchema, kept: z.boolean() }).strict()),
    cutCounts: z.object({ method: z.number().int().nonnegative(), 'destructive-get': z.number().int().nonnegative() }).strict(),
    refusedSessions: z.object({ rate: z.number().int().nonnegative(), cap: z.number().int().nonnegative() }).strict(),
    // How many sessions the mined rows held: an empty `add` with few reads as "too few sessions yet".
    sessions: z.number().int().nonnegative(),
    // What the proposal was built against (recon-flows.md section 5). A consumer applies nothing when
    // either no longer matches the files it is about to change.
    basis: z
      .object({
        qaSteps: z.number().int().nonnegative(),
        // sha256 hex of .neat/recon.yml as read, of the empty string when absent.
        reconFileHash: z.string().regex(/^[0-9a-f]{64}$/),
      })
      .strict(),
  })
  .strict()
export type FlowProposal = z.infer<typeof FlowProposalSchema>
