// The route each recent trace was serving, by trace id (neat#2674). A span whose call site names only a build chunk
// (`.next/server/chunks/...`) still happened inside a request to a known route, and that route's source file is the
// nearest real file. The spans that name the route usually end, and so arrive, after the calls made inside them, so
// the receiver notes them here as soon as a request is parsed, before any span of it is handled. Ingest reads them
// when it needs the fallback. No imports: both the receiver and ingest use it.

export interface TraceRouteHint {
  service: string
  // The span that names the route, so a call can be matched to its own request's route.
  spanId?: string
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
// Each recent span's parent, by trace, so a call can be walked up to its own request (neat#2674 review).
const MAX_LINKS = 200_000
const MAX_LINKS_PER_TRACE = 512
const parents = new Map<string, Map<string, string>>()
let linkCount = 0

export function noteSpanParent(traceId: string | undefined, spanId: string | undefined, parentSpanId: string | undefined): void {
  if (!traceId || !spanId || !parentSpanId) return
  let links = parents.get(traceId)
  if (!links) {
    links = new Map()
    parents.set(traceId, links)
  }
  if (links.size >= MAX_LINKS_PER_TRACE || links.has(spanId)) return
  links.set(spanId, parentSpanId)
  linkCount++
  while (linkCount > MAX_LINKS) {
    const oldest = parents.keys().next().value
    if (oldest === undefined) break
    linkCount -= parents.get(oldest)!.size
    parents.delete(oldest)
  }
}

/**
 * The route hint of the request a span ran under: the nearest ancestor that names a route. When the chain can't be
 * followed, the trace's only route for the service; with more than one, none, so a call never takes another request's
 * route.
 */
export function routeHintForSpan(traceId: string | undefined, spanId: string | undefined, parentSpanId: string | undefined, service: string): TraceRouteHint | undefined {
  const own = traceRouteHints(traceId).filter((h) => h.service === service)
  if (own.length === 0) return undefined
  const bySpan = new Map(own.filter((h) => h.spanId).map((h) => [h.spanId!, h]))
  const links = traceId ? parents.get(traceId) : undefined
  let at = parentSpanId
  for (let i = 0; at && i < 64; i++) {
    const h = bySpan.get(at)
    if (h) return h
    at = links?.get(at)
  }
  void spanId
  // Next.js names one request's route twice (its server span's http.route and its route span's name): compare the
  // template each names.
  const template = (h: TraceRouteHint): string =>
    /^executing api route \((?:pages|app)\) (\/\S*)$/.exec(h.nextSpanName ?? h.name ?? '')?.[1]?.replace(/\/route$/, '') ?? h.httpRoute ?? ''
  const routes = new Set(own.map(template))
  return routes.size === 1 ? own[0] : undefined
}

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
  parents.clear()
  linkCount = 0
}
