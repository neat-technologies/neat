import { describe, it, expect, vi } from 'vitest'
import {
  NodeType,
  EdgeType,
  fileId,
  serviceId,
  agentSessionId,
  extractedEdgeId,
  type GraphNode,
} from '@neat.is/types'
import { makeGraph } from '../src/graph.js'
import { runSessionRecorderTick, startSessionRecorderLoop } from '../src/sessions/recorder-loop.js'
import type { ServiceDir } from '../src/sessions/model.js'

// The daemon wiring for the recorder (agent-sessions.md §4). The opt-in gate is the
// contract: with NEAT_RECORD_SESSIONS unset the loop never schedules, never
// discovers services, and never touches the filesystem.

const SVC = 'app'

function graphWithFile(rel: string) {
  const g = makeGraph()
  const svcId = serviceId(SVC)
  g.addNode(svcId, { id: svcId, type: NodeType.ServiceNode, name: SVC, language: 'typescript' } as GraphNode)
  const fid = fileId(SVC, rel)
  g.addNode(fid, { id: fid, type: NodeType.FileNode, service: SVC, path: rel } as GraphNode)
  return { g, fid }
}

const servicesOf = async (): Promise<ServiceDir[]> => [{ name: SVC, dir: '/repo/app' }]

function fakeDeps(content: string) {
  const dirent = (name: string, kind: 'file' | 'dir') => ({
    name,
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'dir',
  })
  const readdir = vi.fn(async (p: string) => {
    if (p.endsWith('/.claude/projects')) return [dirent('-repo-app', 'dir')]
    if (p.endsWith('-repo-app')) return [dirent('sx.jsonl', 'file')]
    return []
  })
  const readFile = vi.fn(async () => content)
  return { readdir, readFile }
}

const transcript = JSON.stringify({
  type: 'assistant',
  sessionId: 'sx',
  cwd: '/repo/app',
  gitBranch: 'main',
  timestamp: '2026-11-30T10:00:00.000Z',
  message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/repo/app/src/order.ts' } }] },
})

const ON = { NEAT_RECORD_SESSIONS: '1' }

describe('session recorder tick', () => {
  it('does nothing and discovers no services when recording is off', async () => {
    const { g } = graphWithFile('src/order.ts')
    const discover = vi.fn(servicesOf)
    const res = await runSessionRecorderTick({ graph: g, projectDir: '/repo/app', env: {}, discover })
    expect(res).toEqual({ enabled: false, read: false, ingested: 0, expired: 0 })
    expect(discover).not.toHaveBeenCalled()
  })

  it('discovers services and ingests a session when recording is on', async () => {
    const { g, fid } = graphWithFile('src/order.ts')
    const discover = vi.fn(servicesOf)
    const res = await runSessionRecorderTick({
      graph: g,
      projectDir: '/repo/app',
      env: ON,
      discover,
      home: '/home/u',
      deps: fakeDeps(transcript),
      now: () => new Date('2026-11-30T12:00:00.000Z'),
    })
    expect(discover).toHaveBeenCalledOnce()
    expect(res.read).toBe(true)
    expect(res.ingested).toBe(1)
    expect(g.hasEdge(extractedEdgeId(agentSessionId('claude-code', 'sx'), fid, EdgeType.TOUCHED))).toBe(true)
  })
})

describe('session recorder loop', () => {
  it('is a no-op when recording is off: never schedules, never discovers', async () => {
    const { g } = graphWithFile('src/order.ts')
    const discover = vi.fn(servicesOf)
    const stop = startSessionRecorderLoop({ graph: g, projectDir: '/repo/app', env: {}, discover, intervalMs: 5 })
    await new Promise((r) => setTimeout(r, 25))
    expect(discover).not.toHaveBeenCalled()
    stop()
  })

  it('runs one pass immediately when recording is on', async () => {
    const { g, fid } = graphWithFile('src/order.ts')
    const discover = vi.fn(servicesOf)
    const ticks: unknown[] = []
    const stop = startSessionRecorderLoop({
      graph: g,
      projectDir: '/repo/app',
      env: ON,
      discover,
      home: '/home/u',
      deps: fakeDeps(transcript),
      now: () => new Date('2026-11-30T12:00:00.000Z'),
      intervalMs: 60_000,
      onTick: (r) => ticks.push(r),
    })
    await vi.waitFor(() => expect(ticks.length).toBeGreaterThanOrEqual(1))
    stop()
    expect(discover).toHaveBeenCalled()
    expect(g.hasEdge(extractedEdgeId(agentSessionId('claude-code', 'sx'), fid, EdgeType.TOUCHED))).toBe(true)
  })
})
