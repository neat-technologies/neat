import { DbErrorMessages, maskStatementAttributes as maskShared, redactDbErrorText, redactGrpcErrorText, type DbErrorSpan } from '@neat.is/types/redact'
import type { OtlpKeyValue, OtlpSpan, OtlpTracesRequest } from './otlp-wire.js'

// Ingest-side database redaction (otel-ingest.md, §Ingest redacts database
// error text and statement literals before anything is stored, #2384). Runs on
// the decoded OTLP request inside parseOtlpRequest, before a span is flattened,
// so every door and every sink downstream sees the redacted span. The rules
// are @neat.is/types/redact, the same code NEAT's Node preload runs at export;
// this file only adapts the OTLP wire shape to it and writes the result back.

// OTLP wire span kind (opentelemetry/proto/trace/v1): 3 is CLIENT. The SDK's
// own enum differs, which is why the shared rule takes `client` as a flag.
const WIRE_SPAN_KIND_CLIENT = 3

const OFF = new Set(['0', 'false', 'off', 'no'])

/** On unless `NEAT_INGEST_REDACT_DB` is explicitly off, like NEAT_OTEL_STRIP_DB_ERRORS. */
export function ingestRedactionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.NEAT_INGEST_REDACT_DB
  return v === undefined || !OFF.has(v.trim().toLowerCase())
}

// Database error messages already redacted, per trace, across request bodies.
// Bounded inside DbErrorMessages (traces, messages per trace, 60 s per trace).
const daemonMemory = new DbErrorMessages()

const ERROR_TEXT_KEYS = ['exception.message', 'exception.stacktrace'] as const
// Span attributes the rules rewrite: a failed gRPC call's copy of its error text.
const SPAN_TEXT_KEYS = ['grpc.error_message', 'rpc.grpc.status_message'] as const

function stringOf(kv: OtlpKeyValue | undefined): string | undefined {
  return typeof kv?.value?.stringValue === 'string' ? kv.value.stringValue : undefined
}

function recordOf(attrs: OtlpKeyValue[] | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const kv of attrs ?? []) {
    if (!kv.key) continue
    const v = kv.value
    out[kv.key] = v?.stringValue ?? (typeof v?.intValue === 'string' ? Number(v.intValue) : v?.intValue) ?? v?.boolValue ?? v?.doubleValue
  }
  return out
}

interface SpanRef {
  wire: OtlpSpan
  trace: string
  view: DbErrorSpan
  // How many messages the trace's memory held when the first pass read it.
  knownAtFirstPass: number
}

// Only a span with a status message, an exception event, `exception.*` of its
// own or a gRPC error message can carry error text.
function viewOf(span: OtlpSpan): DbErrorSpan | undefined {
  const hasStatusText = typeof span.status?.message === 'string' && span.status.message.length > 0
  const exceptions = (span.events ?? []).filter((e) => e.name === 'exception')
  const hasSpanText = (span.attributes ?? []).some((kv) => (SPAN_TEXT_KEYS as readonly string[]).includes(kv.key))
  // Mobile SDKs write the exception on the span itself, and ingest reads it there
  // (otel.ts, mobileFieldsOf), so the rules read it as one more exception event,
  // always the last.
  const own = (span.attributes ?? []).filter((kv) => kv.key?.startsWith('exception.'))
  if (!hasStatusText && exceptions.length === 0 && own.length === 0 && !hasSpanText) return undefined
  return {
    client: span.kind === WIRE_SPAN_KIND_CLIENT,
    attributes: recordOf(span.attributes),
    ...(span.status ? { status: { code: span.status.code, message: span.status.message } } : {}),
    events: [...exceptions.map((e) => e.attributes), ...(own.length > 0 ? [own] : [])].map((attrs) => ({ name: 'exception', attributes: recordOf(attrs) })),
  }
}

// A copy of the span carrying the redacted status and exception text, or
// undefined when nothing changed. The request body itself is never written to.
function redactedCopy(ref: SpanRef): OtlpSpan | undefined {
  const { wire, view } = ref
  let changed = false
  const status =
    wire.status && view.status && view.status.message !== wire.status.message
      ? ((changed = true), { ...wire.status, message: view.status.message })
      : wire.status
  let attrsChanged = false
  // The span's own `exception.*`, when it has any: viewOf puts it last.
  const own = view.events?.[(wire.events ?? []).filter((e) => e.name === 'exception').length]?.attributes
  const attributes = (wire.attributes ?? []).map((kv) => {
    const next = (SPAN_TEXT_KEYS as readonly string[]).includes(kv.key)
      ? view.attributes?.[kv.key]
      : (ERROR_TEXT_KEYS as readonly string[]).includes(kv.key)
        ? own?.[kv.key]
        : undefined
    if (typeof next !== 'string' || stringOf(kv) === next) return kv
    attrsChanged = changed = true
    return { key: kv.key, value: { stringValue: next } }
  })
  let i = 0
  const events = (wire.events ?? []).map((ev) => {
    if (ev.name !== 'exception') return ev
    const redacted = view.events?.[i++]?.attributes
    if (!redacted) return ev
    let evChanged = false
    const attributes = (ev.attributes ?? []).map((kv) => {
      if (!(ERROR_TEXT_KEYS as readonly string[]).includes(kv.key)) return kv
      const next = redacted[kv.key]
      if (typeof next !== 'string' || stringOf(kv) === next) return kv
      evChanged = true
      return { key: kv.key, value: { stringValue: next } }
    })
    if (!evChanged) return ev
    changed = true
    return { ...ev, attributes }
  })
  return changed
    ? { ...wire, ...(attrsChanged ? { attributes } : {}), ...(status ? { status } : {}), ...(wire.events ? { events } : {}) }
    : undefined
}

/**
 * Redact database error text across one decoded request body. Returns a
 * redacted copy of each span that changed, keyed by the original; the parse
 * reads the copy. Two passes, so the per-trace memory is order-free within the
 * body: the first redacts by rule and remembers what it took, the second
 * re-checks every span of a trace that has remembered messages.
 */
export function redactDbErrorsInRequest(
  body: OtlpTracesRequest,
  memory: DbErrorMessages = daemonMemory,
): Map<OtlpSpan, OtlpSpan> {
  const replaced = new Map<OtlpSpan, OtlpSpan>()
  const refs: SpanRef[] = []
  for (const rs of body.resourceSpans ?? []) {
    for (const ss of rs.scopeSpans ?? []) {
      for (const wire of ss.spans ?? []) {
        const view = viewOf(wire)
        if (view) refs.push({ wire, trace: wire.traceId ?? '', view, knownAtFirstPass: 0 })
      }
    }
  }
  if (refs.length === 0) return replaced
  for (const ref of refs) {
    const known = [...memory.known(ref.trace || undefined)]
    ref.knownAtFirstPass = known.length
    memory.remember(ref.trace || undefined, redactDbErrorText(ref.view, known))
    redactGrpcErrorText(ref.view)
  }
  for (const ref of refs) {
    // Only a span whose trace learned a message after its first pass can
    // match anything new.
    const known = [...memory.known(ref.trace || undefined)]
    if (known.length > ref.knownAtFirstPass) redactDbErrorText(ref.view, known)
    const copy = redactedCopy(ref)
    if (copy) replaced.set(ref.wire, copy)
  }
  return replaced
}

/**
 * Mask the literals in a span's flattened statement attributes with the
 * preload's own masker, given the span's instrumentation scope so a Prisma
 * query span with no db.system reads the same on both sides. The caller has
 * already read the table and columns from the unmasked text.
 */
export function maskStatementAttributes(attrs: Record<string, unknown>, scope: string | undefined): void {
  maskShared(attrs, scope)
}

// The nested-span pairing (ingest/db-span-pair.ts) compares statements. It
// compares this key, computed from the unmasked statement during the parse, so
// masking can't merge two different queries or split one: a 64-bit FNV-1a hash
// of the statement with `$N` placeholders read as `?` (knex writes `?` where pg
// writes `$1` for the same query). The unmasked text itself is kept nowhere.
export function dbStatementKey(statement: string): string {
  return statement.replace(/\$\d+/g, '?')
}

export function statementPairKey(statement: string): string {
  let h = 0xcbf29ce484222325n
  const key = dbStatementKey(statement)
  for (let i = 0; i < key.length; i++) {
    h ^= BigInt(key.charCodeAt(i))
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return h.toString(16).padStart(16, '0')
}
