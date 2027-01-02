import { EdgeType, NodeType, Provenance, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { resolveOwningService } from './traverse.js'

// Which declared and observed edges to a SQL table are one access (divergence-query.md section 5c-2,
// #2691). An app that keeps its queries in a shared workspace package declares a table in the package's
// file and is observed calling it from its own, so the two edges start at different services. The
// declared edge carries the services whose running code reaches it (`evidence.reachedFrom`).

interface Call {
  service: string
  env: string | undefined
  live: boolean
}

/**
 * Whether the other half of a table edge, declared or observed, is on the graph too: `explained` when the
 * running code reaches the table, `unsure` when code names it and where the service starts isn't known.
 */
export function tableUse(graph: NeatGraph): (edge: GraphEdge) => 'explained' | 'unsure' | null {
  // Table -> the calls production makes or made to it, and the services whose code reaches a place that names it.
  const calls = new Map<string, Call[]>()
  const reaching = new Map<string, Set<string>>()
  const perhaps = new Map<string, Set<string>>()
  const add = (to: Map<string, Set<string>>, table: string, services: readonly string[] = []): void => {
    to.set(table, new Set([...(to.get(table) ?? []), ...services]))
  }
  graph.forEachEdge((_id, attrs) => {
    const e = attrs as GraphEdge
    if (e.type !== EdgeType.CALLS) return
    const target = graph.getNodeAttributes(e.target) as GraphNode
    if (target.type !== NodeType.InfraNode || target.kind !== 'sql-table') return
    if (e.provenance === Provenance.EXTRACTED) {
      add(reaching, e.target, e.evidence?.reachedFrom)
      add(perhaps, e.target, e.evidence?.perhapsReachedFrom)
    }
    const live = e.provenance === Provenance.OBSERVED
    const owner = live || e.provenance === Provenance.STALE ? resolveOwningService(graph, e.source) : null
    if (owner) calls.set(e.target, [...(calls.get(e.target) ?? []), { service: owner.id, env: e.env, live }])
  })

  return (edge) => {
    if (edge.type !== EdgeType.CALLS) return null
    if (edge.provenance === Provenance.EXTRACTED) {
      // When it can't be told, the finding on production's side says so, and one finding is enough.
      const from = new Set([...(edge.evidence?.reachedFrom ?? []), ...(edge.evidence?.perhapsReachedFrom ?? [])])
      const own = (calls.get(edge.target) ?? []).filter((c) => from.has(c.service))
      // A live call says nothing about another named environment where the calls went quiet. A quiet call that
      // names none may have come from where it is live now.
      const live = new Set(own.filter((c) => c.live).map((c) => c.env))
      // A statement that only confirms says nothing until the table has been seen and gone quiet (section 5c-1).
      return (live.size > 0 || edge.evidence?.confirmsOnly === true) && own.every((c) => live.has(c.env) || (c.env === undefined && live.size > 0)) ? 'explained' : null
    }
    // Traffic that went quiet doesn't take the table out of the code.
    const seen = edge.provenance === Provenance.OBSERVED || edge.provenance === Provenance.STALE
    const owner = seen ? resolveOwningService(graph, edge.source) : null
    if (owner === null) return null
    return reaching.get(edge.target)?.has(owner.id) ? 'explained' : perhaps.get(edge.target)?.has(owner.id) ? 'unsure' : null
  }
}
