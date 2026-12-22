import { describe, expect, it } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, Provenance, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { askGraph } from '../src/ask.js'

// The first-hour audit's ask questions (#2271), on the shape of the app it ran on:
// one service, files under src/app/, a leaf model file nothing else in the path
// names, and no database in the graph.
function appGraph(): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  const node = (n: Record<string, unknown>): void => {
    g.addNode(n.id as string, n as GraphNode)
  }
  const edge = (id: string, source: string, target: string, type: string): void => {
    g.addEdgeWithKey(id, source, target, { id, source, target, type, provenance: Provenance.EXTRACTED } as GraphEdge)
  }
  node({ id: 'service:api', type: NodeType.ServiceNode, name: 'api', language: 'typescript' })
  node({ id: 'file:api:src/main.ts', type: NodeType.FileNode, name: 'src/main.ts', path: 'src/main.ts', service: 'api', language: 'typescript' })
  node({ id: 'file:api:src/app/models/http-exception.model.ts', type: NodeType.FileNode, name: 'src/app/models/http-exception.model.ts', path: 'src/app/models/http-exception.model.ts', service: 'api', language: 'typescript' })
  node({ id: 'infra:container-image:node', type: NodeType.InfraNode, name: 'node:lts-alpine', kind: 'container-image' })
  edge('CONTAINS:api->main', 'service:api', 'file:api:src/main.ts', EdgeType.CONTAINS)
  edge('IMPORTS:main->model', 'file:api:src/main.ts', 'file:api:src/app/models/http-exception.model.ts', EdgeType.IMPORTS)
  edge('RUNS_ON:api->node', 'service:api', 'infra:container-image:node', EdgeType.RUNS_ON)
  return g
}

describe('ask, the first-hour questions', () => {
  it('reads "this app" as the project\'s one service, never a file under src/app/', async () => {
    const r = await askGraph(appGraph(), 'what does this app depend on?')
    expect(r.primaryNode).toBe('service:api')
    expect(r.matched.map((m) => m.nodeId)).not.toContain('file:api:src/app/models/http-exception.model.ts')
  })

  it('says a node has no dependencies rather than passing its dependents off as the answer', async () => {
    const r = await askGraph(appGraph(), 'what does http-exception.model depend on?')
    expect(r.primaryNode).toBe('file:api:src/app/models/http-exception.model.ts')
    expect(r.answer).toMatch(/^file:api:src\/app\/models\/http-exception\.model\.ts has no dependencies in the graph\. Other context about it below\./)
    expect(r.answer).not.toMatch(/blast radius/i)
  })

  it('says the graph holds no database when asked about one, even beside a driver\'s internals', async () => {
    const g = appGraph()
    // The dependency-code loop mints third-party symbols; one named setDatabase must not answer.
    g.addNode('symbol:dep:npm:tedious-instr@1.0.0:build/src/instrumentation.js#setDatabase', {
      id: 'symbol:dep:npm:tedious-instr@1.0.0:build/src/instrumentation.js#setDatabase', type: NodeType.SymbolNode, name: 'setDatabase',
    } as unknown as GraphNode)
    const r = await askGraph(g, 'what database does this app use?')
    expect(r.primaryNode).toBeUndefined()
    expect(r.answer).toContain("NEAT found no database in this project's graph")
  })

  it('keeps "the app" graph-wide when the project has several services', async () => {
    const g = appGraph()
    g.addNode('service:worker', { id: 'service:worker', type: NodeType.ServiceNode, name: 'worker', language: 'typescript' } as GraphNode)
    const r = await askGraph(g, 'what does this app depend on?')
    expect(r.primaryNode).toBeUndefined()
  })
})
