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

async function appWithSession() {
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
  const app = await buildApi({ graph, scanPath })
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
    const built = await appWithSession()
    app = built.app
    scanPath = built.scanPath
    const res = await app.inject({ method: 'GET', url: `/graph/file-sessions/${encodeURIComponent(built.fid)}` })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.sessions).toHaveLength(1)
    expect(body.sessions[0].agent).toBe('mcp')
    expect(body.sessions[0].actions).toEqual([
      { action: 'read', count: 2 },
      { action: 'edited', count: 1 },
    ])
  })

  it('GET /graph/file-sessions 404s a node not in the graph', async () => {
    const built = await appWithSession()
    app = built.app
    scanPath = built.scanPath
    const res = await app.inject({ method: 'GET', url: '/graph/file-sessions/file:app:absent.ts' })
    expect(res.statusCode).toBe(404)
  })

  it('GET /graph/session-files returns the files a session touched', async () => {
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
})
