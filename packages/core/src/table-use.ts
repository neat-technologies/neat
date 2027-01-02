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

/** Whether a table edge, declared or observed, is one half of an access whose other half is on the graph too. */
export function tableUse(graph: NeatGraph): (edge: GraphEdge) => boolean {
  // Table -> the calls production makes or made to it, and the services whose code reaches a place that names it.
  const calls = new Map<string, Call[]>()
  const reaching = new Map<string, Set<string>>()
  graph.forEachEdge((_id, attrs) => {
    const e = attrs as GraphEdge
    if (e.type !== EdgeType.CALLS) return
    const target = graph.getNodeAttributes(e.target) as GraphNode
    if (target.type !== NodeType.InfraNode || target.kind !== 'sql-table') return
    if (e.provenance === Provenance.EXTRACTED) for (const service of e.evidence?.reachedFrom ?? []) reaching.set(e.target, (reaching.get(e.target) ?? new Set()).add(service))
    const live = e.provenance === Provenance.OBSERVED
    const owner = live || e.provenance === Provenance.STALE ? resolveOwningService(graph, e.source) : null
    if (owner) calls.set(e.target, [...(calls.get(e.target) ?? []), { service: owner.id, env: e.env, live }])
  })

  return (edge) => {
    if (edge.type !== EdgeType.CALLS) return false
    if (edge.provenance === Provenance.EXTRACTED) {
      const from = new Set(edge.evidence?.reachedFrom ?? [])
      const own = (calls.get(edge.target) ?? []).filter((c) => from.has(c.service))
      // A live call says nothing about an environment where the calls went quiet.
      const live = new Set(own.filter((c) => c.live).map((c) => c.env))
      return live.size > 0 && own.every((c) => live.has(c.env))
    }
    // Traffic that went quiet doesn't take the table out of the code.
    const seen = edge.provenance === Provenance.OBSERVED || edge.provenance === Provenance.STALE
    const owner = seen ? resolveOwningService(graph, edge.source) : null
    return owner !== null && reaching.get(edge.target)?.has(owner.id) === true
  }
}
