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

// Why a data store the code uses wasn't reached while the service itself was (#2645). A closed set, so a reader
// writes its own words: `client-not-covered` names a client package NEAT doesn't trace (`library`); `not-reached`
// means NEAT traces the client but none of the service's traffic reached the store (a bundled driver, a missing
// loader hook, a code path not run yet); `unknown` when neither is known.
export const DataStoreWhySchema = z.enum(['client-not-covered', 'not-reached', 'unknown'])
export type DataStoreWhy = z.infer<typeof DataStoreWhySchema>

export const DataStoreSchema = z.object({
  // A database or table node id, or `client:<package>` when only the client package names it.
  id: z.string(),
  name: z.string(),
  // postgresql, mysql, mongodb, redis... when known.
  engine: z.string().optional(),
  // The client package, when the store is known through it.
  via: z.string().optional(),
  // Places in the code that use it, and one example file (repo-relative), when extraction recorded them.
  usedIn: z.object({ count: z.number().int().nonnegative(), example: z.string().optional() }).optional(),
  // Set only on a store the service's traffic didn't reach while the service was observed.
  why: DataStoreWhySchema.optional(),
  library: z.string().optional(),
  // NEAT can't tell from the traffic whether this store was used: it is reached over HTTP with no host of its own on
  // record, and no call identified it. No claim either way, so no why, and it counts in no state (#2645).
  cannotTell: z.literal(true).optional(),
})
export type DataStore = z.infer<typeof DataStoreSchema>

export const ServiceDataCoverageSchema = z.object({
  declared: z.array(DataStoreSchema),
  // Ids of the declared stores production traffic reached.
  observed: z.array(z.string()),
  // Over the stores NEAT can tell about; `cannot-tell` when it can tell about none of them.
  state: z.enum(['seen', 'partly-seen', 'unseen', 'none-declared', 'cannot-tell']),
})
export type ServiceDataCoverage = z.infer<typeof ServiceDataCoverageSchema>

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
    // The earliest firstObserved across them: how long NEAT has watched the service. Absent when dark, or when
    // every crediting edge predates the field.
    firstObserved: z.string().optional(),
    // The data stores the code says the service uses, and which production traffic reached (#2645).
    data: ServiceDataCoverageSchema.optional(),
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
