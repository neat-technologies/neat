import { describe, it, expect } from 'vitest'
import {
  NodeType,
  EdgeType,
  Provenance,
  fileId,
  serviceId,
  extractedEdgeId,
  isAgentSessionNodeId,
  type GraphNode,
  type GraphEdge,
} from '@neat.is/types'
import { makeGraph } from '../src/graph.js'
import { ingestSession } from '../src/sessions/ingest.js'
import type { ParsedSession } from '../src/sessions/model.js'

// The agent-session layer must leave every first-party node and edge exactly as it
// was (ADR-287), the same guarantee the dependency layer gives (ADR-274). The
// traversal / policy / incident skip points are covered by those subsystems' own
// suites; here we prove the ingest itself adds only session-layer elements.

const SVC = 'app'
const services = [{ name: SVC, dir: '/repo/app' }]

const session: ParsedSession = {
  agent: 'claude-code',
  sessionId: 's1',
  cwd: '/repo/app',
  endedAt: '2026-11-30T10:05:00.000Z',
  touches: [{ absPath: '/repo/app/src/order.ts', counts: { read: 1, edited: 1 } }],
}

describe('agent-session layer isolation', () => {
  it('ingest adds only session nodes and TOUCHED edges, mutating nothing first-party', () => {
    const g = makeGraph()
    const svcId = serviceId(SVC)
    g.addNode(svcId, { id: svcId, type: NodeType.ServiceNode, name: SVC, language: 'typescript' } as GraphNode)
    const fA = fileId(SVC, 'src/order.ts')
    const fB = fileId(SVC, 'src/util.ts')
    g.addNode(fA, { id: fA, type: NodeType.FileNode, service: SVC, path: 'src/order.ts' } as GraphNode)
    g.addNode(fB, { id: fB, type: NodeType.FileNode, service: SVC, path: 'src/util.ts' } as GraphNode)
    const callKey = extractedEdgeId(fA, fB, EdgeType.CALLS)
    g.addEdgeWithKey(callKey, fA, fB, {
      id: callKey, source: fA, target: fB, type: EdgeType.CALLS, provenance: Provenance.EXTRACTED,
    } as GraphEdge)

    const firstPartyNodesBefore = g.nodes().filter((n) => !isAgentSessionNodeId(n)).sort()
    const firstPartyEdgesBefore = g
      .edges()
      .filter((e) => (g.getEdgeAttributes(e) as GraphEdge).type !== EdgeType.TOUCHED)
      .sort()
    const callAttrsBefore = JSON.stringify(g.getEdgeAttributes(callKey))

    ingestSession(g, session, services)

    expect(g.nodes().filter((n) => !isAgentSessionNodeId(n)).sort()).toEqual(firstPartyNodesBefore)
    expect(
      g.edges().filter((e) => (g.getEdgeAttributes(e) as GraphEdge).type !== EdgeType.TOUCHED).sort(),
    ).toEqual(firstPartyEdgesBefore)
    expect(JSON.stringify(g.getEdgeAttributes(callKey))).toEqual(callAttrsBefore)

    // The session layer was in fact added.
    expect(g.nodes().some((n) => isAgentSessionNodeId(n))).toBe(true)
    expect(g.edges().some((e) => (g.getEdgeAttributes(e) as GraphEdge).type === EdgeType.TOUCHED)).toBe(true)
  })
})
