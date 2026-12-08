import { describe, it, expect } from 'vitest'
import {
  NodeType,
  fileId,
  serviceId,
  agentSessionId,
  SubmittedSessionSchema,
  type GraphNode,
  type AgentSessionNode,
} from '@neat.is/types'
import { makeGraph } from '../src/graph.js'
import { ingestSubmittedSession } from '../src/sessions/submit.js'
import { filesTouchedBySession } from '../src/sessions/query.js'

// The MCP submit path (agent-sessions.md §8): an agent hands the daemon its own
// session; the daemon scrubs and ingests it as the `mcp` agent.

const SVC = 'app'
const services = [{ name: SVC, dir: '/repo/app' }]

function graphWithFile(rel: string) {
  const g = makeGraph()
  const svcId = serviceId(SVC)
  g.addNode(svcId, { id: svcId, type: NodeType.ServiceNode, name: SVC, language: 'typescript' } as GraphNode)
  const fid = fileId(SVC, rel)
  g.addNode(fid, { id: fid, type: NodeType.FileNode, service: SVC, path: rel } as GraphNode)
  return { g, fid }
}

describe('ingestSubmittedSession', () => {
  it('records under the mcp agent, links in-graph touches, scrubs the title, counts the rest', () => {
    const { g, fid } = graphWithFile('src/order.ts')
    const result = ingestSubmittedSession(
      g,
      {
        sessionId: 's-123',
        title: 'edited /Users/alice/repo/app/src/order.ts',
        gitBranch: 'main',
        touches: [
          { absPath: '/repo/app/src/order.ts', counts: { read: 2, edited: 1 } },
          { absPath: '/outside/x.ts', counts: { read: 1 } },
        ],
      },
      services,
    )
    expect(result.sessionNodeId).toBe(agentSessionId('mcp', 's-123'))
    expect(result.agent).toBe('mcp')
    expect(result.filesLinked).toBe(1)
    expect(result.touchesOutsideGraph).toBe(1)

    const node = g.getNodeAttributes(result.sessionNodeId) as AgentSessionNode
    expect(node.type).toBe(NodeType.AgentSessionNode)
    expect(node.agent).toBe('mcp')
    // The title's absolute home path was relativized by the scrub.
    expect(node.title).toBe('edited ~/repo/app/src/order.ts')

    const files = filesTouchedBySession(g, result.sessionNodeId)
    expect(files).toHaveLength(1)
    expect(files[0]!.fileNodeId).toBe(fid)
    expect(files[0]!.actions).toEqual([
      { action: 'read', count: 2 },
      { action: 'edited', count: 1 },
    ])
  })

  it('never mints a FileNode for a touch outside the graph', () => {
    const { g } = graphWithFile('src/order.ts')
    const before = g.order
    ingestSubmittedSession(
      g,
      { sessionId: 's1', touches: [{ absPath: '/outside/only.ts', counts: { read: 1 } }] },
      services,
    )
    // Only the session node was added; the outside touch created no file and no edge.
    expect(g.order).toBe(before + 1)
    expect(filesTouchedBySession(g, agentSessionId('mcp', 's1'))).toHaveLength(0)
  })

  it('is idempotent: re-submitting replaces the node and does not double-count', () => {
    const { g } = graphWithFile('src/order.ts')
    const sub = { sessionId: 's1', touches: [{ absPath: '/repo/app/src/order.ts', counts: { read: 1 } }] }
    ingestSubmittedSession(g, sub, services)
    ingestSubmittedSession(g, sub, services)
    const files = filesTouchedBySession(g, agentSessionId('mcp', 's1'))
    expect(files).toHaveLength(1)
    expect(files[0]!.actions).toEqual([{ action: 'read', count: 1 }])
  })
})

describe('SubmittedSessionSchema', () => {
  it('rejects an unknown action name', () => {
    const r = SubmittedSessionSchema.safeParse({
      sessionId: 's',
      touches: [{ absPath: '/x', counts: { deleted: 1 } }],
    })
    expect(r.success).toBe(false)
  })

  it('defaults touches to an empty array and requires a non-empty session id', () => {
    const ok = SubmittedSessionSchema.safeParse({ sessionId: 's' })
    expect(ok.success).toBe(true)
    if (ok.success) expect(ok.data.touches).toEqual([])
    expect(SubmittedSessionSchema.safeParse({ sessionId: '' }).success).toBe(false)
  })
})

describe('submitted session privacy (agent-sessions.md §5)', () => {
  const NOW = new Date('2026-12-01T12:00:00.000Z')

  it('runs the full scrub on every stored string: emails, home paths (including in URLs), credentials', () => {
    const { g } = graphWithFile('src/order.ts')
    const result = ingestSubmittedSession(
      g,
      {
        sessionId: 'alice@example.com-run',
        gitBranch: 'feature/jane.doe@corp.example.org/fix',
        title: 'opened vscode://file/Users/alice/repo/app.ts and file:///C:/Users/bob/x.ts, token=ghp_abcdefghijklmnopqrstuvwxyz0123456789',
        touches: [],
      },
      services,
      NOW,
    )
    const node = g.getNodeAttributes(result.sessionNodeId) as AgentSessionNode
    expect(node.sessionId).toBe('[email]-run')
    expect(result.sessionId).toBe('[email]-run')
    expect(result.sessionNodeId).toBe(agentSessionId('mcp', '[email]-run'))
    expect(node.gitBranch).toBe('feature/[email]/fix')
    expect(node.title).not.toContain('alice')
    expect(node.title).not.toContain('bob')
    expect(node.title).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789')
    expect(node.title).toContain('vscode://file~/repo/app.ts')
    expect(node.title).toContain('file:///~/x.ts')
  })

  it('relativizes a home path in the branch and the id too, not only the title', () => {
    const { g } = graphWithFile('src/order.ts')
    const result = ingestSubmittedSession(
      g,
      { sessionId: '/home/carol/s9', gitBranch: '/Users/dave/notes', touches: [] },
      services,
      NOW,
    )
    const node = g.getNodeAttributes(result.sessionNodeId) as AgentSessionNode
    expect(node.sessionId).toBe('~/s9')
    expect(node.gitBranch).toBe('~/notes')
  })

  it('clamps a future timestamp to now, so retention still applies', () => {
    const { g } = graphWithFile('src/order.ts')
    const result = ingestSubmittedSession(
      g,
      { sessionId: 'future', startedAt: '2026-11-30T09:00:00Z', endedAt: '2099-01-01T00:00:00Z', touches: [] },
      services,
      NOW,
    )
    const node = g.getNodeAttributes(result.sessionNodeId) as AgentSessionNode
    expect(node.endedAt).toBe(NOW.toISOString())
    expect(node.startedAt).toBe('2026-11-30T09:00:00.000Z')
  })

  it('stores timestamps as canonical UTC and stamps a session with none as ending now', () => {
    const { g } = graphWithFile('src/order.ts')
    const withOffset = ingestSubmittedSession(
      g,
      { sessionId: 'offset', endedAt: '2026-12-01T10:00:00+02:00', touches: [] },
      services,
      NOW,
    )
    expect((g.getNodeAttributes(withOffset.sessionNodeId) as AgentSessionNode).endedAt).toBe('2026-12-01T08:00:00.000Z')
    const bare = ingestSubmittedSession(g, { sessionId: 'bare', touches: [] }, services, NOW)
    expect((g.getNodeAttributes(bare.sessionNodeId) as AgentSessionNode).endedAt).toBe(NOW.toISOString())
  })
})

describe('SubmittedSessionSchema timestamps', () => {
  it('accepts ISO 8601 with a zone and refuses anything else', () => {
    const ok = (ts: string) => SubmittedSessionSchema.safeParse({ sessionId: 's', endedAt: ts }).success
    expect(ok('2026-12-01T10:00:00Z')).toBe(true)
    expect(ok('2026-12-01T10:00:00.123+02:00')).toBe(true)
    expect(ok('yesterday')).toBe(false)
    expect(ok('2026-12-01')).toBe(false)
    expect(ok('2026-12-01T10:00:00')).toBe(false)
    expect(ok('9999-99-99T99:99:99Z')).toBe(false)
  })
})
