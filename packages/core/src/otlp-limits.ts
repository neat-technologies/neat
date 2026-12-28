import { isDbErrorType, MAX_STATEMENT_CHARS } from '@neat.is/types/redact'
import { redactSecretValues } from './credential-scrub.js'
import type { OtlpAnyValue, OtlpEvent, OtlpKeyValue, OtlpSpan, OtlpTracesRequest } from './otlp-wire.js'
import { capStack, capText, IDENTITY_KEYS, isOver, MAX_FIELD_CHARS, unchangedStart, type Capped } from './text-cap.js'

// Size limits on the text a span carries (otel-ingest.md, §Ingest caps the size
// of a text field and the exception events on a span). Runs first in
// parseOtlpRequest, before the redaction, so nothing reads or stores a field
// longer than this. Free text is cut and says so; an identity is never cut, since
// a cut name would make a node that doesn't exist, so its span is refused.

/** The most exception events one span keeps. */
export const MAX_EXCEPTION_EVENTS = 128

export const STATEMENT_KEYS = ['db.statement', 'db.query.text'] as const
/** Span attributes that carry an error's text. */
export const SPAN_TEXT_KEYS = ['grpc.error_message', 'rpc.grpc.status_message'] as const
const STACK_KEY = 'exception.stacktrace'

/** Attributes ingest reads as text, or only compares. Over the limit they are cut. */
export const TEXT_KEYS: ReadonlySet<string> = new Set([
  ...STATEMENT_KEYS,
  STACK_KEY,
  'exception.message',
  ...SPAN_TEXT_KEYS,
  'http.response.header.content_type',
  'message.type',
  'rpc.message.type',
])

/** What was cut from one span, for the redaction and the statement reader that run next. */
export interface SpanCut {
  /** Whether an exception event's text, or the status message, was cut. */
  errorText: boolean
  /** Whether a dropped event was a database error's. */
  droppedDbError: boolean
  /** The note each cut stack trace carries, by its event. */
  stackNotes: Map<OtlpEvent, string>
  /** Each cut message, and each dropped database error's, as sent and up to the limit. */
  asSent: string[]
  /** Each statement attribute over the limit, as sent. */
  statements: Map<string, string>
}

export interface LimitedRequest {
  body: OtlpTracesRequest
  cuts: Map<OtlpSpan, SpanCut>
  /** Spans refused for an oversized identity. */
  refused: number
}

export interface OtlpLimitCounts {
  fieldsCut: number
  charactersLeftOut: number
  exceptionEventsDropped: number
  spansRefused: number
}

const LOG_EVERY_MS = 60_000

/** What the limits have done since the process started. Counts only, never content. */
export class OtlpLimitCounter {
  private counts: OtlpLimitCounts = { fieldsCut: 0, charactersLeftOut: 0, exceptionEventsDropped: 0, spansRefused: 0 }
  private loggedAt: number | undefined
  constructor(
    private readonly log: (line: string) => void = (line) => console.warn(line),
    private readonly now: () => number = Date.now,
  ) {}
  add(more: OtlpLimitCounts): void {
    if (more.fieldsCut + more.exceptionEventsDropped + more.spansRefused === 0) return
    for (const k of Object.keys(more) as Array<keyof OtlpLimitCounts>) this.counts[k] += more[k]
    const now = this.now()
    if (this.loggedAt !== undefined && now - this.loggedAt < LOG_EVERY_MS) return
    this.loggedAt = now
    const c = this.counts
    this.log(
      `[neat] OTLP size limits, since start: ${c.fieldsCut} text field(s) cut, ${c.exceptionEventsDropped} exception event(s) dropped, ` +
        `${c.spansRefused} span(s) refused for a name or id over ${MAX_FIELD_CHARS} characters; counted on /health`,
    )
  }
  health(): OtlpLimitCounts {
    return { ...this.counts }
  }
}

export const otlpLimits = new OtlpLimitCounter()

/** What a sender is told about the spans refused from its request. */
export function refusedMessage(refused: number): string {
  return `${refused} ${refused === 1 ? 'span was' : 'spans were'} refused: a name, id or address is over ${MAX_FIELD_CHARS} characters.`
}

// Everything below, and every reader after it, reads the span these return, so each
// field's type is settled here and nowhere else. A text is a text whichever field it
// came in. An object where the wire has a single value can't be read: it is dropped, or
// refuses the span when it stands for an identity. They return what they were handed
// when there is nothing to settle.

const isObject = (v: unknown): boolean => typeof v === 'object' && v !== null
const unset = (v: unknown): boolean => v === undefined || v === null
const textOrUnset = (v: unknown): boolean => unset(v) || typeof v === 'string'
// Longer than any number or enum name the wire carries.
const MAX_NUMBER_CHARS = 64
// A time or an enum: a number, or its digits or name as text.
const numberOrUnset = (v: unknown): boolean => unset(v) || typeof v === 'number' || (typeof v === 'string' && v.length <= MAX_NUMBER_CHARS)

// A time as the wire has it. OpenTelemetry JS 0.44 sends one as its two 32-bit halves. Any
// other object stays as it is, and the span is refused for it.
function typedTime(v: string | undefined): string | undefined {
  if (!isObject(v)) return v
  const { low, high } = v as unknown as { low?: unknown; high?: unknown }
  if (!Number.isInteger(low) || !Number.isInteger(high)) return v
  return String((BigInt((high as number) >>> 0) << 32n) | BigInt((low as number) >>> 0))
}

/** The objects of a list, or none when it isn't one. */
function list<T>(v: readonly T[] | undefined): T[] {
  return Array.isArray(v) ? (v.every(isObject) ? v : v.filter(isObject)) : []
}

function mapSame<T>(from: T[], to: (v: T) => T): T[] {
  let changed = false
  const out = from.map((v) => {
    const next = to(v)
    if (next !== v) changed = true
    return next
  })
  return changed ? out : from
}

const SCALARS = ['stringValue', 'boolValue', 'intValue', 'doubleValue'] as const
const MAX_ARRAY_DEPTH = 16

/** An attribute's value, holding one field of its own type, or null when it can't be read. */
function typedValue(v: OtlpAnyValue | null | undefined, depth = 0): OtlpAnyValue | null {
  if (v === undefined || v === null) return {}
  if (!isObject(v)) return null
  const set = SCALARS.filter((k) => !unset(v[k]))
  const field = set[0]
  if (field) {
    const value: unknown = v[field]
    if (isObject(value)) return null
    if (typeof value === 'string' && field !== 'stringValue' && (field !== 'intValue' || value.length > MAX_NUMBER_CHARS)) return { stringValue: value }
    if (typeof value !== 'string' && field === 'stringValue') return { stringValue: String(value) }
    return set.length === 1 && unset(v.arrayValue) ? v : ({ [field]: value } as OtlpAnyValue)
  }
  const array = v.arrayValue
  if (!array || unset(array.values)) return v
  if (!Array.isArray(array.values) || depth === MAX_ARRAY_DEPTH) return null
  const values = mapSame(array.values, (x) => typedValue(x, depth + 1) ?? {})
  return values === array.values ? v : { arrayValue: { values } }
}

/** An attribute list, or null when it holds an identity that can't be read. */
function typedAttrs(attrs: OtlpKeyValue[] | undefined): OtlpKeyValue[] | null | undefined {
  if (unset(attrs)) return attrs ?? undefined
  let refused = false
  const named = list(attrs)
  const out = mapSame(named.every((kv) => typeof kv.key === 'string') ? named : named.filter((kv) => typeof kv.key === 'string'), (kv) => {
    const value = typedValue(kv.value)
    if (value === null && IDENTITY_KEYS.has(kv.key)) refused = true
    return value === kv.value || kv.value === undefined ? kv : { key: kv.key, value: value ?? {} }
  })
  return refused ? null : out
}

/** The span, or null when one of its identities can't be read. */
function typedSpan(span: OtlpSpan): OtlpSpan | null {
  if (!isObject(span)) return null
  if (![span.traceId, span.spanId, span.parentSpanId, span.name].every(textOrUnset)) return null
  if (isObject(span.startTimeUnixNano) || isObject(span.endTimeUnixNano)) {
    span = { ...span, startTimeUnixNano: typedTime(span.startTimeUnixNano), endTimeUnixNano: typedTime(span.endTimeUnixNano) }
  }
  if (![span.startTimeUnixNano, span.endTimeUnixNano, span.kind].every(numberOrUnset)) return null
  const attributes = typedAttrs(span.attributes)
  if (attributes === null) return null
  let refused = false
  const events = unset(span.events)
    ? undefined
    : mapSame(list(span.events), (sent) => {
        const ev = isObject(sent.timeUnixNano) ? { ...sent, timeUnixNano: typedTime(sent.timeUnixNano) } : sent
        const attrs = typedAttrs(ev.attributes)
        if (attrs === null || !textOrUnset(ev.name) || !numberOrUnset(ev.timeUnixNano)) refused = true
        return attrs === null || attrs === (ev.attributes ?? undefined) ? ev : { ...ev, attributes: attrs }
      })
  if (refused) return null
  let status = isObject(span.status) ? span.status : undefined
  if (status && !numberOrUnset(status.code)) return null
  if (status && !textOrUnset(status.message)) status = { ...status, message: undefined }
  return attributes === (span.attributes ?? undefined) && events === (span.events ?? undefined) && status === (span.status ?? undefined)
    ? span
    : { ...span, attributes, events, status }
}

function valueOver(v: OtlpAnyValue | undefined): boolean {
  return v !== undefined && (isOver(v.stringValue) || (v.arrayValue?.values ?? []).some(valueOver))
}

/** Whether an attribute list holds a name, or a value read as an identity, over the limit. */
function identityOver(attrs: OtlpKeyValue[] | undefined): boolean {
  return (attrs ?? []).some((kv) => isOver(kv.key) || (IDENTITY_KEYS.has(kv.key) && valueOver(kv.value)))
}

function refuses(span: OtlpSpan): boolean {
  return (
    [span.traceId, span.spanId, span.parentSpanId, span.name].some(isOver) ||
    identityOver(span.attributes) ||
    (span.events ?? []).some((e) => isOver(e.name) || identityOver(e.attributes))
  )
}

/** A request with every field of its own type and within the limits. The one handed in is never written to. */
export function limitOtlpRequest(body: OtlpTracesRequest, counter: OtlpLimitCounter = otlpLimits): LimitedRequest {
  const cuts = new Map<OtlpSpan, SpanCut>()
  const counts: OtlpLimitCounts = { fieldsCut: 0, charactersLeftOut: 0, exceptionEventsDropped: 0, spansRefused: 0 }
  // The whole text is scrubbed, then cut (text-cap.ts).
  const cutTo = (cap: (scrubbed: string) => Capped, text: string): Capped => {
    const capped = cap(redactSecretValues(text))
    counts.fieldsCut++
    counts.charactersLeftOut += capped.leftOut
    return capped
  }

  const limitValue = (v: OtlpAnyValue): OtlpAnyValue => {
    if (isOver(v.stringValue)) return { stringValue: cutTo(capText, v.stringValue).text }
    return v.arrayValue?.values ? { ...v, arrayValue: { ...v.arrayValue, values: v.arrayValue.values.map((x) => (valueOver(x) ? limitValue(x) : x)) } } : v
  }

  const limitEvent = (ev: OtlpEvent, cut: SpanCut): OtlpEvent => {
    let note: string | undefined
    const attributes = ev.attributes!.map((kv) => {
      if (!valueOver(kv.value)) return kv
      const text = kv.value!.stringValue
      if (ev.name !== 'exception' || !isOver(text)) return { key: kv.key, value: limitValue(kv.value!) }
      if (kv.key === STACK_KEY) {
        const c = cutTo(capStack, text)
        cut.errorText = true
        note = c.note
        return { key: kv.key, value: { stringValue: c.text } }
      }
      const c = cutTo(capText, text)
      if (kv.key === 'exception.message') {
        cut.errorText = true
        cut.asSent.push(text.slice(0, MAX_FIELD_CHARS))
      }
      return { key: kv.key, value: { stringValue: c.text } }
    })
    const out = { ...ev, attributes }
    if (note !== undefined) cut.stackNotes.set(out, note)
    return out
  }

  const limitSpan = (span: OtlpSpan): OtlpSpan => {
    const exceptions = (span.events ?? []).reduce((n, e) => (e.name === 'exception' ? n + 1 : n), 0)
    const attrsOver = (span.attributes ?? []).some((kv) => valueOver(kv.value))
    const eventOver = (e: OtlpEvent): boolean => (e.attributes ?? []).some((kv) => valueOver(kv.value))
    const eventsOver = (span.events ?? []).some(eventOver)
    const status = span.status?.message
    if (exceptions <= MAX_EXCEPTION_EVENTS && !attrsOver && !eventsOver && !isOver(status)) return span

    const cut: SpanCut = { errorText: false, droppedDbError: false, stackNotes: new Map(), asSent: [], statements: new Map() }
    const out: OtlpSpan = { ...span }
    if (attrsOver) {
      out.attributes = span.attributes!.map((kv) => {
        if (!valueOver(kv.value)) return kv
        const text = kv.value!.stringValue
        if (!isOver(text) || !(STATEMENT_KEYS as readonly string[]).includes(kv.key)) {
          if (isOver(text) && (SPAN_TEXT_KEYS as readonly string[]).includes(kv.key)) {
            cut.errorText = true
            cut.asSent.push(text.slice(0, MAX_FIELD_CHARS))
          }
          return { key: kv.key, value: limitValue(kv.value!) }
        }
        // A scrub before the masking could take a quote with it and shift where a literal
        // ends, so the text masked is the start of the statement as sent, up to the first
        // character the scrub would change. The parse finishes the cut (capStatements in otel.ts).
        const clean = unchangedStart(text, redactSecretValues(text))
        const start = text.slice(0, clean < MAX_STATEMENT_CHARS ? clean : MAX_FIELD_CHARS)
        counts.fieldsCut++
        counts.charactersLeftOut += text.length - Math.min(start.length, MAX_STATEMENT_CHARS)
        cut.statements.set(kv.key, text)
        return { key: kv.key, value: { stringValue: start } }
      })
    }
    if (span.events) {
      let seen = 0
      out.events = []
      for (const ev of span.events) {
        if (ev.name === 'exception' && ++seen > MAX_EXCEPTION_EVENTS) {
          counts.exceptionEventsDropped++
          const textOf = (key: string): string | undefined => ev.attributes?.find((kv) => kv.key === key)?.value?.stringValue
          if (isDbErrorType(textOf('exception.type'))) {
            cut.droppedDbError = true
            const message = textOf('exception.message')
            if (typeof message === 'string') cut.asSent.push(message.slice(0, MAX_FIELD_CHARS))
          }
          continue
        }
        out.events.push(eventOver(ev) ? limitEvent(ev, cut) : ev)
      }
    }
    if (isOver(status)) {
      const c = cutTo(capText, status)
      cut.errorText = true
      cut.asSent.push(status.slice(0, MAX_FIELD_CHARS))
      out.status = { ...span.status, message: c.text }
    }
    cuts.set(out, cut)
    return out
  }

  const resourceSpans = list(body.resourceSpans).map((rs) => {
    const resource = typedAttrs(rs.resource?.attributes)
    const refuseAll = resource === null || identityOver(resource)
    return {
      ...rs,
      resource: refuseAll ? undefined : resource === rs.resource?.attributes ? rs.resource : { ...rs.resource, attributes: resource },
      scopeSpans: list(rs.scopeSpans).map((ss) => {
        const spans: OtlpSpan[] = []
        const scope = ss.scope?.name
        const refuseScope = refuseAll || !textOrUnset(scope) || isOver(scope)
        for (const sent of Array.isArray(ss.spans) ? ss.spans : []) {
          const span = refuseScope ? null : typedSpan(sent)
          if (span === null || refuses(span)) counts.spansRefused++
          else spans.push(limitSpan(span))
        }
        return { ...ss, spans }
      }),
    }
  })
  counter.add(counts)
  return { body: { ...body, resourceSpans }, cuts, refused: counts.spansRefused }
}
