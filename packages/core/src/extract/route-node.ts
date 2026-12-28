import type { RouteNode } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { declared } from './declare.js'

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
  // Whether the path is a page or an API route follows the latest declaration too (neat#2452): a
  // page replaced by a `route.*` handler at the same path drops the marker, and its location moves.
  if ((existing.page === true) !== (node.page === true)) {
    graph.mergeNodeAttributes(node.id, {
      ...(node.path !== undefined ? { path: node.path } : {}),
      ...(node.line !== undefined ? { line: node.line } : {}),
    })
    if (node.page) graph.mergeNodeAttributes(node.id, { page: true })
    else graph.removeNodeAttribute(node.id, 'page' as never)
  }
  // Whether the declared prefix is assumed from a settings default follows the
  // latest declaration, so a prefix that became a literal drops the marker.
  if (node.prefixSource) {
    graph.mergeNodeAttributes(node.id, { prefixSource: node.prefixSource, prefixSettings: node.prefixSettings })
  } else if (existing.prefixSource) {
    graph.removeNodeAttribute(node.id, 'prefixSource' as never)
    graph.removeNodeAttribute(node.id, 'prefixSettings' as never)
  }
  // The same for a prefix that can't be read: one declaration with a full path settles it.
  if (existing.prefixUnresolved && !node.prefixUnresolved) graph.removeNodeAttribute(node.id, 'prefixUnresolved' as never)
  return false
}
