import { afterEach, describe, expect, it } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, Provenance, type GraphEdge, type GraphNode } from '@neat.is/types'
import { formatGraphSize, graphSize } from '../src/graph-size.js'
import { markDependencyCodeReading } from '../src/dependency-code-state.js'
import type { NeatGraph } from '../src/graph.js'

// One breakdown for a graph's size on every surface (#2327): your code, dependency
// code (still reading while the loop's first pass runs), and what only runtime saw.

function graph(): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  const node = (id: string, type: string) => g.addNode(id, { id, type, name: id } as unknown as GraphNode)
  const edge = (source: string, target: string, type: string, provenance: string) => {
    const id = `${type}:${provenance}:${source}->${target}`
    g.addEdgeWithKey(id, source, target, { id, source, target, type, provenance } as GraphEdge)
  }
  node('service:api', NodeType.ServiceNode)
  node('file:api:src/app.ts', NodeType.FileNode)
  node('route:api:GET /users', NodeType.RouteNode)
  node('database:pg:db', NodeType.DatabaseNode)
  node('service:payments', NodeType.ServiceNode)
  node('dep:npm:express@4.21.2', NodeType.DependencyNode)
  node('symbol:dep:npm:express@4.21.2:lib/router.js#handle', NodeType.SymbolNode)
  node('file:dep:npm:express@4.21.2:lib/router.js', NodeType.FileNode)
  node('session:claude:abc', 'AgentSessionNode')
  edge('service:api', 'file:api:src/app.ts', EdgeType.CONTAINS, Provenance.EXTRACTED)
  edge('service:api', 'route:api:GET /users', EdgeType.CONTAINS, Provenance.EXTRACTED)
  // Declared and seen: still your code.
  edge('service:api', 'database:pg:db', EdgeType.CONNECTS_TO, Provenance.EXTRACTED)
  edge('service:api', 'database:pg:db', EdgeType.CONNECTS_TO, Provenance.OBSERVED)
  // A peer only runtime saw.
  edge('service:api', 'service:payments', EdgeType.CALLS, Provenance.OBSERVED)
  return g
}

afterEach(() => markDependencyCodeReading('app', false))

describe('graphSize', () => {
  it('splits your code, dependency code and runtime-only nodes, leaving agent sessions out', () => {
    const size = graphSize(graph())
    // service:api has EXTRACTED edges; the file, route and database are extracted too.
    expect(size.yourCode).toBe(4)
    expect(size.dependencyCode).toBe(3)
    expect(size.runtime).toBe(1)
    expect(size.dependencyCodeReading).toBe(false)
  })

  it('says still reading while the project loop has a pass to finish', () => {
    markDependencyCodeReading('app', true)
    expect(graphSize(graph(), { project: 'app' }).dependencyCodeReading).toBe(true)
    expect(graphSize(graph(), { project: 'other' }).dependencyCodeReading).toBe(false)
    markDependencyCodeReading('app', false)
    expect(graphSize(graph(), { project: 'app' }).dependencyCodeReading).toBe(false)
  })

  it('formats one line, the same on every surface', () => {
    expect(formatGraphSize({ yourCode: 829, dependencyCode: 7101, runtime: 142, dependencyCodeReading: true })).toBe(
      'your code 829 nodes · dependency code 7,101 (still reading) · seen at runtime 142',
    )
    expect(formatGraphSize({ yourCode: 829, dependencyCode: 0, runtime: 0, dependencyCodeReading: false })).toBe(
      'your code 829 nodes · dependency code 0 · seen at runtime 0',
    )
  })
})
