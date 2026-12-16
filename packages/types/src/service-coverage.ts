import { z } from 'zod'

// Per-service coverage (service-coverage.md, neat#2085): the facts behind the
// hosted omniscience score, worked out in core where the graph lives. The score's
// formula is the control plane's; this carries counts, flags and times only.

export const StaticCoverageSchema = z.object({
  // FileNodes static extraction minted (discoveredVia static or merged, or none).
  filesRead: z.number().int().nonnegative(),
  // The latest pass's skippedFiles from the extraction-health record (#883).
  filesSkipped: z.number().int().nonnegative(),
  // When that pass recorded it.
  extractedAt: z.string().optional(),
})
export type StaticCoverage = z.infer<typeof StaticCoverageSchema>

export const ServiceCoverageEntrySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    language: z.string().optional(),
    // The hosting platform a static extractor recognized (`ServiceNode.platform`), when it did.
    platform: z.string().optional(),
    // A production edge in the answered environment touches the service or a node it owns.
    observed: z.boolean(),
    // Observed, and every crediting edge ends at it: something called it, nothing it did was seen.
    callerSideOnly: z.boolean(),
    // The latest lastObserved across the crediting edges, raw ISO 8601. Absent when dark.
    lastObserved: z.string().optional(),
  })
  .refine((s) => s.observed || (!s.callerSideOnly && s.lastObserved === undefined), {
    message: 'a dark service is never caller-side and has no lastObserved',
    path: ['observed'],
  })
export type ServiceCoverageEntry = z.infer<typeof ServiceCoverageEntrySchema>

export const ServiceCoverageResultSchema = z.object({
  // Null when no extraction pass has recorded its coverage: unknown, never a clean pass.
  static: StaticCoverageSchema.nullable(),
  count: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  services: z.array(ServiceCoverageEntrySchema),
  // The environment answered for, absent for `unknown` (env-dimension.md §7).
  env: z.string().optional(),
  // Runtime edges of other environments the answer left out.
  otherEnvEdges: z.number().int().nonnegative(),
})
export type ServiceCoverageResult = z.infer<typeof ServiceCoverageResultSchema>
