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
  it('counts additions and removals by type and provenance, and removals per package without naming one', () => {
    const graph = g()
    for (let i = 0; i < 3; i++) node(graph, `file:web:app/f${i}.ts`, 'FileNode')
    node(graph, 'dep:npm:lodash@4.17.21', 'DependencyNode')
    node(graph, 'dep:npm:left-pad@1.0.0', 'DependencyNode')
    for (let i = 0; i < 3; i++) edge(graph, `file:web:app/f${i}.ts`, 'dep:npm:lodash@4.17.21', 'IMPORTS', 'EXTRACTED')
    edge(graph, 'file:web:app/f0.ts', 'dep:npm:left-pad@1.0.0', 'IMPORTS', 'EXTRACTED')
    const changes = trackGraphChanges(graph)
    node(graph, 'service:web', 'ServiceNode')
    edge(graph, 'service:web', 'file:web:app/f0.ts', 'CONTAINS', 'EXTRACTED')
    for (const id of graph.filterEdges((_e, a) => (a as GraphEdge).type === 'IMPORTS')) graph.dropEdge(id)
    noteKept(graph, 'file unread', 3)
    noteKept(g(), 'file unread', 99) // another graph's: never this one's
    const c = changes.take()
    expect(c.edgesAdded).toEqual({ 'CONTAINS/EXTRACTED': 1 })
    expect(c.edgesRemoved).toEqual({ 'IMPORTS/EXTRACTED': 4 })
    expect(c.nodesAdded).toEqual({ ServiceNode: 1 })
    expect(c.removedIntoPackages).toEqual({ npm: [3, 1] })
    expect(c.kept).toEqual({ 'file unread': 3 })
    expect(isQuiet(changes.take())).toBe(true)
    changes.stop()
  })

  it('writes one line of counts with no package, module, path, version or repository in it', () => {
    const graph = g()
    const targets = ['dep:npm:@example-internal/billing@2.3.1', 'dep:Go:git.example.internal/payments/ledger@v1.4.0', 'dep:npm:@shop/auth@0.0.0']
    node(graph, 'file:web:apps/web/src/private/secret-path.ts', 'FileNode')
    for (const t of targets) node(graph, t, 'DependencyNode')
    const changes = trackGraphChanges(graph)
    for (const t of targets) {
      edge(graph, 'file:web:apps/web/src/private/secret-path.ts', t, 'IMPORTS', 'EXTRACTED')
      graph.dropEdge(`IMPORTS:file:web:apps/web/src/private/secret-path.ts->${t}`)
    }
    const line = graphChangeLine('shop', 'after a repository sync', changes.take(), graphHoldings(graph))
    expect(line).toBe('neatd: graph of "shop" after a repository sync: edges added 3 (IMPORTS/EXTRACTED=3), removed 3 (IMPORTS/EXTRACTED=3); nodes added 0 (none), removed 0 (none); removed into packages: Go: 1 into one package; npm: 1 into one package, 1 into another; holds 4 nodes, 0 edges (none)')
    for (const secret of ['example-internal', 'billing', 'ledger', 'shop/auth', 'secret-path', 'private', '2.3.1', 'v1.4.0', 'apps/web']) expect(line).not.toContain(secret)
    expect(graphChangeLine('shop', 'after loading', null, graphHoldings(graph))).toBe('neatd: graph of "shop" after loading: holds 4 nodes, 0 edges (none)')
  })
})
