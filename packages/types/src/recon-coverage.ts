// Recon coverage (recon-coverage.md, neat#1983): the share of production's live
// OBSERVED behaviour a Recon run exercised. Shown only, never read by a verdict's
// `passed`. Counts, ids and reasons only: it is posted on public pull requests, so it
// never carries span attributes, bodies, concrete paths or session ids (section 7).

import { z } from 'zod'

/** Why coverage could not be measured (section 5). A measured 0 is not one of these. */
export const RunCoverageUnknownReasonSchema = z.enum(['no-production-evidence', 'no-run-spans', 'run-incomplete', 'sink-truncated'])
export type RunCoverageUnknownReason = z.infer<typeof RunCoverageUnknownReasonSchema>

/** Why a production edge was not covered (section 2). */
export const UncoveredReasonSchema = z.enum(['not-exercised', 'stubbed'])
export type UncoveredReason = z.infer<typeof UncoveredReasonSchema>

export const UncoveredEdgeSchema = z.object({
  // The production edge's id, as observed-edge findings already post it.
  id: z.string().min(1),
  type: z.string().min(1),
  callCount: z.number().int().nonnegative(),
  reason: UncoveredReasonSchema,
})
export type UncoveredEdge = z.infer<typeof UncoveredEdgeSchema>

/** The most uncovered edges a result lists; `uncoveredCount` always gives the full count. */
export const UNCOVERED_LIST_CAP = 50

export const RunCoverageSchema = z
  .object({
    // `pr` is the change's blast-radius slice, `full` the whole production environment.
    scope: z.enum(['pr', 'full']),
    // The production environment measured against; absent for `unknown` (unlabelled).
    env: z.string().min(1).optional(),
    // Whole percent of `covered` over `total`; null when unknown.
    value: z.number().int().min(0).max(100).nullable(),
    covered: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    uncovered: z.array(UncoveredEdgeSchema).max(UNCOVERED_LIST_CAP),
    uncoveredCount: z.number().int().nonnegative(),
    unknownBecause: RunCoverageUnknownReasonSchema.optional(),
  })
  .refine((c) => c.covered <= c.total, { message: 'covered cannot exceed total', path: ['covered'] })
  .refine((c) => (c.value === null) === (c.unknownBecause !== undefined), {
    message: 'value is null exactly when unknownBecause is set',
    path: ['value'],
  })
export type RunCoverage = z.infer<typeof RunCoverageSchema>
