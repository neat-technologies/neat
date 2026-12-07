import { describe, it, expect, vi } from 'vitest'
import {
  NodeType,
  EdgeType,
  fileId,
  serviceId,
  agentSessionId,
  extractedEdgeId,
  type GraphNode,
  type GraphEdge,
  type AgentSessionNode,
} from '@neat.is/types'
import { makeGraph } from '../src/graph.js'
import {
  ingestSession,
  resolveTouchToFileId,
  expireOldSessions,
  recordAgentSessions,
} from '../src/sessions/ingest.js'
import type { ParsedSession } from '../src/sessions/model.js'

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

const session: ParsedSession = {
  agent: 'claude-code',
  sessionId: 's1',
  gitBranch: 'main',
  title: 'work',
  startedAt: '2026-11-30T10:00:00.000Z',
  endedAt: '2026-11-30T10:05:00.000Z',
  messageCount: 3,
  touches: [
    { absPath: '/repo/app/src/order.ts', counts: { read: 2, edited: 1 } },
    { absPath: '/elsewhere/z.ts', counts: { read: 1 } },
  ],
}

describe('resolveTouchToFileId', () => {
  it('maps an absolute path to a FileNode id by nearest service', () => {
    expect(resolveTouchToFileId('/repo/app/src/order.ts', services)).toBe(fileId(SVC, 'src/order.ts'))
  })
  it('prefers the deepest nested service', () => {
    const svcs = [{ name: 'root', dir: '/repo' }, { name: 'app', dir: '/repo/app' }]
    expect(resolveTouchToFileId('/repo/app/src/x.ts', svcs)).toBe(fileId('app', 'src/x.ts'))
  })
  it('returns null for a path outside every service', () => {
    expect(resolveTouchToFileId('/elsewhere/y.ts', services)).toBeNull()
  })
})

describe('ingestSession', () => {
  it('adds a session node and a TOUCHED edge to an in-graph file, counting outside touches', () => {
    const { g } = graphWithFile('src/order.ts')
    ingestSession(g, session, services)
    const nodeId = agentSessionId('claude-code', 's1')
    expect(g.hasNode(nodeId)).toBe(true)
    const node = g.getNodeAttributes(nodeId) as AgentSessionNode
    expect(node.touchesOutsideGraph).toBe(1)
    expect(node.title).toBe('work')
    const edgeKey = extractedEdgeId(nodeId, fileId(SVC, 'src/order.ts'), EdgeType.TOUCHED)
    expect(g.hasEdge(edgeKey)).toBe(true)
    const edge = g.getEdgeAttributes(edgeKey) as GraphEdge
    expect(edge.type).toBe(EdgeType.TOUCHED)
    expect(edge.evidence?.file).toBe('src/order.ts')
    expect(edge.evidence?.agentActions).toEqual([
      { action: 'read', count: 2 },
      { action: 'edited', count: 1 },
    ])
    expect(edge.callCount).toBe(3)
  })

  it('is idempotent: re-ingesting does not double counts or edges', () => {
    const { g } = graphWithFile('src/order.ts')
    ingestSession(g, session, services)
    ingestSession(g, session, services)
    const nodeId = agentSessionId('claude-code', 's1')
    const edgeKey = extractedEdgeId(nodeId, fileId(SVC, 'src/order.ts'), EdgeType.TOUCHED)
    expect((g.getEdgeAttributes(edgeKey) as GraphEdge).callCount).toBe(3)
    const touched = g.edges().filter((e) => (g.getEdgeAttributes(e) as GraphEdge).type === EdgeType.TOUCHED)
    expect(touched).toHaveLength(1)
  })

  it('creates no edge for a file not in the graph, counting every touch as outside', () => {
    const g = makeGraph()
    ingestSession(g, session, services)
    const nodeId = agentSessionId('claude-code', 's1')
    expect((g.getNodeAttributes(nodeId) as AgentSessionNode).touchesOutsideGraph).toBe(2)
    expect(g.edges()).toHaveLength(0)
  })
})

describe('expireOldSessions', () => {
  it('drops sessions older than the retention window with their edges', () => {
    const { g } = graphWithFile('src/order.ts')
    ingestSession(g, { ...session, endedAt: '2026-01-01T00:00:00.000Z' }, services)
    const dropped = expireOldSessions(g, new Date('2026-11-30T00:00:00.000Z'), 30)
    expect(dropped).toBe(1)
    expect(g.hasNode(agentSessionId('claude-code', 's1'))).toBe(false)
    expect(g.edges()).toHaveLength(0)
  })
  it('keeps a session inside the window', () => {
    const { g } = graphWithFile('src/order.ts')
    ingestSession(g, session, services)
    expect(expireOldSessions(g, new Date('2026-11-30T12:00:00.000Z'), 30)).toBe(0)
  })
})

describe('recordAgentSessions opt-in gate', () => {
  it('does not touch the filesystem when recording is off', async () => {
    const readdir = vi.fn()
    const readFile = vi.fn()
    const g = makeGraph()
    const res = await recordAgentSessions(g, { services, enabled: false, deps: { readdir, readFile } })
    expect(res).toEqual({ enabled: false, read: false, ingested: 0, expired: 0 })
    expect(readdir).not.toHaveBeenCalled()
    expect(readFile).not.toHaveBeenCalled()
  })

  it('does not read when NEAT_RECORD_SESSIONS is unset (env default is off)', async () => {
    const readdir = vi.fn()
    const readFile = vi.fn()
    const g = makeGraph()
    // No `enabled`, and an env without the flag: the default-off gate must hold.
    const res = await recordAgentSessions(g, { services, env: {}, deps: { readdir, readFile } })
    expect(res.read).toBe(false)
    expect(readdir).not.toHaveBeenCalled()
    expect(readFile).not.toHaveBeenCalled()
  })

  it('reads the home and ingests a session when recording is on', async () => {
    const { g, fid } = graphWithFile('src/order.ts')
    const content = [
      { type: 'ai-title', sessionId: 'sx', aiTitle: 'x' },
      { type: 'assistant', sessionId: 'sx', cwd: '/repo/app', gitBranch: 'main', timestamp: '2026-11-30T10:00:00.000Z', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/repo/app/src/order.ts', old_string: 'a', new_string: 'b' } }] } },
    ].map((o) => JSON.stringify(o)).join('\n')
    const dirent = (name: string, kind: 'file' | 'dir') => ({ name, isFile: () => kind === 'file', isDirectory: () => kind === 'dir' })
    const readdir = vi.fn(async (p: string) => {
      if (p === '/home/u/.claude/projects') return [dirent('-repo-app', 'dir')]
      if (p === '/home/u/.claude/projects/-repo-app') return [dirent('sx.jsonl', 'file')]
      return []
    })
    const readFile = vi.fn(async () => content)
    const res = await recordAgentSessions(g, {
      services,
      enabled: true,
      home: '/home/u',
      now: new Date('2026-11-30T12:00:00.000Z'),
      retentionDays: 30,
      deps: { readdir, readFile },
    })
    expect(res.read).toBe(true)
    expect(res.ingested).toBe(1)
    const nodeId = agentSessionId('claude-code', 'sx')
    expect(g.hasNode(nodeId)).toBe(true)
    expect(g.hasEdge(extractedEdgeId(nodeId, fid, EdgeType.TOUCHED))).toBe(true)
  })

  it('skips a transcript older than the retention window', async () => {
    const { g } = graphWithFile('src/order.ts')
    const content = JSON.stringify({ type: 'assistant', sessionId: 'old', cwd: '/repo/app', timestamp: '2026-01-01T00:00:00.000Z', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/repo/app/src/order.ts' } }] } })
    const dirent = (name: string, kind: 'file' | 'dir') => ({ name, isFile: () => kind === 'file', isDirectory: () => kind === 'dir' })
    const readdir = vi.fn(async (p: string) => {
      if (p === '/home/u/.claude/projects') return [dirent('-repo-app', 'dir')]
      if (p === '/home/u/.claude/projects/-repo-app') return [dirent('old.jsonl', 'file')]
      return []
    })
    const readFile = vi.fn(async () => content)
    const res = await recordAgentSessions(g, {
      services,
      enabled: true,
      home: '/home/u',
      now: new Date('2026-11-30T12:00:00.000Z'),
      retentionDays: 30,
      deps: { readdir, readFile },
    })
    expect(res.ingested).toBe(0)
    expect(g.hasNode(agentSessionId('claude-code', 'old'))).toBe(false)
  })
})
