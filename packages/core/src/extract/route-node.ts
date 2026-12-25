import type { GraphEdge, RouteNode } from '@neat.is/types'
import { EdgeType, NodeType, Provenance, confidenceForExtracted, extractedEdgeId, routeId } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { snippet, type SourceFile } from './calls/shared.js'
import { declared } from './declare.js'
import type { DiscoveredService } from './shared.js'

// Add a statically-extracted RouteNode. A route a SERVER span already minted
// observed-first (ADR-275) sits at the same id with no source locus; extraction
// fills in the declaration (`path`, `line`, `framework`) and flips it to
// `merged`, the way a ServiceNode or DatabaseNode merges. Returns true when the
// node is new.
export function upsertRouteNode(graph: NeatGraph, node: RouteNode): boolean {
  declared(graph, 'node', node.id)
  if (!graph.hasNode(node.id)) {
    graph.addNode(node.id, node)
    return true
  }
  const existing = graph.getNodeAttributes(node.id) as RouteNode
  if (existing.discoveredVia === 'otel') {
    graph.mergeNodeAttributes(node.id, {
      ...(node.path !== undefined ? { path: node.path } : {}),
      ...(node.line !== undefined ? { line: node.line } : {}),
      ...(node.framework !== undefined ? { framework: node.framework } : {}),
      discoveredVia: 'merged',
    })
  }
  // Whether the declared prefix is assumed from a settings default follows the
  // latest declaration, so a prefix that became a literal drops the marker.
  if (node.prefixSource) {
    graph.mergeNodeAttributes(node.id, { prefixSource: node.prefixSource, prefixSettings: node.prefixSettings })
  } else if (existing.prefixSource) {
    graph.removeNodeAttribute(node.id, 'prefixSource' as never)
    graph.removeNodeAttribute(node.id, 'prefixSettings' as never)
  }
  return false
}

type FileRoute = Pick<RouteNode, 'method' | 'pathTemplate' | 'framework'> & { line: number }

/** Mint one file's extracted routes under their service: a RouteNode each, and its CONTAINS edge. */
export function mintFileRoutes(
  graph: NeatGraph,
  service: DiscoveredService,
  file: SourceFile,
  relFile: string,
  routes: readonly FileRoute[],
): { nodesAdded: number; edgesAdded: number } {
  let nodesAdded = 0
  let edgesAdded = 0
  for (const route of routes) {
    const rid = routeId(service.pkg.name, route.method, route.pathTemplate)
    const node: RouteNode = {
      id: rid,
      type: NodeType.RouteNode,
      name: `${route.method} ${route.pathTemplate}`,
      service: service.pkg.name,
      method: route.method,
      pathTemplate: route.pathTemplate,
      path: relFile,
      line: route.line,
      framework: route.framework,
      discoveredVia: 'static',
    }
    if (upsertRouteNode(graph, node)) nodesAdded++
    const containsId = extractedEdgeId(service.node.id, rid, EdgeType.CONTAINS)
    declared(graph, 'edge', containsId)
    if (graph.hasEdge(containsId)) continue
    const edge: GraphEdge = {
      id: containsId,
      source: service.node.id,
      target: rid,
      type: EdgeType.CONTAINS,
      provenance: Provenance.EXTRACTED,
      confidence: confidenceForExtracted('structural'),
      evidence: { file: relFile, line: route.line, snippet: snippet(file.content, route.line) },
    }
    graph.addEdgeWithKey(containsId, service.node.id, rid, edge)
    edgesAdded++
  }
  return { nodesAdded, edgesAdded }
}
