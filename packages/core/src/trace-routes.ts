// The route each recent trace was serving, by trace id (neat#2674). A span whose call site names only a build chunk
// (`.next/server/chunks/...`) still happened inside a request to a known route, and that route's source file is the
// nearest real file. The spans that name the route usually end, and so arrive, after the calls made inside them, so
// the receiver notes them here as soon as a request is parsed, before any span of it is handled. Ingest reads them
// when it needs the fallback. No imports: both the receiver and ingest use it.

export interface TraceRouteHint {
  service: string
  // The span's own kind (2 = SERVER) and name, and the route fields it carries, as parsed.
  kind?: number
  name?: string
  nextSpanName?: string
  httpRoute?: string
  httpMethod?: string
}

const TTL_MS = 5 * 60 * 1000
const MAX_TRACES = 20_000
const MAX_HINTS_PER_TRACE = 4

const hints = new Map<string, { hints: TraceRouteHint[]; expiresAt: number }>()

// Whether a span names the route its trace serves: a server span with a route, or Next.js's own route span.
function namesRoute(h: TraceRouteHint): boolean {
  if (h.kind === 2 && h.httpRoute) return true
  return /^executing api route /.test(h.nextSpanName ?? h.name ?? '')
}

export function noteTraceRoute(traceId: string | undefined, hint: TraceRouteHint, now: number = Date.now()): void {
  if (!traceId || !namesRoute(hint)) return
  const entry = hints.get(traceId)
  if (entry && entry.expiresAt > now) {
    if (entry.hints.length < MAX_HINTS_PER_TRACE) entry.hints.push(hint)
    return
  }
  hints.delete(traceId)
  hints.set(traceId, { hints: [hint], expiresAt: now + TTL_MS })
  while (hints.size > MAX_TRACES) {
    const oldest = hints.keys().next().value
    if (oldest === undefined) break
    hints.delete(oldest)
  }
}

export function traceRouteHints(traceId: string | undefined, now: number = Date.now()): TraceRouteHint[] {
  if (!traceId) return []
  const entry = hints.get(traceId)
  if (!entry) return []
  if (entry.expiresAt <= now) {
    hints.delete(traceId)
    return []
  }
  return entry.hints
}

export function resetTraceRoutes(): void {
  hints.clear()
}
