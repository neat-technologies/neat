import { NodeType, isPageRoute, type GateUnknownReason, type RouteNode } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { normalizePathTemplate } from '../identity/route.js'
import type { AppRequest } from './app.js'

// What a change does to the routes themselves (sandbox-qa.md section 5, ADR-348). The check plans its
// calls from head's code, so a change that deletes or hides a route would leave nothing to call. These
// say what base declares and head doesn't, and when a route that is still declared has stopped answering.

/** One call the check makes. */
export interface RouteCall extends AppRequest {
  pathTemplate: string
  // True when the path had parameters and was called with stand-in values.
  standIn: boolean
  // The route serves every method and no GET is declared for it: the GET is NEAT's choice.
  everyMethod?: true
  // NEAT can't read the prefix the route is served under, so the call may reach another route or none.
  prefixUnknown?: true
  // Base's code declares it and head's doesn't (routes-both-sides.ts).
  gone?: true
  // A page base declares and head doesn't.
  page?: true
}

/** A route base's code declares and head's doesn't. A page has the method GET and `page`. */
export interface GoneRoute {
  method: string
  pathTemplate: string
  /** The service whose code declared it on base. */
  service: string
  page?: true
  /** What head's app answered at its path. Left out when NEAT didn't call it, so only the code says it's gone. */
  status?: number
}

/** What one of `routes`' calls says about the change. */
export type HeardOutcome = 'answered' | 'breaks' | 'fails-already' | 'not-certain'
export interface HeardAnswer {
  method: string
  pathTemplate: string
  standIn: boolean
  status: number | null
  outcome: HeardOutcome
}

/** What `routes` learned, for the comparison with production. Never part of what `routes` decides. */
export interface RoutesHeard {
  /** False when head's app had to start and didn't, or its calls couldn't be made. */
  reached: boolean
  /** Why not, as `routes` gave it. */
  reason?: GateUnknownReason
  /** Everything head dropped and doesn't serve, uncut. */
  removed: GoneRoute[]
  answers: HeardAnswer[]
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
    out.set(`${r.service} ${method} ${r.pathTemplate}`, { method, pathTemplate: r.pathTemplate, service: r.service, ...(isPageRoute(r) ? { page: true as const } : {}) })
  }
  return [...out.values()].sort((a, b) => a.pathTemplate.localeCompare(b.pathTemplate) || a.method.localeCompare(b.method) || a.service.localeCompare(b.service))
}

const nameOf = (r: { method: string; pathTemplate: string }): string => `${r.method === 'ALL' ? 'GET' : r.method} ${r.pathTemplate}`

/**
 * The calls for what base declares and head doesn't, left out where head's own plan already makes them.
 * `pageCalls` are the gone pages NEAT may open.
 */
export function goneCalls(gone: readonly GoneRoute[], baseCalls: readonly RouteCall[], pageCalls: readonly RouteCall[], headCalls: readonly RouteCall[]): RouteCall[] {
  const names = new Set(gone.filter((r) => !r.page).map(nameOf))
  const called = new Set(headCalls.map((c) => `${c.method} ${c.path}`))
  const out: RouteCall[] = []
  for (const c of [...baseCalls.filter((b) => names.has(nameOf(b))), ...pageCalls]) {
    const at = `${c.method} ${c.path}`
    if (called.has(at)) continue
    called.add(at)
    out.push({ ...c, gone: true })
  }
  return out
}

/** A path no app declares. What it answers is what an app says to any address, such as one page for all of them. */
export const NOWHERE = '/neat-checks-for-no-such-page'

/**
 * Whether head's app no longer has what a gone call asked for. `nowhere` is what it answered at a path no app
 * declares: a removed page that answers the same is the app's catch-all speaking, not the page.
 */
export const isRemoved = (call: RouteCall, status: number | null, nowhere: number | null): boolean =>
  call.gone === true && (notServed(status) || (call.page === true && status !== null && status < 500 && status === nowhere))

/** What is really gone, each with the answer head gave. One that still answers was only declared elsewhere. */
export function removedOf(gone: readonly GoneRoute[], answered: ReadonlyArray<{ call: RouteCall; status: number | null; removed: boolean }>): GoneRoute[] {
  const by = new Map(answered.filter((a) => a.call.gone).map((a) => [nameOf(a.call), a]))
  return gone.flatMap((r) => {
    const a = by.get(nameOf(r))
    return !a ? [r] : a.removed ? [{ ...r, ...(a.status === null ? {} : { status: a.status }) }] : []
  })
}

/** The app says it has no such route. */
export const notServed = (status: number | null): boolean => status === 404 || status === 405

/**
 * Whether head stopped serving a route its code still declares: base answered it, and head says it isn't
 * there. Only for a path with no stand-in value, since a 404 on `/orders/1` is an app with no records.
 */
export const stoppedServing = (head: number | null, base: number | null): boolean => notServed(head) && base !== null && base < 500 && !notServed(base)

/** Each once, also when two services declared it. */
export const namesOf = (gone: readonly GoneRoute[]): string[] => [...new Set(gone.map((r) => (r.page ? `page ${r.pathTemplate}` : `${r.method === 'ALL' ? 'every method of' : r.method} ${r.pathTemplate}`)))]

/** `GET /a, page /b and 3 more`, for the sentence that says what a change removed. */
export function removedText(gone: readonly GoneRoute[]): string {
  const names = namesOf(gone)
  const more = names.length - 5
  return `removed by this change: ${names.slice(0, 5).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}
