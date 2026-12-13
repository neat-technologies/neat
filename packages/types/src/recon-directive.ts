// Recon D9's directive (incident-card.md section 7, ADR-312): what a run hands the user to fix
// on the repo's side. Its own file so gate.ts (a stored run's `directives`) and recon.ts can
// both import it without a cycle.

import { z } from 'zod'
import { IncidentLocusSchema } from './incident-card.js'

/**
 * What a directive asks the user to look at. A closed set: each code fires only on a signal
 * the graph already holds, and joins the set with its signal, never before it. The control
 * plane renders a fixed template per code, so a directive carries no prose of its own.
 */
export const ReconDirectiveCodeSchema = z.enum([
  'deploy-fault',
  'connector-failing',
  'dns',
  'auth',
  'billing',
  'config-mismatch',
  'dependency-unreachable',
  'no-locus',
])
export type ReconDirectiveCode = z.infer<typeof ReconDirectiveCodeSchema>

/** `{ code, graph ids, locus }`, the shape neat-infra recon-runs.md rule 11 stores. */
export const ReconDirectiveSchema = z
  .object({
    code: ReconDirectiveCodeSchema,
    nodes: z.array(z.string().min(1)).min(1),
    locus: IncidentLocusSchema.nullable(),
  })
  .strict()
export type ReconDirective = z.infer<typeof ReconDirectiveSchema>
