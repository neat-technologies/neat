import { Provenance, type GraphEdge, type GraphNode } from '@neat.is/types'
import { makeGraph, type NeatGraph } from '../graph.js'
import { extractFromDirectory, type ExtractResult } from './index.js'
import { preserveRuntimeAttributes } from './candidate-stage.js'

// Ref views, slice one (docs/contracts/ref-views.md, #1698). The graph writes: a
// static layer for one repository at one git state, and the view that fuses it
// with the live graph. Both are in-memory graphs no daemon persists.

export interface StaticLayer {
  repository: string
  graph: NeatGraph
  status: 'ready' | 'incomplete'
  extraction: Pick<ExtractResult, 'extractionErrors' | 'skippedFiles'>
}

/** Extracts one repository's checkout into a fresh graph, every element declared by `repository`. */
export async function buildStaticLayer(checkout: string, repository: string): Promise<StaticLayer> {
  const graph = makeGraph()
  const result = await extractFromDirectory(graph, checkout, { source: repository, announce: false })
  const incomplete = result.extractionErrors > 0 || result.skippedFiles > 0
  return {
    repository,
    graph,
    status: incomplete ? 'incomplete' : 'ready',
    extraction: { extractionErrors: result.extractionErrors, skippedFiles: result.skippedFiles },
  }
}

export interface ComposedView {
  view: NeatGraph
  /** Runtime edges left out because an endpoint is absent at the ref (contract §5.3). */
  hiddenRuntimeEdges: number
}

const soleDeclarer = (declaredBy: string[] | undefined, repository: string) =>
  declaredBy !== undefined && declaredBy.length === 1 && declaredBy[0] === repository

const union = (a: string[] | undefined, b: string[] | undefined): string[] | undefined => {
  const all = [...new Set([...(a ?? []), ...(b ?? [])])].sort()
  return all.length > 0 ? all : undefined
}

/**
 * A view of the live graph with `layer.repository`'s static layer replaced by the
 * ref's (contract §5.1). The live graph is never written.
 *
 * - An element the ref's repository alone declares at live, and the ref lacks, is
 *   left out. An element with no recorded declarer, or one another repository also
 *   declares, stays: unknown is treated as someone else's.
 * - The ref's elements are added or, when already present, take the ref's declared
 *   fields with the live element's runtime fields carried over.
 * - A runtime edge is in the view only while both endpoints are; those left out are
 *   counted.
 */
export function composeView(live: NeatGraph, layer: StaticLayer): ComposedView {
  const { repository, graph: ref } = layer
  const view = live.copy() as NeatGraph
  live.forEachEdge((id, attrs) => {
    const edge = attrs as GraphEdge
    if (edge.provenance === Provenance.EXTRACTED && soleDeclarer(edge.declaredBy, repository) && !ref.hasEdge(id)) view.dropEdge(id)
  })
  const hidden = new Set<string>()
  live.forEachNode((id, attrs) => {
    const node = attrs as GraphNode
    if (!soleDeclarer(node.declaredBy, repository) || ref.hasNode(id)) return
    view.forEachEdge(id, (edgeId, edge) => { if ((edge as GraphEdge).provenance !== Provenance.EXTRACTED) hidden.add(edgeId) })
    view.dropNode(id)
  })
  ref.forEachNode((id, attrs) => {
    const declared = attrs as GraphNode
    if (!view.hasNode(id)) { view.addNode(id, declared); return }
    const prior = view.getNodeAttributes(id)
    view.replaceNodeAttributes(id, { ...preserveRuntimeAttributes(prior, declared), declaredBy: union(prior.declaredBy, declared.declaredBy) } as GraphNode)
  })
  ref.forEachEdge((id, attrs, source, target) => {
    const declared = attrs as GraphEdge
    if (!view.hasEdge(id)) { view.addEdgeWithKey(id, source, target, declared); return }
    const prior = view.getEdgeAttributes(id)
    view.replaceEdgeAttributes(id, { ...declared, declaredBy: union(prior.declaredBy, declared.declaredBy) })
  })
  return { view, hiddenRuntimeEdges: hidden.size }
}
