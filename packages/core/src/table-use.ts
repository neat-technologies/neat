import { EdgeType, NodeType, Provenance, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { resolveOwningService } from './traverse.js'

// Which declared and observed edges to a SQL table are one access (divergence-query.md section 5c-2,
// #2691). An app that keeps its queries in a shared workspace package declares a table in the package's
// file and is observed calling it from its own, so the two edges start at different services. The
// declared edge carries the services whose running code reaches it (`evidence.reachedFrom`).

/** Whether a table edge, declared or observed, is one half of an access whose other half is on the graph too. */
export function tableUse(graph: NeatGraph): (edge: GraphEdge) => boolean {
  // Table -> the services observed calling it, those that did and stopped, and the services whose code reaches a place that names it.
  const callers = new Map<string, Set<string>>()
  const quiet = new Map<string, Set<string>>()
  const reaching = new Map<string, Set<string>>()
  const add = (to: Map<string, Set<string>>, table: string, service: string): void => {
    to.set(table, (to.get(table) ?? new Set()).add(service))
  }
  graph.forEachEdge((_id, attrs) => {
    const e = attrs as GraphEdge
    if (e.type !== EdgeType.CALLS) return
    const target = graph.getNodeAttributes(e.target) as GraphNode
    if (target.type !== NodeType.InfraNode || target.kind !== 'sql-table') return
    if (e.provenance === Provenance.EXTRACTED) for (const service of e.evidence?.reachedFrom ?? []) add(reaching, e.target, service)
    const to = e.provenance === Provenance.OBSERVED ? callers : e.provenance === Provenance.STALE ? quiet : null
    const owner = to ? resolveOwningService(graph, e.source) : null
    if (to && owner) add(to, e.target, owner.id)
  })

  return (edge) => {
    if (edge.type !== EdgeType.CALLS) return false
    if (edge.provenance === Provenance.EXTRACTED) {
      const calledBy = (seen: Map<string, Set<string>>): boolean => (edge.evidence?.reachedFrom ?? []).some((service) => seen.get(edge.target)?.has(service) === true)
      // A statement that only confirms says nothing until the table has been seen and gone quiet (section 5c-1).
      return calledBy(callers) || (edge.evidence?.confirmsOnly === true && !calledBy(quiet))
    }
    // Traffic that went quiet doesn't take the table out of the code.
    const seen = edge.provenance === Provenance.OBSERVED || edge.provenance === Provenance.STALE
    const owner = seen ? resolveOwningService(graph, edge.source) : null
    return owner !== null && reaching.get(edge.target)?.has(owner.id) === true
  }
}
