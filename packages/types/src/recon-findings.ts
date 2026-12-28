import { z } from 'zod'
import { QaStepSchema } from './sandbox.js'

// A Recon QA agent's findings (recon-findings.md, Recon S4, neat-infra#505). The agent hands over
// what it thinks is broken as a closed code, the graph ids it concerns and the steps it took. Only a
// replay of those steps with no model (`recon-repro`) can make one block.

/** What a finding says is wrong (recon-findings.md section 1). */
export const RECON_FINDING_CODES = [
  'server-error',
  'unexpected-client-error',
  'page-broken',
  'not-saved',
  'duplicate-side-effect',
  'wrong-access',
  'dead-end',
] as const
export const ReconFindingCodeSchema = z.enum(RECON_FINDING_CODES)
export type ReconFindingCode = z.infer<typeof ReconFindingCodeSchema>

/** At most this many findings in one agent pass. Proposed until a real pass measures it. */
export const RECON_FINDINGS_LIMIT = 20
/** At most this many steps in one finding. Proposed until a real pass measures it. */
export const RECON_FINDING_STEPS_LIMIT = 50
/** At most this many graph ids on one finding. */
export const RECON_FINDING_NODES_LIMIT = 20

export const ReconFindingSchema = z
  .object({
    code: ReconFindingCodeSchema,
    nodes: z.array(z.string().min(1).max(500)).max(RECON_FINDING_NODES_LIMIT),
    steps: z.array(QaStepSchema).min(1).max(RECON_FINDING_STEPS_LIMIT),
  })
  .strict()
export type ReconFinding = z.infer<typeof ReconFindingSchema>

/** One agent pass's result, as `neat gate --sandbox --findings <file>` reads it. */
export const ReconAgentPassSchema = z
  .object({
    findings: z.array(ReconFindingSchema).max(RECON_FINDINGS_LIMIT),
  })
  .strict()
export type ReconAgentPass = z.infer<typeof ReconAgentPassSchema>

/** At most this many findings in one replay set: one or more passes' findings, as `recon-repro` replays them. */
export const RECON_REPLAY_SET_LIMIT = 100

/**
 * What `recon-repro` replays (recon-findings.md section 1): the findings of one or more passes. `neat gate --findings`
 * reads it, and the Recon worker reads a hosted subject's findings as one. One pass stays at RECON_FINDINGS_LIMIT.
 */
export const ReconReplaySetSchema = z
  .object({
    findings: z.array(ReconFindingSchema).max(RECON_REPLAY_SET_LIMIT),
  })
  .strict()
export type ReconReplaySet = z.infer<typeof ReconReplaySetSchema>

/** A finding's id: `finding:` plus 12 hex characters (recon-findings.md section 1). */
export const ReconFindingIdSchema = z.string().regex(/^finding:[0-9a-f]{12}$/)

/**
 * How a finding replayed (recon-findings.md section 3).
 * - `regressed`: a step passes on base and fails on head. Fails `recon-repro`.
 * - `pre-existing`: a step fails on head, and every step that fails on head fails on base too.
 * - `not-reproduced`: every step passes on head.
 * - `refused`: not replayed, because a step is a destructive GET under base's deny list.
 */
export const ReconReproOutcomeSchema = z.enum(['regressed', 'pre-existing', 'not-reproduced', 'refused'])
export type ReconReproOutcome = z.infer<typeof ReconReproOutcomeSchema>
