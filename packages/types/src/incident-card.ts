import { z } from 'zod'
import { ProvenanceSchema, StagedItemSchema } from './edges.js'
import { DeployContextSchema } from './nodes.js'
import { ChangesSinceHealthySchema } from './results.js'
import { RefBlockSchema } from './ref-view.js'
import { EnvFieldsSchema } from './evidence-line.js'
import { IncidentScreenSchema, type ErrorEvent } from './events.js'

// The incident card (ADR-221) — one self-sufficient work order composed on every
// incident, so an agent reads its context instead of grepping for it. Every field
// is composed from queries that already ship (root cause, blast radius, applicable
// policies, node divergence) fused with the incident record; nothing here is
// newly computed. The card is zero-fabrication with calibrated provenance: a
// missing locus is null, a missing cause is null, and each chain hop carries its
// own provenance rather than a single flattened confidence. See
// docs/contracts/incident-card.md.

// The kind of failure that recorded the incident. Mirrors the ErrorEvent
// producers in ingest.ts: an exception (OTel status-error or an exception-only
// worker span), a 5xx response, a coalesced 4xx burst, an attribute-carried
// gRPC/HTTP status error (issue #1065), or a connector poll failure (ADR-185).
export const IncidentKindSchema = z.enum([
  'exception',
  '5xx',
  '4xx-burst',
  'status-error',
  'connector',
])
export type IncidentKind = z.infer<typeof IncidentKindSchema>

// One hop on the incident's causal chain — the node plus the annotations that
// say how much to trust the link into it (the same per-hop grain/provenance/
// signal RelatePath carries, ADR-189), so an agent reads not just the path but
// which links are OBSERVED fact and which are INFERRED stitch.
export const IncidentChainHopSchema = z.object({
  node: z.string(),
  // 'service' | 'file' | 'symbol' | 'table' | 'column' | … — the node's own grain.
  grain: z.string(),
  // The edge INTO this hop from the previous one, when cheaply known.
  edgeType: z.string().optional(),
  provenance: ProvenanceSchema,
  carriesSignal: z.boolean().optional(),
})
export type IncidentChainHop = z.infer<typeof IncidentChainHopSchema>

// The declaring code location the fix edits, recovered from the incident's
// code.filepath/code.lineno (ADR-215/216). Null on the card — never fabricated —
// when the span carried no code locus and no stacktrace frame resolved to a
// FileNode; the card then lands at the coarsest grain it can stand behind.
export const IncidentLocusSchema = z.object({
  file: z.string(),
  lineStart: z.number().int().optional(),
  lineEnd: z.number().int().optional(),
  symbol: z.string().optional(),
  service: z.string().optional(),
  provenance: ProvenanceSchema,
})
export type IncidentLocus = z.infer<typeof IncidentLocusSchema>

// The root-cause reading folded into the card: the ranked cause, its chain, and
// the honest classification (a saturated downstream victim is 'symptom-only',
// not dressed as a cause — ADR-189). Null when no cause could be reached (e.g. a
// STALE-only upstream); the incident still ships, the diagnosis is absent, not
// invented.
export const IncidentRootCauseSchema = z.object({
  node: z.string(),
  classification: z.string().optional(),
  reason: z.string(),
  confidence: z.number().min(0).max(1),
  fix: z.string().nullable().optional(),
  chain: z.array(IncidentChainHopSchema),
})
export type IncidentRootCause = z.infer<typeof IncidentRootCauseSchema>

// A failing-path candidate the card offers the model to select from (ADR-268): the
// node, how it reads, its onset, and the MECHANISM evidence that makes it a candidate
// — never a bare name (`evidence` is non-empty, so a candidate with no mechanism is
// dropped). Card-level, distinct from the root cause's own navigation candidates
// (ADR-189): the latter is the verdict's reading, this is the card's offer.
export const IncidentRankedCandidateSchema = z.object({
  node: z.string(),
  classification: z.string().optional(),
  onset: z.string().optional(),
  confidence: z.number().min(0).max(1).optional(),
  evidence: z.array(z.string()).nonempty(),
})
export type IncidentRankedCandidate = z.infer<typeof IncidentRankedCandidateSchema>

// A trimmed blast-radius reading: the total plus the nearest affected nodes, so
// an agent sees what a fix at the locus would reach before it edits.
const IncidentReachNodeSchema = z.object({
  node: z.string(),
  distance: z.number().int().nonnegative(),
  provenance: ProvenanceSchema,
})
export const IncidentBlastRadiusSchema = z.object({
  totalAffected: z.number().int().nonnegative(),
  nearest: z.array(IncidentReachNodeSchema),
  // What the screen a mobile error happened on calls (neat#2337). Outbound, so it
  // is kept apart from the dependents above and not counted in totalAffected.
  backendCalls: z
    .object({ total: z.number().int().positive(), nearest: z.array(IncidentReachNodeSchema) })
    .optional(),
})
export type IncidentBlastRadius = z.infer<typeof IncidentBlastRadiusSchema>

// A governing policy the agent should honor at this node (the soft guardrail,
// ADR-108) and any code↔runtime divergence already standing here.
export const IncidentPolicySchema = z.object({
  policyName: z.string(),
  severity: z.string(),
  message: z.string().optional(),
  // What the policy does when violated, as the policy overlay already resolves it
  // (explicit onViolation, else the severity default, ADR-044). The grade's
  // policy gate reads it.
  onViolation: z.enum(['log', 'alert', 'block']).optional(),
})
export type IncidentPolicy = z.infer<typeof IncidentPolicySchema>

export const IncidentDivergenceSchema = z.object({
  type: z.string(),
  summary: z.string(),
})
export type IncidentDivergence = z.infer<typeof IncidentDivergenceSchema>

// The incident grade (ADR-238): G = Γ·C, computed by the daemon from the card's
// own fields so a reader can audit the number. Γ is the product of the hard gates
// the card can show; C is the weighted mean of the factors the card supports. A
// factor the card can't support is null with a reason and drops out of the mean,
// never guessed. The weights are priors (priorsVersion), not calibrated findings.
const GradeEvidenceSchema = z.array(z.string())
export const IncidentGradeGateSchema = z.object({
  passed: z.boolean(),
  evidence: GradeEvidenceSchema,
})
export const IncidentGradeFactorSchema = z.object({
  value: z.number().min(0).max(1).nullable(),
  weight: z.number().positive(),
  // The card fields the value was computed from.
  evidence: GradeEvidenceSchema,
  // Why the value is null, or what it rests on when that isn't obvious.
  reason: z.string().optional(),
})
export const IncidentGradeBandSchema = z.enum(['full', 'diagnose-only', 'out'])
export const IncidentGradeSchema = z.object({
  G: z.number().min(0).max(1),
  gamma: z.union([z.literal(0), z.literal(1)]),
  gates: z.object({
    policyNotBlock: IncidentGradeGateSchema,
    notSymptomOnly: IncidentGradeGateSchema,
    locusResolves: IncidentGradeGateSchema,
  }),
  C: z.number().min(0).max(1),
  factors: z.object({
    evidence: IncidentGradeFactorSchema,
    locus: IncidentGradeFactorSchema,
    tests: IncidentGradeFactorSchema,
    reach: IncidentGradeFactorSchema,
    kind: IncidentGradeFactorSchema,
    chain: IncidentGradeFactorSchema,
    recur: IncidentGradeFactorSchema,
    div: IncidentGradeFactorSchema,
  }),
  band: IncidentGradeBandSchema,
  // Orders incidents within a band; never raises or lowers a grade.
  urgency: z.object({ value: z.number().min(0).max(1).nullable(), reason: z.string().optional() }),
  priorsVersion: z.string(),
})
export type IncidentGrade = z.infer<typeof IncidentGradeSchema>
export type IncidentGradeFactor = z.infer<typeof IncidentGradeFactorSchema>

// The OBSERVED deploy/process/config context for a workload that failed before it
// emitted a span (ADR-237 ingested it onto the incident; ADR-240 surfaces it here).
// A crash-on-boot, a wrong endpoint, an OOM: the "why" lives in the faulted pod's
// deploy state, its container env/args, and its last-terminated stdout — redacted
// and bounded at ingest (process-context.ts). Carrying it on the card means the
// agent reads the wrong host / bad flag / boot traceback instead of inferring it.
// The card's deploy context is the workload node's (ADR-243): one schema, defined
// with the node in nodes.ts. Same wire shape as before.
export const IncidentDeployContextSchema = DeployContextSchema
export type IncidentDeployContext = z.infer<typeof IncidentDeployContextSchema>

// A check a QA runner outside NEAT posted that is failing now (recon-external-runs.md
// section 5). It is that runner's claim: it carries the runner's name where a graph
// claim carries a provenance, and nothing else on the card is derived from it.
export const IncidentExternalCheckSchema = z.object({
  source: z.string(),
  runId: z.string(),
  check: z.string(),
  build: z.object({ id: z.string(), commit: z.string().optional(), app: z.string().optional(), platform: z.string().optional() }),
  ranAt: z.string(),
  node: z.string(),
  note: z.string().optional(),
  log: z.string().optional(),
  screenshot: z.string().optional(),
})
export type IncidentExternalCheck = z.infer<typeof IncidentExternalCheckSchema>

// The incident card — one self-sufficient work order (ADR-221). Additive schema
// growth (schema.md, ADR-031): a new exported schema, no shape change to any
// existing one.
//
// The same card answers a pull for a node with no recorded incident (ADR-244): it
// is composed from the graph alone, and the fields only an incident can supply
// (`id`, `at`, `incidentKind`, `message`) are null, with `noIncident.reason`
// saying why. `service` is null when the node has no owning service. A card
// built from an incident never carries `noIncident` and never has those nulls.
export const IncidentCardSchema = z.object({
  kind: z.literal('incident'),
  id: z.string().nullable(),
  // ISO8601 — the incident's own time.
  at: z.string().nullable(),
  incidentKind: IncidentKindSchema.nullable(),
  service: z.string().nullable(),
  affectedNode: z.string(),
  message: z.string().nullable(),
  // ErrorEvent.errorDetail: what the failing system itself said.
  detail: z.string().optional(),
  // Present only on a card composed for a node with no recorded incident.
  noIncident: z.object({ reason: z.string() }).optional(),
  // Sniper and Recon proposals staged as FRONTIER that touch this answer's nodes
  // (ADR-310), listed apart from it. Absent when nothing is staged.
  staged: z.array(StagedItemSchema).optional(),
  // Route nodes among the card's subject and root-cause chain whose service
  // CONTAINS edge is routeUnverified: their traffic was joined by the request path
  // because the span's route template could not produce it (#2286). Absent when none.
  unverifiedRoutes: z.array(z.string()).optional(),
  exceptionType: z.string().optional(),
  httpStatusCode: z.number().int().optional(),
  // Coalesced burst size (ErrorEvent.incidentCount).
  count: z.number().int().positive().optional(),
  window: z.object({ first: z.string(), last: z.string() }).optional(),
  traceId: z.string().optional(),
  spanId: z.string().optional(),
  locus: IncidentLocusSchema.nullable(),
  rootCause: IncidentRootCauseSchema.nullable(),
  rankedCandidates: z.array(IncidentRankedCandidateSchema).optional(),
  // Where a mobile error happened, or why that is unknown (neat#2337).
  screen: IncidentScreenSchema.optional(),
  blastRadius: IncidentBlastRadiusSchema.optional(),
  policies: z.array(IncidentPolicySchema).optional(),
  divergence: z.array(IncidentDivergenceSchema).optional(),
  // The OBSERVED deploy/process/config context for a pre-span failure (ADR-240),
  // present only when the incident carries it (a k8s deploy fault).
  deployContext: IncidentDeployContextSchema.optional(),
  // Failing checks from QA runs made outside NEAT, on the card's nodes (#2336). At
  // most five, newest first, with `more` for the rest. Absent when none is failing.
  externalChecks: z
    .object({ failing: z.array(IncidentExternalCheckSchema).min(1), more: z.number().int().positive().optional() })
    .optional(),
  // What changed since the system was last healthy (ADR-270), when a baseline
  // exists before the failure's onset. The card leads with it.
  changedSinceHealthy: ChangesSinceHealthySchema.optional(),
  // The rendered one-line sentence — a human/loose-LLM read over the structured
  // body, never the wire format.
  headline: z.string(),
  // Derived from the fields above (ADR-238). Optional so older cards still parse.
  grade: IncidentGradeSchema.optional(),
  // Present only on a card read from a ref view (ADR-278, ref-views.md §5.3).
  ref: RefBlockSchema.optional(),
  // The environment a narrowed answer is for, and the runtime edges of others it left out (env-dimension.md §7).
  ...EnvFieldsSchema,
})
export type IncidentCard = z.infer<typeof IncidentCardSchema>

// The lean SSE payload for the ninth event type (ADR-221): a trigger, not the
// context. The monitor reads GET /graph/incident-card/:affectedNode?errorId=<id>
// for the full card. Kept small on purpose — the bus carries the fact that an
// incident happened; the card is a REST read.
export const IncidentEventPayloadSchema = z.object({
  incidentId: z.string(),
  affectedNode: z.string(),
  service: z.string(),
  incidentKind: IncidentKindSchema,
  at: z.string(),
})
export type IncidentEventPayload = z.infer<typeof IncidentEventPayloadSchema>

// Classify a stored ErrorEvent into its IncidentKind. One place so the event
// producer (ingest.ts) and the card assembler (goodybag.ts) agree. Reads only
// the record's own fields — no graph, no I/O.
export function incidentKindOf(ev: ErrorEvent): IncidentKind {
  const et = ev.errorType
  if (et === 'grpc-failure') return 'status-error'
  if (et === 'http-failure') {
    return ev.incidentCount && ev.incidentCount > 1 ? '4xx-burst' : '5xx'
  }
  // A connector failure (ADR-185) carries a stable non-http/grpc classifier.
  if (et) return 'connector'
  // An exception is the more specific kind, even when the span also carried a
  // 5xx response.
  if (ev.exceptionType || ev.exceptionStacktrace) return 'exception'
  // A 5xx surfaced on an ERROR-status span with no errorType tag (#1118) — an
  // Envoy 504, an app 500 — is a 5xx, keyed off the structured status directly
  // rather than left to fall through to a generic exception.
  if (typeof ev.httpStatusCode === 'number' && ev.httpStatusCode >= 500) return '5xx'
  return 'exception'
}
