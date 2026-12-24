// Query-string stripping for HTTP spans (#1965). A query string is request
// data, not topology: a PostgREST filter (`?email=eq.<address>`), a search term,
// a signed-URL token. NEAT's ingest never reads it (route joins drop the query,
// peer resolution reads only the host), so the preload removes it from every
// span before export, by default.
//
// It runs in onStart. The http, undici (built-in fetch) and server-side
// instrumentations put the URL on the span in the attributes they start it
// with, so onStart sees them before any exporter does, whatever processor order
// the provider holds. NodeSDK's Simple processor (console exporter) exports
// inside its own onEnd, ahead of any processor added after it, so onEnd is a
// backstop for a URL attribute set after start, not the main path.
import type { Context } from '@opentelemetry/api'
import { maskJsonStatement, maskSqlStatement } from './sql-mask.js'
import { honestServerRoute, MountTemplates } from './route.js'
import dbErrorTypes from './db-error-types.json' with { type: 'json' }
import grpcStatusCodes from './grpc-status-codes.json' with { type: 'json' }

type Attrs = Record<string, unknown>
interface MutableSpan {
  kind?: number
  attributes?: Attrs
  spanContext?: () => { traceId?: string; spanId?: string }
  status?: { code?: number; message?: string }
  events?: Array<{ name?: string; attributes?: Attrs }>
}

// Attributes that carry a whole URL or a path-plus-query, named by the semconv
// versions the bundled instrumentations emit. Not every instrumentation keeps
// to its semconv: Fastify's own (@fastify/otel) sets `url.path` to the request
// URL, query included. So any other key ending `.url`, `.uri`, `.target` or
// `.path` is treated the same, whatever the instrumentation or span kind,
// except the call-site keys NEAT sets itself (`code.*`, a file path).
// `url.query` is the query alone, so it is dropped rather than trimmed.
const URL_KEYS = new Set(['url.full', 'http.url', 'http.target', 'url.path'])
const URL_LIKE_KEY = /\.(url|uri|target|path)$/i
function isUrlKey(key: string): boolean {
  return URL_KEYS.has(key) || (URL_LIKE_KEY.test(key) && !key.startsWith('code.'))
}
const QUERY_KEY = 'url.query'

// Who sent an incoming request: the end user's address (forwarded or socket)
// and their browser's user agent. NEAT's ingest reads none of them, and an IP
// address is personal data, so they come off SERVER spans. A CLIENT span's peer
// address is the service being called, which peer resolution may use, so those
// stay.
const CLIENT_KEYS = [
  'http.client_ip',
  'client.address',
  'net.peer.ip',
  'network.peer.address',
  'net.sock.peer.addr',
  'http.user_agent',
  'user_agent.original',
  // The caller again, under the names older tracers and proxies use, and the
  // caller's port (#1978).
  'peer.ipv4',
  'peer.ipv6',
  'net.peer.port',
  'net.sock.peer.port',
  'network.peer.port',
  'client.port',
] as const
const SPAN_KIND_INTERNAL = 0
const SPAN_KIND_SERVER = 1

type Env = Record<string, string | undefined>

function onUnlessOff(value: string | undefined): boolean {
  const v = (value ?? '').trim().toLowerCase()
  return !(v === '0' || v === 'false' || v === 'off' || v === 'no')
}

// Off only when explicitly switched off; unset means on.
export function stripQueryEnabled(env: Env = process.env): boolean {
  return onUnlessOff(env.NEAT_OTEL_STRIP_QUERY)
}

// Off only when explicitly switched off; unset means on.
export function stripClientEnabled(env: Env = process.env): boolean {
  return onUnlessOff(env.NEAT_OTEL_STRIP_CLIENT)
}

// Mutates the attribute map in place. Returns whether anything changed.
export function stripClientAttributes(attrs: Attrs | undefined): boolean {
  if (!attrs || typeof attrs !== 'object') return false
  let changed = false
  for (const key of CLIENT_KEYS) {
    if (key in attrs) {
      delete attrs[key]
      changed = true
    }
  }
  return changed
}

// Cut at the first `?` (or a `#` before it): `https://h/p?x=1#f` → `https://h/p`.
export function stripQuery(value: string): string {
  const q = value.indexOf('?')
  const h = value.indexOf('#')
  const cut = q === -1 ? h : h === -1 ? q : Math.min(q, h)
  return cut === -1 ? value : value.slice(0, cut)
}

// Mutates the attribute map in place. Returns whether anything changed.
export function stripQueryAttributes(attrs: Attrs | undefined): boolean {
  if (!attrs || typeof attrs !== 'object') return false
  let changed = false
  for (const key of Object.keys(attrs)) {
    if (!isUrlKey(key)) continue
    const v = attrs[key]
    if (typeof v !== 'string') continue
    const s = stripQuery(v)
    if (s !== v) {
      attrs[key] = s || '/'
      changed = true
    }
  }
  if (QUERY_KEY in attrs) {
    delete attrs[QUERY_KEY]
    changed = true
  }
  return changed
}

// ── Paths (#1978) ──────────────────────────────────────────────────────────
// A path can carry a secret or personal data as surely as a query can: a
// capability link (`/v1/claims/<token>`), a per-device push endpoint
// (`fcm.googleapis.com/fcm/send/<device token>`). Two cases are safe to rewrite
// without knowing the app, because NEAT's ingest reads neither concrete path:
// a server span whose router templated the route, and a client span to a known
// push service.

// Off only when explicitly switched off; unset means on.
export function stripPathEnabled(env: Env = process.env): boolean {
  return onUnlessOff(env.NEAT_OTEL_STRIP_PATH)
}

// Off only when explicitly switched off; unset means on.
export function stripRedisEnabled(env: Env = process.env): boolean {
  return onUnlessOff(env.NEAT_OTEL_STRIP_REDIS)
}

const PATH_KEYS = ['http.target', 'url.path'] as const
const FULL_URL_KEYS = ['url.full', 'http.url'] as const

// `scheme://host[:port]` of a URL, or undefined when it has none.
function originOf(url: string): string | undefined {
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]+/i.exec(url)
  return m ? m[0] : undefined
}

// Sets the concrete path attributes to `path`. Only attributes already on the
// span are rewritten; none is added. Returns whether anything changed.
function replacePath(attrs: Attrs, path: string): boolean {
  let changed = false
  for (const key of PATH_KEYS) {
    const v = attrs[key]
    if (typeof v === 'string' && v !== path) {
      attrs[key] = path
      changed = true
    }
  }
  for (const key of FULL_URL_KEYS) {
    const v = attrs[key]
    if (typeof v !== 'string') continue
    const origin = originOf(v)
    const next = origin === undefined ? path : origin + path
    if (next !== v) {
      attrs[key] = next
      changed = true
    }
  }
  return changed
}

// Once a server span's `http.route` is known, the concrete path says nothing
// the template doesn't, except the values in it. Replace it with the template.
// The route is usually set after the span starts (the router sets it when it
// matches), so this does its work in onEnd, ahead of the exporter. A span with
// no route keeps its path: NEAT can't template what the router didn't.
export function templateServerPath(attrs: Attrs | undefined): boolean {
  if (!attrs || typeof attrs !== 'object') return false
  const route = attrs['http.route']
  if (typeof route !== 'string' || !route.startsWith('/')) return false
  return replacePath(attrs, route)
}

// Push services whose request path is a per-device capability URL: whoever
// holds it can push to that device. Matched on the host, exactly or as a
// subdomain.
const PUSH_HOSTS = [
  'fcm.googleapis.com',
  'push.apple.com',
  'push.services.mozilla.com',
  'notify.windows.com',
] as const
const HOST_KEYS = ['server.address', 'net.peer.name', 'http.host', 'peer.service'] as const

function isPushHost(host: string): boolean {
  const h = host.toLowerCase().replace(/:\d+$/, '')
  return PUSH_HOSTS.some((p) => h === p || h.endsWith('.' + p))
}

function hostOf(attrs: Attrs): string | undefined {
  for (const key of HOST_KEYS) {
    const v = attrs[key]
    if (typeof v === 'string' && v) return v
  }
  for (const key of FULL_URL_KEYS) {
    const v = attrs[key]
    const origin = typeof v === 'string' ? originOf(v) : undefined
    if (origin) return origin.slice(origin.indexOf('://') + 3).replace(/^[^@]*@/, '')
  }
  return undefined
}

// A client span to a push service keeps its host and loses its path.
export function stripPushPath(attrs: Attrs | undefined): boolean {
  if (!attrs || typeof attrs !== 'object') return false
  const host = hostOf(attrs)
  if (!host || !isPushHost(host)) return false
  return replacePath(attrs, '/')
}

// ── Redis command arguments (#1978) ────────────────────────────────────────
// The ioredis and redis instrumentations keep every argument of some commands
// (`EVAL`/`EVALSHA`, `GET`, `DEL`), so a BullMQ job payload lands in
// `db.statement` whole. NEAT's ingest reads `db.system` and the peer for a
// Redis span, never the arguments, so only the command name is kept.
const REDIS_STATEMENT_KEYS = ['db.statement', 'db.query.text'] as const

export function stripRedisArguments(attrs: Attrs | undefined): boolean {
  if (!attrs || typeof attrs !== 'object') return false
  if (attrs['db.system'] !== 'redis' && attrs['db.system.name'] !== 'redis') return false
  let changed = false
  for (const key of REDIS_STATEMENT_KEYS) {
    const v = attrs[key]
    if (typeof v !== 'string') continue
    const command = /^\s*([A-Za-z][A-Za-z0-9_.-]*)/.exec(v)?.[1] ?? ''
    if (command !== v) {
      if (command) attrs[key] = command
      else delete attrs[key]
      changed = true
    }
  }
  return changed
}

// ── Statement literals (#2386) ─────────────────────────────────────────────
// A statement can carry the values it ran with: mysql2's instrumentation
// formats every query with its bound values, and raw SQL can have literals
// written in. Every literal in `db.statement` / `db.query.text` becomes `?`
// (sql-mask.ts); table and column names, quoted identifiers and placeholders
// stay, so ingest reads the same tables and columns. A MongoDB-style JSON
// command keeps its keys and loses its values. Redis has its own rule above.

// Off only when explicitly switched off; unset means on.
export function stripStatementsEnabled(env: Env = process.env): boolean {
  return onUnlessOff(env.NEAT_OTEL_STRIP_STATEMENTS)
}

const STATEMENT_KEYS = ['db.statement', 'db.query.text'] as const
// Systems whose statement is a JSON document rather than SQL.
const JSON_STATEMENT_SYSTEMS = new Set(['mongodb', 'mongoose', 'elasticsearch', 'opensearch'])
// Systems whose statement is a command line, not SQL. Redis keeps only its
// command name (stripRedisArguments); a memcached statement is its command
// and key, and keeps only the command.
const COMMAND_STATEMENT_SYSTEMS = new Set(['redis', 'memcached'])
// The memcached instrumentation puts the cache key in its own attribute, and a
// key is often built from a user id or an email. Ingest never reads it.
const MEMCACHED_KEY = 'db.memcached.key'

// The instrumentation scope that made a span: `instrumentationScope` on the
// SDK 2.x span, `instrumentationLibrary` on 1.x.
function scopeNameOf(span: object): string | undefined {
  const s = span as { instrumentationScope?: { name?: unknown }; instrumentationLibrary?: { name?: unknown } }
  const name = s.instrumentationScope?.name ?? s.instrumentationLibrary?.name
  return typeof name === 'string' ? name : undefined
}

// Mutates the attribute map in place. Returns whether anything changed. A span
// with no database system is read with the conservative rules, except a Prisma
// query span (scope `prisma`), whose SQL quotes identifiers with "".
export function maskStatementAttributes(attrs: Attrs | undefined, scope?: string): boolean {
  if (!attrs || typeof attrs !== 'object') return false
  const sys = attrs['db.system'] ?? attrs['db.system.name']
  const system = typeof sys === 'string' && sys ? sys.toLowerCase() : scope === 'prisma' ? 'prisma' : ''
  if (system === 'redis') return false
  let changed = false
  if (system === 'memcached' && MEMCACHED_KEY in attrs) {
    delete attrs[MEMCACHED_KEY]
    changed = true
  }
  for (const key of STATEMENT_KEYS) {
    const v = attrs[key]
    if (typeof v !== 'string') continue
    let next: string | undefined
    if (JSON_STATEMENT_SYSTEMS.has(system)) next = maskJsonStatement(v)
    else if (COMMAND_STATEMENT_SYSTEMS.has(system)) next = /^\s*([A-Za-z][A-Za-z0-9_.-]*)/.exec(v)?.[1]
    else next = maskSqlStatement(v, system)
    if (next === v) continue
    if (next) attrs[key] = next
    else delete attrs[key]
    changed = true
  }
  return changed
}

const SPAN_KIND_CLIENT = 2

// ── Database error text (#2370) ────────────────────────────────────────────
// A database server that rejects a bound value echoes it in its error message
// (`invalid input syntax for type integer: "<value>"`), and the instrumentation
// copies that message into the span's status, the exception event's message
// and the stack header. Only the text goes: the error class or code
// (`exception.type`), the stack frames (the code locus, ADR-216) and every
// attribute stay.

// Off only when explicitly switched off; unset means on.
export function stripDbErrorsEnabled(env: Env = process.env): boolean {
  return onUnlessOff(env.NEAT_OTEL_STRIP_DB_ERRORS)
}

export const DB_ERROR_REDACTED = 'database error text redacted (NEAT_OTEL_STRIP_DB_ERRORS=0 keeps it)'

// A Node system error code (`ECONNREFUSED`, `EAI_AGAIN`). Its message is
// Node's own, names the peer and carries no bound value. No SQLSTATE starts
// with E, and MySQL's `ER_*` codes don't match. A driver can use the same
// shape for a server error (tedious's `EREQUEST`), so the message must also
// read as Node's: it names the code itself (`connect ECONNREFUSED <addr>`).
const NODE_SYSTEM_ERROR = /^(?:E[A-Z]+|EAI_[A-Z]+)$/

function isNodeNetworkError(type: unknown, message: unknown): boolean {
  return typeof type === 'string' && NODE_SYSTEM_ERROR.test(type) && typeof message === 'string' && new RegExp(`\\b${type}\\b`).test(message)
}
const STACK_FRAME = /^\s+at\s/

function isDbClientSpan(span: MutableSpan): boolean {
  const a = span.attributes
  if (span.kind !== SPAN_KIND_CLIENT || !a) return false
  const set = (v: unknown) => typeof v === 'string' && v.length > 0
  return set(a['db.system']) || set(a['db.system.name'])
}

// Keeps the frames and the error's name; the header's message lines go.
function redactStackHeader(stack: string, type: unknown, replacement: string = DB_ERROR_REDACTED): string {
  const lines = stack.split('\n')
  const firstFrame = lines.findIndex((l) => STACK_FRAME.test(l))
  const head = /^([A-Za-z_$][\w$.]*)(?::|$)/.exec(lines[0] ?? '')?.[1] ?? (typeof type === 'string' && type ? type : 'Error')
  const header = `${head}: ${replacement}`
  return firstFrame === -1 ? header : [header, ...lines.slice(firstFrame)].join('\n')
}

// An exception type that marks a database error wherever it is recorded: the
// app's own span, a framework's request-handler span, an ORM span. The codes
// and classes are data (db-error-types.json), each captured from a real driver
// error; code reads them and names no driver.
const DB_ERROR_CODES = (dbErrorTypes as { codes: Array<{ pattern: string }> }).codes.map((c) => new RegExp(c.pattern))
const DB_ERROR_CLASSES = new Set((dbErrorTypes as { classes: Array<{ name: string }> }).classes.map((c) => c.name))

export function isDbErrorType(type: unknown): boolean {
  if (typeof type !== 'string' || !type) return false
  return DB_ERROR_CLASSES.has(type) || DB_ERROR_CODES.some((re) => re.test(type))
}

const GRPC_STATUS_NAMES = (grpcStatusCodes as { names: Record<string, string> }).names

// A native gRPC failure: the span is an RPC and the exception's numeric type is
// its own gRPC status code. Its text is not kept either: grpc-js sends a server
// handler's error message to the caller as the status details, so the caller's
// `14 UNAVAILABLE: <details>` can carry a database error's text, in a process
// that never saw the database span. What stays is `<code> <NAME>`
// (`2 UNKNOWN`), from the status code table. Undefined for any other span.
export function grpcStatusLine(type: unknown, attrs: Attrs | undefined): string | undefined {
  if (typeof type !== 'string' || !attrs || attrs['rpc.system'] === undefined) return undefined
  if (String(attrs['rpc.grpc.status_code']) !== type) return undefined
  const name = GRPC_STATUS_NAMES[type]
  return name ? `${type} ${name}` : DB_ERROR_REDACTED
}

function redactEvent(a: Attrs, replacement: string = DB_ERROR_REDACTED): boolean {
  let changed = false
  if (typeof a['exception.message'] === 'string' && a['exception.message'] !== replacement) {
    a['exception.message'] = replacement
    changed = true
  }
  const st = a['exception.stacktrace']
  if (typeof st === 'string') {
    const next = redactStackHeader(st, a['exception.type'], replacement)
    if (next !== st) {
      a['exception.stacktrace'] = next
      changed = true
    }
  }
  return changed
}

// A remembered message shorter than this is not matched inside other text:
// too short a string would redact unrelated messages that happen to hold it.
const MIN_REMEMBERED = 12

function containsAny(text: string, known: Iterable<string>): boolean {
  for (const m of known) if (m.length >= MIN_REMEMBERED && text.includes(m)) return true
  return false
}

// Mutates the span in place. Returns the original messages it redacted, so
// the caller can match them on later spans of the same trace.
//   - On a database CLIENT span, every exception event's text and the status
//     message go, except a Node network error's (which names the peer).
//   - On any span, an exception event whose type marks a database error
//     (isDbErrorType) loses its text, and so does a status message equal to
//     that event's original message: a framework or the app recorded the
//     driver's error on its own span.
//   - On any span, an exception message, stack header or status message that
//     contains a message in `known` (database error text already redacted in
//     this trace) loses its text: the same error re-recorded, or wrapped
//     (`load failed: <message>`), with a type that says nothing.
export function redactDbErrorText(span: MutableSpan, known: Iterable<string> = []): string[] {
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
    const grpcLine = grpcStatusLine(type, span.attributes)
    if (grpcLine !== undefined) {
      redactEvent(a, grpcLine)
      grpcStatus = grpcLine
      continue
    }
    const seen =
      (typeof message === 'string' && containsAny(message, knownList)) ||
      (typeof stack === 'string' && containsAny(stackHeader(stack), knownList))
    if (!dbClient && !isDbErrorType(type) && !seen) continue
    if (typeof message === 'string' && message !== DB_ERROR_REDACTED) redacted.add(message)
    redactEvent(a)
    anyRedacted = true
  }
  const status = span.status
  if (status && typeof status.message === 'string' && status.message && status.message !== DB_ERROR_REDACTED) {
    const msg = status.message
    const redact = dbClient
      ? msg !== kept
      : // A database error was on this span and the span failed: whatever the
        // status says (a copy, a truncated copy, the app's own wording around
        // the value) is about that error, so none of it is kept.
        (anyRedacted && status.code === SPAN_STATUS_ERROR) ||
        relatedTo(msg, redacted) ||
        relatedTo(msg, knownList)
    if (redact) {
      if (dbClient) redacted.add(msg)
      status.message = DB_ERROR_REDACTED
    } else if (grpcStatus !== undefined) {
      // The gRPC status message carries the same details as the exception.
      status.message = grpcStatus
    }
  }
  return [...redacted]
}

const SPAN_STATUS_ERROR = 2

// A status message tied to a database error message: equal, containing it, or
// contained in it (a truncated copy, as an app that caps its status length
// writes). The shorter side must be long enough for the match to mean something.
function relatedTo(status: string, messages: Iterable<string>): boolean {
  for (const m of messages) {
    if (status === m) return true
    if (m.length >= MIN_REMEMBERED && status.includes(m)) return true
    if (status.length >= MIN_REMEMBERED && m.includes(status)) return true
  }
  return false
}

function stackHeader(stack: string): string {
  const lines = stack.split('\n')
  const firstFrame = lines.findIndex((l) => STACK_FRAME.test(l))
  return (firstFrame === -1 ? lines : lines.slice(0, firstFrame)).join('\n')
}

// A failed gRPC call's text: the instrumentation copies the error message to
// the `grpc.error_message` attribute and the status message on both sides.
// On the server it is the handler's own error (a database error's text, with
// its code as `rpc.grpc.status_code`, `22P02`); grpc-js then sends that
// message to the caller as the status details, so the client's text carries
// it too. Both become `<code> <NAME>` from the status code table (`2 UNKNOWN`)
// for a known code, else the redaction line. Returns whether anything changed.
export function redactGrpcErrorText(span: MutableSpan): boolean {
  const a = span.attributes
  if (!a || a['rpc.system'] === undefined || a['rpc.grpc.status_code'] === undefined) return false
  const code = String(a['rpc.grpc.status_code'])
  if (code === '0') return false
  // Fail closed: only a known gRPC status code (0 to 16) keeps anything, and
  // that is its name. Any other code (a database code, tedious's `EREQUEST`,
  // an `ERR_*`) is the handler's own error, so its text goes.
  const name = GRPC_STATUS_NAMES[code]
  const line = name ? `${code} ${name}` : DB_ERROR_REDACTED
  let changed = false
  if (typeof a['grpc.error_message'] === 'string' && a['grpc.error_message'] !== line) {
    a['grpc.error_message'] = line
    changed = true
  }
  const status = span.status
  if (status && typeof status.message === 'string' && status.message && status.message !== line && status.message !== DB_ERROR_REDACTED) {
    status.message = line
    changed = true
  }
  return changed
}

// Per trace, the database error messages already redacted, so a later span of
// the same trace that carries one (an ancestor recording the same error, or
// wrapping it) loses it too. A database client span ends before the spans
// that called it. Bounded three ways: at most `traceCap` traces (the oldest
// goes first) and `perTrace` messages each; a trace's entry goes when the
// first span this process started in it (its local root) ends; and an entry
// older than `ttlMs` is dropped on the next look.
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
  remember(traceId: string | undefined, messages: string[]): void {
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

function spanIdOf(span: MutableSpan): string | undefined {
  try {
    return typeof span.spanContext === 'function' ? span.spanContext().spanId : undefined
  } catch {
    return undefined
  }
}

function traceIdOf(span: MutableSpan): string | undefined {
  try {
    return typeof span.spanContext === 'function' ? span.spanContext().traceId : undefined
  } catch {
    return undefined
  }
}

// Strips query strings from every span; on SERVER spans the end user's address
// and user agent, and the concrete path once the route is templated; on CLIENT
// spans the path of a push-service call; the arguments of Redis commands; and,
// at a span's end, a database client span's error text.
// Each part can be turned off on its own. Before any of that, a SERVER span's
// route is checked against its own path (route.ts, #2271); that check is not a
// strip and always runs.
export class NeatQueryStripSpanProcessor {
  // Literals in database statements read `?` (#2386).
  private readonly statements: boolean
  private readonly query: boolean
  private readonly client: boolean
  private readonly path: boolean
  private readonly redis: boolean
  private readonly dbErrors: boolean
  private readonly mounts = new MountTemplates()
  private readonly dbMessages = new DbErrorMessages()
  constructor(opts: { query?: boolean; client?: boolean; path?: boolean; redis?: boolean; dbErrors?: boolean; statements?: boolean } = {}) {
    this.query = opts.query ?? true
    this.client = opts.client ?? true
    this.statements = opts.statements ?? true
    this.path = opts.path ?? true
    this.redis = opts.redis ?? true
    this.dbErrors = opts.dbErrors ?? true
  }
  private strip(span: MutableSpan): void {
    if (this.query) stripQueryAttributes(span.attributes)
    if (this.client && span.kind === SPAN_KIND_SERVER) stripClientAttributes(span.attributes)
    // The framework's own request span (INTERNAL under the http server span,
    // as @fastify/otel's is) can carry the concrete path beside its route too.
    if (this.path && (span.kind === SPAN_KIND_SERVER || span.kind === SPAN_KIND_INTERNAL)) templateServerPath(span.attributes)
    if (this.path && span.kind === SPAN_KIND_CLIENT) stripPushPath(span.attributes)
    if (this.redis) stripRedisArguments(span.attributes)
    if (this.statements) maskStatementAttributes(span.attributes, scopeNameOf(span))
  }
  onStart(span: MutableSpan, _ctx?: Context): void {
    // An Express router span names its mount template in http.route when it
    // starts; the server span reads them at its end.
    if (span.kind !== SPAN_KIND_SERVER) this.mounts.record(traceIdOf(span), span.attributes)
    if (this.dbErrors) this.dbMessages.started(traceIdOf(span), spanIdOf(span))
    this.strip(span)
  }
  onEnd(span: MutableSpan): void {
    if (span.kind === SPAN_KIND_SERVER) {
      const { mounts, opaque } = this.mounts.take(traceIdOf(span))
      honestServerRoute(span.attributes, mounts, opaque)
    }
    this.strip(span)
    // The status and the exception event are set after the span starts, so the
    // database error text comes off here, ahead of the exporter.
    if (this.dbErrors) {
      const trace = traceIdOf(span)
      this.dbMessages.remember(trace, redactDbErrorText(span, this.dbMessages.known(trace)))
      redactGrpcErrorText(span)
      this.dbMessages.ended(trace, spanIdOf(span))
    }
  }
  forceFlush(): Promise<void> {
    return Promise.resolve()
  }
  shutdown(): Promise<void> {
    return Promise.resolve()
  }
}
