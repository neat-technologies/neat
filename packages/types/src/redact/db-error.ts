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
// Ported from #2383 at c582a3c3, with the status rule its last review asked for
// (an ERROR status is redacted outright once any exception event on the span
// was), the gRPC exception for numeric codes, and a stack rule that reads every
// non-frame line as message text so Python and JVM traces are covered too.
// TODO(#2383): re-sync with #2383's merged privacy.ts and db-error-types.json.
import dbErrorTypes from './db-error-types.json' with { type: 'json' }

export const DB_ERROR_REDACTED = 'database error text redacted'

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
  keepOnGrpcStatus?: boolean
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

const CODES = LANGUAGES.flatMap((l) => l.codes ?? []).map((c) => ({
  re: new RegExp(c.pattern),
  keepOnGrpcStatus: c.keepOnGrpcStatus === true,
}))
const CLASSES = new Set(LANGUAGES.flatMap((l) => l.classes ?? []).map((c) => c.name))
const MODULES = LANGUAGES.flatMap((l) => l.modules ?? []).map((m) => m.prefix)

// A Node system error code (`ECONNREFUSED`, `EAI_AGAIN`). Its message is
// Node's own, names the peer and carries no bound value. No SQLSTATE starts
// with E, and MySQL's `ER_*` codes don't match.
const NODE_SYSTEM_ERROR = /^(?:E[A-Z]+|EAI_[A-Z]+)$/

function nonEmpty(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0
}

/** A CLIENT span that names a database system. */
export function isDbClientSpan(span: DbErrorSpan): boolean {
  const a = span.attributes
  return span.client && !!a && (nonEmpty(a['db.system']) || nonEmpty(a['db.system.name']))
}

// A native gRPC failure: the SDK recorded the call's status code as the type.
function isGrpcStatus(type: string, attrs: Record<string, unknown> | undefined): boolean {
  if (!attrs || !nonEmpty(attrs['rpc.system'])) return false
  const code = attrs['rpc.grpc.status_code']
  return (typeof code === 'number' || typeof code === 'string') && String(code) === type
}

/**
 * An exception type that marks a database error wherever it is recorded. The
 * codes, classes and modules are data (db-error-types.json), each captured from
 * a real driver error; code reads them and names no driver.
 */
export function isDbErrorType(type: unknown, spanAttributes?: Record<string, unknown>): boolean {
  if (!nonEmpty(type)) return false
  if (CLASSES.has(type)) return true
  if (MODULES.some((p) => type.startsWith(p))) return true
  for (const c of CODES) {
    if (!c.re.test(type)) continue
    if (c.keepOnGrpcStatus && isGrpcStatus(type, spanAttributes)) continue
    return true
  }
  return false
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
const ERROR_NAME = /(?:Error|Exception|Warning|Fault)$/

function indentOf(line: string): number {
  return /^\s*/.exec(line)?.[0].length ?? 0
}

// The error's name off the first line of a message run, when the line names
// one: the event's own type, a database error class, or a name ending in Error
// or Exception. Anything else could be part of the value and is dropped.
function runHeader(first: string, type: unknown): string {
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
    return `${prefix}${name}: ${DB_ERROR_REDACTED}`
  }
  return `${prefix}${DB_ERROR_REDACTED}`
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
export function redactStackText(stack: string, type: unknown): string {
  const out: string[] = []
  let run: string[] = []
  const flush = (): void => {
    if (run.length === 0) return
    const first = run[0]!
    out.push(isRedactedText(first.replace(LEADING_NAME, '').trimStart()) && run.length === 1 ? first : runHeader(first, type))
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

function redactEvent(a: Record<string, unknown>): void {
  const message = a['exception.message']
  if (typeof message === 'string' && !isRedactedText(message)) a['exception.message'] = DB_ERROR_REDACTED
  const stack = a['exception.stacktrace']
  if (typeof stack === 'string') a['exception.stacktrace'] = redactStackText(stack, a['exception.type'])
}

// A remembered message shorter than this is not matched inside other text:
// too short a string would redact unrelated messages that happen to hold it.
export const MIN_REMEMBERED = 12

function containsAny(text: string, known: Iterable<string>): boolean {
  for (const m of known) if (m.length >= MIN_REMEMBERED && text.includes(m)) return true
  return false
}

/**
 * Redact one span's database error text in place. Returns the original
 * messages it redacted, so the caller can match them on other spans of the
 * same trace (`DbErrorMessages`).
 *   - On a database client span, every exception event's text and the status
 *     message go, except a Node network error's (which names the peer).
 *   - On any span, an exception event whose type marks a database error
 *     (`isDbErrorType`) loses its text.
 *   - On any span, an exception event whose message or stack text contains a
 *     message in `known` loses its text: the same error re-recorded, or
 *     wrapped, under a type that says nothing.
 *   - When any exception event was redacted and the status is ERROR, the
 *     status message goes outright: a truncated or reworded copy carries the
 *     same value without equalling it. Otherwise a status message that
 *     contains a known or just-redacted message goes.
 */
export function redactDbErrorText(span: DbErrorSpan, known: Iterable<string> = []): string[] {
  const dbClient = isDbClientSpan(span)
  const knownList = [...known]
  let kept: string | undefined
  let anyRedacted = false
  const redacted = new Set<string>()
  for (const ev of span.events ?? []) {
    const a = ev?.attributes
    if (ev?.name !== 'exception' || !a) continue
    const type = a['exception.type']
    const message = a['exception.message']
    const stack = a['exception.stacktrace']
    if (dbClient && typeof type === 'string' && NODE_SYSTEM_ERROR.test(type)) {
      if (typeof message === 'string') kept = message
      continue
    }
    const seen =
      knownList.length > 0 &&
      ((typeof message === 'string' && containsAny(message, knownList)) ||
        (typeof stack === 'string' && containsAny(stackMessageText(stack), knownList)))
    if (!dbClient && !isDbErrorType(type, span.attributes) && !seen) continue
    if (typeof message === 'string' && message.length > 0 && !isRedactedText(message)) redacted.add(message)
    redactEvent(a)
    anyRedacted = true
  }
  const status = span.status
  if (status && typeof status.message === 'string' && status.message.length > 0 && !isRedactedText(status.message)) {
    const msg = status.message
    let redact: boolean
    if (dbClient) redact = msg !== kept
    else if (anyRedacted && status.code === STATUS_ERROR) redact = true
    else redact = containsAny(msg, redacted) || containsAny(msg, knownList)
    if (redact) {
      redacted.add(msg)
      status.message = DB_ERROR_REDACTED
    }
  }
  return [...redacted]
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
