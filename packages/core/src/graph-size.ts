// A graph's size as one breakdown (#2327, rest-api.md "Graph size, one breakdown").
// The first-run summary, ask's overview, neat doctor and both /health mounts all
// report a graph's size through here, so the same project gives the same numbers
// on every surface instead of three unlabeled totals read at different moments.

import { Provenance, isAgentSessionNodeId, isDependencyNodeId, type GraphEdge, type GraphSize } from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { dependencyCodeReading } from './dependency-code-state.js'

/** Split the graph into your code, dependency code and what only runtime has seen. */
export function graphSize(graph: NeatGraph, opts: { project?: string; dependencyCodeReading?: boolean } = {}): GraphSize {
  let yourCode = 0
  let dependencyCode = 0
  let runtime = 0
  graph.forEachNode((id) => {
    if (isAgentSessionNodeId(id)) return
    // file:dep: is the dependency loop's file grain, which ask also treats as dependency code.
    if (isDependencyNodeId(id) || id.startsWith('file:dep:')) {
      dependencyCode += 1
      return
    }
    if (runtimeOnly(graph, id)) runtime += 1
    else yourCode += 1
  })
  const readingNow = opts.dependencyCodeReading ?? (opts.project !== undefined && dependencyCodeReading(opts.project))
  return { yourCode, dependencyCode, runtime, dependencyCodeReading: readingNow }
}

// Every edge on the node is runtime evidence and none of it EXTRACTED. A node with no
// edges at all came from extraction (a file, a declared route), so it is your code.
function runtimeOnly(graph: NeatGraph, id: string): boolean {
  let any = false
  for (const edgeId of graph.edges(id)) {
    const e = graph.getEdgeAttributes(edgeId) as GraphEdge
    if (e.provenance === Provenance.EXTRACTED) return false
    // A FRONTIER proposal is neither code nor runtime; it doesn't decide the side.
    if (e.provenance === Provenance.FRONTIER) continue
    any = true
  }
  return any
}

// The one-line wording lives in @neat.is/types so the MCP server prints the same line.
export { formatGraphSize } from '@neat.is/types'
