import { describe, it, expect } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import {
  EdgeType,
  NodeType,
  Provenance,
  RunCoverageSchema,
  extractedEdgeId,
  inferredEdgeId,
  observedEdgeId,
  type GraphEdge,
  type GraphNode,
} from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { RECON_ENV, computeRunCoverage, runCoverageNote } from '../src/recon-coverage.js'

// recon-coverage.md: each rule on a hand-built graph. The real-span run is in
// recon-coverage-e2e.test.ts.

const A = 'service:orders'
const B = 'service:billing'
const R = 'route:orders:GET /orders'
const F = 'file:orders:src/pay.ts'
const X = 'frontier:api.vendor.test'

function graph(): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  g.addNode(A, { id: A, type: NodeType.ServiceNode, name: 'orders' } as GraphNode)
  g.addNode(B, { id: B, type: NodeType.ServiceNode, name: 'billing' } as GraphNode)
  g.addNode(R, { id: R, type: NodeType.RouteNode, service: 'orders', method: 'GET', path: '/orders' } as unknown as GraphNode)
  g.addNode(F, { id: F, type: NodeType.FileNode, service: 'orders', path: 'src/pay.ts' } as GraphNode)
  g.addNode(X, { id: X, type: NodeType.FrontierNode, host: 'api.vendor.test' } as unknown as GraphNode)
  return g
}

function add(g: NeatGraph, id: string, source: string, target: string, type: string, provenance: string, extra: Partial<GraphEdge> = {}): void {
  g.addEdgeWithKey(id, source, target, { id, source, target, type, provenance, ...extra } as GraphEdge)
}

function production(): NeatGraph {
  const g = graph()
  add(g, observedEdgeId(A, B, EdgeType.CALLS, 'production'), A, B, EdgeType.CALLS, Provenance.OBSERVED, { env: 'production', callCount: 40 })
  add(g, observedEdgeId(A, R, EdgeType.CONTAINS, 'production'), A, R, EdgeType.CONTAINS, Provenance.OBSERVED, { env: 'production', callCount: 90 })
  add(g, observedEdgeId(A, X, EdgeType.CALLS, 'production'), A, X, EdgeType.CALLS, Provenance.OBSERVED, { env: 'production', callCount: 7 })
  // Call-site attribution, STALE, INFERRED, EXTRACTED and staging: never counted.
  add(g, observedEdgeId(A, F, EdgeType.CONTAINS, 'production'), A, F, EdgeType.CONTAINS, Provenance.OBSERVED, { env: 'production', callCount: 40 })
  add(g, observedEdgeId(B, A, EdgeType.CALLS, 'production'), B, A, EdgeType.CALLS, Provenance.STALE, { env: 'production', callCount: 500 })
  add(g, inferredEdgeId(B, X, EdgeType.CALLS, 'production'), B, X, EdgeType.CALLS, Provenance.INFERRED, { env: 'production' })
  add(g, extractedEdgeId(B, X, EdgeType.CALLS), B, X, EdgeType.CALLS, Provenance.EXTRACTED)
  add(g, observedEdgeId(B, X, EdgeType.CALLS, 'staging'), B, X, EdgeType.CALLS, Provenance.OBSERVED, { env: 'staging', callCount: 3 })
  return g
}

const run = (...ids: string[]) => ids

describe('recon coverage (recon-coverage.md)', () => {
  it('counts live OBSERVED traffic and served operations only, keyed without the environment (sections 1, 2)', () => {
    const c = computeRunCoverage({
      graph: production(),
      runEdgeIds: run(observedEdgeId(A, B, EdgeType.CALLS, RECON_ENV), observedEdgeId(A, R, EdgeType.CONTAINS, RECON_ENV)),
      runComplete: true,
    })
    expect(RunCoverageSchema.parse(c)).toEqual(c)
    expect(c).toMatchObject({ scope: 'full', env: 'production', covered: 2, total: 3, value: 66, uncoveredCount: 1 })
    expect(c.uncovered).toEqual([{ id: observedEdgeId(A, X, EdgeType.CALLS, 'production'), type: EdgeType.CALLS, callCount: 7, reason: 'not-exercised' }])
  })

  it('never lets an INFERRED run edge cover, but counts it as the run producing spans', () => {
    const c = computeRunCoverage({ graph: production(), runEdgeIds: run(inferredEdgeId(A, B, EdgeType.CALLS, RECON_ENV)), runComplete: true })
    expect(c).toMatchObject({ covered: 0, total: 3, value: 0 })
    expect(c.unknownBecause).toBeUndefined()
  })

  it('ranks the uncovered by production callCount, ties by id', () => {
    const c = computeRunCoverage({ graph: production(), runEdgeIds: run(observedEdgeId(B, A, EdgeType.CALLS, RECON_ENV)), runComplete: true })
    expect(c.uncovered.map((u) => u.callCount)).toEqual([90, 40, 7])
  })

  it('lists an edge to a stubbed peer as stubbed and never counts the run edge to it (section 2, ruling 4)', () => {
    const c = computeRunCoverage({
      graph: production(),
      runEdgeIds: run(observedEdgeId(A, X, EdgeType.CALLS, RECON_ENV)),
      runComplete: true,
      stubbedPeers: new Set([X]),
    })
    expect(c.covered).toBe(0)
    expect(c.uncovered.find((u) => u.id.includes(X))?.reason).toBe('stubbed')
  })

  it('measures only the blast-radius slice on a pull request (section 4)', () => {
    const c = computeRunCoverage({
      graph: production(),
      runEdgeIds: run(observedEdgeId(A, R, EdgeType.CONTAINS, RECON_ENV)),
      runComplete: true,
      scope: new Set([R]),
    })
    expect(c).toMatchObject({ scope: 'pr', covered: 1, total: 1, value: 100 })
  })

  it('caps the uncovered list and keeps the full count', () => {
    const g = graph()
    for (let i = 0; i < 70; i++) {
      const t = `service:s${i}`
      g.addNode(t, { id: t, type: NodeType.ServiceNode, name: `s${i}` } as GraphNode)
      add(g, observedEdgeId(A, t, EdgeType.CALLS, 'production'), A, t, EdgeType.CALLS, Provenance.OBSERVED, { env: 'production', callCount: i })
    }
    const c = computeRunCoverage({ graph: g, runEdgeIds: run(observedEdgeId(A, 'service:s0', EdgeType.CALLS, RECON_ENV)), runComplete: true })
    expect(c.uncovered).toHaveLength(50)
    expect(c.uncoveredCount).toBe(69)
    expect(RunCoverageSchema.safeParse(c).success).toBe(true)
  })

  it('is unknown, never 0, when it cannot be measured (section 5)', () => {
    const covering = run(observedEdgeId(A, B, EdgeType.CALLS, RECON_ENV))
    expect(computeRunCoverage({ graph: production(), runEdgeIds: covering, runComplete: false }).unknownBecause).toBe('run-incomplete')
    expect(computeRunCoverage({ graph: graph(), runEdgeIds: covering, runComplete: true }).unknownBecause).toBe('no-production-evidence')
    expect(computeRunCoverage({ graph: production(), runEdgeIds: run(extractedEdgeId(A, B, EdgeType.CALLS)), runComplete: true }).unknownBecause).toBe('no-run-spans')
    // Two environments, neither the production one: no environment is picked for it.
    const twoEnvs = graph()
    add(twoEnvs, observedEdgeId(A, B, EdgeType.CALLS, 'staging'), A, B, EdgeType.CALLS, Provenance.OBSERVED, { env: 'staging' })
    add(twoEnvs, observedEdgeId(A, B, EdgeType.CALLS, 'qa'), A, B, EdgeType.CALLS, Provenance.OBSERVED, { env: 'qa' })
    const refused = computeRunCoverage({ graph: twoEnvs, runEdgeIds: covering, runComplete: true })
    expect(refused).toMatchObject({ value: null, unknownBecause: 'no-production-evidence' })
    expect(RunCoverageSchema.safeParse(refused).success).toBe(true)
  })

  it('a run that matched nothing is a measured 0', () => {
    const c = computeRunCoverage({ graph: production(), runEdgeIds: run(observedEdgeId(B, A, EdgeType.CALLS, RECON_ENV)), runComplete: true })
    expect(c).toMatchObject({ value: 0, covered: 0, total: 3 })
  })

  it('measures against the project production environment when it is named', () => {
    const g = graph()
    add(g, observedEdgeId(A, B, EdgeType.CALLS, 'prod'), A, B, EdgeType.CALLS, Provenance.OBSERVED, { env: 'prod', callCount: 1 })
    add(g, observedEdgeId(A, X, EdgeType.CALLS, 'staging'), A, X, EdgeType.CALLS, Provenance.OBSERVED, { env: 'staging', callCount: 1 })
    const c = computeRunCoverage({ graph: g, productionEnv: 'prod', runEdgeIds: run(observedEdgeId(A, B, EdgeType.CALLS, RECON_ENV)), runComplete: true })
    expect(c).toMatchObject({ env: 'prod', covered: 1, total: 1 })
  })

  it('reaches a gate condition as a coverage note only (section 6)', () => {
    const c = computeRunCoverage({ graph: production(), runEdgeIds: run(observedEdgeId(A, B, EdgeType.CALLS, RECON_ENV)), runComplete: true })
    expect(runCoverageNote(c)).toEqual({ note: 'production edges exercised', covered: 1, total: 3 })
    expect(runCoverageNote(computeRunCoverage({ graph: graph(), runEdgeIds: [], runComplete: true }))).toEqual({ note: 'coverage unknown: no-production-evidence' })
  })
})
