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

type Attrs = Record<string, unknown>
interface MutableSpan {
  kind?: number
  attributes?: Attrs
  spanContext?: () => { traceId?: string }
}

// Attributes that carry a whole URL or a path-plus-query. `url.query` is the
// query alone, so it is dropped rather than trimmed.
const URL_KEYS = ['url.full', 'http.url', 'http.target'] as const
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
  for (const key of URL_KEYS) {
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

function traceIdOf(span: MutableSpan): string | undefined {
  try {
    return typeof span.spanContext === 'function' ? span.spanContext().traceId : undefined
  } catch {
    return undefined
  }
}

// Strips query strings from every span; on SERVER spans the end user's address
// and user agent, and the concrete path once the route is templated; on CLIENT
// spans the path of a push-service call; and the arguments of Redis commands.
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
  private readonly mounts = new MountTemplates()
  constructor(opts: { query?: boolean; client?: boolean; path?: boolean; redis?: boolean; statements?: boolean } = {}) {
    this.query = opts.query ?? true
    this.client = opts.client ?? true
    this.statements = opts.statements ?? true
    this.path = opts.path ?? true
    this.redis = opts.redis ?? true
  }
  private strip(span: MutableSpan): void {
    if (this.query) stripQueryAttributes(span.attributes)
    if (this.client && span.kind === SPAN_KIND_SERVER) stripClientAttributes(span.attributes)
    if (this.path && span.kind === SPAN_KIND_SERVER) templateServerPath(span.attributes)
    if (this.path && span.kind === SPAN_KIND_CLIENT) stripPushPath(span.attributes)
    if (this.redis) stripRedisArguments(span.attributes)
    if (this.statements) maskStatementAttributes(span.attributes, scopeNameOf(span))
  }
  onStart(span: MutableSpan, _ctx?: Context): void {
    // An Express router span names its mount template in http.route when it
    // starts; the server span reads them at its end.
    if (span.kind !== SPAN_KIND_SERVER) this.mounts.record(traceIdOf(span), span.attributes)
    this.strip(span)
  }
  onEnd(span: MutableSpan): void {
    if (span.kind === SPAN_KIND_SERVER) {
      const { mounts, opaque } = this.mounts.take(traceIdOf(span))
      honestServerRoute(span.attributes, mounts, opaque)
    }
    this.strip(span)
  }
  forceFlush(): Promise<void> {
    return Promise.resolve()
  }
  shutdown(): Promise<void> {
    return Promise.resolve()
  }
}
