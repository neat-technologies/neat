import { describe, expect, it } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, Provenance, type GraphEdge, type GraphNode, type Policy } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { computeDivergences } from '../src/divergences.js'
import { evaluateAllPolicies } from '../src/policy.js'

// The compat walks follow the service's files (divergence-query.md §5l, #1935, Deniz on
// #1930): a database edge is usually file-first (ADR-089), so pg 7.4.0 against
// PostgreSQL 15 has to be seen whether the edge starts at the service or a file.

const SVC = 'service:service-b'
const DB = 'database:payments-db'
const CONFIG = 'file:service-b:db-config.yaml'
const INDEX = 'file:service-b:index.js'

function shop(edges: Array<{ from: string; provenance: Provenance }>): NeatGraph {
  const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
  g.addNode(SVC, { id: SVC, type: NodeType.ServiceNode, name: 'service-b', language: 'javascript', dependencies: { pg: '7.4.0' } } as GraphNode)
  g.addNode(DB, { id: DB, type: NodeType.DatabaseNode, name: 'payments-db', engine: 'postgresql', engineVersion: '15', compatibleDrivers: [], host: 'payments-db' } as GraphNode)
  for (const [id, rel] of [[CONFIG, 'db-config.yaml'], [INDEX, 'index.js']] as const) {
    g.addNode(id, { id, type: NodeType.FileNode, service: 'service-b', path: rel, language: 'javascript' } as unknown as GraphNode)
    const cid = `${EdgeType.CONTAINS}:${SVC}->${id}`
    g.addEdgeWithKey(cid, SVC, id, { id: cid, source: SVC, target: id, type: EdgeType.CONTAINS, provenance: Provenance.EXTRACTED } as GraphEdge)
  }
  for (const { from, provenance } of edges) {
    const id = `${EdgeType.CONNECTS_TO}:${provenance}:${from}->${DB}`
    g.addEdgeWithKey(id, from, DB, { id, source: from, target: DB, type: EdgeType.CONNECTS_TO, provenance } as GraphEdge)
  }
  return g
}

const mismatches = (g: NeatGraph) => computeDivergences(g).divergences.filter((d) => d.type === 'version-mismatch')
const policy: Policy = { id: 'driver-compat', name: 'drivers must speak the engine', severity: 'error', rule: { type: 'compatibility', kind: 'driver-engine' } }
const violations = (g: NeatGraph) => evaluateAllPolicies(g, [policy], { now: () => 0 })

describe('compat walks follow the service\'s files (#1935)', () => {
  it('raises version-mismatch on an OBSERVED CONNECTS_TO that starts at a file', () => {
    const found = mismatches(shop([{ from: CONFIG, provenance: Provenance.EXTRACTED }, { from: INDEX, provenance: Provenance.OBSERVED }]))
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ source: SVC, target: DB, extractedVersion: '7.4.0', observedVersion: '15' })
  })

  it('still needs an OBSERVED edge: a file-first EXTRACTED edge alone is no divergence', () => {
    expect(mismatches(shop([{ from: CONFIG, provenance: Provenance.EXTRACTED }]))).toEqual([])
  })

  it('reports one divergence when the service and a file both reach the database', () => {
    expect(mismatches(shop([{ from: SVC, provenance: Provenance.OBSERVED }, { from: INDEX, provenance: Provenance.OBSERVED }]))).toHaveLength(1)
  })

  it('the compatibility policy sees a file-first edge, once per driver and engine', () => {
    const fileOnly = violations(shop([{ from: CONFIG, provenance: Provenance.EXTRACTED }]))
    expect(fileOnly).toHaveLength(1)
    expect(fileOnly[0]!.subject.nodeId).toBe(SVC)
    const both = violations(shop([{ from: CONFIG, provenance: Provenance.EXTRACTED }, { from: INDEX, provenance: Provenance.OBSERVED }, { from: SVC, provenance: Provenance.OBSERVED }]))
    expect(both).toHaveLength(1)
  })
})
