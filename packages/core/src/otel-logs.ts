import { createHash } from 'node:crypto'
import {
  isMobileOs,
  reshapeGrpcAttributes,
  bytesToHex,
  nanosToString,
  type GrpcKeyValue,
  type OtlpAnyValue,
  type OtlpKeyValue,
  type OtlpSpan,
  type OtlpTracesRequest,
} from './otlp-wire.js'

// The one thing `/v1/logs` accepts today: a mobile app's crash or handled error,
// which OTel's mobile convention and Expo's SDK send as a log record rather than a
// span (otel-ingest.md §A sibling `/v1/logs` receiver, neat#2337). Each one is
// rewritten as the ERROR span the receiver's incident writer already reads. Wire
// shapes in, wire shapes out: nothing here touches the graph.

export interface OtlpLogRecord {
  timeUnixNano?: string
  observedTimeUnixNano?: string
  eventName?: string
  body?: OtlpAnyValue
  attributes?: OtlpKeyValue[]
  traceId?: string
  spanId?: string
}

export interface OtlpLogsRequest {
  resourceLogs?: {
    resource?: { attributes?: OtlpKeyValue[] }
    scopeLogs?: { logRecords?: OtlpLogRecord[] }[]
  }[]
}

// `app.crash` and `exception`: @opentelemetry/semantic-conventions 1.45.0, event
// names. `js.exception` and `native.exception`: expo-app-metrics, sent by expo-observe
// 58.1.2 in the `event.name` attribute.
const EXCEPTION_EVENTS = new Set(['app.crash', 'exception', 'js.exception', 'native.exception'])

export const LOGS_REFUSED_MESSAGE =
  'NEAT reads only exceptions from a mobile app (os.name ios, ipados or android) on /v1/logs; other log records are not stored'

export function mobileErrorsFromLogs(body: OtlpLogsRequest): { traces: OtlpTracesRequest; rejected: number } {
  let rejected = 0
  const resourceSpans: NonNullable<OtlpTracesRequest['resourceSpans']> = []
  for (const { resource, scopeLogs } of body.resourceLogs ?? []) {
    const spans: OtlpSpan[] = []
    for (const record of (scopeLogs ?? []).flatMap((s) => s.logRecords ?? [])) {
      if (isMobileException(record, resource?.attributes)) spans.push(asErrorSpan(record, resource?.attributes))
      else rejected++
    }
    if (spans.length > 0) resourceSpans.push({ resource, scopeSpans: [{ spans }] })
  }
  return { traces: { resourceSpans }, rejected }
}

function stringAttr(attrs: OtlpKeyValue[] | undefined, key: string): string | undefined {
  return attrs?.find((a) => a.key === key)?.value?.stringValue
}

function isMobileException(record: OtlpLogRecord, resource: OtlpKeyValue[] | undefined): boolean {
  if (!isMobileOs(stringAttr(record.attributes, 'os.name') ?? stringAttr(resource, 'os.name'))) return false
  const event = record.eventName || stringAttr(record.attributes, 'event.name')
  return (
    (event !== undefined && EXCEPTION_EVENTS.has(event)) ||
    (record.attributes ?? []).some((a) => a.key.startsWith('exception.'))
  )
}

// The ids come from a hash of the record, so a re-delivered batch is one incident
// and two records written inside one span stay two. The error goes on an `exception`
// event, where a server's does, so a rule on exception events holds for it too
// (redaction before anything is stored, neat#2384).
function asErrorSpan(record: OtlpLogRecord, resource: OtlpKeyValue[] | undefined): OtlpSpan {
  const time = [record.timeUnixNano, record.observedTimeUnixNano].find((t) => t && t !== '0') ?? '0'
  const { observedTimeUnixNano: _seenAt, ...identity } = record
  const hash = createHash('sha256').update(JSON.stringify([resource ?? [], identity])).digest('hex')
  const isException = (a: OtlpKeyValue): boolean => a.key.startsWith('exception.')
  const attributes = (record.attributes ?? []).filter((a) => !isException(a))
  const exception = (record.attributes ?? []).filter(isException)
  const name = record.eventName || stringAttr(record.attributes, 'event.name') || 'exception'
  // A record with no exception.message says what happened in its body, else only
  // in its event name.
  if (stringAttr(exception, 'exception.message') === undefined) {
    exception.push({ key: 'exception.message', value: { stringValue: record.body?.stringValue || name } })
  }
  return {
    traceId: record.traceId || hash.slice(0, 32),
    spanId: hash.slice(32, 48),
    ...(record.spanId ? { parentSpanId: record.spanId } : {}),
    name,
    kind: 1,
    startTimeUnixNano: time,
    endTimeUnixNano: time,
    attributes,
    events: [{ name: 'exception', timeUnixNano: time, attributes: exception }],
    status: { code: 2 },
  }
}

interface GrpcLogRecord {
  time_unix_nano?: string | number
  observed_time_unix_nano?: string | number
  event_name?: string
  body?: GrpcKeyValue['value']
  attributes?: GrpcKeyValue[]
  trace_id?: Uint8Array
  span_id?: Uint8Array
}

export interface GrpcLogsRequest {
  resource_logs?: {
    resource?: { attributes?: GrpcKeyValue[] }
    scope_logs?: { log_records?: GrpcLogRecord[] }[]
  }[]
}

/** The protobuf decode (snake_case, bytes) onto the JSON shape above. */
export function reshapeLogsRequest(req: GrpcLogsRequest): OtlpLogsRequest {
  return {
    resourceLogs: (req.resource_logs ?? []).map((rl) => ({
      resource: { attributes: reshapeGrpcAttributes(rl.resource?.attributes) },
      scopeLogs: (rl.scope_logs ?? []).map((sl) => ({
        logRecords: (sl.log_records ?? []).map((r) => ({
          timeUnixNano: nanosToString(r.time_unix_nano),
          observedTimeUnixNano: nanosToString(r.observed_time_unix_nano),
          eventName: r.event_name,
          body: reshapeGrpcAttributes([{ key: 'body', value: r.body }])[0]?.value,
          attributes: reshapeGrpcAttributes(r.attributes),
          traceId: bytesToHex(r.trace_id),
          spanId: bytesToHex(r.span_id),
        })),
      })),
    })),
  }
}
