import GraphDefault from 'graphology'
import type { MultiDirectedGraph as MDGType } from 'graphology'
import { EdgeType, NodeType, Provenance, observedEdgeId, type FileNode, type GraphEdge, type GraphNode } from '@neat.is/types'

// graphology ships as a CJS bundle that does `module.exports = Graph` with
// the other constructors attached as properties (`Graph.MultiDirectedGraph =
// ...`). cjs-module-lexer can't see through that attachment, so a named
// import like `import { MultiDirectedGraph } from 'graphology'` fails under
// strict Node ESM (Node 22+ via tsx in particular). Pull the constructor off
// the default export instead — same shape under tsx and tsup-bundled output.
type MultiDirectedGraphCtor = typeof MDGType
const MultiDirectedGraph: MultiDirectedGraphCtor = (
  GraphDefault as unknown as { MultiDirectedGraph: MultiDirectedGraphCtor }
).MultiDirectedGraph

// Multi because two nodes can have edges of different types simultaneously
// (e.g. CALLS and DEPENDS_ON between the same pair of services).
export type NeatGraph = MDGType<GraphNode, GraphEdge>

export const DEFAULT_PROJECT = 'default'

// One graph per project. The map is the source of truth; getGraph() with no
// arg or with 'default' hits the legacy single-project path so existing
// callers keep working byte-for-byte (ADR-026).
const graphs = new Map<string, NeatGraph>()

// A graph that belongs to no project — scratch space for a one-off extraction
// (pr-verdict.ts) that must never be reachable through getGraph().
export function makeGraph(): NeatGraph {
  return new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
}

export function getGraph(project: string = DEFAULT_PROJECT): NeatGraph {
  let g = graphs.get(project)
  if (!g) {
    g = makeGraph()
    graphs.set(project, g)
  }
  return g
}

export function listProjects(): string[] {
  return [...graphs.keys()].sort()
}

// Reset a single project, or all of them when the arg is omitted. Tests use
// the no-arg form between cases; runtime never calls it.
export function resetGraph(project?: string): void {
  if (project === undefined) {
    graphs.clear()
    return
  }
  graphs.delete(project)
}

// The node plus, when it is a service, the files it owns and the files of other
// workspace packages it ran (a `ran` CONTAINS, #2647) — the set whose edges
// belong to "what this thing does at runtime" (the scope getObservedDependencies
// walks). Not an ownership answer: an owner lookup skips `ran`. A service's runtime signal lands on its files (file-awareness.md §4).
// One walk for ingest and the queries: a service and what it does at runtime.
// What a service did through each node comes from `edgesInScope` below.
export function nodeScope(graph: NeatGraph, nodeId: string): string[] {
  const scope = [nodeId]
  if (!graph.hasNode(nodeId)) return scope
  const attrs = graph.getNodeAttributes(nodeId)
  if (attrs.type === NodeType.ServiceNode) {
    for (const edgeId of graph.outboundEdges(nodeId)) {
      const e = graph.getEdgeAttributes(edgeId)
      if (e.type !== EdgeType.CONTAINS) continue
      if (graph.getNodeAttributes(e.target).type === NodeType.FileNode) scope.push(e.target)
    }
  }
  return scope
}

/** The file a code node is or sits in (a symbol's file), or undefined for anything else. */
function fileOf(graph: NeatGraph, nodeId: string): string | undefined {
  const type = graph.getNodeAttribute(nodeId, 'type')
  if (type === NodeType.FileNode) return nodeId
  if (type !== NodeType.SymbolNode) return undefined
  return graph.findInNeighbor(nodeId, (_id, a) => a.type === NodeType.FileNode)
}

/** Whether a service other than its owner ran this code (#2647). */
export function isSharedCode(graph: NeatGraph, nodeId: string): boolean {
  const file = fileOf(graph, nodeId)
  return file !== undefined && ((graph.getNodeAttributes(file) as FileNode).runtimeServices?.length ?? 0) > 0
}

/** Whether `serviceNodeId` ran this code without owning it: its `ran` link to the file says so. */
export function ranWithoutOwning(graph: NeatGraph, serviceNodeId: string, nodeId: string): boolean {
  if (!graph.hasNode(nodeId)) return false
  const file = fileOf(graph, nodeId)
  if (file === undefined) return false
  const link = observedEdgeId(serviceNodeId, file, EdgeType.CONTAINS)
  return graph.hasEdge(link) && graph.getEdgeAttributes(link).ran === true
}

/**
 * Whether an edge out of a file or symbol is part of what this service does
 * (file-awareness.md §4). What the code declares is, for every service that runs
 * it. A runtime edge is only for the service whose run made it.
 */
export function isRunOf(graph: NeatGraph, serviceNodeId: string, e: GraphEdge): boolean {
  if (e.ranBy !== undefined) return e.ranBy === serviceNodeId
  if (e.type === EdgeType.CONTAINS || (e.provenance !== Provenance.OBSERVED && e.provenance !== Provenance.STALE)) return true
  return !ranWithoutOwning(graph, serviceNodeId, e.source)
}

/**
 * The edges of `member`, a node in `nodeScope(graph, nodeId)` or a symbol below
 * one, that belong to `nodeId`. Out of a file several services run, a service
 * keeps its own runs. Into a file it only ran, nothing is its own.
 */
export function edgesInScope(graph: NeatGraph, nodeId: string, member: string, direction: 'in' | 'out'): string[] {
  const ids = direction === 'in' ? graph.inboundEdges(member) : graph.outboundEdges(member)
  if (member === nodeId || !isSharedCode(graph, member) || graph.getNodeAttribute(nodeId, 'type') !== NodeType.ServiceNode) return ids
  if (direction === 'in') return ranWithoutOwning(graph, nodeId, member) ? [] : ids
  return ids.filter((id) => isRunOf(graph, nodeId, graph.getEdgeAttributes(id)))
}
