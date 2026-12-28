// Database error text redaction (otel-ingest.md, #2370, #2384, #2393).
//
// A database server that rejects a bound value echoes it in its error message
// (`invalid input syntax for type integer: "<value>"`), and every SDK copies
// that message into the span's status, the exception event's message and the
// stack text. Only the text goes: the error class or code (`exception.type`),
// every stack frame (the code locus, ADR-216) and every attribute stay.
//
// One implementation for both enforcements of the rule: NEAT's Node preload at
// export and the daemon's OTLP parse at ingest. Pure: no runtime imports beyond
// the data file (bundled inline), no I/O. The caller adapts its own span shape
// to `DbErrorSpan` (the SDK's span kind and the OTLP wire's differ) and the
// function mutates the event attributes and status it is handed.
//
// Ported from #2383 at 2b8dd53e (the status rule, the gRPC rule and the Node
// network-error check as they stand there), with one change: the stack rule
// reads every non-frame line as message text, so Python and JVM traces are
// covered too, not only a Node stack's header.
// TODO(#2383): re-sync with #2383's merged privacy.ts, db-error-types.json and
// grpc-status-codes.json.
import dbErrorTypes from './db-error-types.json' with { type: 'json' }
import grpcStatusCodes from './grpc-status-codes.json' with { type: 'json' }

export const DB_ERROR_REDACTED = 'database error text redacted'

/**
 * The marker a caller writes in place of the text. It must start with
 * DB_ERROR_REDACTED, so every side recognises text the other already redacted;
 * the preload adds its switch (`NEAT_OTEL_STRIP_DB_ERRORS=0 keeps it`).
 */
export interface RedactOptions {
  marker?: string
}

function markerOf(opts: RedactOptions | undefined): string {
  const m = opts?.marker
  return m && m.startsWith(DB_ERROR_REDACTED) ? m : DB_ERROR_REDACTED
}

const STATUS_ERROR = 2

export interface DbErrorEvent {
  name?: string
  attributes?: Record<string, unknown>
}

export interface DbErrorSpan {
  /** The span is a CLIENT span. The caller maps its own kind enum. */
  client: boolean
  attributes?: Record<string, unknown>
  status?: { code?: number; message?: string }
  events?: DbErrorEvent[]
}

interface CodeEntry {
  pattern: string
}
interface ClassEntry {
  name: string
}
interface ModuleEntry {
  prefix: string
}
interface LanguageEntry {
  codes?: CodeEntry[]
  classes?: ClassEntry[]
  modules?: ModuleEntry[]
}

const LANGUAGES = Object.entries(dbErrorTypes as Record<string, unknown>)
  .filter(([key]) => !key.startsWith('$'))
  .map(([, v]) => v as LanguageEntry)

const CODES = LANGUAGES.flatMap((l) => l.codes ?? []).map((c) => new RegExp(c.pattern))
const CLASSES = new Set(LANGUAGES.flatMap((l) => l.classes ?? []).map((c) => c.name))
const MODULES = LANGUAGES.flatMap((l) => l.modules ?? []).map((m) => m.prefix)

// A Node system error code (`ECONNREFUSED`, `EAI_AGAIN`). Its message is
// Node's own, names the peer and carries no bound value. No SQLSTATE starts
// with E, and MySQL's `ER_*` codes don't match. A driver can use the same
// shape for a server error (tedious's `EREQUEST`), so the message must also
// read as Node's: it names the code itself (`connect ECONNREFUSED <addr>`).
const NODE_SYSTEM_ERROR = /^(?:E[A-Z]+|EAI_[A-Z]+)$/

function isNodeNetworkError(type: unknown, message: unknown): boolean {
  return typeof type === 'string' && NODE_SYSTEM_ERROR.test(type) && typeof message === 'string' && message.split(/\W+/).includes(type)
}

const GRPC_STATUS_NAMES = (grpcStatusCodes as { names: Record<string, string> }).names
const GRPC_STATUS_CODES: Record<string, string> = Object.fromEntries(Object.entries(GRPC_STATUS_NAMES).map(([code, name]) => [name, code]))

// An RPC span's status code under either semconv: `rpc.grpc.status_code` (a
// number) or, from semconv 1.45 (Go's otelgrpc v0.73.0), `rpc.status_code`
// (the canonical name). Undefined on a span that is not an RPC.
function rpcStatusCode(attrs: Record<string, unknown> | undefined): string | undefined {
  if (!attrs || (attrs['rpc.system'] === undefined && attrs['rpc.system.name'] === undefined)) return undefined
  const raw = attrs['rpc.grpc.status_code'] ?? attrs['rpc.status_code']
  return raw === undefined || raw === null ? undefined : String(raw)
}

// `<code> <NAME>` for a known gRPC status, by number or by name; else the
// redaction line. Fail closed: only a known code keeps anything.
function grpcLineFor(code: string, marker: string): string {
  const name = GRPC_STATUS_NAMES[code]
  if (name) return `${code} ${name}`
  const num = GRPC_STATUS_CODES[code]
  return num ? `${num} ${code}` : marker
}

// Span attributes that copy a failed gRPC call's error text.
const GRPC_TEXT_ATTRIBUTES = ['grpc.error_message', 'rpc.grpc.status_message'] as const

function nonEmpty(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0
}

/** A CLIENT span that names a database system. */
export function isDbClientSpan(span: DbErrorSpan): boolean {
  const a = span.attributes
  return span.client && !!a && (nonEmpty(a['db.system']) || nonEmpty(a['db.system.name']))
}

/**
 * A native gRPC failure: the span is an RPC and the exception's type is its own
 * gRPC status code. Its text is not kept either: grpc-js sends a server
 * handler's error message to the caller as the status details, so the
 * caller's `14 UNAVAILABLE: <details>` can carry a database error's text, in a
 * process that never saw the database span. What stays is `<code> <NAME>`
 * (`2 UNKNOWN`), from the status code table. Undefined for any other span.
 */
export function grpcStatusLine(type: unknown, attrs: Record<string, unknown> | undefined, opts?: RedactOptions): string | undefined {
  if (typeof type !== 'string') return undefined
  const code = rpcStatusCode(attrs)
  return code !== undefined && code === type ? grpcLineFor(code, markerOf(opts)) : undefined
}

/**
 * An exception type that marks a database error wherever it is recorded. The
 * codes, classes and modules are data (db-error-types.json), each captured from
 * a real driver error; code reads them and names no driver.
 */
export function isDbErrorType(type: unknown): boolean {
  if (!nonEmpty(type)) return false
  return CLASSES.has(type) || MODULES.some((p) => type.startsWith(p)) || CODES.some((re) => re.test(type))
}

/** Text already redacted here or by the preload, whose marker extends this one. */
export function isRedactedText(text: string): boolean {
  return text.startsWith(DB_ERROR_REDACTED)
}

// ── Stack text ─────────────────────────────────────────────────────────────
// Every line of a stack that is not a frame is message text. Frames are read by
// their syntax alone, the shapes stacktrace.ts reads for the code locus:
//   `at ...` frames (Node, the JVM) and the JVM's `... N more`;
//   Python's `Traceback (most recent call last):`, `File "...", line N` and
//   the source and caret lines indented under it, and the chained-traceback
//   separators;
//   Go's `goroutine N [...]:`, a tab-indented `<file>:<line>` and the function
//   line right above it.
// Anything else (a header, a `Caused by:` line, Python's exception line and its
// continuation lines: psycopg2's `LINE 1:` echo and caret, `CONTEXT:`,
// SQLAlchemy's `[SQL: ...]` and `[parameters: ...]`) goes, a run of them
// becoming one line. Unknown shapes fail closed: they read as message text.
const AT_FRAME = /^\s+at\s.*(?::\d+|\(native\)|\(<anonymous>\)|\(Native Method\)|\(Unknown Source\))\)?\s*$/
const MORE_FRAMES = /^\s+\.\.\. \d+ more\s*$/
const PY_TRACEBACK = /^Traceback \(most recent call last\):\s*$/
const PY_FILE = /^(\s+)File "[^"]+", line \d+/
const PY_SEPARATOR =
  /^(?:The above exception was the direct cause of the following exception:|During handling of the above exception, another exception occurred:)\s*$/
const GO_GOROUTINE = /^goroutine \d+ \[[^\]]*\]:\s*$/
const GO_FILE = /^\t\S+\.\w+:\d+(?: \+0x[0-9a-f]+)?\s*$/
const LEADING_NAME = /^(Caused by: )?([A-Za-z_$*][\w$.*]*)(?::|$)/
// A name that ends like an error class, or pg's DatabaseError, whose name is
// the bare word `error` (its stack starts `error: <message>`).
const ERROR_NAME = /(?:Error|Exception|Warning|Fault)$|^error$/

function indentOf(line: string): number {
  return /^\s*/.exec(line)?.[0].length ?? 0
}

// The error's name off the first line of a message run, when the line names
// one: the event's own type, a database error class, or a name ending in Error
// or Exception. Anything else could be part of the value and is dropped.
function runHeader(first: string, type: unknown, replacement: string): string {
  const m = LEADING_NAME.exec(first)
  const prefix = m?.[1] ?? ''
  const name = m?.[2]
  if (
    name &&
    (name === type ||
      (typeof type === 'string' && (type.endsWith(`.${name}`) || name.endsWith(`.${type}`))) ||
      isDbErrorType(name) ||
      ERROR_NAME.test(name))
  ) {
    return `${prefix}${name}: ${replacement}`
  }
  return `${prefix}${replacement}`
}

function classifyStack(stack: string): Array<{ line: string; frame: boolean }> {
  const lines = stack.split('\n')
  const out: Array<{ line: string; frame: boolean }> = []
  // Inside a Python frame: the indent of its `File` line, so the source and
  // caret lines under it (indented deeper) are kept and nothing else is.
  let pyFrameIndent = -1
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const next = lines[i + 1]
    let frame = false
    const py = PY_FILE.exec(line)
    if (py) {
      frame = true
      pyFrameIndent = py[1]!.length
    } else if (pyFrameIndent >= 0 && line.trim().length > 0 && indentOf(line) > pyFrameIndent) {
      frame = true
    } else {
      pyFrameIndent = -1
      frame =
        line.trim().length === 0 ||
        AT_FRAME.test(line) ||
        MORE_FRAMES.test(line) ||
        PY_TRACEBACK.test(line) ||
        PY_SEPARATOR.test(line) ||
        GO_GOROUTINE.test(line) ||
        GO_FILE.test(line) ||
        (next !== undefined && GO_FILE.test(next) && !/^\s/.test(line))
    }
    out.push({ line, frame })
  }
  return out
}

/** The stack's message lines, joined: what a remembered message is matched against. */
export function stackMessageText(stack: string): string {
  return classifyStack(stack)
    .filter((l) => !l.frame)
    .map((l) => l.line)
    .join('\n')
}

/** The stack with every message line replaced and every frame line kept as it was. */
export function redactStackText(stack: string, type: unknown, replacement: string = DB_ERROR_REDACTED): string {
  const out: string[] = []
  let run: string[] = []
  const flush = (): void => {
    if (run.length === 0) return
    const first = run[0]!
    const rest = first.replace(LEADING_NAME, '').trimStart()
    out.push(run.length === 1 && (isRedactedText(rest) || rest === replacement) ? first : runHeader(first, type, replacement))
    run = []
  }
  for (const { line, frame } of classifyStack(stack)) {
    if (frame) {
      flush()
      out.push(line)
    } else {
      run.push(line)
    }
  }
  flush()
  return out.join('\n')
}

// ── Spans ──────────────────────────────────────────────────────────────────

function redactEvent(a: Record<string, unknown>, replacement: string): void {
  const message = a['exception.message']
  if (typeof message === 'string' && message !== replacement && !(replacement.startsWith(DB_ERROR_REDACTED) && isRedactedText(message))) {
    a['exception.message'] = replacement
  }
  const stack = a['exception.stacktrace']
  if (typeof stack === 'string') a['exception.stacktrace'] = redactStackText(stack, a['exception.type'], replacement)
}

// A remembered message shorter than this is not matched inside other text:
// too short a string would redact unrelated messages that happen to hold it.
export const MIN_REMEMBERED = 12

// Past this length a message is found with `includesLong`.
const LONG_MESSAGE = 256

/** `text.includes(part)`, reading `text` once (Knuth-Morris-Pratt). */
function includesLong(text: string, part: string): boolean {
  if (part.length > text.length) return false
  // For each prefix of `part`, how much of it is also its own suffix.
  const back = new Int32Array(part.length)
  for (let i = 1, k = 0; i < part.length; i++) {
    while (k > 0 && part.charCodeAt(i) !== part.charCodeAt(k)) k = back[k - 1]!
    if (part.charCodeAt(i) === part.charCodeAt(k)) k++
    back[i] = k
  }
  for (let i = 0, k = 0; i < text.length; i++) {
    while (k > 0 && text.charCodeAt(i) !== part.charCodeAt(k)) k = back[k - 1]!
    if (text.charCodeAt(i) === part.charCodeAt(k)) k++
    if (k === part.length) return true
  }
  return false
}

function contains(text: string, part: string): boolean {
  return part.length > LONG_MESSAGE ? includesLong(text, part) : text.includes(part)
}

function containsAny(text: string, known: Iterable<string>): boolean {
  for (const m of known) if (m.length >= MIN_REMEMBERED && contains(text, m)) return true
  return false
}

// The most database error messages one status message is read against: as many events
// as the SDKs keep on a span. Past it the status goes unread, so the time stays in line
// with its length.
export const MAX_RELATED = 128

// A status message tied to a database error message: equal, containing it, or
// contained in it (a truncated copy, as an app that caps its status length
// writes). The shorter side must be long enough for the match to mean something.
function relatedTo(status: string, messages: ReadonlySet<string>): boolean {
  if (messages.has(status)) return true
  const read = [...messages].filter((m) => m.length >= MIN_REMEMBERED && m.length <= status.length)
  if (read.length > MAX_RELATED || read.some((m) => contains(status, m))) return true
  if (status.length < MIN_REMEMBERED) return false
  for (const m of messages) if (m.length > status.length && contains(m, status)) return true
  return false
}

/**
 * Redact one span's database error text in place. Returns the original
 * messages it redacted, so the caller can match them on other spans of the
 * same trace (`DbErrorMessages`).
 *   - On a database client span, every exception event's text and the status
 *     message go, except a Node network error's (which names the peer).
 *   - On an RPC span, an exception whose type is the span's own gRPC status
 *     code keeps only `<code> <NAME>` (grpcStatusLine), and so does the status.
 *   - On any span, an exception event whose type marks a database error
 *     (`isDbErrorType`) loses its text.
 *   - On any span, an exception event whose message or stack text contains a
 *     message in `known` loses its text: the same error re-recorded, or
 *     wrapped, under a type that says nothing.
 *   - When any exception event was redacted and the status is ERROR, the
 *     status message goes outright: a truncated or reworded copy carries the
 *     same value without equalling it. Otherwise a status message that equals,
 *     contains or is contained in a known or just-redacted message goes.
 */
export function redactDbErrorText(span: DbErrorSpan, known: Iterable<string> = [], opts?: RedactOptions): string[] {
  const marker = markerOf(opts)
  const dbClient = isDbClientSpan(span)
  const knownList = [...known]
  let kept: string | undefined
  let anyRedacted = false
  let grpcStatus: string | undefined
  const redacted = new Set<string>()
  for (const ev of span.events ?? []) {
    const a = ev?.attributes
    if (ev?.name !== 'exception' || !a) continue
    const type = a['exception.type']
    const message = a['exception.message']
    const stack = a['exception.stacktrace']
    if (dbClient && isNodeNetworkError(type, message)) {
      if (typeof message === 'string') kept = message
      continue
    }
    const grpcLine = grpcStatusLine(type, span.attributes, opts)
    if (grpcLine !== undefined) {
      redactEvent(a, grpcLine)
      grpcStatus = grpcLine
      continue
    }
    // The memory match reads the whole stack, so it runs only when neither
    // cheaper rule already applies.
    const matched =
      dbClient ||
      isDbErrorType(type) ||
      (knownList.length > 0 &&
        ((typeof message === 'string' && containsAny(message, knownList)) ||
          (typeof stack === 'string' && containsAny(stackMessageText(stack), knownList))))
    if (!matched) continue
    if (typeof message === 'string' && message.length > 0 && !isRedactedText(message)) redacted.add(message)
    redactEvent(a, marker)
    anyRedacted = true
  }
  const status = span.status
  if (status && typeof status.message === 'string' && status.message.length > 0 && !isRedactedText(status.message)) {
    const msg = status.message
    let redact: boolean
    if (dbClient) redact = msg !== kept
    else if (anyRedacted && status.code === STATUS_ERROR) redact = true
    else redact = relatedTo(msg, redacted) || relatedTo(msg, new Set(knownList))
    if (redact) {
      redacted.add(msg)
      status.message = marker
    } else if (grpcStatus !== undefined) {
      // The gRPC status message carries the same details as the exception.
      status.message = grpcStatus
    }
  }
  return [...redacted]
}

/**
 * A failed gRPC call's text, in place. The instrumentations copy the error
 * message into the status message and a text attribute (`grpc.error_message`,
 * `rpc.grpc.status_message`), and Python's client records the RpcError, whose
 * message quotes the details. On the server it is the handler's own error (a
 * database error's text, with its code as the status code, `22P02`); gRPC then
 * sends that message to the caller as the status details, so the client's text
 * carries it too. All become `<code> <NAME>` from the status code table
 * (`2 UNKNOWN`) for a known code, by number or name, else the redaction line:
 * fail closed. An exception the database rule already redacted is left as it
 * is. Returns whether anything changed.
 */
export function redactGrpcErrorText(span: DbErrorSpan, opts?: RedactOptions): boolean {
  const a = span.attributes
  const code = rpcStatusCode(a)
  if (!a || code === undefined || code === '0' || code === 'OK') return false
  const line = grpcLineFor(code, markerOf(opts))
  let changed = false
  for (const key of GRPC_TEXT_ATTRIBUTES) {
    if (typeof a[key] === 'string' && a[key] !== line) {
      a[key] = line
      changed = true
    }
  }
  for (const ev of span.events ?? []) {
    const ea = ev?.attributes
    if (ev?.name !== 'exception' || !ea) continue
    const message = ea['exception.message']
    if (typeof message === 'string' && (isRedactedText(message) || message === line)) continue
    redactEvent(ea, line)
    changed = true
  }
  const status = span.status
  if (status && typeof status.message === 'string' && status.message && status.message !== line && !isRedactedText(status.message)) {
    status.message = line
    changed = true
  }
  return changed
}

/**
 * Per trace, the database error messages already redacted, so another span of
 * the same trace that carries one loses it too. Bounded three ways: at most
 * `traceCap` traces (the oldest goes first) and `perTrace` messages each; an
 * entry older than `ttlMs` is dropped on the next look; and, where the caller
 * sees spans start and end (the preload), a trace's entry goes when the first
 * span started in it ends.
 */
export class DbErrorMessages {
  private readonly byTrace = new Map<string, { root?: string; messages: Set<string>; at: number }>()
  constructor(
    private readonly traceCap = 1024,
    private readonly perTrace = 16,
    private readonly ttlMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}
  private entry(traceId: string, create: boolean) {
    let e = this.byTrace.get(traceId)
    if (e && this.now() - e.at > this.ttlMs) {
      this.byTrace.delete(traceId)
      e = undefined
    }
    if (!e && create) {
      if (this.byTrace.size >= this.traceCap) {
        const oldest = this.byTrace.keys().next().value
        if (oldest !== undefined) this.byTrace.delete(oldest)
      }
      e = { messages: new Set(), at: this.now() }
      this.byTrace.set(traceId, e)
    }
    return e
  }
  started(traceId: string | undefined, spanId: string | undefined): void {
    if (!traceId || !spanId) return
    const e = this.entry(traceId, true)!
    if (e.root === undefined) e.root = spanId
  }
  known(traceId: string | undefined): Iterable<string> {
    return (traceId && this.entry(traceId, false)?.messages) || []
  }
  remember(traceId: string | undefined, messages: readonly string[]): void {
    if (!traceId || messages.length === 0) return
    const e = this.entry(traceId, true)!
    for (const m of messages) if (e.messages.size < this.perTrace) e.messages.add(m)
  }
  ended(traceId: string | undefined, spanId: string | undefined): void {
    if (!traceId) return
    const e = this.byTrace.get(traceId)
    if (e && e.root === spanId) this.byTrace.delete(traceId)
  }
  get size(): number {
    return this.byTrace.size
  }
}
