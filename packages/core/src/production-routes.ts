import { EdgeType, NodeType, PRODUCTION_ROUTES_MAX, PRODUCTION_USE_DAYS, Provenance, isPageRoute, normalizeEnv, type GraphEdge, type ProductionRoute, type ProductionRoutes, type RouteNode } from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { edgeEnv, isRuntimeEdge } from './runtime-env.js'

// The routes and pages production used (production-comparison.md section 1, ADR-349). A read.

const DAY_MS = 86_400_000
const METHOD = /^[A-Z]{1,16}$/

/**
 * What production used in the 30 days before `now`, only in `productionEnv`. Never `resolveEnvironment`: it falls
 * back to the only environment there is, and staging alone is not production. STALE counts, since an edge to a route
 * goes stale a day after its last use.
 */
export function productionRoutes(graph: NeatGraph, productionEnv: string, now: number = Date.now()): ProductionRoutes {
  const env = normalizeEnv(productionEnv)
  const readAt = new Date(now).toISOString()
  const since = now - PRODUCTION_USE_DAYS * DAY_MS
  let anyRuntime = false
  let inProduction = false
  let everUsed = false
  let watched = Infinity
  const byRoute = new Map<string, ProductionRoute>()
  graph.forEachEdge((_id, attrs) => {
    const e = attrs as GraphEdge
    if (!isRuntimeEdge(e)) return
    anyRuntime = true
    if (edgeEnv(e) !== env) return
    inProduction = true
    const first = Date.parse(e.firstObserved ?? '')
    if (Number.isFinite(first)) watched = Math.min(watched, first)
    if (e.type !== EdgeType.CONTAINS || (e.provenance !== Provenance.OBSERVED && e.provenance !== Provenance.STALE)) return
    const route = graph.getNodeAttributes(e.target) as RouteNode
    if (route.type !== NodeType.RouteNode) return
    const last = Date.parse(e.lastObserved ?? '')
    if (!Number.isFinite(last)) return
    everUsed = true
    const method = route.method.toUpperCase()
    if (last < since || !METHOD.test(method)) return
    const key = JSON.stringify([route.service, method, route.pathTemplate])
    const seen = byRoute.get(key)
    const lastSeenAt = new Date(last).toISOString()
    byRoute.set(key, {
      service: route.service,
      method,
      pathTemplate: route.pathTemplate,
      ...(isPageRoute(route) ? { page: true as const } : {}),
      ...(route.discoveredVia === 'otel' ? { seenOnly: true as const } : {}),
      calls: (seen?.calls ?? 0) + (e.callCount ?? 0),
      lastSeenAt: seen && seen.lastSeenAt > lastSeenAt ? seen.lastSeenAt : lastSeenAt,
    })
  })
  if (byRoute.size === 0) {
    const reason = everUsed ? 'quiet' : anyRuntime && !inProduction ? 'no-production-environment' : 'never-seen'
    return { state: 'none', reason, readAt }
  }
  const all = [...byRoute.values()].sort((a, b) => b.calls - a.calls || a.pathTemplate.localeCompare(b.pathTemplate) || a.method.localeCompare(b.method) || a.service.localeCompare(b.service))
  return {
    state: 'routes',
    environment: env,
    readAt,
    ...(Number.isFinite(watched) ? { watchedSince: new Date(watched).toISOString() } : {}),
    lastSeenAt: all.reduce((m, r) => (r.lastSeenAt > m ? r.lastSeenAt : m), all[0]!.lastSeenAt),
    routes: all.slice(0, PRODUCTION_ROUTES_MAX),
    leftOut: Math.max(0, all.length - PRODUCTION_ROUTES_MAX),
  }
}
