import { describe, it, expect } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, IncidentCardSchema, NodeType, Provenance, type GraphEdge, type GraphNode } from '@neat.is/types'
import { composeNodeCard } from '../src/goodybag.js'
import type { NeatGraph } from '../src/graph.js'

// A route whose traffic ingest could only join by the request path carries
// routeUnverified on its service CONTAINS edge (#2286). The card names it, so an
// agent reading the card sees it without the opt-in get_edges (incident-card.md §5).

const SVC = 'service:web'
const ROUTE = 'route:web:GET /api/articles'

function graph(flag: boolean): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  g.addNode(SVC, { id: SVC, type: NodeType.ServiceNode, name: 'web', language: 'javascript' } as unknown as GraphNode)
  g.addNode(ROUTE, { id: ROUTE, type: NodeType.RouteNode, service: 'web', method: 'GET', pathTemplate: '/api/articles' } as unknown as GraphNode)
  const extracted = { id: `CONTAINS:${SVC}->${ROUTE}`, source: SVC, target: ROUTE, type: EdgeType.CONTAINS, provenance: Provenance.EXTRACTED } as GraphEdge
  const observed = {
    id: `CONTAINS:OBSERVED:${SVC}->${ROUTE}`,
    source: SVC,
    target: ROUTE,
    type: EdgeType.CONTAINS,
    provenance: Provenance.OBSERVED,
    ...(flag ? { routeUnverified: true } : {}),
  } as GraphEdge
  g.addEdgeWithKey(extracted.id, SVC, ROUTE, extracted)
  g.addEdgeWithKey(observed.id, SVC, ROUTE, observed)
  return g
}

describe('the incident card names an unverified route', () => {
  it('lists a route on the card whose CONTAINS edge is routeUnverified', () => {
    const card = composeNodeCard(graph(true), ROUTE, [], [])
    expect(IncidentCardSchema.safeParse(card).success).toBe(true)
    expect(card.unverifiedRoutes).toEqual([ROUTE])
  })

  it('leaves the field off when the route is verified', () => {
    const card = composeNodeCard(graph(false), ROUTE, [], [])
    expect(card.unverifiedRoutes).toBeUndefined()
  })

  it('ignores a service subject, which is not a route', () => {
    const card = composeNodeCard(graph(true), SVC, [], [])
    expect(card.unverifiedRoutes).toBeUndefined()
  })
})
