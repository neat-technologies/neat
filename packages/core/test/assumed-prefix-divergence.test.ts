import { describe, it, expect } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import {
  EdgeType,
  NodeType,
  Provenance,
  extractedEdgeId,
  observedEdgeId,
  routeId,
  type GraphEdge,
  type GraphNode,
} from '@neat.is/types'
import { computeDivergences } from '../src/divergences.js'
import type { NeatGraph } from '../src/graph.js'

// divergence-query.md §5m (#2270): a FastAPI route mounted under
// settings.API_V1_STR is declared at the field's default, which an environment
// variable can override. A client call onto it that production never made is
// unconfirmed, not a confident gap, until production serves the declared path.

const CLIENT = 'file:web:src/api.ts'
const ROUTE = routeId('backend', 'GET', '/api/v1/items')

function build(opts: { assumed: boolean; served?: boolean }): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  g.addNode('service:backend', { id: 'service:backend', type: NodeType.ServiceNode, name: 'backend', language: 'python' } as GraphNode)
  g.addNode(CLIENT, { id: CLIENT, type: NodeType.FileNode, path: 'src/api.ts', service: 'web' } as GraphNode)
  g.addNode(ROUTE, {
    id: ROUTE,
    type: NodeType.RouteNode,
    name: 'GET /api/v1/items',
    service: 'backend',
    method: 'GET',
    pathTemplate: '/api/v1/items',
    discoveredVia: 'static',
    ...(opts.assumed ? { prefixSource: 'settings-default', prefixSettings: ['Settings.API_V1_STR'] } : {}),
  } as GraphNode)
  const ext = extractedEdgeId(CLIENT, ROUTE, EdgeType.CALLS)
  g.addEdgeWithKey(ext, CLIENT, ROUTE, {
    id: ext,
    source: CLIENT,
    target: ROUTE,
    type: EdgeType.CALLS,
    provenance: Provenance.EXTRACTED,
    confidence: 0.85,
  } as GraphEdge)
  if (opts.served) {
    const obs = observedEdgeId('service:backend', ROUTE, EdgeType.CONTAINS)
    g.addEdgeWithKey(obs, 'service:backend', ROUTE, {
      id: obs,
      source: 'service:backend',
      target: ROUTE,
      type: EdgeType.CONTAINS,
      provenance: Provenance.OBSERVED,
      lastObserved: '2026-12-23T10:00:00.000Z',
    } as GraphEdge)
  }
  return g
}

function missingObserved(g: NeatGraph) {
  return computeDivergences(g).divergences.filter((d) => d.type === 'missing-observed' && d.target === ROUTE)
}

describe('assumed settings-default route prefix (divergence-query.md §5m)', () => {
  it('softens a never-observed call onto a route whose prefix is a settings default', () => {
    const [d] = missingObserved(build({ assumed: true }))
    expect(d).toBeDefined()
    expect(d!.confidence).toBeLessThanOrEqual(0.3)
    expect(d!.reason).toMatch(/Unconfirmed: prefix assumed from Settings\.API_V1_STR default; runtime may override\.$/)
  })

  it('leaves a literal-prefix route at full confidence', () => {
    const [d] = missingObserved(build({ assumed: false }))
    expect(d!.confidence).toBe(0.85)
    expect(d!.reason).not.toMatch(/assumed/)
  })

  it('does not soften once production has served the declared path', () => {
    const [d] = missingObserved(build({ assumed: true, served: true }))
    expect(d!.confidence).toBe(0.85)
    expect(d!.reason).not.toMatch(/assumed/)
  })
})
