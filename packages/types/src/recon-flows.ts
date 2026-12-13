import { z } from 'zod'

// Recon flows (recon-flows.md, neat#1984): the sequence ledger's row and a mined flow.

/** One served request with a session key (recon-flows.md section 2). Never a path, body or user id. */
export const SessionStepSchema = z
  .object({
    // The salted hash of the OTel session.id, never the id itself.
    session: z.string().min(1),
    method: z.string().min(1),
    // The route node id findRouteNodeByRequestPath / findRouteNodeByHttpRoute matched.
    route: z.string().min(1),
    statusClass: z.enum(['2xx', '3xx', '4xx', '5xx']),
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
  steps: z.array(z.object({ method: z.string(), route: z.string(), statusClass: z.enum(['2xx', '3xx', '4xx', '5xx']) })),
  sessions: z.number().int().positive(),
})
export type MinedFlow = z.infer<typeof MinedFlowSchema>
