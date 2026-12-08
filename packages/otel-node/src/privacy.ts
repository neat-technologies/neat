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
  attributes?: Attrs
}

// Attributes that carry a whole URL or a path-plus-query. `url.query` is the
// query alone, so it is dropped rather than trimmed.
const URL_KEYS = ['url.full', 'http.url', 'http.target'] as const
const QUERY_KEY = 'url.query'

// Off only when explicitly switched off; unset means on.
export function stripQueryEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = (env.NEAT_OTEL_STRIP_QUERY ?? '').trim().toLowerCase()
  return !(v === '0' || v === 'false' || v === 'off' || v === 'no')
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

export class NeatQueryStripSpanProcessor {
  onStart(span: MutableSpan, _ctx?: Context): void {
    stripQueryAttributes(span.attributes)
  }
  onEnd(span: MutableSpan): void {
    stripQueryAttributes(span.attributes)
  }
  forceFlush(): Promise<void> {
    return Promise.resolve()
  }
  shutdown(): Promise<void> {
    return Promise.resolve()
  }
}
