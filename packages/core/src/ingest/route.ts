import {
  EdgeType,
  NodeType,
  ROUTE_STATUS_CODES_LIMIT,
  isPageRoute,
  routeId,
  serviceId,
  type GraphEdge,
  type RouteNode,
} from '@neat.is/types'
import { isCheckRequest } from '@neat.is/types/redact'
import { normalizePathTemplate, observedRouteTemplate, templateProducesPath } from '../identity/route.js'
import type { NeatGraph } from '../graph.js'
import type { ParsedSpan } from '../otel.js'
import { httpResponseStatus, pickAttr, pickAttrFrom, spanServesHttpRoute, type AttrBag } from './span.js'
import type { SpanIngest } from './context.js'
import { upsertObservedEdge } from './edges.js'

// Inbound route fusion: SERVER spans onto declared RouteNodes, and
// observed-first RouteNodes (ADR-204, ADR-253, ADR-275).
// Moved out of ingest.ts; ingest.ts re-exports the public names.

// Next.js API-route serving spans name the matched route in `next.span_name`
// (mirrored on the span's own name), NOT in `http.route`: the Pages Router emits
// `executing api route (pages) /api/products/[productId]` and the App Router
// `executing api route (app) /api/products/[productId]`. That phrase carries the
// *templated* route — `[productId]` brackets and all — which is what fuses onto a
// declared RouteNode; the same request's `http.target` carries only the concrete
// path (`/api/products/L9ECAV7KIM`), which no param template ever matches. Pull
// the template out of that phrase so a Next route earns its OBSERVED twin the way
// an Express `http.route` already does (ADR-204). Returns undefined for any span
// without the phrase, so the caller falls back to `http.route` and every other
// framework fuses exactly as before — the source is additive, never a swap.
export const NEXT_API_ROUTE_SPAN_NAME = /^executing api route \((?:pages|app)\) (\/\S*)$/

export function nextApiRouteTemplate(span: ParsedSpan): string | undefined {
  const raw = pickAttr(span, 'next.span_name') ?? span.name
  const match = raw ? NEXT_API_ROUTE_SPAN_NAME.exec(raw) : null
  return match ? match[1] : undefined
}

// Match a SERVER span's `http.route` to the RouteNode the static extractor
// minted, by normalized (method, template) so param-syntax differences
// (`{id}` vs `:id` vs `<int:id>`) don't block the fusion. Returns the node id or
// undefined. An unmatched template mints an observed-first route in handleSpan
// (ADR-275).
export function findRouteNodeByHttpRoute(
  graph: NeatGraph,
  serviceName: string,
  method: string | undefined,
  httpRoute: string,
): string | undefined {
  const target = normalizePathTemplate(httpRoute)
  let found: string | undefined
  graph.forEachNode((id, attrs) => {
    if (found) return
    const a = attrs as RouteNode & { type?: string }
    if (a.type !== NodeType.RouteNode) return
    if (routeMatchesTemplate(a, serviceName, method, target)) found = id
  })
  return found
}

// The one rule a (service, method, template) matches a RouteNode by: the same
// service, the same method or a route method of `ALL` (any method when `method`
// is undefined), and the same normalizePathTemplate key. `normalisedTemplate` is
// already reduced. SERVER spans fuse by it (above), and an OpenAPI operation
// matches a route by it (ADR-297 decision 2, divergence-query.md §5k).
export function routeMatchesTemplate(
  route: RouteNode,
  serviceName: string,
  method: string | undefined,
  normalisedTemplate: string,
): boolean {
  if (route.service !== serviceName) return false
  const m = method?.toUpperCase()
  if (m && route.method !== 'ALL' && route.method !== m) return false
  return normalizePathTemplate(route.pathTemplate) === normalisedTemplate
}

// The request path of a SERVER span that names no route template (ADR-253, #1420):
// `url.path`, else `http.target`, else the path of `url.full` / `http.url`, with
// the query and fragment dropped. Jaeger-era and OpenTracing HTTP instrumentation
// records the concrete request and never the matched template.
export function serverRequestPath(span: ParsedSpan): string | undefined {
  return requestPathFromAttrs(span.attributes)
}

// The same read off a bare attribute bag, for a caller holding an incident's span attributes
// rather than the span (a Recon failure's failing call, incident-card.md section 7).
export function requestPathFromAttrs(attrs: AttrBag): string | undefined {
  let raw = pickAttrFrom(attrs, 'url.path', 'http.target')
  if (!raw) {
    const url = pickAttrFrom(attrs, 'url.full', 'http.url')
    if (!url) return undefined
    try {
      raw = new URL(url).pathname
    } catch {
      return undefined
    }
  }
  const path = raw.split('?')[0]!.split('#')[0]!
  return path.startsWith('/') ? path : undefined
}

// A declared template segment that names a parameter: `:id`, `{id}`, `<id>` /
// `<int:id>`, `[id]`.
export function isTemplateParam(seg: string): boolean {
  return seg.startsWith(':') || seg.startsWith('{') || seg.startsWith('<') || seg.startsWith('[')
}

// Match a SERVER span's concrete request path against the RouteNodes the static
// extractor minted for its service. A param segment matches exactly one path
// segment, a literal matches itself (case-insensitive), and the method must agree
// when the span names one. Exactly one matching route joins; none or several join
// nothing, so a request that two declared routes could serve is never guessed at.
// A concrete URL never mints a RouteNode; only a template does (ADR-275).
export function templateMatchesPath(template: string, requestPath: string): boolean {
  return templateSegmentsMatch(template, requestPath.split('/').filter((x) => x.length > 0))
}

function templateSegments(template: string): string[] {
  return template.split('?')[0]!.split('/').filter((x) => x.length > 0)
}

// Whether two templates could match one concrete path: the same number of segments, and each
// pair equal without case or a parameter on either side. The sibling of templateMatchesPath for
// comparing two declarations: overlapping case faults (sandbox-qa.md §9) and tied stub fixtures
// (§8) are both found with it, and the stub answers with templateMatchesPath, so the two never
// disagree about what `/V1/send` and `/v1/send` are.
export function templatesOverlap(a: string, b: string): boolean {
  const x = templateSegments(a)
  const y = templateSegments(b)
  if (x.length !== y.length) return false
  for (let i = 0; i < x.length; i++) {
    if (isTemplateParam(x[i]!) || isTemplateParam(y[i]!)) continue
    if (x[i]!.toLowerCase() !== y[i]!.toLowerCase()) return false
  }
  return true
}

// How many segments of a template are literal (not parameters): the stub's specificity rule.
export function templateLiteralCount(template: string): number {
  return templateSegments(template).filter((seg) => !isTemplateParam(seg)).length
}

// A param segment matches exactly one path segment, a literal matches itself (case-insensitive).
function templateSegmentsMatch(template: string, segs: readonly string[]): boolean {
  const tpl = templateSegments(template)
  if (tpl.length !== segs.length) return false
  for (let i = 0; i < tpl.length; i++) {
    if (isTemplateParam(tpl[i]!)) continue
    if (tpl[i]!.toLowerCase() !== segs[i]!.toLowerCase()) return false
  }
  return true
}

export function findRouteNodeByRequestPath(
  graph: NeatGraph,
  serviceName: string,
  method: string | undefined,
  requestPath: string,
  // A call from another service never reaches a page, so it leaves pages out (neat#2452).
  options: { pages?: boolean } = {},
): string | undefined {
  const segs = requestPath.split('/').filter((x) => x.length > 0)
  const m = method?.toUpperCase()
  const matches: string[] = []
  // Declared pages are looked at only when no other route matches, so `/:slug` never makes an
  // API route's match ambiguous (otel-ingest.md, ADR-253's join).
  const pages: string[] = []
  graph.forEachNode((id, attrs) => {
    const a = attrs as RouteNode & { type?: string }
    if (a.type !== NodeType.RouteNode || a.service !== serviceName) return
    if (m && a.method !== 'ALL' && a.method !== m) return
    if (templateSegmentsMatch(a.pathTemplate, segs)) (isPageRoute(a) ? pages : matches).push(id)
  })
  const from = matches.length > 0 || options.pages === false ? matches : pages
  return from.length === 1 ? from[0] : undefined
}

// The HTTP methods a route can be keyed on. A span whose method falls outside
// them (semconv's `_OTHER`, a custom verb) still fuses onto a declared route but
// never mints one.
export const ROUTE_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'CONNECT', 'TRACE'])

// Mint a RouteNode from a served route no extractor declared (ADR-275), the
// observed-first shape gRPC methods, GraphQL operations and WebSocket channels
// already have. Keyed on `routeId(service, method, template)`, the id a static
// extractor gives the same route, so a later extraction lands on this node and
// flips it to `merged`. `path` / `line` come from the span's `code.*` (the
// route's registration frame NEAT's instrumentation stamps) when present, and are
// otherwise absent, never fabricated (file-awareness.md §6).
export function ensureObservedRouteNode(
  graph: NeatGraph,
  service: string,
  method: string,
  template: string,
  callSite: { file: string; line?: number } | undefined,
): string {
  const id = routeId(service, method, template)
  if (graph.hasNode(id)) return id
  const node: RouteNode = {
    id,
    type: NodeType.RouteNode,
    name: `${method} ${template}`,
    service,
    method,
    pathTemplate: template,
    ...(callSite ? { path: callSite.file } : {}),
    ...(callSite?.line !== undefined ? { line: callSite.line } : {}),
    discoveredVia: 'otel',
    observedVia: ['otel'],
  }
  graph.addNode(id, node)
  return id
}

// An observed RouteNode minted from a span with no call site takes `path` /
// `line` from the first later span for the route that has one; a node that has
// a location keeps it (otel-ingest.md, ADR-275 rules, #2380). Fastify's own
// INTERNAL request span names the route but carries no `code.*`, and it is
// ingested before the http SERVER span that does.
export function fillObservedRouteLocation(
  graph: NeatGraph,
  id: string,
  callSite: { file: string; line?: number } | undefined,
): void {
  if (!callSite || !graph.hasNode(id)) return
  const node = graph.getNodeAttributes(id) as RouteNode
  if (node.discoveredVia !== 'otel' || node.path !== undefined) return
  graph.mergeNodeAttributes(id, {
    path: callSite.file,
    ...(callSite.line !== undefined && node.line === undefined ? { line: callSite.line } : {}),
  } as Partial<RouteNode>)
}

/**
 * Keep the newest real use of a route apart from its newest request (production-comparison.md section 1). A check
 * (a health check, an uptime monitor, NEAT itself) starts the watch and is never use. Spans can arrive out of order.
 */
function recordUse(graph: NeatGraph, edgeId: string, ts: string, used: boolean): void {
  const e = graph.getEdgeAttributes(edgeId) as GraphEdge
  const since = e.useSince === undefined || Date.parse(ts) < Date.parse(e.useSince) ? ts : e.useSince
  graph.setEdgeAttribute(edgeId, 'useSince', since)
  graph.setEdgeAttribute(edgeId, 'useCount', (e.useCount ?? 0) + (used ? 1 : 0))
  if (used && (e.lastUse === undefined || Date.parse(ts) > Date.parse(e.lastUse))) graph.setEdgeAttribute(edgeId, 'lastUse', ts)
}

/**
 * Count one response status code on a route edge (ADR-297, otel-ingest.md). Keeps at
 * most ROUTE_STATUS_CODES_LIMIT distinct codes and counts any further one under
 * `other`. Returns undefined for a value that isn't an HTTP status code, which leaves
 * the edge as it was.
 */
export function countStatusCode(
  prior: Record<string, number> | undefined,
  status: number,
): Record<string, number> | undefined {
  if (!Number.isInteger(status) || status < 100 || status > 999) return undefined
  const counts = { ...(prior ?? {}) }
  const code = String(status)
  if (counts[code] !== undefined) counts[code] += 1
  else if (Object.keys(counts).filter((k) => k !== 'other').length < ROUTE_STATUS_CODES_LIMIT) counts[code] = 1
  else counts.other = (counts.other ?? 0) + 1
  return counts
}

// One request counts once on its route (otel-ingest.md). Next.js reports one request with several spans that each
// name its route: behind proxy.ts an outer SERVER span with the concrete path, an inner SERVER span with the
// template, and a middleware span with the method and path; and once `http` is required after the SDK starts, the
// http instrumentation wraps Next's SERVER span in one of its own. They are joined, per trace and route, only where
// Next is involved, so two real requests are never merged:
//  - parent and child, when either is a Next span (`next.span_type`);
//  - two children of one parent, only when one is Next's middleware span (`Middleware.execute`), which never
//    stands for a request of its own.
// Two requests that share a parent and neither is middleware (a client retrying inside one span) both count.
// Kept per graph and bounded; the order spans arrive in doesn't matter.
const COUNTED_REQUEST_IDS_LIMIT = 20_000

interface CountedSpan {
  next: boolean
  middleware: boolean
}
interface CountedRequests {
  // trace+route+spanId of each counted span.
  spans: Map<string, CountedSpan>
  // trace+route+parentSpanId to the counted spans under it.
  children: Map<string, CountedSpan[]>
}
const countedRequests = new WeakMap<NeatGraph, CountedRequests>()

function bounded<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > COUNTED_REQUEST_IDS_LIMIT) map.delete(map.keys().next().value!)
}

export function firstSpanOfRequest(
  graph: NeatGraph,
  span: Pick<ParsedSpan, 'traceId' | 'spanId' | 'parentSpanId' | 'attributes'>,
  routeNodeId: string,
): boolean {
  if (!span.traceId || !span.spanId) return true
  let seen = countedRequests.get(graph)
  if (!seen) {
    seen = { spans: new Map(), children: new Map() }
    countedRequests.set(graph, seen)
  }
  const key = (id: string): string => `${span.traceId}\u0000${routeNodeId}\u0000${id}`
  const type = span.attributes['next.span_type']
  const me: CountedSpan = { next: typeof type === 'string', middleware: type === 'Middleware.execute' }
  const parent = span.parentSpanId ? seen.spans.get(key(span.parentSpanId)) : undefined
  const children = seen.children.get(key(span.spanId)) ?? []
  const siblings = span.parentSpanId ? (seen.children.get(key(span.parentSpanId)) ?? []) : []
  const repeat =
    (parent !== undefined && (me.next || parent.next)) ||
    children.some((c) => me.next || c.next) ||
    siblings.some((c) => me.middleware || c.middleware)
  bounded(seen.spans, key(span.spanId), me)
  if (span.parentSpanId) bounded(seen.children, key(span.parentSpanId), [...siblings, me])
  return !repeat
}

/** Returns the route the served request matched, for the sequence ledger (recon-flows.md section 2). */
export function ingestServerRoute(s: SpanIngest): string | undefined {
  const { ctx, span, ts, isError, durationMs, errorDetail, callSiteEvidence } = s
  // A SERVER span's route fuses onto the declared RouteNode, giving an inbound
  // route its OBSERVED twin the way GraphQL/gRPC serving spans do (#576). Matched
  // by normalized (method, template) so a route NEAT extracted gets its observed
  // counterpart. Next.js names
  // the template in `next.span_name` rather than `http.route`, so prefer that
  // templated form over the concrete path when it's present (ADR-204); a span
  // carrying neither falls through with no edge, as before.
  // With no template at all, the concrete request path joins a declared route only
  // when exactly one route of this service matches it (ADR-253).
  // A template that matches no declared route mints an observed-first RouteNode
  // (ADR-275), like a gRPC method or GraphQL operation; a bare path never does.
  // A template that can't produce the span's own request path isn't the route
  // the request was served by (a mount prefix the instrumentation lost, a 404
  // carrying a middleware's path). It is set aside and the span joins by its
  // path, never minting, and the edge says so (otel-ingest.md, #2271).
  const spanTemplate = nextApiRouteTemplate(span) ?? span.httpRoute
  const concretePath = serverRequestPath(span)
  const routeUnverified =
    spanTemplate !== undefined && concretePath !== undefined && templateProducesPath(spanTemplate, concretePath) === false
  const fusionRoute = routeUnverified ? undefined : spanTemplate
  const requestPath = fusionRoute ? undefined : concretePath
  if (
    (fusionRoute || requestPath) &&
    spanServesHttpRoute(span.kind, span.httpMethod)
  ) {
    let routeNodeId = fusionRoute
      ? findRouteNodeByHttpRoute(ctx.graph, span.service, span.httpMethod, fusionRoute)
      : findRouteNodeByRequestPath(ctx.graph, span.service, span.httpMethod, requestPath!)
    // A template no extractor declared mints its own RouteNode (ADR-275). A bare
    // request path never does: only a template names a route. A gRPC call served
    // over HTTP (C# Grpc.AspNetCore's `/pkg.Service/Method` route) is a method,
    // not a route, and its node is minted above.
    const method = span.httpMethod?.toUpperCase()
    const template = fusionRoute ? observedRouteTemplate(fusionRoute) : undefined
    if (!routeNodeId && template && method && ROUTE_METHODS.has(method) && !span.rpcService) {
      routeNodeId = ensureObservedRouteNode(ctx.graph, span.service, method, template, callSiteEvidence)
    } else if (routeNodeId) {
      fillObservedRouteLocation(ctx.graph, routeNodeId, callSiteEvidence)
    }
    // A second span of a request already counted on this route adds nothing (one request counts once).
    if (routeNodeId && !firstSpanOfRequest(ctx.graph, span, routeNodeId)) return undefined
    if (routeNodeId) {
      const routeSvc = (ctx.graph.getNodeAttributes(routeNodeId) as RouteNode).service
      const up = upsertObservedEdge(ctx.graph, EdgeType.CONTAINS, serviceId(routeSvc), routeNodeId, ts, isError, { durationMs, errorDetail, env: s.env })
      if (up) {
        if (routeUnverified) ctx.graph.setEdgeAttribute(up.edge.id, 'routeUnverified', true)
        else if (fusionRoute && (ctx.graph.getEdgeAttributes(up.edge.id) as GraphEdge).routeUnverified)
          ctx.graph.removeEdgeAttribute(up.edge.id, 'routeUnverified')
      }
      if (up) recordUse(ctx.graph, up.edge.id, ts, !isCheckRequest(span.attributes))
      const status = httpResponseStatus(span)
      if (up && status !== undefined) {
        const statusCodes = countStatusCode((ctx.graph.getEdgeAttributes(up.edge.id) as GraphEdge).statusCodes, status)
        if (statusCodes) ctx.graph.setEdgeAttribute(up.edge.id, 'statusCodes', statusCodes)
      }
    }
    return routeNodeId
  }
  return undefined
}
