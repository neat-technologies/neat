import { z } from 'zod'
import { ProvenanceSchema, EdgeTypeSchema, GraphEdgeSchema, StagedItemSchema } from './edges.js'
import { RefBlockSchema } from './ref-view.js'
import { EnvFieldsSchema } from './evidence-line.js'

// Per-node classification inputs, kept separate so a caller can classify a node
// without re-deriving anything (ADR-189). Every field reads real edge / incident
// signal — never synthesized (file-awareness.md §6).
export const NodeContextSchema = z.object({
  // Errors originating at this node: incidents localized here plus its own
  // outbound CALLS that fail. A node that emits errors is a candidate cause.
  errorsEmittedHere: z.number().int().nonnegative(),
  // Errors arriving from callers: the inbound edges' errorCount. Errors arriving
  // with none emitted here is the victim signature.
  errorsFromCallers: z.number().int().nonnegative(),
  // Inbound call volume through the node — how hard production hits it.
  callCount: z.number().int().nonnegative(),
  // Outbound call volume — how hard this node drives its own dependencies. A
  // pure driver of load (high out, no in) is where an overload originates.
  outboundVolume: z.number().int().nonnegative(),
  // Staleness: ms since the node was last observed. A stale node under inbound
  // load is a starved victim, not a cause.
  lastObservedAgeMs: z.number().nonnegative().optional(),
  // Saturation: the worst inbound p95 latency (ms), from ADR-190. High absolute
  // latency with low error emission reads as saturated.
  latencyP95Ms: z.number().nonnegative().optional(),
  // The worst p95 (ms) of what the node itself served: its OBSERVED CONTAINS
  // edges to the methods and routes it serves, read off its own server spans
  // (ADR-264). Callers' timeouts land in `latencyP95Ms`; this is the node's own
  // view. Absent when it serves no observed interface.
  servedLatencyP95Ms: z.number().nonnegative().optional(),
  // Is the node fed by STALE edges — did it stop responding?
  stale: z.boolean(),
  // #1114 — the node's own error is a gateway/timeout-class failure (a 504 /
  // DEADLINE_EXCEEDED / timeout), the observable shadow of a downstream that hung
  // and exported nothing. Distinct from a fast-fail (UNAVAILABLE / ECONNREFUSED),
  // which exports an erroring edge NEAT can root-cause directly.
  boundaryTimeout: z.boolean().optional(),
  // Does any observed outbound dependency edge carry errors? A fast-fail exports
  // an erroring edge; a hang exports none. The signal that keeps the boundary-
  // timeout reclassification off the cases NEAT can already see and root-cause.
  observedErroringDownstream: z.boolean().optional(),
  // Does the node front any outbound dependency (declared or observed)? A leaf
  // that times out on its own logic has nothing downstream to blame.
  hasOutboundDeps: z.boolean().optional(),
  // The node is a kind NEAT never watches emit telemetry of its own (a database,
  // an infrastructure resource): its callers' spans are all there is, so its
  // silence is not evidence that it never served (ADR-306).
  unobservedKind: z.boolean().optional(),
})
export type NodeContext = z.infer<typeof NodeContextSchema>

// The classification a node earns from its separated context: the failure
// originates here (primary-failure), it is a downstream victim of a failure
// elsewhere (symptom-only), it received calls that all failed but produced no
// telemetry of its own — it never served, so it is unreachable and the cause is
// not in the trace (#1123) — or no failure signal touches it (unrelated). Realises
// PRAXIS's complete / discard alongside the Expand / Relate moves.
export const NodeClassificationSchema = z.enum([
  'primary-failure',
  'symptom-only',
  'unreachable',
  'unrelated',
])
export type NodeClassification = z.infer<typeof NodeClassificationSchema>

// One ranked candidate cause: the node, its classification, the human-readable
// evidence, the separated context that classification rests on, a per-node
// confidence, and the provenance of the edge that reached it.
export const RootCauseCandidateSchema = z.object({
  node: z.string(),
  classification: NodeClassificationSchema,
  reason: z.string(),
  context: NodeContextSchema,
  confidence: z.number().min(0).max(1),
  provenance: ProvenanceSchema.optional(),
})
export type RootCauseCandidate = z.infer<typeof RootCauseCandidateSchema>

export const RootCauseResultSchema = z.object({
  rootCauseNode: z.string(),
  rootCauseReason: z.string(),
  traversalPath: z.array(z.string()),
  edgeProvenances: z.array(ProvenanceSchema),
  confidence: z.number().min(0).max(1),
  fixRecommendation: z.string().optional(),
  // Agent-driven navigation (ADR-189): the ranked candidate set with per-node
  // classification + evidence. `candidates[0]` is the top-ranked cause and the
  // legacy `rootCauseNode` above tracks it. Optional growth (ADR-031); present
  // by default, the legacy verdict fields stay populated for one deprecation
  // cycle. A saturated downstream victim classifies `symptom-only` here and the
  // ranking walks up to the load origin instead of naming the victim.
  candidates: z.array(RootCauseCandidateSchema).optional(),
  // Present only on an answer read from a ref view (ADR-278, ref-views.md §5.3).
  ref: RefBlockSchema.optional(),
  // The environment a narrowed answer is for, and the runtime edges of others it left out (env-dimension.md §7).
  ...EnvFieldsSchema,
})
export type RootCauseResult = z.infer<typeof RootCauseResultSchema>

// One directed path Relate found between two nodes, annotated per hop so a
// caller sees not just that a path exists but whether it carries the failure.
export const RelatePathSchema = z.object({
  // origin → ... → target, the node ids along the path.
  nodes: z.array(z.string()).min(2),
  // The edge type of each hop (length = nodes.length - 1).
  edgeTypes: z.array(EdgeTypeSchema),
  // The provenance of each hop.
  provenance: z.array(ProvenanceSchema),
  // The grain of each node on the path ('service' | 'file' | 'symbol' | other
  // node type), so a cross-grain descent is legible.
  grain: z.array(z.string()),
  // Does the failure run end to end — errorCount / latency / anomalous on every
  // hop? A signal-carrying path turns reachability into cause-confirmation.
  carriesSignal: z.boolean(),
})
export type RelatePath = z.infer<typeof RelatePathSchema>

// Relate(a, b) — the pairwise link-confirmation move (ADR-189). Directed: it
// searches both ways but labels the direction it found. When no path exists
// within maxDepth it returns related: false with the honest "no path within N
// hops" note — a depth-bounded absence, not proven independence.
export const RelateResultSchema = z.object({
  a: z.string(),
  b: z.string(),
  related: z.boolean(),
  direction: z.enum(['a->b', 'b->a']).nullable(),
  paths: z.array(RelatePathSchema),
  // True when only a coarser-grain link is in evidence than a and b's own grain
  // — the fine link was never observed, so the coarser one is returned and the
  // gap flagged rather than a finer link synthesized (file-awareness.md §6).
  grainGap: z.boolean().optional(),
  // The terminal-honesty label when related is false.
  note: z.string().optional(),
})
export type RelateResult = z.infer<typeof RelateResultSchema>

// One neighbour returned by an Expand step.
export const ExpandNeighbourSchema = z.object({
  node: z.string(),
  edgeType: EdgeTypeSchema,
  provenance: ProvenanceSchema,
  classification: NodeClassificationSchema,
  context: NodeContextSchema,
  // The file the edge actually leaves (down) or lands on (up) when the stepped
  // node is a service reached through the files it owns (file-awareness §2): the
  // edge is reported at its own grain, never rolled up onto the service.
  via: z.string().optional(),
})
export type ExpandNeighbour = z.infer<typeof ExpandNeighbourSchema>

// Expand(node, up | down) — one bidirectional neighbourhood step (ADR-189).
// `up` walks inbound (toward callers/dependents), `down` walks outbound (toward
// callees/dependencies), both over the depth-bounded, PROV_RANK-best primitives
// traversal.md governs. Returns the stepped node's own classification + context
// and its immediate neighbours', so a caller navigates one legible hop at a time.
export const ExpandResultSchema = z.object({
  origin: z.string(),
  direction: z.enum(['up', 'down']),
  node: z.object({
    id: z.string(),
    classification: NodeClassificationSchema,
    context: NodeContextSchema,
  }),
  neighbours: z.array(ExpandNeighbourSchema),
})
export type ExpandResult = z.infer<typeof ExpandResultSchema>

export const BlastRadiusAffectedNodeSchema = z.object({
  nodeId: z.string(),
  // Distance from the origin in BFS hops. The origin itself is never in
  // affectedNodes, so distance 0 has no meaning — the BFS at traverse.ts
  // already skips frame 0. Tightening to positive() locks that invariant
  // mechanically (ADR-038, issue #138).
  distance: z.number().int().positive(),
  edgeProvenance: ProvenanceSchema,
  // path: origin → ... → nodeId. Length === distance + 1. Surfaced from the
  // BFS predecessor chain so consumers don't have to reconstruct it from
  // distance + the graph (ADR-038, issue #137).
  path: z.array(z.string()).min(2),
  // confidence: confidenceFromMix(...edgesAlongPath). Multiplicative cascade —
  // each hop is independent evidence and uncertainty compounds. ADR-036.
  confidence: z.number().min(0).max(1),
})
export type BlastRadiusAffectedNode = z.infer<typeof BlastRadiusAffectedNodeSchema>

export const BlastRadiusResultSchema = z.object({
  origin: z.string(),
  affectedNodes: z.array(BlastRadiusAffectedNodeSchema),
  totalAffected: z.number().int().nonnegative(),
  // Sniper and Recon proposals staged as FRONTIER that touch this answer's nodes
  // (ADR-310), listed apart from it. Absent when nothing is staged.
  staged: z.array(StagedItemSchema).optional(),
  // Present only on an answer read from a ref view (ADR-278, ref-views.md §5.3).
  ref: RefBlockSchema.optional(),
  // The environment a narrowed answer is for, and the runtime edges of others it left out (env-dimension.md §7).
  ...EnvFieldsSchema,
})
export type BlastRadiusResult = z.infer<typeof BlastRadiusResultSchema>

// Transitive get_dependencies (issue #144). Flat list with distance, edge
// type, and provenance per dependency. Sibling shape to BlastRadius but
// thinner — no path tracking, no confidence cascade. Use cases live in the
// MCP get_dependencies tool ("what does X depend on, transitively?").
export const TransitiveDependencySchema = z.object({
  nodeId: z.string(),
  // Distance from the origin in BFS hops. The origin itself is never in
  // dependencies, so distance is positive (>= 1).
  distance: z.number().int().positive(),
  // Type of the edge that brought traversal to this node (CALLS,
  // CONNECTS_TO, DEPENDS_ON, etc.).
  edgeType: EdgeTypeSchema,
  // Provenance of that edge.
  provenance: ProvenanceSchema,
})
export type TransitiveDependency = z.infer<typeof TransitiveDependencySchema>

export const TransitiveDependenciesResultSchema = z.object({
  origin: z.string(),
  depth: z.number().int().positive(),
  dependencies: z.array(TransitiveDependencySchema),
  total: z.number().int().nonnegative(),
  // Present only on an answer read from a ref view (ADR-278, ref-views.md §5.3).
  ref: RefBlockSchema.optional(),
  // The environment a narrowed answer is for, and the runtime edges of others it left out (env-dimension.md §7).
  ...EnvFieldsSchema,
})
export type TransitiveDependenciesResult = z.infer<typeof TransitiveDependenciesResultSchema>

// Observed-only dependencies (issue #578). "What does this node actually call
// at runtime?" — the OBSERVED outbound edges, file-grained. When the queried
// node is a ServiceNode the real runtime CALLS originate from the FileNodes it
// owns (the call-site processor lands OBSERVED edges on files, not the service
// root), so the query walks one hop through `service ──CONTAINS──▶ file` and
// surfaces those file→target edges. This is not a service rollup
// (file-awareness §3): the edges stay file-grained, with the owning file as the
// edge source — the service is just the grouping we entered through.
//
// `observed` / `inboundObservedCount` separate "no outbound deps" from "never
// observed": a pure receiver (hit at runtime but calls nothing downstream) has
// zero dependencies yet is very much seen by OTel, so the consumer must not say
// "is OTel running?" at it. `hasExtractedOutbound` gates that question to the
// genuine no-runtime-traffic case.
export const ObservedDependenciesResultSchema = z.object({
  origin: z.string(),
  // The environment this answer is for (ADR-280 decisions 3 and 4). Absent for
  // `unknown`, which is every project whose telemetry names no environment.
  env: z.string().optional(),
  // OBSERVED outbound edges (CALLS/CONNECTS_TO/etc.), file-grained. Structural
  // CONTAINS ownership is never listed here — it is not a runtime dependency.
  dependencies: z.array(GraphEdgeSchema),
  // Did OTel see this node (or a file it owns) at all — as caller or callee?
  // Distinguishes a pure receiver from a node runtime has never touched.
  observed: z.boolean(),
  // Count of OBSERVED inbound edges into the node (and its owned files). A
  // non-zero count with zero dependencies is the pure-receiver signal.
  inboundObservedCount: z.number().int().nonnegative(),
  // Are there EXTRACTED outbound edges but no OBSERVED ones? Only then is
  // "static deps exist but no runtime traffic — is OTel running?" the honest note.
  hasExtractedOutbound: z.boolean(),
  // Node-level *inbound* traffic block (ADR-190): how hard and how recently
  // production hits THIS node, sourced from its inbound OBSERVED edges — the
  // "served N× in {window}, last seen {age}" story the navigation reads and
  // neat-action renders. `inboundVolume` is the summed inbound-edge count
  // (distinct from `inboundObservedCount`, the number of inbound edges).
  // `window` labels the count ("7d" | "lifetime") so a consumer never renders a
  // window the data doesn't have; the cumulative signal is "lifetime" today.
  // `inboundLastObserved` is when production last called this node, raw ISO8601
  // and never pre-formatted — absent when there is no inbound observation.
  // All three are optional growth (ADR-031); the producer emits `inboundVolume`
  // and `window` together, `inboundLastObserved` when there is inbound traffic.
  inboundVolume: z.number().int().nonnegative().optional(),
  window: z.enum(['7d', 'lifetime']).optional(),
  inboundLastObserved: z.string().datetime().optional(),
})
export type ObservedDependenciesResult = z.infer<typeof ObservedDependenciesResultSchema>

// ─────────────────────────────────────────────────────────────────────────────
// ask (ADR-198) — the plain-language door over the fused graph.
//
// `ask` is a router/composer, not a new engine: it resolves the entities in a
// natural-language question to graph nodes deterministically (token/label match
// + the semantic_search embedder against node labels — no LLM), reads the
// question's intent off a fixed keyword vocabulary, and composes the existing
// traversals (root-cause navigation, dependencies, observed dependencies,
// incidents, divergences, blast radius) into one compact, provenance-tagged
// answer. The shape below is what the MCP tool and the CLI verb both render.
// ─────────────────────────────────────────────────────────────────────────────

// The routing intent the question resolved to. Chosen from a fixed English
// keyword vocabulary — never a provider / framework / language name — so the
// router stays agnostic like the traversal core it composes (traversal.md).
export const AskIntentSchema = z.enum([
  'root-cause',
  'blast-radius',
  'dependencies',
  'observed',
  'incidents',
  'divergence',
  'overview',
])
export type AskIntent = z.infer<typeof AskIntentSchema>

// One resolved entity: the node the question's words landed on, how the router
// got there (an exact id, a label/token overlap, or the embedder), and the
// match score in [0, 1].
export const AskMatchSchema = z.object({
  nodeId: z.string(),
  label: z.string(),
  via: z.enum(['id', 'label', 'token', 'embedding', 'type']),
  score: z.number().min(0).max(1),
})
export type AskMatch = z.infer<typeof AskMatchSchema>

// One provenance-tagged fact in the answer. `text` is the plain-language claim;
// `provenance` and `confidence` are how much to trust it (provenance.md). A fact
// with no single provenance (a composite, e.g. a divergence) leaves it unset.
export const AskFactSchema = z.object({
  text: z.string(),
  provenance: ProvenanceSchema.optional(),
  confidence: z.number().min(0).max(1).optional(),
})
export type AskFact = z.infer<typeof AskFactSchema>

// A named group of facts — one composed traversal's contribution to the answer
// (e.g. "Root cause", "Runtime dependencies", "Recent incidents").
export const AskSectionSchema = z.object({
  heading: z.string(),
  facts: z.array(AskFactSchema),
})
export type AskSection = z.infer<typeof AskSectionSchema>

export const AskResultSchema = z.object({
  question: z.string(),
  // The traversal the router chose from the question's intent keywords.
  intent: AskIntentSchema,
  // The entities the question resolved to, best match first.
  matched: z.array(AskMatchSchema),
  // The node the answer is anchored on — matched[0]'s id, absent when nothing
  // in the question resolved to a node.
  primaryNode: z.string().optional(),
  // Whether the answer is anchored on one node or spans the whole graph.
  // `'node'` when an entity resolved; `'global'` when the question was
  // inherently graph-wide (overview / divergences / incidents) and answered
  // across the whole graph with no entity named. Absent when nothing resolved
  // and the intent needs a subject (dependencies / blast-radius / root-cause /
  // observed) — those return naming guidance, not a graph-wide answer.
  scope: z.enum(['global', 'node']).optional(),
  // The composed, provenance-tagged context, section by section.
  sections: z.array(AskSectionSchema),
  // The compact, answer-shaped summary the agent reads first — not a raw graph
  // dump, so the graph reads as lower-friction than grep.
  answer: z.string(),
  // Headline confidence of the leading section, when it has one.
  confidence: z.number().min(0).max(1).optional(),
  // The distinct provenances across every fact in the answer, so the footer can
  // tell the agent how much of this is OBSERVED vs EXTRACTED.
  provenance: z.array(ProvenanceSchema),
})
export type AskResult = z.infer<typeof AskResultSchema>

// The incident lead (ADR-264): which node NEAT says to start from when something
// is failing, composed once in core (`incident-lead.ts`, `GET /incidents/lead`)
// and read by every surface that names a culprit — `ask`'s graph-wide answer, the
// MCP session-start lead, the search hook and investigate's fallback.
//
// `onset` places a node's incidents against the recent window: `new` (none before
// it), `rising` (firing at least three times faster in it than before it),
// `steady` (already firing at a comparable rate before it), `quiet` (nothing in
// it). Ranked rows lead with new and rising, then steady, then quiet.
export const IncidentOnsetSchema = z.enum(['new', 'rising', 'steady', 'quiet'])
export type IncidentOnset = z.infer<typeof IncidentOnsetSchema>

export const IncidentLeadRowSchema = z.object({
  node: z.string(),
  // Incidents recorded against the node in the store, and inside the window.
  count: z.number().int().nonnegative(),
  windowCount: z.number().int().nonnegative(),
  firstSeen: z.string(),
  latest: z.string(),
  // The latest incident's message and kind.
  message: z.string(),
  kind: z.string().optional(),
  onset: IncidentOnsetSchema,
  // A silent cause candidate (ADR-271): a declared node that emits no incident of
  // its own but on which the failing victims depend through declared topology, and
  // whose expected runtime signal is missing or went quiet. It carries `count` 0 /
  // `windowCount` 0 — its magnitude is `dependents`, the number of ranked victims
  // that declare a path to it, which is what it ranks on within its onset class.
  // Absent on an ordinary error-emitting row.
  silent: z.boolean().optional(),
  dependents: z.number().int().nonnegative().optional(),
})
export type IncidentLeadRow = z.infer<typeof IncidentLeadRowSchema>

// A node that only sends traffic (no runtime caller, and its errors are on its
// outbound calls): a load generator, a synthetic client. Its errors are responses
// it received, so it is listed apart from the culprits, with the callees whose
// calls failed.
export const TrafficSourceRowSchema = z.object({
  node: z.string(),
  count: z.number().int().nonnegative(),
  latest: z.string(),
  message: z.string(),
  callees: z.array(z.string()),
})
export type TrafficSourceRow = z.infer<typeof TrafficSourceRowSchema>

export const IncidentLeadSchema = z.object({
  // The recent window onset is judged against: it ends at the newest incident.
  window: z.object({ from: z.string(), to: z.string(), ms: z.number().int().positive() }),
  total: z.number().int().nonnegative(),
  // Culprit candidates, best first. `ranked[0]` is the lead.
  ranked: z.array(IncidentLeadRowSchema),
  trafficSources: z.array(TrafficSourceRowSchema),
})
export type IncidentLead = z.infer<typeof IncidentLeadSchema>

// What changed since the system was last healthy (ADR-270, `GET /graph/changes`,
// the card's `changedSinceHealthy`). The base is the latest healthy baseline
// written before `at`; a baseline written after the failure's onset is never the
// base. Each change is OBSERVED: a declared object read off the live system
// (a Kubernetes object, keyed `k8s:<kind>/<namespace>/<name>` with its spec hash),
// a flag the store now serves differently, or an edge that went from no errors to
// some. Ranked by graph distance to `from` when one is given. No verdict.
export const SpecFieldChangeSchema = z.object({
  path: z.string(),
  before: z.unknown().optional(),
  after: z.unknown().optional(),
})
export type SpecFieldChangeShape = z.infer<typeof SpecFieldChangeSchema>

export const HealthyChangeSchema = z.object({
  id: z.string(),
  kind: z.enum(['object', 'flag', 'edge']),
  // The graph node the change sits on (the object's InfraNode, the flag store, the
  // edge's source).
  node: z.string(),
  change: z.enum(['added', 'removed', 'modified', 'started-erroring']),
  fields: z.array(SpecFieldChangeSchema),
  // Hops from `from`, undirected; absent when no path joins them.
  distance: z.number().int().nonnegative().optional(),
  // The spec hashes either side, for an object (#1496 fingerprints key on these).
  hashBefore: z.string().optional(),
  hashAfter: z.string().optional(),
})
export type HealthyChange = z.infer<typeof HealthyChangeSchema>

export const ChangesSinceHealthySchema = z.object({
  at: z.string(),
  // Null when no healthy baseline was written before `at`.
  base: z.object({ takenAt: z.string() }).nullable(),
  from: z.string().optional(),
  changes: z.array(HealthyChangeSchema),
  provenance: ProvenanceSchema,
})
export type ChangesSinceHealthy = z.infer<typeof ChangesSinceHealthySchema>
