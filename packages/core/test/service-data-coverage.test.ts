import { describe, it, expect } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, Provenance, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { serviceCoverage } from '../src/service-coverage.js'

// #2645: a service whose routes are seen while its database isn't says so, with a closed `why`, instead of looking
// healthy. The shape is what the hosted setup page and `neat doctor` read.

const T0 = '2026-12-28T10:00:00.000Z'
const T1 = '2026-12-30T10:00:00.000Z'

function graph(): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  const node = (id: string, attrs: Record<string, unknown>) => g.addNode(id, { id, ...attrs } as unknown as GraphNode)
  node('service:web', { type: NodeType.ServiceNode, name: 'web', language: 'typescript' })
  node('service:@mono/db', { type: NodeType.ServiceNode, name: '@mono/db', language: 'typescript' })
  node('file:web:app/api/users/route.ts', { type: NodeType.FileNode, name: 'route.ts', path: 'app/api/users/route.ts', service: 'web' })
  node('route:web:GET /api/users', { type: NodeType.RouteNode, name: 'GET /api/users', service: 'web' })
  node('infra:sql-table:users', { type: NodeType.InfraNode, name: 'users', kind: 'sql-table' })
  node('database:postgresql:127.0.0.1', { type: NodeType.DatabaseNode, name: '127.0.0.1', engine: 'postgresql' })
  node('dep:npm:postgres@3.4.7', { type: NodeType.DependencyNode, name: 'postgres', ecosystem: 'npm', version: '3.4.7' })
  node('dep:npm:drizzle-orm@0.38.3', { type: NodeType.DependencyNode, name: 'drizzle-orm', ecosystem: 'npm', version: '0.38.3' })
  node('dep:npm:@acme/edge-db@1.0.0', { type: NodeType.DependencyNode, name: 'pg-native-unknown', ecosystem: 'npm', version: '1.0.0' })
  const edge = (source: string, target: string, attrs: Record<string, unknown>) =>
    g.addEdgeWithKey(`${attrs.type}:${source}->${target}`, source, target, { id: `${attrs.type}:${source}->${target}`, source, target, ...attrs } as unknown as GraphEdge)
  edge('service:web', 'file:web:app/api/users/route.ts', { type: EdgeType.CONTAINS, provenance: Provenance.EXTRACTED })
  edge('service:web', 'route:web:GET /api/users', { type: EdgeType.CONTAINS, provenance: Provenance.EXTRACTED })
  edge('file:web:app/api/users/route.ts', 'infra:sql-table:users', { type: EdgeType.CALLS, provenance: Provenance.EXTRACTED })
  // The web app's own driver comes in through its workspace package.
  edge('service:web', 'dep:npm:postgres@3.4.7', { type: EdgeType.DEPENDS_ON, provenance: Provenance.EXTRACTED, dependency: { scope: 'transitive', dev: false, introducedBy: ['@mono/db'] } })
  edge('service:web', 'dep:npm:drizzle-orm@0.38.3', { type: EdgeType.DEPENDS_ON, provenance: Provenance.EXTRACTED, dependency: { scope: 'direct', dev: false, introducedBy: [] } })
  return g
}

const served = (g: NeatGraph) =>
  g.addEdgeWithKey('CONTAINS:OBSERVED:service:web->route:web:GET /api/users', 'service:web', 'route:web:GET /api/users', {
    id: 'CONTAINS:OBSERVED:service:web->route:web:GET /api/users',
    source: 'service:web',
    target: 'route:web:GET /api/users',
    type: EdgeType.CONTAINS,
    provenance: Provenance.OBSERVED,
    env: 'production',
    lastObserved: T1,
    firstObserved: T0,
    callCount: 5,
  } as unknown as GraphEdge)

const web = (g: NeatGraph) => serviceCoverage(g, 'production', undefined).services.find((s) => s.name === 'web')!

describe('service data coverage (#2645)', () => {
  it('routes seen and no database call: the table and the driver are unseen, not reached, and NEAT has watched since the first span', () => {
    const g = graph()
    served(g)
    const s = web(g)
    expect(s.observed).toBe(true)
    expect(s.firstObserved).toBe(T0)
    expect(s.data).toEqual({
      declared: [
        { id: 'client:postgres', name: 'postgres', engine: 'postgresql', via: 'postgres', why: 'not-reached' },
        {
          id: 'infra:sql-table:users',
          name: 'users',
          via: 'drizzle-orm',
          usedIn: { count: 1, example: 'app/api/users/route.ts' },
          why: 'not-reached',
        },
      ],
      observed: [],
      state: 'unseen',
    })
  })

  it('once traffic reaches the database, it is seen, with no why', () => {
    const g = graph()
    served(g)
    g.addEdgeWithKey('x', 'file:web:app/api/users/route.ts', 'database:postgresql:127.0.0.1', {
      id: 'x', source: 'file:web:app/api/users/route.ts', target: 'database:postgresql:127.0.0.1',
      type: EdgeType.CONNECTS_TO, provenance: Provenance.OBSERVED, env: 'production', lastObserved: T1, firstObserved: T1, callCount: 5,
    } as unknown as GraphEdge)
    g.addEdgeWithKey('y', 'file:web:app/api/users/route.ts', 'infra:sql-table:users', {
      id: 'y', source: 'file:web:app/api/users/route.ts', target: 'infra:sql-table:users',
      type: EdgeType.CALLS, provenance: Provenance.OBSERVED, env: 'production', lastObserved: T1, firstObserved: T1, callCount: 5,
    } as unknown as GraphEdge)
    const s = web(g)
    expect(s.data?.state).toBe('seen')
    expect(s.data?.observed).toEqual(['database:postgresql:127.0.0.1', 'infra:sql-table:users'])
    expect(s.data?.declared.every((d) => d.why === undefined)).toBe(true)
    expect(s.data?.declared.find((d) => d.id === 'database:postgresql:127.0.0.1')?.via).toBe('postgres')
  })

  it('a service no traffic has reached is never called unseen for data, and a library with no store declares none', () => {
    const g = graph()
    const s = web(g)
    expect(s.observed).toBe(false)
    expect(s.data?.state).toBe('unseen')
    expect(s.data?.declared.every((d) => d.why === undefined)).toBe(true)
    const lib = serviceCoverage(g, 'production', undefined).services.find((x) => x.name === '@mono/db')!
    expect(lib.data).toEqual({ declared: [], observed: [], state: 'none-declared' })
  })

  it("a client NEAT doesn't trace is client-not-covered, naming it", () => {
    const g = graph()
    served(g)
    g.dropNode('dep:npm:postgres@3.4.7')
    g.addNode('dep:npm:@neondatabase/serverless@0.10.0', { id: 'dep:npm:@neondatabase/serverless@0.10.0', type: NodeType.DependencyNode, name: '@neondatabase/serverless', ecosystem: 'npm', version: '0.10.0' } as unknown as GraphNode)
    g.addEdgeWithKey('d', 'service:web', 'dep:npm:@neondatabase/serverless@0.10.0', {
      id: 'd', source: 'service:web', target: 'dep:npm:@neondatabase/serverless@0.10.0', type: EdgeType.DEPENDS_ON,
      provenance: Provenance.EXTRACTED, dependency: { scope: 'direct', dev: false, introducedBy: [] },
    } as unknown as GraphEdge)
    const client = web(g).data?.declared.find((d) => d.id === 'client:@neondatabase/serverless')
    expect(client).toMatchObject({ engine: 'postgresql', why: 'client-not-covered', library: '@neondatabase/serverless' })
  })
})
