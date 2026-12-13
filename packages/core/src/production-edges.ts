import { EdgeType, NodeType, Provenance, type GraphEdge } from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { isRuntimeEdgeIn } from './runtime-env.js'
import { isTrafficEdge, nodeType } from './traffic-source.js'

// What a production edge is (evidence-line.md §2, neat-infra#529). The one owner:
// the evidence line counts these, and Recon coverage (recon-coverage.md §1) reads the
// same set. Moved here unchanged from recon-coverage.ts on recon-wip.

// A request a service served is an OBSERVED CONTAINS edge from the service to one of
// these (ingest/route.ts, ingest/serving.ts). It counts as behaviour.
export function isServedOperationType(t: string | undefined): boolean {
  return (
    t === NodeType.RouteNode ||
    t === NodeType.GraphQLOperationNode ||
    t === NodeType.GrpcMethodNode ||
    t === NodeType.WebSocketChannelNode
  )
}

/**
 * Production behaviour: a live OBSERVED edge that is traffic, or a CONTAINS edge to a
 * served operation. Call-site CONTAINS edges to files and symbols attribute a call
 * already counted, and STALE, INFERRED, FRONTIER and EXTRACTED edges never count.
 */
export function isBehaviourEdge(graph: NeatGraph, e: GraphEdge): boolean {
  if (e.provenance !== Provenance.OBSERVED) return false
  if (isTrafficEdge(e)) return true
  return e.type === EdgeType.CONTAINS && isServedOperationType(nodeType(graph, e.target))
}

/**
 * The production set: the behaviour edges of `env`, restricted to a node set when
 * given (an edge counts when its source or its target is in it).
 */
export function productionSet(graph: NeatGraph, env: string, scope?: ReadonlySet<string>): GraphEdge[] {
  const out: GraphEdge[] = []
  graph.forEachEdge((_id, attrs) => {
    const e = attrs as GraphEdge
    if (!isRuntimeEdgeIn(e, env) || !isBehaviourEdge(graph, e)) return
    if (scope && !scope.has(e.source) && !scope.has(e.target)) return
    out.push(e)
  })
  return out
}
