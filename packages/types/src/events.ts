import { z } from 'zod'

// Passthrough of OTel span attributes. Records source-attribution
// (`code.filepath`, `code.lineno`, `code.function`), HTTP context
// (`http.method`, `http.target`, `http.status_code`), DB context
// (`db.system`, `db.statement`), and any other span attribute the SDK
// emitted. Consumers (incident UI, MCP getRootCause) filter what they
// surface. Schema growth per ADR-031 — optional, additive only.
export const SpanAttributesSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.string()), z.array(z.number()), z.array(z.boolean())]),
)
export type SpanAttributes = z.infer<typeof SpanAttributesSchema>

// Where a mobile error happened (neat#2337, otel-ingest.md): the screen's
// FileNode and what placed it there, or the reason it could not be placed. An
// unknown never quotes the screen the SDK reported, which can be a concrete path.
export const IncidentScreenUnknownReasonSchema = z.enum([
  'no-screen-reported',
  'stack-not-symbolicated',
  'stack-not-on-a-screen',
  'screen-not-in-graph',
  'screen-ambiguous',
])
export type IncidentScreenUnknownReason = z.infer<typeof IncidentScreenUnknownReasonSchema>

export const IncidentScreenSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('placed'),
    node: z.string(),
    // Absent when the stack placed it on a file that holds several screens.
    name: z.string().optional(),
    by: z.enum(['screen-attribute', 'stack-frame']),
  }),
  z.object({ status: z.literal('unknown'), reason: IncidentScreenUnknownReasonSchema }),
])
export type IncidentScreen = z.infer<typeof IncidentScreenSchema>

export const ErrorEventSchema = z.object({
  id: z.string(),
  timestamp: z.string().datetime(),
  service: z.string(),
  traceId: z.string(),
  spanId: z.string(),
  errorType: z.string().optional(),
  errorMessage: z.string(),
  // What the failing system itself said, when errorMessage is a connector's generic
  // one (connectors.md §10). Kept apart because failures are counted by errorMessage.
  errorDetail: z.string().optional(),
  // OTLP span events with name="exception" carry richer error data than
  // status.message. When present, these fields capture the exception type
  // and stacktrace from the SDK that recorded the error. ADR-031 schema
  // growth — added without a shape change because both fields are optional.
  exceptionType: z.string().optional(),
  exceptionStacktrace: z.string().optional(),
  // Span attributes passthrough (ADR-068 follow-up). Surfaces `code.*`
  // semconv attributes for source attribution, plus the rest of the
  // attribute set for downstream filtering.
  attributes: SpanAttributesSchema.optional(),
  affectedNode: z.string(),
  // The node a calling span's failure was reaching (ADR-306): the target of the
  // OBSERVED edge that span mints (a database, a peer service, a gRPC method).
  // affectedNode stays on the caller; this is the evidence of what it called.
  // Absent on a serving span, and when the peer resolves to nothing NEAT can name.
  dependencyNode: z.string().optional(),
  // The environment the failing span came from (ADR-280 decision 2), normalised at
  // ingest. Absent when it is `unknown`, which is how every incident recorded before
  // ADR-280 reads.
  env: z.string().optional(),
  // Failing-response incidents (issue #481). A span that completes 5xx, or a
  // coalesced run of 4xx CLIENT/PRODUCER spans against one peer, records an
  // incident even though OTel leaves the CLIENT span's status UNSET. These
  // fields carry the response code and the burst shape; ADR-031 schema growth —
  // all optional, so the statusCode === 2 and exception paths keep their shape.
  //   httpStatusCode — the response status (the dominant code for a burst).
  //   incidentCount  — how many failing responses this incident coalesces
  //                    (1 for a 5xx, N for a flushed 4xx burst).
  //   firstTimestamp / lastTimestamp — the burst's span-time bounds.
  httpStatusCode: z.number().int().optional(),
  incidentCount: z.number().int().positive().optional(),
  firstTimestamp: z.string().datetime().optional(),
  lastTimestamp: z.string().datetime().optional(),
  // Set on a mobile error only (neat#2337).
  screen: IncidentScreenSchema.optional(),
})
export type ErrorEvent = z.infer<typeof ErrorEventSchema>

// Appended one-per-line to stale-events.ndjson whenever ingest.ts demotes
// an OBSERVED edge to STALE (per-edge-type thresholds, ADR-024). Surfaces
// on GET /stale-events for incident triage.
export const StaleEventSchema = z.object({
  edgeId: z.string(),
  source: z.string(),
  target: z.string(),
  edgeType: z.string(),
  thresholdMs: z.number().nonnegative(),
  ageMs: z.number().nonnegative(),
  lastObserved: z.string(),
  transitionedAt: z.string(),
})
export type StaleEvent = z.infer<typeof StaleEventSchema>

// The one shape every log producer emits (docs/contracts/logs.md Rule 1,
// ADR-132) — a native OTLP `/v1/logs` receiver (source: 'native') and each
// connector's provider-specific mapping layer (source: '<provider>') both
// produce this. `logs-store.ts` holds these in a bounded per-(project,
// source) ring buffer; GET /logs is the only REST surface that reads it.
// `source` is extensible the same way the connector provider dispatch table
// grows one entry per provider.
export const LogSourceSchema = z.enum([
  'native',
  'supabase',
  'railway',
  'firebase',
  'cloudflare',
  'vercel',
])
export type LogSource = z.infer<typeof LogSourceSchema>

export const LogEntrySchema = z.object({
  id: z.string(),
  projectName: z.string(),
  source: LogSourceSchema,
  serviceName: z.string().optional(),
  nodeId: z.string().optional(),
  // ISO8601, the event's own time — never ingest/poll time.
  timestamp: z.string().datetime(),
  // Normalized upstream to 'debug' | 'info' | 'warn' | 'error' by whichever
  // producer wrote the entry; kept as a plain string here rather than a
  // locked enum because normalization is a producer concern, not this
  // schema's.
  severity: z.string().optional(),
  message: z.string(),
  attributes: z.record(z.string(), z.unknown()).optional(),
})
export type LogEntry = z.infer<typeof LogEntrySchema>
