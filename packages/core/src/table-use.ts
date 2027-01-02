import { EdgeType, NodeType, Provenance, parseFileId, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { isTestOrFixturePath } from './extract/shared.js'
import { resolveOwningService } from './traverse.js'

// Which declared and observed edges to a SQL table are one access (divergence-query.md section 5c-2,
// #2691). An app that keeps its queries in a shared workspace package declares a table in the package's
// file and is observed calling it from its own, so the two edges start at different services.

const isCode = (fileId: string): boolean => {
  const file = parseFileId(fileId)
  return file !== null && !isTestOrFixturePath(file.relPath)
}

/** The service's own files, and every file they reach along declared imports. Test material starts no path. */
function filesReached(graph: NeatGraph, service: string): Set<string> {
  const reached = new Set<string>()
  const queue: string[] = []
  const visit = (id: string): void => {
    if (reached.has(id) || !isCode(id)) return
    reached.add(id)
    queue.push(id)
  }
  graph.forEachOutboundEdge(service, (_id, attrs) => {
    if ((attrs as GraphEdge).type === EdgeType.CONTAINS) visit((attrs as GraphEdge).target)
  })
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    graph.forEachOutboundEdge(id, (_id, attrs) => {
      const e = attrs as GraphEdge
      if (e.type === EdgeType.IMPORTS && e.provenance === Provenance.EXTRACTED) visit(e.target)
    })
  }
  return reached
}

/** Whether a table edge, declared or observed, is one half of an access whose other half is on the graph too. */
export function tableUse(graph: NeatGraph): (edge: GraphEdge) => boolean {
  // Table -> the services observed calling it, and the files that declare it.
  const callers = new Map<string, Set<string>>()
  const declaring = new Map<string, Set<string>>()
  const add = (to: Map<string, Set<string>>, table: string, id: string): void => {
    to.set(table, (to.get(table) ?? new Set()).add(id))
  }
  graph.forEachNode((table, attrs) => {
    const node = attrs as GraphNode
    if (node.type !== NodeType.InfraNode || node.kind !== 'sql-table') return
    graph.forEachInboundEdge(table, (_id, edge) => {
      const e = edge as GraphEdge
      if (e.type !== EdgeType.CALLS) return
      if (e.provenance === Provenance.EXTRACTED) add(declaring, table, e.source)
      const owner = e.provenance === Provenance.OBSERVED ? resolveOwningService(graph, e.source) : null
      if (owner) add(callers, table, owner.id)
    })
  })

  const files = new Map<string, Set<string>>()
  const reaches = (service: string, file: string): boolean => {
    if (!files.has(service)) files.set(service, filesReached(graph, service))
    return files.get(service)!.has(file)
  }
  return (edge) => {
    if (edge.type !== EdgeType.CALLS) return false
    if (edge.provenance === Provenance.EXTRACTED) {
      return [...(callers.get(edge.target) ?? [])].some((service) => reaches(service, edge.source))
    }
    // Traffic that went quiet doesn't take the table out of the code.
    const seen = edge.provenance === Provenance.OBSERVED || edge.provenance === Provenance.STALE
    if (!seen || !declaring.has(edge.target)) return false
    const owner = resolveOwningService(graph, edge.source)
    return owner !== null && [...declaring.get(edge.target)!].some((file) => reaches(owner.id, file))
  }
}
