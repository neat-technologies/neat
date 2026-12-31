import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import type { Transform } from 'node:stream'
import Fastify, { type FastifyInstance } from 'fastify'
import protobuf from 'protobufjs'
import { mountBearerAuth, type PreviousToken } from './auth.js'
import { cpuHold } from './cpu-hold.js'
import { incidentRetry, UNRESOLVED_INCIDENT_PROJECT } from './incident-retry.js'
import {
  isMobileOs,
  reshapeGrpcRequest,
  type OtlpAnyValue,
  type OtlpEvent,
  type OtlpKeyValue,
  type OtlpTracesRequest,
} from './otlp-wire.js'
import { LOGS_REFUSED_MESSAGE, mobileErrorsFromLogs, reshapeLogsRequest, type OtlpLogsRequest } from './otel-logs.js'
import { normalizeEnv } from '@neat.is/types'
import { tableFromSqlStatement, columnsFromSqlStatement } from './identity/sql-table.js'
import {
  ingestRedactionEnabled,
  maskStatementAttributes,
  redactDbErrorsInRequest,
  statementPairKey,
} from './otel-redact.js'
import { limitOtlpRequest, refusedMessage, type SpanCut } from './otlp-limits.js'
import { capText, cutNote } from './text-cap.js'
import { redactSecretValues } from './credential-scrub.js'
import { MAX_STATEMENT_CHARS, statementsAreMasked, type DbErrorMessages } from '@neat.is/types/redact'

export type { OtlpTracesRequest } from './otlp-wire.js'

// OTLP/HTTP receiver. Listens on /v1/traces and decodes the JSON wire format
// (collector's `otlphttp` exporter with `encoding: json`). Each span is
// flattened into a ParsedSpan and handed to the configured handler. The
// handler is the seam #8 wires its edge mapper into; #7 itself stays decoupled
// from graph mutation.

export interface ParsedSpan {
  service: string
  // True when the resource carried a `service.name` attribute. False (or
  // omitted, for legacy producers) routes the span to `service:unidentified`
  // in the resolved project and trips a once-per-session-per-project warning
  // on the ingest side (issue #374). OTel spec requires SDKs to set
  // `service.name`, but customised exporters can omit it — diagnostic
  // visibility beats silent drop. Field is optional so test fixtures that
  // hand-construct ParsedSpan with a known service.name don't need to set
  // a flag they don't care about; the receiver always sets it.
  // See docs/contracts/otlp-routing.md §Fallback when `resource.service.name`
  // is missing.
  resourceServiceNamePresent?: boolean
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind?: number
  startTimeUnixNano: string
  endTimeUnixNano: string
  // ISO8601 derived from startTimeUnixNano. Production paths (lastObserved on
  // OBSERVED edges) read this so the recorded time reflects when the span fired,
  // not when the receiver received it. Undefined only when startTimeUnixNano is
  // missing or unparseable — handler falls back to wall-clock in that case.
  // See docs/contracts/otel-ingest.md §lastObserved-from-span-time.
  startTimeIso?: string
  // How many per-message events the span carries (ADR-272): OTel's RPC
  // instrumentations record one `message` event (with `message.type` SENT or
  // RECEIVED) per message on the call. A unary call carries at most one each way;
  // more than two is a stream. Undefined when the span carries none.
  messageEventCount?: number
  // bigint so the 9-digit-nanos arithmetic doesn't lose precision on long traces.
  durationNanos: bigint
  // Deployment environment from `deployment.environment(.name)`. Span attrs
  // win over resource attrs (per-span overrides a resource-wide declaration);
  // the canonical `deployment.environment.name` (OTel SC v1.27+) wins over
  // the compat form `deployment.environment`. Literal `'unknown'` is the
  // honest fallback when no env signal is present anywhere on the span or
  // its resource. See ADR-074 §2 / docs/contracts/env-dimension.md.
  env: string
  // The k8s namespace off the span's resource (`k8s.namespace.name`), when the SDK
  // or collector stamps it. The daemon uses it to scope ingest to a project's
  // declared namespaces (connector-config.md §k8s): on a collector shared by several
  // apps, a span from a neighbour app's namespace is dropped rather than fused into
  // the wrong project's graph. Undefined keeps today's behaviour. See
  // docs/contracts/otel-ingest.md §Namespace scoping.
  k8sNamespace?: string
  attributes: Record<string, AttributeValue>
  // Convenience accessors for the attributes #8 cares about.
  dbSystem?: string
  dbName?: string
  // `db.namespace` as sent (semconv 1.26+); ingest maps it to a database name.
  dbNamespace?: string
  // The collection a `db.system: mongodb` span operated on (ADR-148). The
  // mongodb / mongoose instrumentation sets `db.collection.name` in the stable
  // convention, `db.mongodb.collection` in the older one — read the first, fall
  // back to the second.
  dbCollection?: string
  // The table a SQL span operated on (ADR-152). The SQLAlchemy / dbapi
  // instrumentation emits no table attribute — the table is only inside the
  // `db.statement` SQL text — so this is parsed from it (`tableFromSqlStatement`),
  // conservatively: a single FROM/INTO/UPDATE table, else undefined.
  dbTable?: string
  // The columns that same SQL span TOUCHED (ADR-157 §2), parsed from the
  // `db.statement` alongside the table (`columnsFromSqlStatement`). Empty when
  // the statement recovers no columns (a `SELECT *`, an aggregate, a JOIN /
  // subquery degrade, or a shape the parser doesn't read). Merged onto the
  // `sql-table` node as OBSERVED column attributes in handleSpan.
  dbColumns?: string[]
  // The nested-span pairing key for this span's statement (ingest/db-span-pair.ts):
  // a hash of the statement's shape taken before its literals were masked, so the
  // pairing is the same with ingest redaction on or off (otel-ingest.md, #2384).
  dbStatementKey?: string
  // A Prisma engine query span with no `db.system` (Prisma before 6: scope
  // `prisma`, name `prisma:engine:db_query`, only `db.statement`). Ingest maps
  // it onto the service's declared Prisma datasource (otel-ingest.md, #2271).
  prismaQuery?: boolean
  // The served route + method off a SERVER span (#576). `http.route` is the
  // templated path the router matched (`/users/{id}`); the method is the stable
  // `http.request.method`, falling back to the legacy `http.method`. handleSpan
  // matches these against the statically-extracted RouteNode to mint the OBSERVED
  // twin of a declared route.
  httpRoute?: string
  httpMethod?: string
  // Messaging semconv (OTel). `messaging.system` names the broker family
  // (kafka, rabbitmq, redis, …); the destination is the topic/queue the span
  // produced to or consumed from — the canonical `messaging.destination.name`
  // (SC v1.24+) with the legacy `messaging.destination` as fallback. handleSpan
  // reads these to mint a PUBLISHES_TO (PRODUCER) or CONSUMES_FROM (CONSUMER)
  // OBSERVED edge to the destination node, fusing with the static extractor's
  // topic node. See docs/contracts/otel-ingest.md §Queue producers and consumers.
  messagingSystem?: string
  messagingDestination?: string
  // GraphQL semconv (OTel). `graphql.operation.name` is the client-supplied
  // operation name the execution span resolved (`GetUser`); `graphql.operation.type`
  // is the operation kind (`query` / `mutation` / `subscription`). handleSpan reads
  // both to mint an OBSERVED `CONTAINS` edge from the serving service to a
  // per-operation node, recovering the operation-level topology that HTTP grain
  // collapses onto `POST /graphql`. See docs/contracts/otel-ingest.md §GraphQL
  // operations.
  graphqlOperationName?: string
  graphqlOperationType?: string
  // gRPC RPC semconv (OTel). `rpc.system` names the RPC framework (`grpc`);
  // `rpc.service` is the fully-qualified proto service (`orders.OrderService`)
  // and `rpc.method` the bare method (`GetOrder`). The serving (SERVER) and
  // calling (CLIENT) sides both carry these. handleSpan reads them off the
  // serving span to mint an OBSERVED `CONTAINS` edge from the serving service to
  // a per-method node, recovering the method-level topology gRPC's service-grain
  // edge collapses — and keyed so the static `.proto` definition fuses onto the
  // same node. See docs/contracts/otel-ingest.md §gRPC methods.
  rpcSystem?: string
  rpcService?: string
  rpcMethod?: string
  // Opentracing / Jaeger datastore clients name the datastore in `peer.service` (the
  // engine, e.g. `memcached`) and the host in `peer.hostname`, with no `db.system`
  // (#1415). Set from those attributes so ingest can resolve the datastore the
  // OTel-native db branch would miss.
  peerService?: string
  peerHostname?: string
  // WebSocket channel (OTel HTTP semconv). A WebSocket connection opens with an
  // HTTP upgrade handshake: a SERVER `GET` whose `Upgrade` request header names
  // `websocket`. That single span is the only reliable OBSERVED signal a channel
  // exists — the message frames afterwards ride the socket, not more spans. This
  // field carries the channel path off that upgrade span (`http.route` when the
  // router templated it, else `url.path` / `http.target`), and is set only when
  // the upgrade header is present. handleSpan reads it to mint a
  // WebSocketChannelNode and an OBSERVED `CONNECTS_TO` edge from the serving
  // service to it. See docs/contracts/otel-ingest.md §WebSocket channels.
  websocketChannel?: string
  // 0 = UNSET, 1 = OK, 2 = ERROR per OTLP. We only care that 2 means error.
  statusCode?: number
  errorMessage?: string
  // Pre-extracted from a span event with name="exception". OTLP SDKs record
  // exceptions this way (richer than status.message). handleSpan reads these
  // first, falling back to status.message and span.name. See
  // docs/contracts/otel-ingest.md §exception-data-from-span-events.
  exception?: {
    type?: string
    message?: string
    stacktrace?: string
  }
  // The mobile OS the span's app runs on (`os.name` of the resource or the span,
  // lower-cased), and the screen names its SDK reported, most trusted first. Both
  // read only by ingest/screen.ts (otel-ingest.md §Mobile errors land on their screen).
  mobileOs?: string
  reportedScreens?: string[]
  // Feature-flag evaluations recorded on the span as `feature_flag.evaluation`
  // events (OTel feature-flag semconv; ADR-242). Each is what one evaluation
  // returned: the flag key, the variant, the provider, and the OpenFeature
  // reason. The evaluation context is never read. handleSpan folds them onto the
  // flag grain of the matching flag-store node.
  flagEvaluations?: FlagEvaluation[]
}

export interface FlagEvaluation {
  key: string
  variant?: string
  provider?: string
  reason?: string
}

export type AttributeValue =
  | string
  | number
  | boolean
  | bigint
  | string[]
  | number[]
  | boolean[]
  | null

export type SpanHandler = (span: ParsedSpan) => void | Promise<void>
// Variant that receives the project the URL already resolved to. Used by the
// project-scoped route mounted at `/projects/:project/v1/traces` (issue #367):
// the receiver hands the URL-path project to the daemon directly so the
// daemon never has to guess via `service.name`-against-registry matching.
export type ProjectSpanHandler = (project: string, span: ParsedSpan) => void | Promise<void>

export interface BuildOtelReceiverOptions {
  onSpan: SpanHandler
  // Handler for spans with statusCode === 2, awaited before the reply. A failure
  // never fails the batch (#1678): the incident is held for retry or counted as
  // lost, and the batch is accepted.
  // Optional — wiring is expected to plumb appendErrorEvent here when error
  // durability matters; ad-hoc receivers leave it undefined.
  // See docs/contracts/otel-ingest.md §Error events.
  onErrorSpanSync?: (span: ParsedSpan) => Promise<void>
  // Project-scoped variants — used by the `/projects/:project/v1/traces`
  // route. When unset the route is still mounted but falls through to the
  // legacy `onSpan` / `onErrorSpanSync` handlers (the project name is then
  // available to the consumer via the `OTEL_PROJECT_OVERRIDE` attribute on
  // each parsed span; ad-hoc receivers commonly leave both unset).
  onProjectSpan?: ProjectSpanHandler
  onProjectErrorSpanSync?: (project: string, span: ParsedSpan) => Promise<void>
  // #881 — decides whether the `/projects/:project/v1/traces` route serves the
  // named project. When it returns false the route replies 404 instead of a
  // 200 + empty `partialSuccess` that silently drops the batch, so a
  // misconfigured exporter (a wrong or wrong-cased project name in the URL)
  // finds out. Optional: when unset the route accepts any name — the
  // single-project `neat watch` receiver, where the URL name is advisory since
  // there is only one project to land in.
  isProjectRegistered?: (project: string) => boolean
  // #881 — classifies a bare `/v1/traces` batch for routability before reply.
  // The bare route replies 200 as soon as the body is parsed (§Non-blocking
  // ingest) and only routes each span later, off the queue — so without this
  // hook an unroutable span leaves on a 200 + empty `partialSuccess`, which an
  // OTel exporter reads as "everything accepted" while the batch was dropped.
  // The hook returns how many spans in the batch belong to no project this
  // daemon hosts (and a human message); the receiver keeps the 200 but reports
  // those as `partialSuccess.rejectedSpans` + `errorMessage` so a misconfigured
  // exporter finds out. Pure and synchronous: it reads in-memory routing state,
  // never mutates the graph or writes the unrouted ledger — the async `onSpan`
  // path still owns the drop and the `errors.ndjson` record. Optional: an
  // ad-hoc or single-consumer receiver leaves it unset and keeps the historical
  // empty-`partialSuccess` reply for every batch.
  classifyBareRoutability?: (spans: ParsedSpan[]) => { rejected: number; message?: string }
  // Fastify body limit. OTLP batches can be large; default is 16 MB.
  bodyLimit?: number
  // ADR-073 §4 — bearer required on `/v1/traces`. Defaults to `NEAT_AUTH_TOKEN`
  // when unset; `NEAT_OTEL_TOKEN` overrides at the call site so the REST and
  // OTLP surfaces rotate on independent schedules.
  authToken?: string
  // The ingest token being rotated out, accepted until its expiry (neat-infra#457).
  previousAuthToken?: PreviousToken
  // Same shape as the REST middleware: skip the request-side check when an
  // upstream reverse proxy already authenticated.
  trustProxy?: boolean
}

// The per-message events an RPC span carries (ADR-272): named `message`, or
// carrying `message.type` / `rpc.message.type`, whatever an instrumentation names
// them.
function messageEventCountOf(events: OtlpEvent[] | undefined): { messageEventCount?: number } {
  if (!events || events.length === 0) return {}
  let n = 0
  for (const ev of events) {
    if (ev.name === 'message' || (ev.attributes ?? []).some((a) => a.key === 'message.type' || a.key === 'rpc.message.type')) n++
  }
  return n > 0 ? { messageEventCount: n } : {}
}

function extractExceptionFromEvents(events: OtlpEvent[] | undefined): ParsedSpan['exception'] {
  if (!events) return undefined
  for (const ev of events) {
    if (ev.name !== 'exception') continue
    const found = exceptionFromAttrs(attrsToRecord(ev.attributes))
    if (found) return found
  }
  return undefined
}

function exceptionFromAttrs(attrs: Record<string, AttributeValue>): ParsedSpan['exception'] {
  const out: ParsedSpan['exception'] = {}
  const t = attrs['exception.type']
  const m = attrs['exception.message']
  const s = attrs['exception.stacktrace']
  if (typeof t === 'string') out.type = t
  if (typeof m === 'string') out.message = m
  if (typeof s === 'string') out.stacktrace = s
  return out.type || out.message || out.stacktrace ? out : undefined
}

function mobileOsOf(...bags: Record<string, AttributeValue>[]): string | undefined {
  return bags
    .map((attrs) => attrs['os.name'])
    .find((os): os is string => typeof os === 'string' && isMobileOs(os))
    ?.toLowerCase()
}

// `app.screen.*` is OTel's own registry (@opentelemetry/semantic-conventions
// 1.45.0, experimental_attributes). `screen.name` is what react-native-otel 0.1.14
// and @splunk/otel-react-native 1.4.0 set, `screen.route` what
// @honeycombio/opentelemetry-react-native 0.8.0 sets.
const SCREEN_ATTRS = ['app.screen.name', 'app.screen.id', 'screen.name', 'screen.route']

function reportedScreensOf(attrs: Record<string, AttributeValue>): string[] | undefined {
  const names = SCREEN_ATTRS.map((k) => attrs[k]).filter((v): v is string => typeof v === 'string' && v.length > 0)
  return names.length > 0 ? [...new Set(names)] : undefined
}

// The exception and the screen a mobile SDK reported on one span. Those SDKs write
// `exception.*` on the span itself rather than in an `exception` event.
function mobileFieldsOf(
  attrs: Record<string, AttributeValue>,
  resourceAttrs: Record<string, AttributeValue>,
  span: { events?: OtlpEvent[]; status?: { code?: number } },
): Pick<ParsedSpan, 'exception' | 'mobileOs' | 'reportedScreens'> {
  const mobileOs = mobileOsOf(attrs, resourceAttrs)
  const reportedScreens = reportedScreensOf(attrs)
  const onSpan = mobileOs !== undefined || reportedScreens !== undefined || span.status?.code === 2
  return {
    exception: extractExceptionFromEvents(span.events) ?? (onSpan ? exceptionFromAttrs(attrs) : undefined),
    ...(mobileOs ? { mobileOs } : {}),
    ...(reportedScreens ? { reportedScreens } : {}),
  }
}

// Current semconv names first, then the legacy names OpenFeature's older
// telemetry helpers still emit.
function firstString(attrs: Record<string, AttributeValue>, names: string[]): string | undefined {
  for (const n of names) {
    const v = attrs[n]
    if (typeof v === 'string' && v.length > 0) return v
  }
  return undefined
}

function extractFlagEvaluations(events: OtlpEvent[] | undefined): FlagEvaluation[] | undefined {
  if (!events) return undefined
  const out: FlagEvaluation[] = []
  for (const ev of events) {
    if (ev.name !== 'feature_flag.evaluation' && ev.name !== 'feature_flag') continue
    const attrs = attrsToRecord(ev.attributes)
    const key = firstString(attrs, ['feature_flag.key'])
    if (!key) continue
    const variant = firstString(attrs, ['feature_flag.result.variant', 'feature_flag.variant'])
    const provider = firstString(attrs, ['feature_flag.provider.name', 'feature_flag.provider_name'])
    const reason = firstString(attrs, ['feature_flag.result.reason', 'feature_flag.evaluation.reason'])
    out.push({
      key,
      ...(variant ? { variant } : {}),
      ...(provider ? { provider } : {}),
      ...(reason ? { reason } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

function flattenAttribute(v: OtlpAnyValue | undefined): AttributeValue {
  if (!v) return null
  if (v.stringValue !== undefined) return v.stringValue
  if (v.boolValue !== undefined) return v.boolValue
  if (v.intValue !== undefined) {
    return typeof v.intValue === 'string' ? Number(v.intValue) : v.intValue
  }
  if (v.doubleValue !== undefined) return v.doubleValue
  if (v.arrayValue?.values) {
    return v.arrayValue.values.map((x) => flattenAttribute(x)) as AttributeValue
  }
  return null
}

function attrsToRecord(attrs: OtlpKeyValue[] | undefined): Record<string, AttributeValue> {
  const out: Record<string, AttributeValue> = {}
  if (!attrs) return out
  for (const kv of attrs) {
    if (kv.key) out[kv.key] = flattenAttribute(kv.value)
  }
  return out
}

function durationNanos(start?: string, end?: string): bigint {
  if (!start || !end) return 0n
  try {
    return BigInt(end) - BigInt(start)
  } catch {
    return 0n
  }
}

// Convert OTLP's startTimeUnixNano (a base-10 string of nanoseconds since the
// Unix epoch) to ISO8601. Returns undefined when the input is missing, zero,
// or unparseable, so the caller can fall back to wall-clock without surfacing
// a fake timestamp on the edge.
export function isoFromUnixNano(nanos: string | undefined): string | undefined {
  if (!nanos || nanos === '0') return undefined
  try {
    const ms = Number(BigInt(nanos) / 1_000_000n)
    if (!Number.isFinite(ms)) return undefined
    return new Date(ms).toISOString()
  } catch {
    return undefined
  }
}

// Resolve `deployment.environment` per ADR-074 §2. The four-step fallback
// is: span-attr canonical form → span-attr compat form → resource-attr
// canonical form → resource-attr compat form → literal `'unknown'`. The
// literal `'unknown'` is the honest sentinel; defaulting to `'production'`
// or `'development'` would bake an incorrect assumption into every span
// from a workload that hasn't yet wired its env signal.
const ENV_ATTR_CANONICAL = 'deployment.environment.name'
const ENV_ATTR_COMPAT = 'deployment.environment'
const ENV_FALLBACK = 'unknown'

function pickEnv(
  spanAttrs: Record<string, AttributeValue>,
  resourceAttrs: Record<string, AttributeValue>,
): string {
  for (const attrs of [spanAttrs, resourceAttrs]) {
    for (const key of [ENV_ATTR_CANONICAL, ENV_ATTR_COMPAT]) {
      const v = attrs[key]
      // The first attribute that is set wins, normalised once here (ADR-280
      // decision 9): a value that does not survive normalisation is `unknown`, it
      // does not fall through to the next attribute.
      if (typeof v === 'string' && v.length > 0) return normalizeEnv(v)
    }
  }
  return ENV_FALLBACK
}

// The datastore engine a `db.system` span names, normalized at the parse
// boundary. The mongoose OTel instrumentation — the one that actually emits
// per-operation collection spans on real apps — tags its spans
// `db.system: 'mongoose'`, but mongoose is an ORM over mongodb: the datastore
// IS mongodb, and `mongoose` on the span is an instrumentation detail. Rewrite
// it to `mongodb` here so every downstream reader (the collection edge, the
// database-node engine, ADR-141 fusion) sees one engine and none of them has to
// know the ORM label. See ADR-150.
function normalizeDbSystem(attrs: Record<string, AttributeValue>): string | undefined {
  // `db.system` (semconv ≤ 1.10) or `db.system.name` (≥ 1.30) — read both so the
  // mongodb guard and every dbSystem consumer see the system on the newer semconv.
  const raw = attrs['db.system'] ?? attrs['db.system.name']
  if (typeof raw !== 'string') return undefined
  return raw === 'mongoose' ? 'mongodb' : raw
}

// The SQL-statement table/column recovery moved to identity/sql-table.ts (#1641), so
// the static SQL-literal extractors (extract/calls/go, dbapi-python, mysql-js) and
// this observed parser share one home. Re-exported here for the connectors and tests
// that import it from otel; imported above for this module's own span parsing.
export { tableFromSqlStatement, columnsFromSqlStatement } from './identity/sql-table.js'

// The messaging destination (topic / queue / stream) a producer or consumer
// span names. `messaging.destination.name` is the canonical semconv key
// (SC v1.24+); `messaging.destination` is the older form some instrumentations
// still emit. Prefer the canonical one, fall back to the legacy, and treat an
// empty string as absent so an anonymous destination never keys a node.
//
// socket.io is the exception. Its instrumentation puts the namespace (`/`,
// `/admin`) in the destination and the event in `messaging.socket.io.event_name`,
// so read at face value every event of an app is one node. The event is what the
// code emits and listens for, so the destination is `<namespace>#<event>`. `#`
// can't appear in a namespace (a path), so `/#chat` never collides with a `/chat`
// namespace. A span with no event name keeps the namespace alone.
function messagingDestinationOf(
  attrs: Record<string, AttributeValue>,
): string | undefined {
  let destination: string | undefined
  for (const key of ['messaging.destination.name', 'messaging.destination']) {
    const v = attrs[key]
    if (typeof v === 'string' && v.length > 0) {
      destination = v
      break
    }
  }
  const event = attrs['messaging.socket.io.event_name']
  if (destination && attrs['messaging.system'] === 'socket.io' && typeof event === 'string' && event.length > 0) {
    return `${destination}#${event}`
  }
  return destination
}

// True when the span's `Upgrade` request header names `websocket`. OTel HTTP
// instrumentation captures configured request headers as `http.request.header.<key>`
// with the key lower-cased and the value an array of strings (one per header
// occurrence); older SDKs may write a bare string. A WebSocket handshake carries
// `Upgrade: websocket`, so any element equal to `websocket` (case-insensitive)
// marks the upgrade. Returns false when the header is absent — a plain `GET`
// route span never mints a channel.
function hasWebsocketUpgradeHeader(attrs: Record<string, AttributeValue>): boolean {
  const v = attrs['http.request.header.upgrade']
  const matches = (s: unknown): boolean =>
    typeof s === 'string' && s.trim().toLowerCase() === 'websocket'
  if (Array.isArray(v)) return v.some(matches)
  return matches(v)
}

// The channel path an upgrade span opens onto. Prefer the templated route
// (`http.route`, e.g. `/ws/:room`) so high-cardinality connection paths collapse
// onto one channel node; fall back to the concrete request path (`url.path`, the
// SC v1.21+ name, or the legacy `http.target`) with any query string trimmed.
// Returns undefined when nothing carries a path — the branch then falls through
// rather than minting a channel keyed on an empty string.
function websocketChannelPathOf(attrs: Record<string, AttributeValue>): string | undefined {
  const route = attrs['http.route']
  if (typeof route === 'string' && route.length > 0) return route
  for (const key of ['url.path', 'http.target']) {
    const v = attrs[key]
    if (typeof v === 'string' && v.length > 0) {
      const q = v.indexOf('?')
      const path = q === -1 ? v : v.slice(0, q)
      if (path.length > 0) return path
    }
  }
  return undefined
}

// The WebSocket channel this span serves, or undefined. Set only on the HTTP
// upgrade handshake span — a request carrying `Upgrade: websocket` — so a plain
// HTTP route span is never mistaken for a channel. See docs/contracts/otel-ingest.md
// §WebSocket channels.
function websocketChannelOf(attrs: Record<string, AttributeValue>): string | undefined {
  if (!hasWebsocketUpgradeHeader(attrs)) return undefined
  return websocketChannelPathOf(attrs)
}

// Opentracing / Jaeger-converted gRPC spans carry the called method only in the
// operation name (`/pkg.Service/Method`), not the `rpc.*` semconv attributes an
// OTel-native gRPC span sets — the collector's jaeger receiver tags them with a
// `component` of `gRPC` and nothing else (DeathStarBench hotelReservation, #1427).
// Recover the method identity from the name so the gRPC method fusion — serving
// `CONTAINS` (ADR-123 / #616) and calling `CALLS` (#1413) — reaches those spans too,
// keyed the same way `grpcMethodId` and the `.proto` extractor key the node. Gated
// tightly so it never misreads a non-gRPC span: only when no `rpc.*` attribute is
// present (an OTel-native span keeps the attribute path), the `component` tag
// lowercases to `grpc`, and the name is exactly `/<service>/<method>` — two non-empty,
// slash-free segments.
function grpcFromSpanName(
  attrs: Record<string, AttributeValue>,
  name: string | undefined,
): { rpcService: string; rpcMethod: string } | undefined {
  if (typeof attrs['rpc.service'] === 'string' || typeof attrs['rpc.method'] === 'string') {
    return undefined
  }
  const component = attrs['component']
  if (typeof component !== 'string' || component.toLowerCase() !== 'grpc') return undefined
  if (typeof name !== 'string') return undefined
  const m = /^\/([^/\s]+)\/([^/\s]+)$/.exec(name)
  if (!m) return undefined
  return { rpcService: m[1]!, rpcMethod: m[2]! }
}

// C# `Grpc.AspNetCore` records a *serving* gRPC call as an ASP.NET HTTP SERVER span,
// not an rpc span: `http.route` is `/<package.Service>/<Method>` and no `rpc.service`
// / `rpc.method` is set (the .NET server instrumentation is HTTP; the Grpc.Net.Client
// *calling* side does carry rpc.*). So a C# service's own gRPC methods never fused —
// the serving `CONTAINS` (ADR-123 / #616) keys on `rpc.service`. Recover the method
// identity from that `http.route`, the same shape `grpcFromSpanName` recovers from a
// Jaeger operation name (#1427), so the SERVER join reaches these spans too (#1460).
// Gated tightly so a REST route is never misread as gRPC: no `rpc.*` attribute, a
// SERVER span, and an `http.route` that is exactly
// `/<lowercase.dotted.package>.<PascalCaseService>/<Method>` — the gRPC path shape a
// REST template (`/api/users`, `/v1.0/orders`) does not match.
const GRPC_HTTP_ROUTE =
  /^\/([a-z0-9_]+(?:\.[a-z0-9_]+)*\.[A-Z][A-Za-z0-9_]*)\/([A-Za-z_][A-Za-z0-9_]*)$/

function grpcFromHttpRoute(
  attrs: Record<string, AttributeValue>,
  kind: number | undefined,
): { rpcService: string; rpcMethod: string } | undefined {
  if (typeof attrs['rpc.service'] === 'string' || typeof attrs['rpc.method'] === 'string') {
    return undefined
  }
  // Serving side only — a SERVER span (wire kind 2). A .NET gRPC CLIENT call goes
  // through Grpc.Net.Client, which emits rpc.* and never reaches here.
  if (kind !== 2) return undefined
  const route = attrs['http.route']
  if (typeof route !== 'string') return undefined
  const m = GRPC_HTTP_ROUTE.exec(route)
  if (!m) return undefined
  return { rpcService: m[1]!, rpcMethod: m[2]! }
}

// Prisma's own instrumentation scope and its engine query span name, the pair
// that identifies a host-less Prisma query (otel-ingest.md, #2271).
const PRISMA_SCOPE = 'prisma'
const PRISMA_DB_QUERY_SPAN = 'prisma:engine:db_query'

export interface ParseOtlpOptions {
  // Ingest redaction of database error text and statement literals
  // (otel-ingest.md, #2384). Defaults to NEAT_INGEST_REDACT_DB, on unless off.
  redact?: boolean
  // The per-trace memory of redacted messages. Defaults to the daemon's own.
  memory?: DbErrorMessages
  // Told how many spans the size limits refused, when any were, for the reply.
  onRefused?: (spans: number) => void
}

// Finishes the cut of a statement over the size limit, once it has been read and masked.
// Masking keeps only its own first part, and would read the note as SQL. A statement that
// isn't masked (a Redis command, or masking turned off) is scrubbed whole and cut. One that
// is can read the same after it, when its start holds no literal.
function capStatements(attrs: Record<string, AttributeValue>, cut: SpanCut, asRead: Record<string, AttributeValue>, masked: boolean): void {
  for (const [key, sent] of cut.statements) {
    const text = attrs[key]
    if (typeof text !== 'string') continue
    const read = Math.min(String(asRead[key]).length, MAX_STATEMENT_CHARS)
    attrs[key] = !masked ? capText(redactSecretValues(sent)).text : `${text} ${cutNote(sent.length - read, sent.length)}`
  }
}

export function parseOtlpRequest(request: OtlpTracesRequest, opts: ParseOtlpOptions = {}): ParsedSpan[] {
  const out: ParsedSpan[] = []
  // First of all, so nothing below reads a field past the size limit
  // (otel-ingest.md, §Ingest caps the size of a text field).
  const { body, cuts, refused } = limitOtlpRequest(request)
  if (refused > 0) opts.onRefused?.(refused)
  // Before anything reads a span: every door calls this function, and every
  // sink reads what it returns (otel-ingest.md, §Ingest redacts database error
  // text and statement literals before anything is stored).
  const redact = opts.redact ?? ingestRedactionEnabled()
  const replaced = redact ? redactDbErrorsInRequest(body, opts.memory, cuts) : undefined
  for (const rs of body.resourceSpans ?? []) {
    const resourceAttrs = attrsToRecord(rs.resource?.attributes)
    // OTel spec requires SDKs to set `service.name`, but customised exporters
    // can omit it. Missing `service.name` routes to `service:unidentified`
    // in handleSpan + emits a once-per-session-per-project warning so the
    // diagnostic stays visible (issue #374). Silent drop is not an option.
    const rawServiceName = resourceAttrs['service.name']
    const resourceServiceNamePresent =
      typeof rawServiceName === 'string' && rawServiceName.length > 0
    const service = resourceServiceNamePresent
      ? (rawServiceName as string)
      : 'unidentified'
    // Resource-level k8s namespace (`k8s.namespace.name`), shared by every span on
    // this resource. The daemon scopes ingest to a project's declared namespaces.
    const k8sNamespace =
      typeof resourceAttrs['k8s.namespace.name'] === 'string' &&
      (resourceAttrs['k8s.namespace.name'] as string).length > 0
        ? (resourceAttrs['k8s.namespace.name'] as string)
        : undefined

    for (const ss of rs.scopeSpans ?? []) {
      for (const original of ss.spans ?? []) {
        const span = replaced?.get(original) ?? original
        const attrs = attrsToRecord(span.attributes)
        const cut = cuts.get(original)
        // Opentracing / Jaeger gRPC spans name the method in the operation name, not
        // rpc.* — recover it so the gRPC method fusion reaches them (#1427).
        const grpcFromName = grpcFromSpanName(attrs, span.name)
        // C# Grpc.AspNetCore serving spans are HTTP-shaped (http.route), not rpc —
        // recover the gRPC method from the route so the SERVER join reaches them (#1460).
        const grpcDerived = grpcFromName ?? grpcFromHttpRoute(attrs, span.kind)
        // SQL text is `db.statement` (semconv ≤ 1.10) or `db.query.text` (≥ 1.30,
        // the rename the current GORM/pg OTel plugins emit) — read both so a span
        // on the newer semconv still yields a table and columns.
        const dbSqlText =
          typeof attrs['db.statement'] === 'string'
            ? (attrs['db.statement'] as string)
            : typeof attrs['db.query.text'] === 'string'
              ? (attrs['db.query.text'] as string)
              : undefined
        const dbSystemName = normalizeDbSystem(attrs)
        // Read from the unmasked statement here, then mask: the table, the
        // columns and the pairing key never see the masked text.
        // A cut statement names neither: the part left out can hold a join.
        const wholeSql = cut && cut.statements.size > 0 ? undefined : dbSqlText
        const dbTableFromSql = wholeSql ? (tableFromSqlStatement(wholeSql) ?? undefined) : undefined
        const dbColumnsFromSql = wholeSql ? columnsFromSqlStatement(wholeSql) : undefined
        const dbStatementKey = dbSqlText !== undefined ? statementPairKey(dbSqlText) : undefined
        const asRead = cut ? { ...attrs } : attrs
        if (redact) maskStatementAttributes(attrs, ss.scope?.name)
        if (cut) capStatements(attrs, cut, asRead, redact && statementsAreMasked(asRead, ss.scope?.name))
        // The ORM's own resolved table, emitted directly as `db.sql.table` (old
        // semconv) or, for a relational system, `db.collection.name` (new semconv).
        // Ground truth — no SELECT*/join/CTE parse degradation. mongodb keeps
        // `db.collection.name` as its collection, never a table.
        const directDbTable =
          typeof attrs['db.sql.table'] === 'string'
            ? (attrs['db.sql.table'] as string)
            : dbSystemName !== 'mongodb' && typeof attrs['db.collection.name'] === 'string'
              ? (attrs['db.collection.name'] as string)
              : undefined
        const parsed: ParsedSpan = {
          service,
          resourceServiceNamePresent,
          k8sNamespace,
          traceId: span.traceId ?? '',
          spanId: span.spanId ?? '',
          parentSpanId: span.parentSpanId || undefined,
          name: span.name ?? '',
          kind: span.kind,
          startTimeUnixNano: span.startTimeUnixNano ?? '0',
          endTimeUnixNano: span.endTimeUnixNano ?? '0',
          startTimeIso: isoFromUnixNano(span.startTimeUnixNano),
          durationNanos: durationNanos(span.startTimeUnixNano, span.endTimeUnixNano),
          env: pickEnv(attrs, resourceAttrs),
          attributes: attrs,
          dbSystem: dbSystemName,
          dbName: typeof attrs['db.name'] === 'string' ? (attrs['db.name'] as string) : undefined,
          // The stable name current instrumentations emit; what it means per
          // engine is ingest's call (databaseNameFromNamespace, #2379).
          dbNamespace: typeof attrs['db.namespace'] === 'string' ? (attrs['db.namespace'] as string) : undefined,
          dbCollection:
            typeof attrs['db.collection.name'] === 'string'
              ? (attrs['db.collection.name'] as string)
              : typeof attrs['db.mongodb.collection'] === 'string'
                ? (attrs['db.mongodb.collection'] as string)
                : undefined,
          dbTable: directDbTable ?? dbTableFromSql,
          dbColumns: dbColumnsFromSql,
          ...(dbStatementKey !== undefined ? { dbStatementKey } : {}),
          prismaQuery:
            ss.scope?.name === PRISMA_SCOPE && span.name === PRISMA_DB_QUERY_SPAN && dbSystemName === undefined
              ? true
              : undefined,
          httpRoute:
            typeof attrs['http.route'] === 'string' ? (attrs['http.route'] as string) : undefined,
          httpMethod:
            typeof attrs['http.request.method'] === 'string'
              ? (attrs['http.request.method'] as string)
              : typeof attrs['http.method'] === 'string'
                ? (attrs['http.method'] as string)
                : undefined,
          messagingSystem:
            typeof attrs['messaging.system'] === 'string'
              ? (attrs['messaging.system'] as string)
              : undefined,
          messagingDestination: messagingDestinationOf(attrs),
          graphqlOperationName:
            typeof attrs['graphql.operation.name'] === 'string' &&
            (attrs['graphql.operation.name'] as string).length > 0
              ? (attrs['graphql.operation.name'] as string)
              : undefined,
          graphqlOperationType:
            typeof attrs['graphql.operation.type'] === 'string' &&
            (attrs['graphql.operation.type'] as string).length > 0
              ? (attrs['graphql.operation.type'] as string)
              : undefined,
          rpcSystem:
            typeof attrs['rpc.system'] === 'string' &&
            (attrs['rpc.system'] as string).length > 0
              ? (attrs['rpc.system'] as string)
              : grpcDerived
                ? 'grpc'
                : undefined,
          rpcService:
            typeof attrs['rpc.service'] === 'string' &&
            (attrs['rpc.service'] as string).length > 0
              ? (attrs['rpc.service'] as string)
              : grpcDerived?.rpcService,
          rpcMethod:
            typeof attrs['rpc.method'] === 'string' &&
            (attrs['rpc.method'] as string).length > 0
              ? (attrs['rpc.method'] as string)
              : grpcDerived?.rpcMethod,
          peerService:
            typeof attrs['peer.service'] === 'string' &&
            (attrs['peer.service'] as string).length > 0
              ? (attrs['peer.service'] as string)
              : undefined,
          peerHostname:
            typeof attrs['peer.hostname'] === 'string' &&
            (attrs['peer.hostname'] as string).length > 0
              ? (attrs['peer.hostname'] as string)
              : undefined,
          websocketChannel: websocketChannelOf(attrs),
          statusCode: span.status?.code,
          errorMessage: span.status?.message,
          ...mobileFieldsOf(attrs, resourceAttrs, span),
          ...messageEventCountOf(span.events),
          flagEvaluations: extractFlagEvaluations(span.events),
        }
        out.push(parsed)
      }
    }
  }
  return out
}

export interface OtelReceiver {
  app: FastifyInstance
  // Resolves once every span enqueued so far has been handed to opts.onSpan.
  // The daemon's stop() awaits it after closing the listener; tests use it too.
  flushPending: () => Promise<void>
  // Spans accepted but not yet applied: queued, plus any a handler is still on.
  pendingCount: () => number
  // Empty both queues and return pendingCount() as it was. A handler already
  // running can't be cancelled; this only stops the spans behind it.
  dropPending: () => number
}

/** The receiver plus its queue controls, as buildOtelReceiver returns it. */
export type OtelReceiverApp = FastifyInstance & Omit<OtelReceiver, 'app'>

// Lazy-loaded protobuf decoder for ExportTraceServiceRequest. The bundled
// .proto tree at packages/core/proto/ is shared with the gRPC receiver
// (ADR-020). Cached after first load so successive receiver builds reuse it.
let exportTraceServiceRequestType: protobuf.Type | null = null
let exportTraceServiceResponseType: protobuf.Type | null = null

function loadProtoRoot(
  service = 'opentelemetry/proto/collector/trace/v1/trace_service.proto',
): protobuf.Root {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const protoRoot = path.resolve(here, '..', 'proto')
  const root = new protobuf.Root()
  root.resolvePath = (_origin, target) => path.resolve(protoRoot, target)
  root.loadSync(service, { keepCase: true })
  return root
}

function loadProtobufDecoder(): protobuf.Type {
  if (exportTraceServiceRequestType) return exportTraceServiceRequestType
  const root = loadProtoRoot()
  exportTraceServiceRequestType = root.lookupType(
    'opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest',
  )
  return exportTraceServiceRequestType
}

function loadProtobufResponseEncoder(): protobuf.Type {
  if (exportTraceServiceResponseType) return exportTraceServiceResponseType
  const root = loadProtoRoot()
  exportTraceServiceResponseType = root.lookupType(
    'opentelemetry.proto.collector.trace.v1.ExportTraceServiceResponse',
  )
  return exportTraceServiceResponseType
}

// Empty-partial-success response, encoded once and cached — the hot path where
// every span was accepted. Caching the bytes avoids re-running the protobuf
// encoder per request.
let cachedProtobufResponseBody: Buffer | null = null

// `rejected` omitted / 0 → the cached empty `ExportTraceServiceResponse`
// ("everything accepted"). A positive `rejected` (the #881 unrouted-batch path)
// encodes a populated `partial_success` — not cached, since the count and
// message vary per batch. The proto is loaded `keepCase`, so the field names
// stay snake_case (`partial_success`, `rejected_spans`, `error_message`).
function encodeProtobufResponseBody(rejected?: number, message?: string): Buffer {
  const Type = loadProtobufResponseEncoder()
  if (!rejected) {
    if (cachedProtobufResponseBody) return cachedProtobufResponseBody
    // `partial_success` left unset = empty submessage = "everything accepted".
    const msg = Type.create({})
    cachedProtobufResponseBody = Buffer.from(Type.encode(msg).finish())
    return cachedProtobufResponseBody
  }
  const msg = Type.fromObject({
    partial_success: { rejected_spans: rejected, error_message: message ?? '' },
  })
  return Buffer.from(Type.encode(msg).finish())
}

async function decodeProtobufBody(buf: Buffer): Promise<OtlpTracesRequest> {
  const Type = loadProtobufDecoder()
  // Decode keeps the proto field names verbatim (keepCase: true), matching the
  // GrpcExportRequest shape that reshapeGrpcRequest already understands.
  // toObject() options mirror the gRPC receiver's proto-loader config
  // (otel-grpc.ts: longs: String, enums: Number, bytes left as Buffers) so
  // both protobuf paths hand reshapeGrpcRequest the identical shape. The old
  // .toJSON() here rendered bytes as base64 strings (bytesToHex returned ''
  // → empty trace/span IDs) and enums as name strings ("SPAN_KIND_CLIENT"
  // never matches the numeric mint gate) — every http/protobuf span was
  // accepted and then silently minted nothing (#468).
  const decoded = Type.toObject(Type.decode(buf), {
    longs: String,
    enums: Number,
  }) as Record<string, unknown>
  return reshapeGrpcRequest(decoded as never)
}

// The logs service's own types, for `/v1/logs`. Loaded on the first protobuf batch.
let logsProtoRoot: protobuf.Root | null = null
function logsType(name: string): protobuf.Type {
  logsProtoRoot ??= loadProtoRoot('opentelemetry/proto/collector/logs/v1/logs_service.proto')
  return logsProtoRoot.lookupType(`opentelemetry.proto.collector.logs.v1.${name}`)
}

function decodeProtobufLogs(buf: Buffer): OtlpLogsRequest {
  const Type = logsType('ExportLogsServiceRequest')
  return reshapeLogsRequest(Type.toObject(Type.decode(buf), { longs: String }) as never)
}

function encodeProtobufLogsResponse(rejected: number, message: string | undefined): Buffer {
  const Type = logsType('ExportLogsServiceResponse')
  const partial = rejected > 0 ? { partial_success: { rejected_log_records: rejected, error_message: message ?? '' } } : {}
  return Buffer.from(Type.encode(Type.fromObject(partial)).finish())
}

// The OTLP/HTTP spec allows a request body to be gzip-compressed, and the
// standard OpenTelemetry Collector's OTLP exporter does so by default
// (`Content-Encoding: gzip`). The receiver must undo that before the body ever
// reaches the JSON parser or the protobuf decoder — otherwise a compressed
// batch is unparseable garbage and every "bring your own collector" deployment
// silently fails to ingest. Returns the zlib transform stream for a supported
// encoding, or null for `identity` / absent / anything we don't decode (which
// then flows through untouched, exactly as before). `deflate` rides alongside
// gzip since it's the same one-liner; `x-gzip` is the legacy alias some proxies
// still emit. gRPC needs nothing here — @grpc/grpc-js decompresses at the
// transport layer before `call.request` is ever materialized.
function decompressorForEncoding(encoding: string): Transform | null {
  switch (encoding) {
    case 'gzip':
    case 'x-gzip':
      return zlib.createGunzip()
    case 'deflate':
      return zlib.createInflate()
    default:
      return null
  }
}

export async function buildOtelReceiver(
  opts: BuildOtelReceiverOptions,
): Promise<OtelReceiverApp> {
  const app = Fastify({
    logger: false,
    bodyLimit: opts.bodyLimit ?? 16 * 1024 * 1024,
  })

  // Decompress a `Content-Encoding: gzip` (or `deflate`) body before Fastify's
  // content-type parser runs, so the JSON parser and the protobuf decoder both
  // see plaintext and the rest of the receiver stays oblivious to compression.
  // Streaming (not buffer-then-inflate) so the content-type parser's bodyLimit
  // is enforced on the *decompressed* bytes — a decompression bomb is capped at
  // the same 16 MB ceiling an uncompressed batch is. A truncated or garbage
  // body makes the zlib stream emit `error`, which Fastify turns into a clean
  // 400 (the same shape a bad protobuf body gets); it never throws past the
  // receiver or back-pressures the sender. An uncompressed request carries no
  // `Content-Encoding`, so the hook is a pure pass-through and that path is
  // byte-for-byte unchanged.
  app.addHook('preParsing', (req, _reply, payload, done) => {
    const encoding = (req.headers['content-encoding'] ?? '')
      .toString()
      .trim()
      .toLowerCase()
    if (encoding === '' || encoding === 'identity') {
      done(null, payload)
      return
    }
    const decompressor = decompressorForEncoding(encoding)
    if (!decompressor) {
      // An encoding we don't decode (e.g. `br`). Leave the body untouched — the
      // content-type parser fails it just as it did before, no new behavior.
      done(null, payload)
      return
    }
    // Fastify checks the bytes it reads off the body stream against the
    // `Content-Length` header. After decompression that count is the *plaintext*
    // length, which never matches the compressed `Content-Length` — so Fastify
    // would reject every batch with FST_ERR_CTP_INVALID_CONTENT_LENGTH unless
    // the transformed stream reports how many *encoded* (wire) bytes it
    // consumed. Track the source's byte count and expose it as
    // `receivedEncodedLength`, the property Fastify reads for that comparison
    // (mirrors @fastify/compress).
    const tracked = decompressor as Transform & { receivedEncodedLength?: number }
    tracked.receivedEncodedLength = 0
    payload.on('data', (chunk: Buffer) => {
      tracked.receivedEncodedLength = (tracked.receivedEncodedLength ?? 0) + chunk.length
    })
    // Forward a source read error onto the decompressor so the failure travels
    // the same path a decode error does, rather than surfacing as an unhandled
    // stream error that could dark the daemon.
    payload.on('error', (err) => decompressor.destroy(err))
    payload.pipe(decompressor)
    done(null, decompressor)
  })

  // ADR-073 §4 — bearer on `/v1/traces`. `/health` stays unauthenticated via
  // the default suffix list (the CI smoke and supervisors lean on it for
  // liveness probes).
  //
  // A rejected OTLP POST is a silent failure on the sender's side — the app
  // gets a bare 401 and its telemetry vanishes, so the operator sees an empty
  // OBSERVED layer with no clue why. Emit a server-side warning when that
  // happens, rate-limited to one line per interval so a chatty misconfigured
  // exporter (they retry hard) can't flood the log. The plain REST 401 path
  // stays quiet — that surface leaves this hook unset.
  const REJECT_WARN_INTERVAL_MS = 60_000
  let lastRejectWarnAt = 0
  const warnRejectedOtlp = (): void => {
    const now = Date.now()
    if (now - lastRejectWarnAt < REJECT_WARN_INTERVAL_MS) return
    lastRejectWarnAt = now
    console.warn(
      '[neatd] rejecting OTLP spans on /v1/traces — missing or invalid bearer token (set NEAT_OTEL_TOKEN on the instrumented app)',
    )
  }
  mountBearerAuth(app, {
    token: opts.authToken,
    previous: opts.previousAuthToken,
    trustProxy: opts.trustProxy,
    onReject: warnRejectedOtlp,
  })

  // Non-blocking ingest (ADR-033). The receiver replies 200 OK as soon as the
  // body is parsed; mutation runs through this queue, drained on the next tick.
  // OTel SDK exporters retry on timeout, so blocking ingest produces observable
  // backpressure on the system being observed — ambient observation requires no
  // observable effect.
  const queue: ParsedSpan[] = []
  let draining = false
  // Spans a handler has taken off a queue and not yet finished with.
  let inFlight = 0
  let drainPromise: Promise<void> = Promise.resolve()

  const drain = async (): Promise<void> => {
    if (draining) return
    draining = true
    try {
      while (queue.length > 0) {
        const span = queue.shift()!
        inFlight++
        try {
          await opts.onSpan(span)
        } catch (err) {
          console.warn(`[neat] otel handler error: ${(err as Error).message}`)
        } finally {
          inFlight--
        }
      }
    } finally {
      draining = false
    }
  }

  const enqueue = (spans: ParsedSpan[]): void => {
    if (spans.length === 0) return
    for (const s of spans) queue.push(s)
    // Schedule on the next tick so the 200 response is on the wire before any
    // mutation runs. Each call gets its own promise so flushPending() can wait
    // on the latest drain cycle. The batch is applied after its request is over,
    // so it is counted as work until the queue it joined has drained (cpu-hold.ts).
    const applied = cpuHold.begin('telemetry')
    drainPromise = drainPromise.then(() => drain()).finally(applied)
  }

  // Per-project queue is reusable across the project-scoped route — the
  // project name rides in the URL, not on the span. Drain semantics mirror
  // the global queue so flushPending() captures both.
  const projectQueue: Array<{ project: string; span: ParsedSpan }> = []
  let projectDraining = false
  let projectDrainPromise: Promise<void> = Promise.resolve()
  const drainProject = async (): Promise<void> => {
    if (projectDraining) return
    projectDraining = true
    try {
      while (projectQueue.length > 0) {
        const { project, span } = projectQueue.shift()!
        inFlight++
        try {
          if (opts.onProjectSpan) {
            await opts.onProjectSpan(project, span)
          } else {
            await opts.onSpan(span)
          }
        } catch (err) {
          console.warn(`[neat] otel handler error: ${(err as Error).message}`)
        } finally {
          inFlight--
        }
      }
    } finally {
      projectDraining = false
    }
  }
  const enqueueProject = (project: string, spans: ParsedSpan[]): void => {
    if (spans.length === 0) return
    for (const s of spans) projectQueue.push({ project, span: s })
    const applied = cpuHold.begin('telemetry')
    projectDrainPromise = projectDrainPromise.then(() => drainProject()).finally(applied)
  }

  // One-time-per-service-name deprecation warning for spans landing on the
  // bare `/v1/traces` endpoint. Under one daemon per project (ADR-096) that
  // route is the project's own ingest path and needs no migration, so the
  // warning is gated on whether this receiver actually offers project-scoped
  // routing: only a receiver wired with `onProjectSpan` (the multi-project
  // daemon that mounts `/projects/<name>/v1/traces`) has somewhere to migrate
  // an exporter to. A single-project receiver leaves the gate closed and never
  // nags. Still once-per-name so a long-running daemon doesn't flood stderr
  // while an operator migrates.
  const offersProjectRouting = opts.onProjectSpan !== undefined
  const legacyEndpointWarned = new Set<string>()
  function warnLegacyEndpoint(serviceName: string): void {
    if (!offersProjectRouting) return
    if (legacyEndpointWarned.has(serviceName)) return
    legacyEndpointWarned.add(serviceName)
    console.warn(
      `[neatd] received span on the global endpoint; migrate OTEL_EXPORTER_OTLP_TRACES_ENDPOINT to /projects/<name>/v1/traces (service.name="${serviceName}").`,
    )
  }

  // Shared body-decode + content-negotiation. Both `/v1/traces` and
  // `/projects/:project/v1/traces` go through this so the protobuf/JSON
  // dispatch stays in one place.
  async function readOtlpBody<T = OtlpTracesRequest>(
    req: import('fastify').FastifyRequest,
    decode: (buf: Buffer) => T | Promise<T> = decodeProtobufBody as (buf: Buffer) => Promise<T>,
  ): Promise<
    | { ok: true; body: T; flavor: 'json' | 'protobuf' }
    | { ok: false; code: 400 | 415; error: string }
  > {
    const ct = (req.headers['content-type'] ?? '').toString().split(';')[0]!.trim().toLowerCase()
    if (ct === 'application/x-protobuf') {
      try {
        const body = await decode(req.body as Buffer)
        return { ok: true, body, flavor: 'protobuf' }
      } catch (err) {
        return { ok: false, code: 400, error: `protobuf decode failed: ${(err as Error).message}` }
      }
    }
    if (!ct || ct === 'application/json') {
      return { ok: true, body: (req.body ?? {}) as T, flavor: 'json' }
    }
    return { ok: false, code: 415, error: `unsupported content-type: ${ct}` }
  }

  function sendOtlpSuccess(reply: import('fastify').FastifyReply, flavor: 'json' | 'protobuf'): unknown {
    if (flavor === 'protobuf') {
      const buf = encodeProtobufResponseBody()
      return reply
        .code(200)
        .header('content-type', 'application/x-protobuf')
        .send(buf)
    }
    return reply
      .code(200)
      .header('content-type', 'application/json')
      .send({ partialSuccess: {} })
  }

  // #881 — a 200 that honestly reports dropped spans. Still a 200 (the OTLP
  // non-blocking discipline holds and the exporter isn't back-pressured), but
  // `partialSuccess.rejectedSpans` + `errorMessage` are populated so an exporter
  // aimed at a service this daemon can't place stops looking healthy. Encoding
  // stays symmetric with the request: protobuf in → protobuf out, JSON in → JSON
  // out (the OTLP spec requires it, per §HTTP receiver supports JSON and
  // protobuf).
  function sendOtlpPartial(
    reply: import('fastify').FastifyReply,
    flavor: 'json' | 'protobuf',
    rejected: number,
    message: string | undefined,
  ): unknown {
    if (flavor === 'protobuf') {
      const buf = encodeProtobufResponseBody(rejected, message)
      return reply
        .code(200)
        .header('content-type', 'application/x-protobuf')
        .send(buf)
    }
    return reply
      .code(200)
      .header('content-type', 'application/json')
      .send({ partialSuccess: { rejectedSpans: rejected, errorMessage: message } })
  }

  // Buffer application/x-protobuf bodies as raw bytes; the route handler
  // decodes them via the bundled .proto tree (ADR-020).
  app.addContentTypeParser(
    'application/x-protobuf',
    { parseAs: 'buffer', bodyLimit: opts.bodyLimit ?? 16 * 1024 * 1024 },
    (_req, body, done) => {
      done(null, body)
    },
  )

  app.get('/health', async () => ({ ok: true }))

  // The receiver's error-span writes, before the reply. Storing an incident is
  // not a precondition for accepting the batch (ruled by Deniz 2026-11-15, #1678):
  // the writer holds a sink failure for retry itself, and anything else that stops
  // one incident is counted as lost. Either way the whole batch is enqueued.
  const writeErrorSpans = async (
    spans: ParsedSpan[],
    write: (span: ParsedSpan) => Promise<void>,
    project = UNRESOLVED_INCIDENT_PROJECT,
  ): Promise<void> => {
    for (const span of spans) {
      if (span.statusCode !== 2) continue
      try {
        await write(span)
      } catch (err) {
        incidentRetry.lost(project, err)
      }
    }
  }

  app.post('/v1/traces', async (req, reply) => {
    // Legacy global endpoint. Spans land here when an OTel exporter hasn't
    // migrated to the project-scoped URL yet (issue #367); the daemon still
    // routes by `service.name` against the registry. Per-service-name
    // deprecation warning fires once so an operator notices without their
    // stderr flooding.
    const result = await readOtlpBody(req)
    if (!result.ok) {
      return reply.code(result.code).send({ error: result.error })
    }
    let refused = 0
    const spans = parseOtlpRequest(result.body, { onRefused: (n) => (refused = n) })
    for (const s of spans) warnLegacyEndpoint(s.service)
    if (opts.onErrorSpanSync) await writeErrorSpans(spans, opts.onErrorSpanSync)
    enqueue(spans)
    // #881 — the routing decision runs off the queue (above), so by reply time
    // we don't yet know a span will be dropped. Ask the pure classifier now:
    // if any span in the batch belongs to no project this daemon hosts, report
    // it as `partialSuccess.rejectedSpans` rather than a bare "all accepted".
    // The async `onSpan` path still drops those spans and writes the unrouted
    // ledger; this only makes the reply honest. Spans stay enqueued regardless,
    // so a routable span in a mixed batch still lands.
    if (opts.classifyBareRoutability) {
      const { rejected, message } = opts.classifyBareRoutability(spans)
      if (rejected > 0) {
        const why = refused > 0 ? `${message ?? ''} ${refusedMessage(refused)}`.trim() : message
        return sendOtlpPartial(reply, result.flavor, rejected + refused, why)
      }
    }
    if (refused > 0) return sendOtlpPartial(reply, result.flavor, refused, refusedMessage(refused))
    return sendOtlpSuccess(reply, result.flavor)
  })

  // Project-scoped route (issue #367). The URL `:project` carries the routing
  // key, sidestepping the `service.name`-against-registry heuristic the legacy
  // path uses. Spans get dispatched into the named project's ingest path
  // directly; `OTEL_SERVICE_NAME` regains its proper semantic role of naming
  // the ServiceNode inside the one project the URL already picked.
  app.post<{ Params: { project: string } }>('/projects/:project/v1/traces', async (req, reply) => {
    const project = req.params.project
    // #881 — an exporter aimed at a project this receiver doesn't serve gets an
    // honest 404, not a 200 that drops the batch. The bare `/v1/traces` route
    // stays lenient (it routes by service.name); the project-scoped URL is an
    // explicit assertion, so a wrong name is a real error worth surfacing.
    if (opts.isProjectRegistered && !opts.isProjectRegistered(project)) {
      return reply.code(404).send({ error: 'project not found', project })
    }
    const result = await readOtlpBody(req)
    if (!result.ok) {
      return reply.code(result.code).send({ error: result.error })
    }
    let refused = 0
    const spans = parseOtlpRequest(result.body, { onRefused: (n) => (refused = n) })
    const projectWriter = opts.onProjectErrorSpanSync
    if (projectWriter) await writeErrorSpans(spans, (span) => projectWriter(project, span), project)
    else if (opts.onErrorSpanSync) await writeErrorSpans(spans, opts.onErrorSpanSync, project)
    enqueueProject(project, spans)
    if (refused > 0) return sendOtlpPartial(reply, result.flavor, refused, refusedMessage(refused))
    return sendOtlpSuccess(reply, result.flavor)
  })

  // Mobile crashes and handled errors sent as log records (otel-logs.ts, neat#2337).
  // Each becomes an incident through the writer an ERROR span uses, before the
  // reply. Nothing is enqueued, so no log ever mutates the graph.
  const receiveLogs = async (
    req: import('fastify').FastifyRequest,
    reply: import('fastify').FastifyReply,
    write: ((span: ParsedSpan) => Promise<void>) | undefined,
    project?: string,
  ): Promise<unknown> => {
    const result = await readOtlpBody<OtlpLogsRequest>(req, decodeProtobufLogs)
    if (!result.ok) return reply.code(result.code).send({ error: result.error })
    const { traces, rejected: refused } = mobileErrorsFromLogs(result.body)
    const spans = parseOtlpRequest(traces)
    if (write) await writeErrorSpans(spans, write, project)
    const unrouted = project === undefined ? opts.classifyBareRoutability?.(spans) : undefined
    const rejected = refused + (write ? (unrouted?.rejected ?? 0) : spans.length)
    const message = refused > 0 ? LOGS_REFUSED_MESSAGE : (unrouted?.message ?? 'this receiver records no incidents')
    if (result.flavor === 'protobuf') {
      return reply
        .code(200)
        .header('content-type', 'application/x-protobuf')
        .send(encodeProtobufLogsResponse(rejected, message))
    }
    return reply
      .code(200)
      .header('content-type', 'application/json')
      .send({ partialSuccess: rejected > 0 ? { rejectedLogRecords: rejected, errorMessage: message } : {} })
  }

  app.post('/v1/logs', (req, reply) => receiveLogs(req, reply, opts.onErrorSpanSync))

  app.post<{ Params: { project: string } }>('/projects/:project/v1/logs', async (req, reply) => {
    const project = req.params.project
    if (opts.isProjectRegistered && !opts.isProjectRegistered(project)) {
      return reply.code(404).send({ error: 'project not found', project })
    }
    const projectWriter = opts.onProjectErrorSpanSync
    return receiveLogs(req, reply, projectWriter ? (span) => projectWriter(project, span) : opts.onErrorSpanSync, project)
  })

  // Attach flushPending so tests can wait for the queue without exporting a
  // separate handle. The cast goes through `unknown` because Fastify's typing
  // is parameterised over the raw server type and the simple intersection
  // confuses TS's structural narrowing.
  const decorated = app as unknown as OtelReceiverApp
  decorated.flushPending = async () => {
    // Settle both drain chains, then loop until both queues are fully empty
    // (a span enqueued mid-flush would otherwise be missed).
    while (queue.length > 0 || draining || projectQueue.length > 0 || projectDraining) {
      await Promise.all([drainPromise, projectDrainPromise])
    }
  }
  decorated.pendingCount = () => queue.length + projectQueue.length + inFlight
  decorated.dropPending = () => {
    const n = decorated.pendingCount()
    queue.length = 0
    projectQueue.length = 0
    return n
  }
  return decorated
}

// How far the OTLP receiver steps before giving up, and the stride between
// candidate ports. Matches the orchestrator's triple allocator (8 attempts,
// stride 1) so the daemon's own bind and the pre-spawn allocation reach the
// same free port under the same contention.
const OTLP_STEP_ATTEMPTS = 8
const OTLP_STEP_STRIDE = 1

// Bind an OTLP receiver, stepping to the next free port when the requested one
// is held (daemon.md §Binding — a held OTLP port steps, it does not crash the
// daemon; project-daemon §3). The REST port is the daemon's identity and stays
// fatal on collision, but every OTLP consumer resolves the port dynamically
// from `daemon.json` `ports.otlp`, so stepping the receiver and recording the
// port it actually bound keeps the OBSERVED layer alive instead of darking the
// whole daemon on a foreign collector holding `:4318`. Returns the bound
// address (host:port); callers read the real port back from it. A requested
// port of `0` means "let the kernel pick a free one" — no collision is
// possible, so no stepping happens. Non-`EADDRINUSE` failures (permission
// denied) and an exhausted step window propagate to the caller unchanged.
export async function listenSteppingOtlp(
  app: FastifyInstance,
  requestedPort: number,
  host: string,
): Promise<string> {
  let port = requestedPort
  for (let attempt = 0; ; attempt++) {
    try {
      return await app.listen({ port, host })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      const canStep =
        requestedPort !== 0 && code === 'EADDRINUSE' && attempt < OTLP_STEP_ATTEMPTS - 1
      if (!canStep) throw err
      console.warn(
        `otel: OTLP port ${port} is in use, stepping to ${port + OTLP_STEP_STRIDE}`,
      )
      port += OTLP_STEP_STRIDE
    }
  }
}

export function logSpanHandler(span: ParsedSpan): void {
  const parent = span.parentSpanId ? span.parentSpanId.slice(0, 8) : '<root>'
  const status = span.statusCode === 2 ? 'ERROR' : 'OK'
  const db = span.dbSystem ? ` db=${span.dbSystem}/${span.dbName ?? '?'}` : ''
  console.log(
    `otel: ${span.service} ${span.name} parent=${parent} status=${status}${db}`,
  )
}
