import { z } from 'zod'

// The evidence line (evidence-line.md, neat-infra#529). The counts behind a
// project, branch, environment or PR view, computed once in core and printed by
// the dashboard and the PR comment without recounting. Counts and the
// environment's name only: never an edge, a node id, a path or a value.

export const EvidenceBuildingSchema = z.object({
  extractionErrors: z.number().int().nonnegative(),
  skippedFiles: z.number().int().nonnegative(),
})
export type EvidenceBuilding = z.infer<typeof EvidenceBuildingSchema>

export const EvidenceLineSchema = z.object({
  // The environment counted. Absent for `unknown`, as every answer's `env` is (env-dimension.md §7).
  env: z.string().optional(),
  // True when `env` is the project's production environment (its `productionEnv`, else
  // `production`). Only then are the counted edges production evidence, and only then may a
  // PR comment be green (action-hosted-seam.md, neat-infra#527). Optional so a line from a host
  // before this field still parses; a reader treats it absent as not production.
  production: z.boolean().optional(),
  // Production edges in scope: live OBSERVED behaviour edges of `env` (evidence-line.md §2).
  productionEdges: z.number().int().nonnegative(),
  // Runtime edges of other environments in scope that the count left out (env-dimension.md §7).
  otherEnvEdges: z.number().int().nonnegative(),
  // Runtime edges the ref view left out; 0 off a view (ref-views.md §5).
  hiddenRuntimeEdges: z.number().int().nonnegative(),
  // The view's static layer was incomplete (ref-views.md §4), else null.
  building: EvidenceBuildingSchema.nullable(),
  // True when productionEdges is 0: nothing in scope was checked against production traffic.
  staticOnly: z.boolean(),
}).refine((l) => l.staticOnly === (l.productionEdges === 0), {
  message: 'staticOnly is true exactly when productionEdges is 0',
  path: ['staticOnly'],
})
export type EvidenceLine = z.infer<typeof EvidenceLineSchema>

// Why a gate verdict has no `evidence` (evidence-line.md §4). Its absence is never
// "no production traffic" and never static-only.
export const EvidenceAbsentSchema = z.enum(['no-live-graph', 'environment-required'])
export type EvidenceAbsent = z.infer<typeof EvidenceAbsentSchema>

// What an answer narrowed to one environment carries beside its body (env-dimension.md §7).
export const EnvFieldsSchema = {
  env: z.string().optional(),
  otherEnvEdges: z.number().int().nonnegative().optional(),
}
