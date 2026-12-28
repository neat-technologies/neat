import { incidentKindOf, type ErrorEvent, type RouteNode } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { normalizePathTemplate } from '../identity/route.js'
import { incidentDependencyNode } from '../ingest/error-events.js'
import { servedRouteNode } from '../ingest/route.js'
import { httpResponseStatus } from '../ingest/span.js'
import type { ParsedSpan } from '../otel.js'

// Which route each of a Recon run's errors happened on, and what each route was seen doing without an
// error (recon-oracles.md section 3, "An error on a route that worked on base", neat#2543).

/** What is kept of one span once it is in the scratch graph. */
export interface SeenSpan {
  id: string
  parent?: string
  service: string
  serves: boolean
  calls: boolean
  /** A serving span that sent a status. One without was cut off, and shows nothing working. */
  answered: boolean
  /** The RouteNode a serving span's request joined. */
  route?: string
  /** The node a calling span was reaching. */
  dependency?: string
}

export interface RunRequests {
  /** By incident id. An incident that isn't here can't be placed on a route. */
  incidents: Map<string, { key: string; declared?: string; needs: string }>
  /** `workedKey`s: a route answered without an error, or a call it made that succeeded. */
  worked: Set<string>
}

/** `needs` is the dependency a call reached, or '' for the app's own handling of the request. */
export const workedKey = (route: string, needs: string): string => `${route}\u0000${needs}`

const SPAN_KIND_SERVER = 2
const SPAN_KIND_CLIENT = 3
const SPAN_KIND_PRODUCER = 4

/** Read from the scratch graph right after the span was ingested, so a route or peer it minted is there. */
export function seeSpan(graph: NeatGraph, span: ParsedSpan): SeenSpan {
  const serves = span.kind === SPAN_KIND_SERVER
  return {
    id: `${span.traceId}:${span.spanId}`,
    ...(span.parentSpanId ? { parent: `${span.traceId}:${span.parentSpanId}` } : {}),
    service: span.service,
    serves,
    calls: span.kind === SPAN_KIND_CLIENT || span.kind === SPAN_KIND_PRODUCER,
    answered: serves && httpResponseStatus(span) !== undefined,
    route: serves ? servedRouteNode(graph, span) : undefined,
    dependency: incidentDependencyNode(span, graph),
  }
}

export function readRequests(seen: readonly SeenSpan[], incidents: readonly ErrorEvent[], graph: NeatGraph, extracted: NeatGraph): RunRequests {
  const byId = new Map(seen.map((s) => [s.id, s]))
  // The nearest serving span at or above this one, in its own service. A missing parent places nothing.
  const routeOf = (from: SeenSpan): { key: string; declared?: string } | undefined => {
    const passed = new Set<string>()
    let at: SeenSpan | undefined = from
    while (at && !at.serves && !passed.has(at.id)) {
      passed.add(at.id)
      at = at.parent ? byId.get(at.parent) : undefined
    }
    if (!at?.serves || !at.route || at.service !== from.service) return undefined
    const node = graph.getNodeAttributes(at.route) as RouteNode
    const key = `${node.service} ${node.method} ${normalizePathTemplate(node.pathTemplate)}`
    return { key, ...(extracted.hasNode(at.route) ? { declared: at.route } : {}) }
  }
  const out: RunRequests = { incidents: new Map(), worked: new Set() }
  const failed = new Set(incidents.map((e) => e.id))
  for (const e of incidents) {
    const span = byId.get(e.id)
    // A run of 4xx answers is counted per peer, across requests, so it has no route of its own.
    if (!span || incidentKindOf(e) === '4xx-burst') continue
    const needs = e.dependencyNode ?? span.dependency ?? (span.calls ? undefined : '')
    const route = routeOf(span)
    if (route && needs !== undefined) out.incidents.set(e.id, { ...route, needs })
  }
  for (const s of seen) {
    if (failed.has(s.id) || (s.serves ? !s.answered : s.dependency === undefined)) continue
    const route = routeOf(s)
    if (route) out.worked.add(workedKey(route.key, s.serves ? '' : s.dependency!))
  }
  return out
}
