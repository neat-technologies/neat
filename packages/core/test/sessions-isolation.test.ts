import { describe, it, expect } from 'vitest'
import {
  NodeType,
  EdgeType,
  Provenance,
  fileId,
  serviceId,
  dependencyId,
  extractedEdgeId,
  isAgentSessionNodeId,
  type GraphNode,
  type GraphEdge,
} from '@neat.is/types'
import { makeGraph } from '../src/graph.js'
import type { NeatGraph } from '../src/graph.js'
import { getBlastRadius, getRootCause } from '../src/traverse.js'
import { distancesFrom } from '../src/healthy-baseline.js'
import { ingestSession } from '../src/sessions/ingest.js'
import type { ParsedSession } from '../src/sessions/model.js'

// The agent-session layer must leave every first-party answer exactly as it was
// (ADR-287), the same guarantee the dependency layer gives (ADR-274). These tests
// prove it two ways: the ingest adds only session-layer elements and the real
// first-party queries answer identically, and neither a session nor a shared
// dependency bridges two services in the healthy-baseline hop distance.

const SVC = 'app'
const services = [{ name: SVC, dir: '/repo/app' }]

const session: ParsedSession = {
  agent: 'claude-code',
  sessionId: 's1',
  endedAt: '2026-11-30T10:05:00.000Z',
  touches: [{ absPath: '/repo/app/src/order.ts', counts: { read: 1, edited: 1 } }],
}

function addNode(g: NeatGraph, id: string, attrs: Record<string, unknown>): void {
  g.addNode(id, { id, ...attrs } as unknown as GraphNode)
}
function addEdge(g: NeatGraph, source: string, target: string, type: string): string {
  const id = extractedEdgeId(source, target, type)
  g.addEdgeWithKey(id, source, target, { id, source, target, type, provenance: Provenance.EXTRACTED } as unknown as GraphEdge)
  return id
}

describe('agent-session layer isolation', () => {
  it('ingest adds only session nodes and TOUCHED edges, and the real first-party queries answer identically', () => {
    const g = makeGraph()
    const svcId = serviceId(SVC)
    addNode(g, svcId, { type: NodeType.ServiceNode, name: SVC, language: 'typescript' })
    const fA = fileId(SVC, 'src/order.ts')
    const fB = fileId(SVC, 'src/util.ts')
    addNode(g, fA, { type: NodeType.FileNode, service: SVC, path: 'src/order.ts' })
    addNode(g, fB, { type: NodeType.FileNode, service: SVC, path: 'src/util.ts' })
    addEdge(g, svcId, fA, EdgeType.CONTAINS)
    addEdge(g, svcId, fB, EdgeType.CONTAINS)
    const callKey = addEdge(g, fA, fB, EdgeType.CALLS)

    const firstPartyNodesBefore = g.nodes().filter((n) => !isAgentSessionNodeId(n)).sort()
    const firstPartyEdgesBefore = g
      .edges()
      .filter((e) => (g.getEdgeAttributes(e) as GraphEdge).type !== EdgeType.TOUCHED)
      .sort()
    const callAttrsBefore = JSON.stringify(g.getEdgeAttributes(callKey))
    const blastBefore = JSON.stringify(getBlastRadius(g, fB))
    const rootCauseBefore = JSON.stringify(getRootCause(g, fB))

    ingestSession(g, session, services)

    expect(g.nodes().filter((n) => !isAgentSessionNodeId(n)).sort()).toEqual(firstPartyNodesBefore)
    expect(
      g.edges().filter((e) => (g.getEdgeAttributes(e) as GraphEdge).type !== EdgeType.TOUCHED).sort(),
    ).toEqual(firstPartyEdgesBefore)
    expect(JSON.stringify(g.getEdgeAttributes(callKey))).toEqual(callAttrsBefore)
    // The real first-party queries answer identically with the session layer present.
    expect(JSON.stringify(getBlastRadius(g, fB))).toEqual(blastBefore)
    expect(JSON.stringify(getRootCause(g, fB))).toEqual(rootCauseBefore)

    // The session layer was in fact added.
    expect(g.nodes().some((n) => isAgentSessionNodeId(n))).toBe(true)
    expect(g.edges().some((e) => (g.getEdgeAttributes(e) as GraphEdge).type === EdgeType.TOUCHED)).toBe(true)
  })

  it('a session or a shared dependency touching two services does not bridge them in the hop distance', () => {
    // Two first-party services with no edge between them.
    const g = makeGraph()
    const svcA = serviceId('a')
    const svcB = serviceId('b')
    addNode(g, svcA, { type: NodeType.ServiceNode, name: 'a', language: 'typescript' })
    addNode(g, svcB, { type: NodeType.ServiceNode, name: 'b', language: 'typescript' })
    const fA = fileId('a', 'x.ts')
    const fB = fileId('b', 'y.ts')
    addNode(g, fA, { type: NodeType.FileNode, service: 'a', path: 'x.ts' })
    addNode(g, fB, { type: NodeType.FileNode, service: 'b', path: 'y.ts' })
    addEdge(g, svcA, fA, EdgeType.CONTAINS)
    addEdge(g, svcB, fB, EdgeType.CONTAINS)

    // A dependency both files import, and a session that touched both files: each
    // would bridge a->b in an undirected walk if its layer were not skipped.
    const dep = dependencyId('npm', 'lodash', '4.0.0')
    addNode(g, dep, { type: NodeType.DependencyNode, name: 'lodash', ecosystem: 'npm', version: '4.0.0', purl: 'pkg:npm/lodash@4.0.0' })
    addEdge(g, fA, dep, EdgeType.IMPORTS)
    addEdge(g, fB, dep, EdgeType.IMPORTS)
    ingestSession(
      g,
      {
        agent: 'claude-code',
        sessionId: 'bridge',
        endedAt: '2026-11-30T10:00:00.000Z',
        touches: [
          { absPath: '/a/x.ts', counts: { read: 1 } },
          { absPath: '/b/y.ts', counts: { edited: 1 } },
        ],
      },
      [{ name: 'a', dir: '/a' }, { name: 'b', dir: '/b' }],
    )

    // b's file and service stay unreachable from a's file: neither the dependency
    // nor the session bridges the two services.
    const dist = distancesFrom(g, fA)
    expect(dist.has(fB)).toBe(false)
    expect(dist.has(svcB)).toBe(false)
  })
})
