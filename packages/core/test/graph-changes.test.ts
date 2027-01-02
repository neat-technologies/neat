import { describe, expect, it } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import type { GraphEdge, GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { graphChangeLine, graphHoldings, isQuiet, noteKept, trackGraphChanges } from '../src/graph-changes.js'

const g = () => new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
const node = (graph: NeatGraph, id: string, type: string) => graph.addNode(id, { id, type, name: id } as unknown as GraphNode)
const edge = (graph: NeatGraph, s: string, t: string, type: string, provenance: string) =>
  graph.addEdgeWithKey(`${type}:${s}->${t}`, s, t, { id: `${type}:${s}->${t}`, source: s, target: t, type, provenance } as unknown as GraphEdge)

describe("a graph's changes, as counts (#2742)", () => {
  it('counts additions and removals by type and provenance, and removals into a package by its name', () => {
    const graph = g()
    node(graph, 'file:web:app/a.ts', 'FileNode')
    node(graph, 'dep:npm:server-only@0.0.1', 'DependencyNode')
    edge(graph, 'file:web:app/a.ts', 'dep:npm:server-only@0.0.1', 'IMPORTS', 'EXTRACTED')
    const changes = trackGraphChanges(graph)
    node(graph, 'service:web', 'ServiceNode')
    edge(graph, 'service:web', 'file:web:app/a.ts', 'CONTAINS', 'EXTRACTED')
    graph.dropEdge('IMPORTS:file:web:app/a.ts->dep:npm:server-only@0.0.1')
    noteKept('file unread', 3)
    const c = changes.take()
    expect(c.edgesAdded).toEqual({ 'CONTAINS/EXTRACTED': 1 })
    expect(c.edgesRemoved).toEqual({ 'IMPORTS/EXTRACTED': 1 })
    expect(c.nodesAdded).toEqual({ ServiceNode: 1 })
    expect(c.removedIntoPackages).toEqual({ 'IMPORTS/EXTRACTED -> npm:server-only': 1 })
    expect(c.kept).toEqual({ 'file unread': 3 })
    // Taken once: the next take starts from nothing.
    expect(isQuiet(changes.take())).toBe(true)
    changes.stop()
  })

  it('writes one line of counts, with no id, path or version in it', () => {
    const graph = g()
    node(graph, 'file:web:app/secret-path.ts', 'FileNode')
    node(graph, 'dep:npm:server-only@0.0.1', 'DependencyNode')
    const changes = trackGraphChanges(graph)
    edge(graph, 'file:web:app/secret-path.ts', 'dep:npm:server-only@0.0.1', 'IMPORTS', 'EXTRACTED')
    graph.dropEdge('IMPORTS:file:web:app/secret-path.ts->dep:npm:server-only@0.0.1')
    const line = graphChangeLine('shop', 'after the sync of acme/web', changes.take(), graphHoldings(graph))
    expect(line).toBe('neatd: graph of "shop" after the sync of acme/web: edges added 1 (IMPORTS/EXTRACTED=1), removed 1 (IMPORTS/EXTRACTED=1); nodes added 0 (none), removed 0 (none); removed into packages: IMPORTS/EXTRACTED -> npm:server-only=1; holds 2 nodes, 0 edges (none)')
    expect(line).not.toContain('secret-path')
    expect(line).not.toContain('0.0.1')
    expect(graphChangeLine('shop', 'after loading', null, graphHoldings(graph))).toBe('neatd: graph of "shop" after loading: holds 2 nodes, 0 edges (none)')
  })
})
