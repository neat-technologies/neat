// Requests a hosting platform saw at its edge, matched to the RouteNodes of the
// service it hosts. Railway (ADR-127) and Render (ADR-166) name nothing in
// application code: each reports a method and a path, so both match on those, and
// both count the calls per route. Each connector reads its own log shape and hands
// the request over here.
//
// Read-only on the graph (ADR-030). Only normalizePathTemplate comes from the
// extractor, so the two sides can't drift on how a path template is normalised.

import type { RouteNode } from '@neat.is/types'
import { NodeType } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { normalizePathTemplate } from '../extract/routes.js'
import type { ConnectorCallSite, ObservedSignal } from './types.js'

/** The request matched a RouteNode; `targetName` is that node's graph id. */
export const ROUTE_TARGET_KIND = 'route'
/** No RouteNode matched; `targetName` is the method and normalised path. */
export const UNMATCHED_ROUTE_TARGET_KIND = 'unmatched-route'

// ── route index (read-only graph query) ────────────────────────────────────

export interface ServiceRoute {
  method: string
  normalizedPath: string
  routeNodeId: string
  // The RouteNode's source file, when it has one (RouteNode.path is optional).
  path?: string
  line?: number
}

/** The routes one service declares, ready to match a request against. */
export function serviceRoutes(graph: NeatGraph, serviceName: string): ServiceRoute[] {
  const out: ServiceRoute[] = []
  graph.forEachNode((_id, attrs) => {
    const node = attrs as unknown as { type?: string }
    if (node.type !== NodeType.RouteNode) return
    const route = attrs as unknown as RouteNode
    if (route.service !== serviceName) return
    out.push({
      method: route.method.toUpperCase(),
      normalizedPath: normalizePathTemplate(route.pathTemplate),
      routeNodeId: route.id,
      // Typed optional on RouteNode; passed on as it was (no runtime change).
      path: route.path!,
      line: route.line,
    })
  })
  return out
}

// A request log always carries a concrete method (unlike a statically parsed
// client call site, which sometimes can't determine one), so unlike
// route-match.ts's findRoute there's no "caller method unknown" passthrough, only
// the route's own `ALL` wildcard.
function findRoute(
  routes: ServiceRoute[],
  method: string,
  normalizedPath: string,
): ServiceRoute | undefined {
  return routes.find(
    (r) => r.normalizedPath === normalizedPath && (r.method === 'ALL' || r.method === method),
  )
}

// ── counting ────────────────────────────────────────────────────────────────

export interface SignalTarget {
  targetKind: string
  targetName: string
  callSite?: ConnectorCallSite
}

/** One ObservedSignal per target key, holding its call and error counts and latest time. */
export class SignalCounts {
  private readonly byKey = new Map<string, ObservedSignal>()

  add(key: string, isError: boolean, timestamp: string, target: SignalTarget): void {
    const existing = this.byKey.get(key)
    if (existing) {
      existing.callCount += 1
      if (isError) existing.errorCount += 1
      if (timestamp > existing.lastObservedIso) existing.lastObservedIso = timestamp
      return
    }
    this.byKey.set(key, {
      targetKind: target.targetKind,
      targetName: target.targetName,
      callCount: 1,
      errorCount: isError ? 1 : 0,
      lastObservedIso: timestamp,
      ...(target.callSite ? { callSite: target.callSite } : {}),
    })
  }

  signals(): ObservedSignal[] {
    return [...this.byKey.values()]
  }
}

/** A platform counts any 4xx or 5xx it returned as an error on the route. */
export function isHttpErrorStatus(status: number): boolean {
  return status >= 400
}

export interface EdgeRequest {
  method: string
  path: string
  timestamp: string
  isError: boolean
}

/**
 * Counts one request on the route it matches. The match carries the RouteNode's own
 * `path` and `line` as the signal's callSite, reconciled onto the EXTRACTED
 * service-relative path by the shared fuse step (connectors/index.ts) the way every
 * other OBSERVED surface lands file-grained, because that path IS the extracted path
 * routes.ts walked.
 *
 * With no match, the app's router isn't one routes.ts recognises yet, or the path
 * matches no declared template. The signal says so, and each connector's resolveTarget
 * returns null for it rather than fabricating a route.
 */
export function countRouteRequest(
  counts: SignalCounts,
  routes: ServiceRoute[],
  request: EdgeRequest,
): void {
  const method = request.method.toUpperCase()
  const normalizedPath = normalizePathTemplate(request.path)
  const match = findRoute(routes, method, normalizedPath)
  if (match) {
    counts.add(`route:${match.routeNodeId}`, request.isError, request.timestamp, {
      targetKind: ROUTE_TARGET_KIND,
      targetName: match.routeNodeId,
      // A call site needs both a file and a line, and RouteNode makes each optional: a
      // route missing either gives none rather than a made-up one (file-awareness.md
      // §6, neat#2158).
      ...(match.path !== undefined && match.line !== undefined
        ? { callSite: { file: match.path, line: match.line } }
        : {}),
    })
    return
  }
  const unmatched = `${method} ${normalizedPath}`
  counts.add(`unmatched:${unmatched}`, request.isError, request.timestamp, {
    targetKind: UNMATCHED_ROUTE_TARGET_KIND,
    targetName: unmatched,
  })
}
