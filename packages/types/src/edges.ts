import { z } from 'zod'
import { EdgeType, Provenance } from './constants.js'

// The five provenance values. Four are settled (they describe the real graph and
// are ranked by PROV_RANK); FRONTIER is the staged surface (ADR-226) — a real,
// persisted, validatable edge provenance that is deliberately UNRANKED and
// excluded from settled traversal (Rule 3, edge level). It is in this schema so a
// FRONTIER edge validates and round-trips through persist; it is NOT in PROV_RANK,
// so no traversal ever contests it against a settled edge.
export const ProvenanceSchema = z.enum([
  Provenance.EXTRACTED,
  Provenance.INFERRED,
  Provenance.OBSERVED,
  Provenance.STALE,
  Provenance.FRONTIER,
])

export const EdgeTypeSchema = z.enum([
  EdgeType.CALLS,
  EdgeType.DEPENDS_ON,
  EdgeType.CONNECTS_TO,
  EdgeType.CONFIGURED_BY,
  EdgeType.PUBLISHES_TO,
  EdgeType.CONSUMES_FROM,
  EdgeType.RUNS_ON,
  EdgeType.CONTAINS,
  EdgeType.IMPORTS,
  EdgeType.INHERITS,
  EdgeType.IMPLEMENTS,
  EdgeType.REFERENCES,
  EdgeType.TOUCHED,
])

// Static-extraction evidence for an EXTRACTED edge (ADR-029, contract #5).
// `file` is required — retire.ts keys ghost-edge cleanup off it. `line` and
// `snippet` are optional because the existing extractors (configs.ts,
// docker-compose.ts) record file-level evidence only; loosening lets those
// edges through ADR-061's response-shape validation without forcing the
// extractors to fabricate line numbers.
export const EdgeEvidenceSchema = z.object({
  file: z.string(),
  line: z.number().int().nonnegative().optional(),
  snippet: z.string().optional(),
  // HTTP shape of a recognised client call site (ADR-119). Present on a
  // client↔route CALLS edge so the edge records the method + path-template the
  // client named, alongside the file:line it named them at. Absent on every
  // other edge — a config or infra edge has no HTTP method.
  method: z.string().optional(),
  pathTemplate: z.string().optional(),
  // How a datastore host was recovered (ADR-213). `config` when the host came
  // from an env var / IConfiguration key / config file — the deployment's real
  // target; `literal` when it was read from a hardcoded string literal in
  // source. The divergence ranker reads this to tell a genuine declared store
  // from a hardcoded fault-injection / flag-gated probe: a `literal` host
  // production never observed, sitting beside a `config`-driven store of the
  // same engine on the same service, is a dead alternate whose missing-observed
  // is dampened rather than surfaced as a real gap. Present only on datastore
  // CONNECTS_TO edges from a recogniser that distinguishes the two; absent on
  // every other edge.
  hostSource: z.enum(['literal', 'config']).optional(),
  // The edge was read from SQL text that confirms a table production is seen calling and
  // is not itself reported as unseen (divergence-query.md section 5c-1). Present only on
  // a `sql-table` edge read from a statement handed to a Node client.
  confirmsOnly: z.boolean().optional(),
  // The columns the file's SQL statements name on this table, lowercased and sorted (#2716). They settle a
  // column production touched and are never reported as unseen, so they aren't the table's `columns`.
  namedColumns: z.array(z.string()).optional(),
  // Bare words in them that may name a column or be SQL's own (`date`, `interval`). They settle nothing.
  perhapsColumns: z.array(z.string()).optional(),
  // One of those statements reads every column, or can't be read in full.
  columnsUnread: z.literal(true).optional(),
  // Reconstruction fidelity of a client↔route match (ADR-219). `approximate` is
  // true when the client URL could not be fully reconstructed from source — an
  // interpolation sat in a load-bearing position and was not statically
  // resolvable — so the resolved target rests on shape, not literal evidence.
  // `reason` names why. Present only on a `reconstructed-approximate` CALLS
  // candidate the route matcher graded below the precision floor. Also on an
  // OBSERVED edge whose call site named only a build chunk, where `file` is the
  // source file of the route the request was serving, with `reason`
  // 'build-chunk' (neat#2674). Absent on every other edge.
  approximate: z.boolean().optional(),
  reason: z.string().optional(),
  // A first-party import of a package (ADR-274, dependency-inventory.md §4).
  // `specifier` is the import string as written (`lodash/template`,
  // `jinja2.filters`); `bindings` the names it binds locally. Present only on a
  // `file ──IMPORTS──▶ dep:` edge. One edge stands for every import of the package in
  // the file: `specifier` is the earliest, and `importSites` lists each import, sorted
  // by specifier, with its own line and bindings, when there is more than one
  // (`crypto/x509` and `net/http` into the Go stdlib).
  specifier: z.string().optional(),
  importSites: z.array(z.object({ specifier: z.string(), line: z.number(), bindings: z.array(z.string()) })).optional(),
  bindings: z.array(z.string()).optional(),
  // The services whose running code reaches the place that names a SQL table
  // (static-extraction.md, "Which services reach a table"), as service node ids. Present
  // only on a `file ──CALLS──▶ sql-table` edge a service's entry files lead to; absent
  // when none does or when it can't be told.
  reachedFrom: z.array(z.string()).optional(),
  // The services whose code names the table while nothing says where they start, so whether that
  // code runs can't be told.
  perhapsReachedFrom: z.array(z.string()).optional(),
  // What an agent session did to a file (ADR-287, agent-sessions.md): the
  // per-action breakdown on a `session ──TOUCHED──▶ file` edge, which of read /
  // edited / wrote, each with how many tool calls carried it. Present only on a
  // TOUCHED edge; absent on every other edge.
  agentActions: z
    .array(z.object({ action: z.enum(['read', 'edited', 'wrote']), count: z.number().int().positive() }))
    .optional(),
})
export type EdgeEvidence = z.infer<typeof EdgeEvidenceSchema>

// Latency percentiles derived from span duration (ADR-190). `p95` is the
// saturation signal the navigation reads to tell a failing cause from a
// downstream victim; `p50` is context. In milliseconds.
export const LatencyMsSchema = z.object({
  p50: z.number().nonnegative(),
  p95: z.number().nonnegative(),
})
export type LatencyMs = z.infer<typeof LatencyMsSchema>

// A pre-thresholded alert an external monitor already fired against the edge
// (ADR-190). NEAT records the fact — `{ source, rule }`, or a bare boolean — it
// never computes its own baseline, keeping the signal absolute.
export const EdgeAnomalySchema = z.union([
  z.object({ source: z.string(), rule: z.string() }),
  z.boolean(),
])
export type EdgeAnomaly = z.infer<typeof EdgeAnomalySchema>

// A bounded last-error exemplar on the OBSERVED edge signal (ADR-236). The
// ledger still records the full exception (otel-ingest.md §Error events); this
// is the *edge-level* complement — enough of the real span exception to tell a
// timeout from a deadlock from a connection-refused at the edge surface, which
// `errorCount` alone cannot. Last-write-wins, O(1), no history: a single
// exemplar per edge, overwritten by the most recent failing observation that
// carried detail. All fields optional — a failure may name a type, a message, a
// status, or only some of these — and `message` is bounded at mint time
// (≤512 chars) to respect edge/incident size discipline. It does NOT feed
// confidence: ADR-066 grading stays count/recency only ([provenance.md]).
export const EdgeErrorExemplarSchema = z.object({
  exceptionType: z.string().optional(),
  message: z.string().optional(),
  at: z.string().optional(),
  httpStatusCode: z.number().optional(),
})
export type EdgeErrorExemplar = z.infer<typeof EdgeErrorExemplarSchema>

// Runtime signal for per-edge confidence (γ #76). Populated by ingest. Three
// continuous numbers stand in for the previous coarse 0.3/0.5/0.7/1.0 ladder:
// how much traffic, how clean, and how recent.
export const EdgeSignalSchema = z.object({
  spanCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  lastObservedAgeMs: z.number().nonnegative().optional(),
  // Per-edge latency (ADR-190). `latencyMs` is derived at each observation from
  // `latencyHist`, a bounded log-linear (HDR-style) histogram — a sparse
  // bucket→count map, never raw durations — maintained by upsertObservedEdge via
  // latency-digest.ts. Both are `.optional()` growth (ADR-031): a legacy edge and
  // a connector edge without a provider latency carry neither and read honestly
  // absent. `latencyHist` is the ingest accumulator `latencyMs` is read from;
  // consumers read `latencyMs`.
  latencyMs: LatencyMsSchema.optional(),
  latencyHist: z.record(z.string(), z.number().int().nonnegative()).optional(),
  // A pre-thresholded external alert riding on the edge (ADR-190). Optional and
  // empty until an alert source is wired.
  anomalous: EdgeAnomalySchema.optional(),
  // A bounded last-error exemplar (ADR-236) — the most recent failing
  // observation's exception type/message/status, so the edge carries WHAT
  // failed, not just how many times. Additive optional growth (ADR-031); absent
  // on a clean edge, on a legacy edge, and on a connector edge with no detail.
  lastError: EdgeErrorExemplarSchema.optional(),
  // Incident mitigation (ADR-317, incident-mitigation.md section 2): the span time
  // of the edge's latest failure, and the healthy observations with a later span
  // time. A failure that moves `lastErrorAt` resets `okSinceError`. Absent until
  // the edge first fails.
  lastErrorAt: z.string().optional(),
  okSinceError: z.number().int().nonnegative().optional(),
  // One count per cross-service call (otel-ingest.md, neat#2408): the span time from which
  // this service edge's counts follow that rule. Absent on an edge that predates it, or that
  // isn't a cross-service service edge. Counts before it are not reliable volumes.
  pairCountedSince: z.string().optional(),
})
export type EdgeSignal = z.infer<typeof EdgeSignalSchema>

// `confidence` is in [0, 1] and graded per provenance tier (ADR-066). Producers
// write it on every EXTRACTED and OBSERVED edge via the helpers in
// confidence.ts; flat coarse values (the old `0.5` / `1.0` shape) are a
// contract violation. The field stays `.optional()` for snapshot back-compat —
// older snapshots may carry edges without confidence and persist.ts loads them
// on the documented growth path (ADR-031).
export const DependencyEdgeFactsSchema = z.object({
  scope: z.enum(['direct', 'transitive']),
  dev: z.boolean(),
  introducedBy: z.array(z.string()),
})
export type DependencyEdgeFacts = z.infer<typeof DependencyEdgeFactsSchema>

// The repositories whose extraction pass declared a static node or an EXTRACTED
// edge (#1698 slice zero, #1729): each pass's `source` token (ADR-233), sorted and
// unique. A node or edge two repositories both declare carries both. Absent means
// no recorded declarer (a snapshot older than v10, or a pass that named no
// source); a reader treats that as unknown, never as "no one". Runtime-only
// elements carry none. A pass's sweep removes only its own entry, and a ref view
// removes an element only when the ref's repository is its sole declarer.
export const DeclaredBySchema = z.array(z.string().min(1)).optional()

// The options a first-party call passed into a package (#1840, ADR-292): an option's
// literal value, or a marker when it isn't a literal. Read at extraction so a
// security card can check an advisory's option guard against them.
export type CallOptionValue =
  | string
  | number
  | boolean
  | null
  | CallOptionValue[]
  | { nonLiteral: 'function' | 'expression' }
export const CallOptionValueSchema: z.ZodType<CallOptionValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(CallOptionValueSchema),
    z.object({ nonLiteral: z.enum(['function', 'expression']) }),
  ]),
)
// One call site's options. `readable: false` when they can't be told for certain
// (passed through a variable, spread, a computed key): never guessed.
export const CallOptionsSchema = z.object({
  readable: z.boolean(),
  values: z.record(z.string(), CallOptionValueSchema).optional(),
  // The call site's 1-based line, when it differs from the edge's evidence line.
  line: z.number().int().nonnegative().optional(),
  // A reference to the package at this line that isn't the callee of a resolved
  // call (`const p = qs.parse`, `qs.parse.call(...)`): the package may be called
  // there with options no edge records. Always `readable: false`.
  unresolvedUse: z.literal(true).optional(),
  // The file of an unresolved use, when it isn't the edge's own (a file with no
  // resolved call into the package: a re-export, a dynamic import).
  file: z.string().optional(),
})
export type CallOptions = z.infer<typeof CallOptionsSchema>

// A Sniper or Recon proposal staged as FRONTIER in the project graph (ADR-310,
// provenance.md): what proposed it, the run and candidate, the commit it came from,
// the PR when there is one, and when it expires. Only ever on a FRONTIER edge; a
// hang-sensor FRONTIER edge carries none. Optional growth (ADR-031).
export const FrontierProposalSchema = z
  .object({
    proposer: z.enum(['sniper', 'recon']),
    runId: z.string().min(1),
    candidateId: z.string().min(1),
    commit: z.string().min(1),
    pr: z.object({ repo: z.string().min(1), number: z.number().int().positive() }).strict().optional(),
    stagedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
  })
  .strict()
export type FrontierProposal = z.infer<typeof FrontierProposalSchema>

/** At most this many edges in one staging request (rest-api.md, the proposal routes). */
export const PROPOSAL_EDGES_LIMIT = 500

// The proposal routes' bodies (rest-api.md, ADR-310): ids and the proposal context only.
export const StageProposalRequestSchema = FrontierProposalSchema.omit({ stagedAt: true, expiresAt: true })
  .extend({
    edges: z
      .array(z.object({ source: z.string().min(1), target: z.string().min(1), type: EdgeTypeSchema }).strict())
      .min(1)
      .max(PROPOSAL_EDGES_LIMIT),
  })
  .strict()
export type StageProposalRequest = z.infer<typeof StageProposalRequestSchema>
export const RefuseProposalRequestSchema = FrontierProposalSchema.pick({ candidateId: true }).strict()
export const CullProposalsRequestSchema = z.object({ pr: FrontierProposalSchema.shape.pr.unwrap() }).strict()

// One staged proposal as a read lists it beside a settled answer (ADR-310): never
// part of the answer itself.
export const StagedItemSchema = z.object({
  edge: z.string(),
  type: z.string(),
  source: z.string(),
  target: z.string(),
  proposer: z.enum(['sniper', 'recon']),
  runId: z.string(),
  candidateId: z.string(),
  pr: z.object({ repo: z.string(), number: z.number().int().positive() }).optional(),
})
export type StagedItem = z.infer<typeof StagedItemSchema>

// The plane an OBSERVED edge was seen on (#1979): `otel` for span ingest, or
// `connector:<provider>` for a connector poll, `<provider>` being the connector's
// own id (`kubernetes`, `gcp-lb`). Typed, not a free string, so a caller cannot
// invent its own spelling of a plane.
export type ObservedVia = 'otel' | `connector:${string}`
export const ObservedViaSchema = z.union([
  z.literal('otel'),
  z.string().regex(/^connector:[a-z0-9][a-z0-9._-]*$/),
]) as z.ZodType<ObservedVia>

/** The most distinct status codes a route edge keeps before counting the rest under `other`. */
export const ROUTE_STATUS_CODES_LIMIT = 16

export const GraphEdgeSchema = z.object({
  declaredBy: DeclaredBySchema,
  proposal: FrontierProposalSchema.optional(),
  id: z.string(),
  source: z.string(),
  target: z.string(),
  type: EdgeTypeSchema,
  provenance: ProvenanceSchema,
  confidence: z.number().min(0).max(1).optional(),
  lastObserved: z.string().datetime().optional(),
  // When an OBSERVED edge was first seen (its first span's time). Absent on edges older than this field (#2645).
  firstObserved: z.string().datetime().optional(),
  // An HTTP call that was a data client's database call (compat.json dataClientCalls), not the provider's auth,
  // storage or queues. Set at ingest; the path itself is never stored (#2645).
  dataApi: z.boolean().optional(),
  callCount: z.number().int().nonnegative().optional(),
  evidence: EdgeEvidenceSchema.optional(),
  signal: EdgeSignalSchema.optional(),
  // OBSERVED grain (ADR-142): `file` when the edge originates from a source
  // file's call site (a `file:` source + `evidence`), `service` for the coarse
  // fallback where no call site was captured. Makes "service-grained only as a
  // labeled fallback" (connector gate #803) a stored, machine-readable fact
  // instead of a re-derivation from the source prefix. `.optional()` — EXTRACTED
  // edges and legacy snapshots carry none; an OBSERVED edge is backfilled on its
  // next observation.
  grain: z.enum(['file', 'service']).optional(),
  // Which plane observed the edge (#1979): `otel` for span ingest, `connector:<name>`
  // for a connector poll (`connector:k8s`, `connector:gcp-lb`). Sorted and merged on
  // every observation, so an edge both planes saw lists both. Present on an OBSERVED
  // edge written since this field landed; absent on EXTRACTED edges and on an edge
  // last observed before it, which a reader treats as unknown, never as either plane.
  // Additive optional growth (schema.md §Growth).
  observedVia: z.array(ObservedViaSchema).max(16).optional(),
  // On an OBSERVED service ──CONTAINS──▶ route edge (ADR-297, otel-ingest.md): how
  // many serving spans answered with each HTTP response status code, clean and
  // failing alike. At most ROUTE_STATUS_CODES_LIMIT distinct codes; any further one
  // is counted under `other`. The runtime side of the `spec-violated` divergence.
  statusCodes: z.record(z.string().regex(/^(?:\d{3}|other)$/), z.number().int().nonnegative()).optional(),
  // On an OBSERVED service ──CONTAINS──▶ route edge (otel-ingest.md, #2271): true when
  // the latest serving span named a route template that could not produce its own
  // request path, so its traffic was placed on this route by the path instead. A
  // later span whose template produces its path clears it. Absent otherwise.
  routeUnverified: z.boolean().optional(),
  // The environment runtime evidence came from (ADR-280 decision 2): present on an
  // OBSERVED, INFERRED or STALE edge whose environment is named, absent when it is
  // `unknown`. The edge id carries the same value.
  env: z.string().optional(),
  // Per-service dependency facts (ADR-274, dependency-inventory.md §2), present
  // only on a `service ──DEPENDS_ON──▶ dep:` edge. The same package version can be
  // direct in one service and transitive in another, so these belong to the
  // relationship. `introducedBy` names the direct dependencies whose subtree pulls
  // a transitive one in; it's empty for a direct dependency.
  dependency: DependencyEdgeFactsSchema.optional(),
  // The function a call reaches when the target is a node that holds no symbols of
  // its own (ADR-290 decision 6, ruled 2026-12-01): an EXTRACTED `CALLS` from a
  // first-party symbol to the Go `stdlib` DependencyNode carries the import path and
  // function it calls, `crypto/x509.ParseCertificate`. The edge id carries it too
  // (`calleeEdgeId`), so two calls from one caller stay two edges.
  callee: z.string().min(1).optional(),
  // On a first-party ──CALLS──▶ dependency-symbol edge: the options each call site
  // passed, one entry per call site, capped (#1840, ADR-292).
  callOptions: z.array(CallOptionsSchema).optional(),
  // On a workflow step ──CALLS──▶ step edge (ADR-293): the source step's output
  // index for a `main` connection (an `if` node's true branch is 0, false is 1;
  // the meaning is not modelled), the connection type for an `ai_*` connection,
  // and `disabled` when either end is a disabled step.
  outputIndex: z.number().int().nonnegative().optional(),
  connectionType: z.string().optional(),
  disabled: z.boolean().optional(),
})
export type GraphEdge = z.infer<typeof GraphEdgeSchema>
