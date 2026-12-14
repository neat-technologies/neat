import { describe, it, expect } from 'vitest'
import {
  NodeType,
  EdgeType,
  fileId,
  serviceId,
  agentSessionId,
  extractedEdgeId,
  type GraphNode,
  type GraphEdge,
} from '@neat.is/types'
import { makeGraph } from '../src/graph.js'
import { ingestSession } from '../src/sessions/ingest.js'
import { withoutAgentSessions } from '../src/sessions/snapshot.js'

// The agent-session layer is local only (agent-sessions.md §6): withoutAgentSessions
// strips it from a snapshot before the snapshot is pushed to a remote daemon, so a
// session the recorder wrote never leaves the machine.

describe('withoutAgentSessions', () => {
  it('drops session nodes and TOUCHED edges while keeping first-party nodes and edges', () => {
    const g = makeGraph()
    const svcId = serviceId('app')
    g.addNode(svcId, { id: svcId, type: NodeType.ServiceNode, name: 'app', language: 'typescript' } as GraphNode)
    const fid = fileId('app', 'src/order.ts')
    g.addNode(fid, { id: fid, type: NodeType.FileNode, service: 'app', path: 'src/order.ts' } as GraphNode)
    // A first-party edge (service CONTAINS file) that must survive the filter.
    const cId = extractedEdgeId(svcId, fid, EdgeType.CONTAINS)
    g.addEdgeWithKey(cId, svcId, fid, {
      id: cId,
      source: svcId,
      target: fid,
      type: EdgeType.CONTAINS,
    } as GraphEdge)
    // A recorded session touching the file: one session node, one TOUCHED edge.
    ingestSession(
      g,
      { agent: 'mcp', sessionId: 's1', touches: [{ absPath: '/repo/app/src/order.ts', counts: { read: 1 } }] },
      [{ name: 'app', dir: '/repo/app' }],
    )
    const sessionNodeId = agentSessionId('mcp', 's1')
    expect(g.hasNode(sessionNodeId)).toBe(true)

    const filtered = withoutAgentSessions(g.export())
    const nodeKeys = (filtered.nodes ?? []).map((n) => n.key)
    const edges = filtered.edges ?? []

    expect(nodeKeys).toContain(svcId)
    expect(nodeKeys).toContain(fid)
    expect(nodeKeys).not.toContain(sessionNodeId)

    expect(edges.some((e) => e.attributes?.type === EdgeType.CONTAINS)).toBe(true)
    expect(edges.some((e) => e.attributes?.type === EdgeType.TOUCHED)).toBe(false)
    expect(edges.some((e) => e.source === sessionNodeId || e.target === sessionNodeId)).toBe(false)
  })

  it('leaves a session-free graph unchanged', () => {
    const g = makeGraph()
    const fid = fileId('app', 'a.ts')
    g.addNode(fid, { id: fid, type: NodeType.FileNode, service: 'app', path: 'a.ts' } as GraphNode)
    const filtered = withoutAgentSessions(g.export())
    expect((filtered.nodes ?? []).map((n) => n.key)).toEqual([fid])
    expect(filtered.edges ?? []).toEqual([])
  })
})
