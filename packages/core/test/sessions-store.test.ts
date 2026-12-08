import { describe, it, expect, afterEach } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { NodeType, fileId, serviceId, agentSessionId, type GraphNode } from '@neat.is/types'
import { makeGraph } from '../src/graph.js'
import { agentSessionsPath, loadGraphFromDisk, saveGraphToDisk } from '../src/persist.js'
import { ingestSession, expireOldSessions } from '../src/sessions/ingest.js'

// The session layer lives outside graph.json (agent-sessions.md §6,
// persistence.md "The agent-session file"): graph.json sits in neat-out/, where
// it can be pushed or synced, so sessions get their own local file beside it.

const SVC = 'app'
const services = [{ name: SVC, dir: '/repo/app' }]
const SESSION = agentSessionId('claude-code', 's1')

function graphWithSession() {
  const g = makeGraph()
  const svcId = serviceId(SVC)
  g.addNode(svcId, { id: svcId, type: NodeType.ServiceNode, name: SVC, language: 'typescript' } as GraphNode)
  const fid = fileId(SVC, 'src/order.ts')
  g.addNode(fid, { id: fid, type: NodeType.FileNode, service: SVC, path: 'src/order.ts' } as GraphNode)
  ingestSession(
    g,
    {
      agent: 'claude-code',
      sessionId: 's1',
      title: 'work',
      endedAt: '2026-12-01T10:00:00.000Z',
      touches: [{ absPath: '/repo/app/src/order.ts', counts: { edited: 1 } }],
    },
    services,
    new Date('2026-12-01T12:00:00.000Z'),
  )
  return { g, fid }
}

describe('agent-session file', () => {
  let dir: string | undefined
  afterEach(async () => {
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    dir = undefined
  })

  async function tmpSnapshot(): Promise<string> {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sessions-store-'))
    return path.join(dir, 'neat-out', 'graph.json')
  }

  it('keeps the layer out of graph.json and writes it to its own file', async () => {
    const out = await tmpSnapshot()
    const { g } = graphWithSession()
    await saveGraphToDisk(g, out)

    const snapshot = await fs.readFile(out, 'utf8')
    expect(snapshot).not.toContain(SESSION)
    expect(snapshot).not.toContain('TOUCHED')
    expect(snapshot).not.toContain('AgentSessionNode')

    const sidecar = agentSessionsPath(out)
    expect(path.basename(sidecar)).toBe('graph.agent-sessions.json')
    const body = JSON.parse(await fs.readFile(sidecar, 'utf8'))
    expect(body.nodes.map((n: { key: string }) => n.key)).toEqual([SESSION])
    expect(body.edges).toHaveLength(1)
    // The in-memory graph keeps the layer; only the files are split.
    expect(g.hasNode(SESSION)).toBe(true)
  })

  it('loads the layer back only when asked', async () => {
    const out = await tmpSnapshot()
    const { g, fid } = graphWithSession()
    await saveGraphToDisk(g, out)

    const off = makeGraph()
    await loadGraphFromDisk(off, out)
    expect(off.hasNode(fid)).toBe(true)
    expect(off.hasNode(SESSION)).toBe(false)

    const on = makeGraph()
    await loadGraphFromDisk(on, out, { agentSessions: true })
    expect(on.hasNode(SESSION)).toBe(true)
    expect(on.inDegree(fid)).toBe(1)
  })

  it('a graph that never held the layer leaves the session file alone', async () => {
    const out = await tmpSnapshot()
    const { g } = graphWithSession()
    await saveGraphToDisk(g, out)
    const before = await fs.readFile(agentSessionsPath(out), 'utf8')

    // A fresh extract or CLI save of the same path, with recording off.
    const fresh = makeGraph()
    await loadGraphFromDisk(fresh, out)
    await saveGraphToDisk(fresh, out)
    expect(await fs.readFile(agentSessionsPath(out), 'utf8')).toBe(before)
  })

  it('rewrites the file when every session has expired', async () => {
    const out = await tmpSnapshot()
    const { g } = graphWithSession()
    await saveGraphToDisk(g, out)
    expireOldSessions(g, new Date('2027-06-01T00:00:00.000Z'), 30)
    await saveGraphToDisk(g, out)
    const body = JSON.parse(await fs.readFile(agentSessionsPath(out), 'utf8'))
    expect(body.nodes).toEqual([])
    expect(body.edges).toEqual([])
  })

  it('drops session nodes from a graph.json written before the split, and saves it back clean', async () => {
    const out = await tmpSnapshot()
    const { g } = graphWithSession()
    await fs.mkdir(path.dirname(out), { recursive: true })
    // The old shape: the whole graph, sessions included, in graph.json.
    await fs.writeFile(out, JSON.stringify({ schemaVersion: 12, exportedAt: new Date().toISOString(), graph: g.export() }))
    const loaded = makeGraph()
    await loadGraphFromDisk(loaded, out)
    expect(loaded.hasNode(SESSION)).toBe(false)
    expect(await fs.readFile(out, 'utf8')).not.toContain(SESSION)
  })

  it('takes back only session nodes and TOUCHED edges from the session file', async () => {
    const out = await tmpSnapshot()
    const { g, fid } = graphWithSession()
    await saveGraphToDisk(g, out)
    const sidecar = agentSessionsPath(out)
    const body = JSON.parse(await fs.readFile(sidecar, 'utf8'))
    body.nodes.push({ key: 'service:planted', attributes: { id: 'service:planted', type: NodeType.ServiceNode, name: 'planted' } })
    body.edges.push({ key: 'x', source: SESSION, target: 'file:app:gone.ts', attributes: { type: 'TOUCHED' } })
    await fs.writeFile(sidecar, JSON.stringify(body))

    const loaded = makeGraph()
    await loadGraphFromDisk(loaded, out, { agentSessions: true })
    expect(loaded.hasNode('service:planted')).toBe(false)
    expect(loaded.hasNode('file:app:gone.ts')).toBe(false)
    expect(loaded.hasNode(SESSION)).toBe(true)
    expect(loaded.inDegree(fid)).toBe(1)
  })
})
