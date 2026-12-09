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

type Attrs = Record<string, unknown>
interface MutableSpan {
  kind?: number
  attributes?: Attrs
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

// Strips query strings from every span and, on SERVER spans, the end user's
// address and user agent. Each part can be turned off on its own.
export class NeatQueryStripSpanProcessor {
  private readonly query: boolean
  private readonly client: boolean
  constructor(opts: { query?: boolean; client?: boolean } = {}) {
    this.query = opts.query ?? true
    this.client = opts.client ?? true
  }
  private strip(span: MutableSpan): void {
    if (this.query) stripQueryAttributes(span.attributes)
    if (this.client && span.kind === SPAN_KIND_SERVER) stripClientAttributes(span.attributes)
  }
  onStart(span: MutableSpan, _ctx?: Context): void {
    this.strip(span)
  }
  onEnd(span: MutableSpan): void {
    this.strip(span)
  }
  forceFlush(): Promise<void> {
    return Promise.resolve()
  }
  shutdown(): Promise<void> {
    return Promise.resolve()
  }
}
