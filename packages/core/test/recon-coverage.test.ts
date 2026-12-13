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
  parseEdgeId,
  type GraphEdge,
  type GraphNode,
} from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { RECON_ENV, computeRunCoverage, exercised, runCoverageNote } from '../src/recon-coverage.js'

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

// A head scratch graph holding these run edges (recon-oracles.md section 1).
function run(...ids: string[]): NeatGraph {
  const g = graph()
  add(g, extractedEdgeId(A, F, EdgeType.CONTAINS), A, F, EdgeType.CONTAINS, Provenance.EXTRACTED)
  for (const id of ids) {
    const p = parseEdgeId(id)!
    for (const n of [p.source, p.target]) if (!g.hasNode(n)) g.addNode(n, { id: n, type: NodeType.FileNode, service: 'orders', path: n } as GraphNode)
    add(g, id, p.source, p.target, p.type, p.provenance, p.env === 'unknown' ? {} : { env: p.env })
  }
  return g
}

describe('recon coverage (recon-coverage.md)', () => {
  it('counts live OBSERVED traffic and served operations only, keyed without the environment (sections 1, 2)', () => {
    const c = computeRunCoverage({
      graph: production(),
      runGraph: run(observedEdgeId(A, B, EdgeType.CALLS, RECON_ENV), observedEdgeId(A, R, EdgeType.CONTAINS, RECON_ENV)),
      runComplete: true,
    })
    expect(RunCoverageSchema.parse(c)).toEqual(c)
    expect(c).toMatchObject({ scope: 'full', env: 'production', covered: 2, total: 3, value: 66, uncoveredCount: 1 })
    expect(c.uncovered).toEqual([{ id: observedEdgeId(A, X, EdgeType.CALLS, 'production'), type: EdgeType.CALLS, callCount: 7, reason: 'not-exercised' }])
  })

  it('never lets an INFERRED run edge cover, but counts it as the run producing spans', () => {
    const c = computeRunCoverage({ graph: production(), runGraph: run(inferredEdgeId(A, B, EdgeType.CALLS, RECON_ENV)), runComplete: true })
    expect(c).toMatchObject({ covered: 0, total: 3, value: 0 })
    expect(c.unknownBecause).toBeUndefined()
  })

  it('ranks the uncovered by production callCount, ties by id', () => {
    const c = computeRunCoverage({ graph: production(), runGraph: run(observedEdgeId(B, A, EdgeType.CALLS, RECON_ENV)), runComplete: true })
    expect(c.uncovered.map((u) => u.callCount)).toEqual([90, 40, 7])
  })

  it('lists an edge to a stubbed peer as stubbed and never counts the run edge to it (section 2, ruling 4)', () => {
    const c = computeRunCoverage({
      graph: production(),
      runGraph: run(observedEdgeId(A, X, EdgeType.CALLS, RECON_ENV)),
      runComplete: true,
      stubbedPeers: new Set([X]),
    })
    expect(c.covered).toBe(0)
    expect(c.uncovered.find((u) => u.id.includes(X))?.reason).toBe('stubbed')
  })

  it('measures only the blast-radius slice on a pull request (section 4)', () => {
    const c = computeRunCoverage({
      graph: production(),
      runGraph: run(observedEdgeId(A, R, EdgeType.CONTAINS, RECON_ENV)),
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
    const c = computeRunCoverage({ graph: g, runGraph: run(observedEdgeId(A, 'service:s0', EdgeType.CALLS, RECON_ENV)), runComplete: true })
    expect(c.uncovered).toHaveLength(50)
    expect(c.uncoveredCount).toBe(69)
    expect(RunCoverageSchema.safeParse(c).success).toBe(true)
  })

  it('is unknown, never 0, when it cannot be measured (section 5)', () => {
    const covering = run(observedEdgeId(A, B, EdgeType.CALLS, RECON_ENV))
    expect(computeRunCoverage({ graph: production(), runGraph: covering, runComplete: false }).unknownBecause).toBe('run-incomplete')
    expect(computeRunCoverage({ graph: graph(), runGraph: covering, runComplete: true }).unknownBecause).toBe('no-production-evidence')
    expect(computeRunCoverage({ graph: production(), runGraph: run(extractedEdgeId(A, B, EdgeType.CALLS)), runComplete: true }).unknownBecause).toBe('no-run-spans')
    // Two environments, neither the production one: no environment is picked for it.
    const twoEnvs = graph()
    add(twoEnvs, observedEdgeId(A, B, EdgeType.CALLS, 'staging'), A, B, EdgeType.CALLS, Provenance.OBSERVED, { env: 'staging' })
    add(twoEnvs, observedEdgeId(A, B, EdgeType.CALLS, 'qa'), A, B, EdgeType.CALLS, Provenance.OBSERVED, { env: 'qa' })
    const refused = computeRunCoverage({ graph: twoEnvs, runGraph: covering, runComplete: true })
    expect(refused).toMatchObject({ value: null, unknownBecause: 'no-production-evidence' })
    expect(RunCoverageSchema.safeParse(refused).success).toBe(true)
  })

  it('a run that matched nothing is a measured 0', () => {
    const c = computeRunCoverage({ graph: production(), runGraph: run(observedEdgeId(B, A, EdgeType.CALLS, RECON_ENV)), runComplete: true })
    expect(c).toMatchObject({ value: 0, covered: 0, total: 3 })
  })

  it('measures against the project production environment when it is named', () => {
    const g = graph()
    add(g, observedEdgeId(A, B, EdgeType.CALLS, 'prod'), A, B, EdgeType.CALLS, Provenance.OBSERVED, { env: 'prod', callCount: 1 })
    add(g, observedEdgeId(A, X, EdgeType.CALLS, 'staging'), A, X, EdgeType.CALLS, Provenance.OBSERVED, { env: 'staging', callCount: 1 })
    const c = computeRunCoverage({ graph: g, productionEnv: 'prod', runGraph: run(observedEdgeId(A, B, EdgeType.CALLS, RECON_ENV)), runComplete: true })
    expect(c).toMatchObject({ env: 'prod', covered: 1, total: 1 })
  })

  it('covers an edge whose caller file moved within its service (section 2, service grain)', () => {
    const g = graph()
    add(g, extractedEdgeId(A, F, EdgeType.CONTAINS), A, F, EdgeType.CONTAINS, Provenance.EXTRACTED)
    add(g, observedEdgeId(F, B, EdgeType.CALLS, 'production'), F, B, EdgeType.CALLS, Provenance.OBSERVED, { env: 'production', callCount: 4 })
    const moved = 'file:orders:src/billing/pay.ts'
    const head = run()
    head.addNode(moved, { id: moved, type: NodeType.FileNode, service: 'orders', path: 'src/billing/pay.ts' } as GraphNode)
    add(head, extractedEdgeId(A, moved, EdgeType.CONTAINS), A, moved, EdgeType.CONTAINS, Provenance.EXTRACTED)
    add(head, observedEdgeId(moved, B, EdgeType.CALLS, RECON_ENV), moved, B, EdgeType.CALLS, Provenance.OBSERVED, { env: RECON_ENV })
    expect(computeRunCoverage({ graph: g, runGraph: head, runComplete: true })).toMatchObject({ covered: 1, total: 1 })
    // The target stays exact: the same caller reaching another peer covers nothing.
    const other = run()
    other.addNode(moved, { id: moved, type: NodeType.FileNode, service: 'orders', path: 'src/billing/pay.ts' } as GraphNode)
    add(other, extractedEdgeId(A, moved, EdgeType.CONTAINS), A, moved, EdgeType.CONTAINS, Provenance.EXTRACTED)
    add(other, observedEdgeId(moved, X, EdgeType.CALLS, RECON_ENV), moved, X, EdgeType.CALLS, Provenance.OBSERVED, { env: RECON_ENV })
    expect(computeRunCoverage({ graph: g, runGraph: other, runComplete: true })).toMatchObject({ covered: 0, total: 1 })
  })

  it('is unknown with sink-truncated when the sink stopped storing spans (section 5)', () => {
    const c = computeRunCoverage({ graph: production(), runGraph: run(observedEdgeId(A, B, EdgeType.CALLS, RECON_ENV)), runComplete: true, sinkTruncated: true })
    expect(c).toMatchObject({ value: null, unknownBecause: 'sink-truncated' })
    expect(RunCoverageSchema.safeParse(c).success).toBe(true)
  })

  it('exercised() is the one walk: hit and the run edges\' errors summed across the service scope', () => {
    const g = graph()
    add(g, extractedEdgeId(A, F, EdgeType.CONTAINS), A, F, EdgeType.CONTAINS, Provenance.EXTRACTED)
    const prodId = observedEdgeId(F, B, EdgeType.CALLS, 'production')
    add(g, prodId, F, B, EdgeType.CALLS, Provenance.OBSERVED, { env: 'production', callCount: 4 })
    const head = run()
    const moved = 'file:orders:src/billing/pay.ts'
    head.addNode(moved, { id: moved, type: NodeType.FileNode, service: 'orders', path: 'src/billing/pay.ts' } as GraphNode)
    add(head, extractedEdgeId(A, moved, EdgeType.CONTAINS), A, moved, EdgeType.CONTAINS, Provenance.EXTRACTED)
    const sig = (errorCount: number) => ({ spanCount: 3, errorCount, lastObservedAgeMs: 0 }) as GraphEdge['signal']
    add(head, observedEdgeId(moved, B, EdgeType.CALLS, RECON_ENV), moved, B, EdgeType.CALLS, Provenance.OBSERVED, { env: RECON_ENV, signal: sig(2) })
    add(head, observedEdgeId(A, B, EdgeType.CALLS, RECON_ENV), A, B, EdgeType.CALLS, Provenance.OBSERVED, { env: RECON_ENV, signal: sig(1) })
    // Production's own environment and INFERRED edges in the run never count.
    add(head, inferredEdgeId(F, B, EdgeType.CALLS, RECON_ENV), F, B, EdgeType.CALLS, Provenance.INFERRED, { env: RECON_ENV, signal: sig(9) })
    expect(exercised(head, g, prodId)).toEqual({ hit: true, errors: 3 })
    expect(exercised(run(), g, prodId)).toEqual({ hit: false, errors: 0 })
  })

  it('matches a symbol-grain source as itself, since owningService resolves only files and services', () => {
    const S = 'symbol:orders:src/pay.ts#charge'
    const g = graph()
    g.addNode(S, { id: S, type: NodeType.SymbolNode, service: 'orders' } as unknown as GraphNode)
    add(g, extractedEdgeId(A, F, EdgeType.CONTAINS), A, F, EdgeType.CONTAINS, Provenance.EXTRACTED)
    add(g, extractedEdgeId(F, S, EdgeType.CONTAINS), F, S, EdgeType.CONTAINS, Provenance.EXTRACTED)
    const prodId = observedEdgeId(S, B, EdgeType.CALLS, 'production')
    add(g, prodId, S, B, EdgeType.CALLS, Provenance.OBSERVED, { env: 'production', callCount: 1 })
    const viaFile = run(observedEdgeId(F, B, EdgeType.CALLS, RECON_ENV))
    expect(exercised(viaFile, g, prodId).hit).toBe(false)
    const viaSymbol = run(observedEdgeId(S, B, EdgeType.CALLS, RECON_ENV))
    expect(exercised(viaSymbol, g, prodId).hit).toBe(true)
  })

  it('reaches a gate condition as a coverage note only (section 6)', () => {
    const c = computeRunCoverage({ graph: production(), runGraph: run(observedEdgeId(A, B, EdgeType.CALLS, RECON_ENV)), runComplete: true })
    expect(runCoverageNote(c)).toEqual({ note: 'production edges exercised', covered: 1, total: 3 })
    expect(runCoverageNote(computeRunCoverage({ graph: graph(), runGraph: run(), runComplete: true }))).toEqual({ note: 'coverage unknown: no-production-evidence' })
  })
})
