import { NodeType, isPageRoute, type RouteNode } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { normalizePathTemplate } from '../identity/route.js'
import type { RouteCall } from './routes-provider.js'

// What a change does to the routes themselves (sandbox-qa.md section 5, ADR-348). The check plans its
// calls from head's code, so a change that deletes or hides a route would leave nothing to call. These
// say what base declares and head doesn't, and when a route that is still declared has stopped answering.

/** A route base's code declares and head's doesn't. A page has the method GET and `page`. */
export interface GoneRoute {
  method: string
  pathTemplate: string
  page?: true
}

const routesOf = (graph: NeatGraph): RouteNode[] => {
  const out: RouteNode[] = []
  // A location in a proxy's config is not a route of the app (extract/infra/nginx.ts).
  graph.forEachNode((_id, a) => void (a.type === NodeType.RouteNode && (a as RouteNode).framework !== 'nginx' && out.push(a as RouteNode)))
  return out
}

/** Whether a side's code declares any route or page at all. */
export const hasRoutes = (graph: NeatGraph): boolean => routesOf(graph).length > 0

/**
 * The routes and pages base declares and head doesn't, by method and path. A handler that serves every
 * method covers each of them, and a page covers a GET. One whose prefix NEAT can't read on base is left
 * out: its path was never known.
 */
export function goneRoutes(base: NeatGraph, head: NeatGraph): GoneRoute[] {
  const at = (r: RouteNode): string => normalizePathTemplate(r.pathTemplate)
  const still = new Map<string, Set<string>>()
  for (const r of routesOf(head)) still.set(at(r), (still.get(at(r)) ?? new Set()).add(isPageRoute(r) ? 'GET' : r.method.toUpperCase()))
  const out = new Map<string, GoneRoute>()
  for (const r of routesOf(base)) {
    if (r.prefixUnresolved) continue
    const method = isPageRoute(r) ? 'GET' : r.method.toUpperCase()
    const now = still.get(at(r))
    if (now && (now.has(method) || now.has('ALL') || method === 'ALL')) continue
    out.set(`${method} ${r.pathTemplate}`, { method, pathTemplate: r.pathTemplate, ...(isPageRoute(r) ? { page: true as const } : {}) })
  }
  return [...out.values()].sort((a, b) => a.pathTemplate.localeCompare(b.pathTemplate) || a.method.localeCompare(b.method))
}

/** Base's calls for its gone routes, left out where head's own plan already calls that method and path. */
export function goneCalls(gone: readonly GoneRoute[], baseCalls: readonly RouteCall[], headCalls: readonly RouteCall[]): RouteCall[] {
  const names = new Set(gone.filter((r) => !r.page).map((r) => `${r.method === 'ALL' ? 'GET' : r.method} ${r.pathTemplate}`))
  const called = new Set(headCalls.map((c) => `${c.method} ${c.path}`))
  return baseCalls.filter((c) => names.has(`${c.method} ${c.pathTemplate}`) && !called.has(`${c.method} ${c.path}`)).map((c) => ({ ...c, gone: true as const }))
}

/** The app says it has no such route. */
export const notServed = (status: number | null): boolean => status === 404 || status === 405

/**
 * Whether head stopped serving a route its code still declares: base answered it, and head says it isn't
 * there. Only for a path with no stand-in value, since a 404 on `/orders/1` is an app with no records.
 */
export const stoppedServing = (head: number | null, base: number | null): boolean => notServed(head) && base !== null && base < 500 && !notServed(base)

/** `GET /a, page /b and 3 more`, for the sentence that says what a change removed. */
export function removedText(gone: readonly GoneRoute[]): string {
  const more = gone.length - 5
  return `removed by this change: ${gone.slice(0, 5).map((r) => (r.page ? `page ${r.pathTemplate}` : `${r.method === 'ALL' ? 'every method of' : r.method} ${r.pathTemplate}`)).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}
