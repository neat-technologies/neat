import { describe, it, expect, afterEach } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import type { FastifyInstance } from 'fastify'
import { NodeType, fileId, serviceId, agentSessionId, type GraphNode } from '@neat.is/types'
import { resetGraph, getGraph } from '../src/graph.js'
import { buildApi } from '../src/api.js'
import { ingestSession } from '../src/sessions/ingest.js'

// The REST surface over the agent-session layer (agent-sessions.md §8): the two
// read routes, and the submit route with its opt-in gate.

const SVC = 'app'

async function appWithSession(opts: { publicRead?: boolean } = {}) {
  resetGraph()
  const graph = getGraph()
  const svcId = serviceId(SVC)
  graph.addNode(svcId, { id: svcId, type: NodeType.ServiceNode, name: SVC, language: 'typescript' } as GraphNode)
  const fid = fileId(SVC, 'src/order.ts')
  graph.addNode(fid, { id: fid, type: NodeType.FileNode, service: SVC, path: 'src/order.ts' } as GraphNode)
  ingestSession(
    graph,
    { agent: 'mcp', sessionId: 's1', title: 'work', touches: [{ absPath: '/repo/app/src/order.ts', counts: { read: 2, edited: 1 } }] },
    [{ name: SVC, dir: '/repo/app' }],
  )
  // An empty temp dir as scanPath: the submit route's service discovery runs over
  // it and finds nothing, so a submitted touch counts as outside the graph without
  // depending on any fixture tree.
  const scanPath = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sessions-api-'))
  const app = await buildApi({
    graph,
    scanPath,
    ...(opts.publicRead ? { publicRead: true, authToken: 'test-token-test-token-test-token-0' } : {}),
  })
  return { app, fid, scanPath }
}

describe('REST agent-session routes', () => {
  let app: FastifyInstance | undefined
  let scanPath: string | undefined

  afterEach(async () => {
    if (app) await app.close()
    app = undefined
    if (scanPath) await fs.rm(scanPath, { recursive: true, force: true }).catch(() => {})
    scanPath = undefined
    delete process.env.NEAT_RECORD_SESSIONS
  })

  it('GET /graph/file-sessions returns the sessions that touched a file', async () => {
    process.env.NEAT_RECORD_SESSIONS = '1'
    const built = await appWithSession()
    app = built.app
    scanPath = built.scanPath
    const res = await app.inject({ method: 'GET', url: `/graph/file-sessions/${encodeURIComponent(built.fid)}` })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.count).toBe(1)
    expect(body.sessions).toHaveLength(1)
    expect(body.sessions[0].agent).toBe('mcp')
    expect(body.sessions[0].actions).toEqual([
      { action: 'read', count: 2 },
      { action: 'edited', count: 1 },
    ])
  })

  it('GET /graph/file-sessions 404s a node not in the graph', async () => {
    process.env.NEAT_RECORD_SESSIONS = '1'
    const built = await appWithSession()
    app = built.app
    scanPath = built.scanPath
    const res = await app.inject({ method: 'GET', url: '/graph/file-sessions/file:app:absent.ts' })
    expect(res.statusCode).toBe(404)
  })

  it('GET /graph/session-files returns the files a session touched', async () => {
    process.env.NEAT_RECORD_SESSIONS = '1'
    const built = await appWithSession()
    app = built.app
    scanPath = built.scanPath
    const res = await app.inject({
      method: 'GET',
      url: `/graph/session-files/${encodeURIComponent(agentSessionId('mcp', 's1'))}`,
    })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.files).toHaveLength(1)
    expect(body.files[0].fileNodeId).toBe(built.fid)
  })

  it('POST /graph/sessions is refused with 403 when recording is off', async () => {
    const built = await appWithSession()
    app = built.app
    scanPath = built.scanPath
    delete process.env.NEAT_RECORD_SESSIONS
    const res = await app.inject({ method: 'POST', url: '/graph/sessions', payload: { sessionId: 's2', touches: [] } })
    expect(res.statusCode).toBe(403)
  })

  it('POST /graph/sessions records a session when recording is on', async () => {
    const built = await appWithSession()
    app = built.app
    scanPath = built.scanPath
    process.env.NEAT_RECORD_SESSIONS = '1'
    const res = await app.inject({
      method: 'POST',
      url: '/graph/sessions',
      payload: { sessionId: 's3', title: 'a run', touches: [{ absPath: '/repo/app/src/order.ts', counts: { read: 1 } }] },
    })
    expect(res.statusCode).toBe(201)
    const body = res.json()
    expect(body.sessionNodeId).toBe(agentSessionId('mcp', 's3'))
    expect(body.agent).toBe('mcp')
  })

  it('POST /graph/sessions rejects an invalid body with 400', async () => {
    const built = await appWithSession()
    app = built.app
    scanPath = built.scanPath
    process.env.NEAT_RECORD_SESSIONS = '1'
    const res = await app.inject({ method: 'POST', url: '/graph/sessions', payload: { touches: [] } })
    expect(res.statusCode).toBe(400)
  })

  it('every session read answers empty when recording is off', async () => {
    const built = await appWithSession()
    app = built.app
    scanPath = built.scanPath
    delete process.env.NEAT_RECORD_SESSIONS
    const fileRes = await app.inject({ method: 'GET', url: `/graph/file-sessions/${encodeURIComponent(built.fid)}` })
    expect(fileRes.statusCode).toBe(200)
    expect(fileRes.json()).toMatchObject({ count: 0, sessions: [] })
    const sessRes = await app.inject({
      method: 'GET',
      url: `/graph/session-files/${encodeURIComponent(agentSessionId('mcp', 's1'))}`,
    })
    expect(sessRes.statusCode).toBe(200)
    expect(sessRes.json()).toMatchObject({ count: 0, files: [] })
    // The graph-wide reads leave the layer out too.
    const graphRes = await app.inject({ method: 'GET', url: '/graph' })
    const ids = (graphRes.json().nodes as Array<{ id: string }>).map((n) => n.id)
    expect(ids).not.toContain(agentSessionId('mcp', 's1'))
    expect((graphRes.json().edges as Array<{ type: string }>).some((e) => e.type === 'TOUCHED')).toBe(false)
    const nodeRes = await app.inject({ method: 'GET', url: `/graph/node/${encodeURIComponent(agentSessionId('mcp', 's1'))}` })
    expect(nodeRes.statusCode).toBe(404)
  })

  it('a public-read daemon never serves the session layer, even with recording on', async () => {
    process.env.NEAT_RECORD_SESSIONS = '1'
    const built = await appWithSession({ publicRead: true })
    app = built.app
    scanPath = built.scanPath
    // Anonymous GETs pass on public read; none of them carries a session.
    const fileRes = await app.inject({ method: 'GET', url: `/graph/file-sessions/${encodeURIComponent(built.fid)}` })
    expect(fileRes.statusCode).toBe(200)
    expect(fileRes.json()).toMatchObject({ count: 0, sessions: [] })
    const graphRes = await app.inject({ method: 'GET', url: '/graph' })
    expect(graphRes.statusCode).toBe(200)
    const ids = (graphRes.json().nodes as Array<{ id: string }>).map((n) => n.id)
    expect(ids).not.toContain(agentSessionId('mcp', 's1'))
    expect(ids).toContain(built.fid)
    const edgesRes = await app.inject({ method: 'GET', url: `/graph/edges/${encodeURIComponent(built.fid)}` })
    expect(edgesRes.json().inbound).toEqual([])
    const nodeRes = await app.inject({ method: 'GET', url: `/graph/node/${encodeURIComponent(agentSessionId('mcp', 's1'))}` })
    expect(nodeRes.statusCode).toBe(404)
    // A submit with the bearer is still refused on a public-read daemon.
    const post = await app.inject({
      method: 'POST',
      url: '/graph/sessions',
      headers: { authorization: 'Bearer test-token-test-token-test-token-0' },
      payload: { sessionId: 's9', touches: [] },
    })
    expect(post.statusCode).toBe(403)
  })

  it('NEAT_PUBLIC_READ turns recording off whatever NEAT_RECORD_SESSIONS says', async () => {
    const { sessionRecordingEnabled } = await import('../src/sessions/config.js')
    expect(sessionRecordingEnabled({ NEAT_RECORD_SESSIONS: '1' })).toBe(true)
    expect(sessionRecordingEnabled({ NEAT_RECORD_SESSIONS: '1', NEAT_PUBLIC_READ: 'true' })).toBe(false)
  })

  it('POST /graph/sessions rejects a timestamp that is not ISO 8601 with 400', async () => {
    const built = await appWithSession()
    app = built.app
    scanPath = built.scanPath
    process.env.NEAT_RECORD_SESSIONS = '1'
    const res = await app.inject({
      method: 'POST',
      url: '/graph/sessions',
      payload: { sessionId: 's4', endedAt: 'last tuesday', touches: [] },
    })
    expect(res.statusCode).toBe(400)
    // Seconds may be left out, a zone may not.
    const post = (endedAt: string) => app!.inject({ method: 'POST', url: '/graph/sessions', payload: { sessionId: 's5', endedAt, touches: [] } })
    expect((await post('2026-12-20T10:00')).statusCode).toBe(400)
    expect((await post('2026-12-20T10:00Z')).statusCode).toBeLessThan(300)
  })
})
