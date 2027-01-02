// Divergence — the thesis surface (ADR-060). A typed result describing
// places where what the code declares (EXTRACTED) doesn't match what
// production observed (OBSERVED). Five locked variants discriminated by
// `type`; new shapes require a successor ADR.
//
// The schema lives here because consumers across the stack (REST, MCP,
// CLI, future frontend) need to validate the wire shape against the same
// definition. Computation lives in packages/core/src/divergences.ts —
// pure functions over a NeatGraph; no I/O, no mutation.

import { z } from 'zod'
import { RefBlockSchema } from './ref-view.js'
import { StagedItemSchema } from './edges.js'
import { EnvFieldsSchema } from './evidence-line.js'
import { Provenance } from './constants.js'
import {
  EdgeErrorExemplarSchema,
  EdgeTypeSchema,
  GraphEdgeSchema,
  ProvenanceSchema,
} from './edges.js'

const commonFields = {
  source: z.string(),
  target: z.string(),
  confidence: z.number().min(0).max(1),
  reason: z.string(),
  recommendation: z.string(),
}

// `missing-observed` / `missing-extracted` each carry one of two loci (ADR-157
// §4). The original edge locus: a declared edge with no observed twin (`edgeType`
// + `extracted`), or an observed edge with no declared twin (`edgeType` +
// `observed`). The column locus, added at column grain: a `sql-table` node
// declares a column production never touched (`missing-observed`), or production
// touched a column the schema never declared (`missing-extracted`), carried as
// `table` + `column`. The taxonomy does not grow a new variant — the same two
// reasons gain a column-grained locus (§4: "the same semantics … computed over
// column sets on one node") — so the edge fields and the column fields are each
// optional and mutually exclusive: consumers branch on which is present
// (`'column' in d`). `source`/`target` are the table node id on the column locus.
export const MissingObservedDivergenceSchema = z.object({
  type: z.literal('missing-observed'),
  ...commonFields,
  edgeType: EdgeTypeSchema.optional(),
  extracted: GraphEdgeSchema.optional(),
  // STALE-at-onset locus (ADR-271): a declared edge whose observed twin was once
  // live and has since gone quiet (its twin is STALE, not absent). When present,
  // `stale` is that transitioned twin — it still carries the `lastObserved` time
  // the edge last served, so a reader can tell "went quiet" from "never ran" (the
  // latter has `extracted` but no `stale`). The edge locus still rides `edgeType`
  // + `extracted`; `stale` is additive beside them.
  stale: GraphEdgeSchema.optional(),
  // Column locus (ADR-157 §4): the `sql-table` node id and the declared-only column.
  table: z.string().optional(),
  column: z.string().optional(),
})
export type MissingObservedDivergence = z.infer<typeof MissingObservedDivergenceSchema>

export const MissingExtractedDivergenceSchema = z.object({
  type: z.literal('missing-extracted'),
  ...commonFields,
  edgeType: EdgeTypeSchema.optional(),
  observed: GraphEdgeSchema.optional(),
  // Production reached more than one of something the code uses without saying where it
  // is, so NEAT can't tell which one the code means (divergence-query.md §5d-1). A reader
  // never words such a finding as missing from the code.
  cannotTell: z.literal(true).optional(),
  // Column locus (ADR-157 §4): the `sql-table` node id and the observed-only column.
  table: z.string().optional(),
  column: z.string().optional(),
})
export type MissingExtractedDivergence = z.infer<typeof MissingExtractedDivergenceSchema>

// 'incompatible' = compat.json rule fires definitively.
// 'deprecated'   = compat.json deprecated-api rule fires.
// 'unknown'      = engine version present but no compat rule covers it.
export const CompatibilityVerdictSchema = z.enum(['incompatible', 'deprecated', 'unknown'])
export type CompatibilityVerdict = z.infer<typeof CompatibilityVerdictSchema>

export const VersionMismatchDivergenceSchema = z.object({
  type: z.literal('version-mismatch'),
  ...commonFields,
  extractedVersion: z.string(),
  observedVersion: z.string(),
  compatibility: CompatibilityVerdictSchema,
})
export type VersionMismatchDivergence = z.infer<typeof VersionMismatchDivergenceSchema>

export const HostMismatchDivergenceSchema = z.object({
  type: z.literal('host-mismatch'),
  ...commonFields,
  extractedHost: z.string(),
  observedHost: z.string(),
})
export type HostMismatchDivergence = z.infer<typeof HostMismatchDivergenceSchema>

// Free-shape reference to the compat.json rule that fired — kept as a plain
// record so the schema stays insulated from compat.ts's internal types. The
// `rule` field carries enough metadata to identify which rule + why.
export const CompatRuleRefSchema = z.object({
  kind: z.string(),
  reason: z.string(),
  package: z.string().optional(),
  driver: z.string().optional(),
  engine: z.string().optional(),
})
export type CompatRuleRef = z.infer<typeof CompatRuleRefSchema>

export const CompatViolationDivergenceSchema = z.object({
  type: z.literal('compat-violation'),
  ...commonFields,
  rule: CompatRuleRefSchema,
  observed: GraphEdgeSchema,
})
export type CompatViolationDivergence = z.infer<typeof CompatViolationDivergenceSchema>

// Symbol/field-grain divergence (ADR-215). The edge-triple detectors above ask
// "does a declared edge have an observed twin?"; this one asks a question the
// edge sets can't answer — where the code *declares access to a member the
// runtime object does not have*. That mismatch never shows up as a missing edge
// (the call the member sits behind is made, and observed); it surfaces only as a
// runtime error localized to the declaring `code.filepath`/`code.lineno`. This
// variant fuses an OBSERVED incident whose error content indicates a
// field/attribute/method/column mismatch with the EXTRACTED code location that
// declares the access, so `get_divergences` answers "where does declared
// disagree with observed" at symbol grain, not only edge grain.
//
// `mismatchKind` is the generic error *semantic* that classified it — one of a
// fixed, language/provider-neutral set (`missing-attribute`, `missing-field`,
// `missing-property`, `missing-column`, `undefined-method`); never a language,
// framework, or provider name (ADR-158 §6). `symbol` is the accessed member the
// runtime lacked, when the message names it. `location` is the declaring
// `file:line`. `source`/`target` are both the code node the incident localized
// to (a symbol or file node, else the owning service) so node scoping resolves
// it, mirroring the column locus. `provenance` is the finding's own grade —
// INFERRED, the stitch between the OBSERVED error and the EXTRACTED location.
export const SymbolMismatchKindSchema = z.enum([
  'missing-attribute',
  'missing-field',
  'missing-property',
  'missing-column',
  'undefined-method',
])
export type SymbolMismatchKind = z.infer<typeof SymbolMismatchKindSchema>

export const ObservedSymbolMismatchDivergenceSchema = z.object({
  type: z.literal('observed-symbol-mismatch'),
  ...commonFields,
  mismatchKind: SymbolMismatchKindSchema,
  symbol: z.string().optional(),
  location: z.string().optional(),
  provenance: ProvenanceSchema,
  // The OBSERVED incident this fuses — its id and the raw error text — so a
  // consumer can trace the finding back to the recorded failure.
  incidentId: z.string().optional(),
  errorMessage: z.string(),
  // How many recorded incidents share this (node, member, mismatch) — the
  // failure has usually fired more than once.
  incidentCount: z.number().int().positive().optional(),
})
export type ObservedSymbolMismatchDivergence = z.infer<
  typeof ObservedSymbolMismatchDivergenceSchema
>

// Behavioral-failure divergence (ADR-220). The five edge-triple detectors and
// the symbol-grain detector all ask "does the declared thing have an observed
// twin, or does the runtime shape match the declared access?". A whole class of
// divergence never shows up as a missing edge or a member mismatch: a dependency
// the code declares AND production observes — but whose calls predominantly
// *fail*. The edge is present (so it is neither `missing-observed` nor
// `missing-extracted`), the access is fine (so it is not an
// `observed-symbol-mismatch`), yet the declared intent "this dependency works"
// diverges from the observed reality "it fails every call." This is the truest
// declared-intent-vs-observed-reality divergence, and it was falling straight
// through the surface.
//
// `failureKind` is the generic failure *semantic* that classified it — one of a
// fixed, language/provider/host-neutral set: `error-rate` (the edge locus: an
// observed dependency edge whose error rate is over the threshold), plus the
// incident-locus transport/5xx families `connection-refused`,
// `deadline-exceeded`, `timeout`, `unavailable`, `server-error`. It is never a
// provider, framework, host, or language name (ADR-158 §6).
//
// Two loci, mirroring the missing-* variants' edge-vs-column split:
//   - Edge locus: a declared+observed dependency edge whose observed calls
//     predominantly fail. `source`/`target` are the edge endpoints; it carries
//     `edgeType`, the `observed` edge, the `spanCount`/`errorCount`/`errorRate`
//     evidence, and — when the edge recorded one — a bounded `lastError`
//     exemplar naming WHAT failed (ADR-236).
//   - Incident locus: a declared external call whose recorded incident indicates
//     a transport/5xx failure (`DEADLINE_EXCEEDED`, `ECONNREFUSED`, a timeout, a
//     5xx), fused to the declaring `code.filepath`/`code.lineno`. `source`/
//     `target` are both the code node (mirroring the symbol locus); it carries
//     `location` (`file:line`), the fused `incidentId` + `errorMessage`, an
//     `incidentCount`, and the `httpStatusCode` when the failure is an HTTP one.
// Consumers branch on which locus is present (`'observed' in d` for the edge
// locus, else the incident locus). `provenance` is INFERRED — the cross-layer
// stitch between the declared call and the observed failure, the ADR-215 grade.
export const ObservedFailureKindSchema = z.enum([
  'error-rate',
  'connection-refused',
  'deadline-exceeded',
  'timeout',
  'unavailable',
  'server-error',
])
export type ObservedFailureKind = z.infer<typeof ObservedFailureKindSchema>

export const ObservedFailingDivergenceSchema = z.object({
  type: z.literal('observed-failing'),
  ...commonFields,
  failureKind: ObservedFailureKindSchema,
  provenance: ProvenanceSchema,
  // Edge locus (the observed dependency edge whose calls predominantly fail).
  edgeType: EdgeTypeSchema.optional(),
  observed: GraphEdgeSchema.optional(),
  spanCount: z.number().int().nonnegative().optional(),
  errorCount: z.number().int().nonnegative().optional(),
  errorRate: z.number().min(0).max(1).optional(),
  // The failing edge's bounded last-error exemplar (ADR-236) — WHAT failed,
  // alongside the error-rate evidence. Edge locus only; absent when the edge
  // carried no exception/status detail.
  lastError: EdgeErrorExemplarSchema.optional(),
  // Incident locus (the declared external call whose incident shows a failure).
  location: z.string().optional(),
  incidentId: z.string().optional(),
  errorMessage: z.string().optional(),
  incidentCount: z.number().int().positive().optional(),
  httpStatusCode: z.number().int().optional(),
})
export type ObservedFailingDivergence = z.infer<typeof ObservedFailingDivergenceSchema>

// Deploy-mismatch divergence (ADR-225) — the k8s deployment substrate's payoff.
// The declared side (a workload manifest, `extract/infra/k8s.ts`) and the
// observed side (live cluster state, the k8s observed reader) both land on one
// `service:<name>` node: `declaredImage`/`declaredReplicas` vs
// `observedImage`/`observedReadyReplicas`. This detector compares them. Its
// headline case is the *stuck rollout*: the manifest declares a new image but
// the old ReplicaSet still serves the old one — the service is up, so no incident
// fires, yet declared ≠ running. An outage-only reader by construction can't see
// it; a vendor connector can't either (it has no declared twin). `kind`
// distinguishes an image mismatch (bad/stuck deploy) from a replica mismatch
// (declared count ≠ ready count — under-provisioned or scaling lag). `source` and
// `target` are both the `service:<name>` node (the compare is node-local), so
// node scoping resolves it, mirroring the column locus.
export const DeployMismatchKindSchema = z.enum(['image', 'replicas'])
export type DeployMismatchKind = z.infer<typeof DeployMismatchKindSchema>

export const DeployMismatchDivergenceSchema = z.object({
  type: z.literal('deploy-mismatch'),
  ...commonFields,
  kind: DeployMismatchKindSchema,
  declaredImage: z.string().optional(),
  observedImage: z.string().optional(),
  declaredReplicas: z.number().optional(),
  observedReplicas: z.number().optional(),
})
export type DeployMismatchDivergence = z.infer<typeof DeployMismatchDivergenceSchema>

// Flag-grain divergence (ADR-242). A feature-flag store (a `flag-store`
// InfraNode) carries each flag's committed definition (EXTRACTED, from the flag
// file) and the definition it is serving (OBSERVED, from its sync reader). When
// the two disagree, the code is running under a flag state nobody committed: the
// fault an outage reader sees only as its symptom. It lands on each service whose
// code reads the key (`source` = that service, `target` = the store), so the
// service's incident card names the flag. `changed` lists the top-level fields
// that differ (`defaultVariant`, `variants`, `targeting`, `state`); the variant
// fields carry the headline compare.
export const FlagMismatchDivergenceSchema = z.object({
  type: z.literal('flag-mismatch'),
  ...commonFields,
  flagKey: z.string(),
  changed: z.array(z.string()),
  declaredVariant: z.string().nullable().optional(),
  observedVariant: z.string().nullable().optional(),
  // The code locations that read the key in the source service (`file:line`).
  readers: z.array(z.string()).optional(),
})
export type FlagMismatchDivergence = z.infer<typeof FlagMismatchDivergenceSchema>

// Config-mismatch divergence (ADR-265). Two configuration values that have to
// agree and don't: a Service selector that matches more than one workload (or
// none while workloads run), a caller's address config naming a port its callee
// does not expose, a Service targetPort no selected container declares. Unlike
// the other types it carries no verdict. A mismatch alone does not say which side
// is wrong (the code can be wrong and correctly overridden at deploy time, the
// live object can be the stale one), so the finding lists every side as
// `evidence`, each with where it was read and its provenance, and leaves the call
// to the reader. `field` names the configuration field in question; `kind` is the
// closed set of comparisons NEAT runs. Values come from extraction and the
// connectors, never from a hand-written per-service rule.
export const ConfigMismatchKindSchema = z.enum([
  'selector-overlap',
  'selector-empty',
  'address-port',
  'target-port',
])
export type ConfigMismatchKind = z.infer<typeof ConfigMismatchKindSchema>

export const ConfigEvidenceSchema = z.object({
  // What this side is, in plain words: `caller address`, `service port`,
  // `container port`, `service selector`, `selected workload`.
  role: z.string(),
  value: z.string(),
  // Where the value was read: `file:line` for a declared value, `<Kind> <name>
  // <field path>` for a live object.
  location: z.string(),
  provenance: ProvenanceSchema,
})
export type ConfigEvidence = z.infer<typeof ConfigEvidenceSchema>

export const ConfigMismatchDivergenceSchema = z.object({
  type: z.literal('config-mismatch'),
  ...commonFields,
  kind: ConfigMismatchKindSchema,
  field: z.string(),
  evidence: z.array(ConfigEvidenceSchema).min(2),
})
export type ConfigMismatchDivergence = z.infer<typeof ConfigMismatchDivergenceSchema>

// OpenAPI divergence (ADR-297, divergence-query.md §5k). A spec an `openapi`
// policy rule names is checked against the service's RouteNodes: an operation no
// route implements (`spec-unimplemented`), a route no operation declares
// (`spec-undeclared`), and a status code below 500 observed on a route that its
// operation doesn't declare (`spec-violated`). The spec is a policy source, not a
// node, so each finding carries the operation and where the spec declares it.
// `operation` is `{ method, template, operationId? }`; on `spec-undeclared`,
// which has no operation, it is the route's method and template and
// `specFile`/`specLine` name the covering spec's `paths` key. Each side has its
// own provenance: the spec side is `declared`, the route side EXTRACTED or
// OBSERVED (absent on `spec-unimplemented`, which has no route).
export const SpecOperationSchema = z.object({
  method: z.string(),
  template: z.string(),
  operationId: z.string().optional(),
})
export type SpecOperation = z.infer<typeof SpecOperationSchema>

export const SpecRouteProvenanceSchema = ProvenanceSchema.extract([Provenance.EXTRACTED, Provenance.OBSERVED])

const specFields = {
  operation: SpecOperationSchema,
  specFile: z.string(),
  specLine: z.number().int().positive(),
  specProvenance: z.literal('declared'),
}

export const SpecUnimplementedDivergenceSchema = z.object({
  type: z.literal('spec-unimplemented'),
  ...commonFields,
  ...specFields,
})
export type SpecUnimplementedDivergence = z.infer<typeof SpecUnimplementedDivergenceSchema>

export const SpecUndeclaredDivergenceSchema = z.object({
  type: z.literal('spec-undeclared'),
  ...commonFields,
  ...specFields,
  routeProvenance: SpecRouteProvenanceSchema,
})
export type SpecUndeclaredDivergence = z.infer<typeof SpecUndeclaredDivergenceSchema>

export const SpecViolatedDivergenceSchema = z.object({
  type: z.literal('spec-violated'),
  ...commonFields,
  ...specFields,
  routeProvenance: SpecRouteProvenanceSchema,
  // The observed response status code the operation doesn't declare, and how
  // many serving spans answered with it.
  statusCode: z.number().int(),
  count: z.number().int().positive(),
})
export type SpecViolatedDivergence = z.infer<typeof SpecViolatedDivergenceSchema>

export const DivergenceSchema = z.discriminatedUnion('type', [
  MissingObservedDivergenceSchema,
  MissingExtractedDivergenceSchema,
  VersionMismatchDivergenceSchema,
  HostMismatchDivergenceSchema,
  CompatViolationDivergenceSchema,
  ObservedSymbolMismatchDivergenceSchema,
  ObservedFailingDivergenceSchema,
  DeployMismatchDivergenceSchema,
  FlagMismatchDivergenceSchema,
  ConfigMismatchDivergenceSchema,
  SpecUnimplementedDivergenceSchema,
  SpecUndeclaredDivergenceSchema,
  SpecViolatedDivergenceSchema,
])
export type Divergence = z.infer<typeof DivergenceSchema>

export const DivergenceResultSchema = z.object({
  divergences: z.array(DivergenceSchema),
  totalAffected: z.number().int().nonnegative(),
  // ISO8601 timestamp the result was computed at. Each call re-derives from
  // the live graph — there is no persisted divergence history.
  computedAt: z.string().datetime(),
  // How many OBSERVED edges the graph held when this was computed (#1528). With
  // none, NEAT has received no runtime telemetry for the project: a
  // missing-observed then means "not seen yet", never "production never ran it",
  // and the result is EXTRACTED-only evidence. Absent from an older daemon.
  observedEdges: z.number().int().nonnegative().optional(),
  // Sniper and Recon proposals staged as FRONTIER that touch this answer's nodes
  // (ADR-310), listed apart from it. Absent when nothing is staged.
  staged: z.array(StagedItemSchema).optional(),
  // Present only on an answer read from a ref view (ADR-278, ref-views.md §5.3).
  ref: RefBlockSchema.optional(),
  // The environment a narrowed answer is for, and the runtime edges of others it left out (env-dimension.md §7).
  ...EnvFieldsSchema,
})
export type DivergenceResult = z.infer<typeof DivergenceResultSchema>

// Locked set of divergence types. Consumers (REST query parser, CLI flag
// parser) validate the user-supplied filter against this enum.
export const DivergenceTypeSchema = z.enum([
  'missing-observed',
  'missing-extracted',
  'version-mismatch',
  'host-mismatch',
  'compat-violation',
  'observed-symbol-mismatch',
  'observed-failing',
  'deploy-mismatch',
  'flag-mismatch',
  'config-mismatch',
  'spec-unimplemented',
  'spec-undeclared',
  'spec-violated',
])
export type DivergenceType = z.infer<typeof DivergenceTypeSchema>
