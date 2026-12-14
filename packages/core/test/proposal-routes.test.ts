import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EdgeType, NodeType, Provenance, type GraphEdge, type GraphNode } from '@neat.is/types'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { buildApi } from '../src/api.js'
import { Projects, pathsForProject } from '../src/projects.js'

// The proposal routes (rest-api.md, ADR-310, neat#1988): the control plane stages, refuses and
// culls Sniper and Recon proposals. Idempotent, 401 / 403 / 400 / 503, and they touch only
// proposal-bearing FRONTIER edges.
const TOKEN = 't'.repeat(40)
const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

const svc = (name: string): GraphNode => ({ id: `service:${name}`, type: NodeType.ServiceNode, name, language: 'javascript' }) as GraphNode

async function daemon(opts: { publicRead?: boolean; commit?: 'ok' | 'refused'; project?: string } = {}) {
  const project = opts.project ?? 'shop'
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-proposals-'))
  dirs.push(base)
  const graph: NeatGraph = makeGraph()
  for (const n of ['web', 'api', 'db']) graph.addNode(`service:${n}`, svc(n))
  // A settled edge and a hang-sensor FRONTIER edge, which the routes must never touch.
  graph.addEdgeWithKey('CALLS:service:web->service:api', 'service:web', 'service:api', { id: 'CALLS:service:web->service:api', source: 'service:web', target: 'service:api', type: EdgeType.CALLS, provenance: Provenance.EXTRACTED } as GraphEdge)
  graph.addEdgeWithKey('CALLS:FRONTIER:service:api->service:web', 'service:api', 'service:web', { id: 'CALLS:FRONTIER:service:api->service:web', source: 'service:api', target: 'service:web', type: EdgeType.CALLS, provenance: Provenance.FRONTIER } as GraphEdge)
  const registry = new Projects()
  registry.set(project, { graph, paths: pathsForProject(project, base) })
  const commits: string[] = []
  const graphCommit = opts.commit
    ? async ({ project }: { project: string }) => {
        commits.push(project)
        return opts.commit === 'ok' ? { ok: true as const } : { ok: false as const, reason: 'refused (sidecar 503)' }
      }
    : null
  const app = await buildApi({ projects: registry, authToken: TOKEN, publicRead: opts.publicRead === true, graphCommit })
  const post = (url: string, payload: unknown, auth = true) =>
    app.inject({ method: 'POST', url: project === 'default' ? url : `/projects/${project}${url}`, payload: payload as object, headers: auth ? { authorization: `Bearer ${TOKEN}` } : {} })
  return { app, graph, post, commits }
}

const origin = { proposer: 'recon', runId: 'run-1', candidateId: 'cand-1', commit: 'abc123', pr: { repo: 'acme/shop', number: 7 } }
const edge = { source: 'service:api', target: 'service:db', type: EdgeType.CALLS }

describe('the proposal routes', () => {
  it('stages, and staging the same candidate again stages once with the same id', async () => {
    const d = await daemon()
    try {
      const first = await d.post('/graph/proposals', { ...origin, edges: [edge, { source: 'service:api', target: 'service:nowhere', type: EdgeType.CALLS }] })
      expect(first.statusCode).toBe(201)
      const body = first.json()
      expect(body.staged).toHaveLength(1)
      expect(body.notStaged).toEqual([{ source: 'service:api', target: 'service:nowhere', type: EdgeType.CALLS, reason: 'unknown-node' }])
      const id = body.staged[0]
      expect(d.graph.getEdgeAttributes(id)).toMatchObject({ provenance: Provenance.FRONTIER, proposal: { candidateId: 'cand-1', runId: 'run-1' } })
      const again = await d.post('/graph/proposals', { ...origin, edges: [edge] })
      expect(again.statusCode).toBe(201)
      expect(again.json().staged).toEqual([id])
      expect(d.graph.size).toBe(3)
      // The same edge twice in one body: one id, once.
      const twice = { source: 'service:web', target: 'service:db', type: EdgeType.CALLS }
      const dup = await d.post('/graph/proposals', { ...origin, candidateId: 'cand-dup', edges: [twice, twice] })
      expect(dup.json().staged).toHaveLength(1)
      expect(dup.json().notStaged).toEqual([])
    } finally {
      await d.app.close()
    }
  })

  it('refuses a candidate and culls a closed PR, each idempotent, never touching settled or hang-sensor edges', async () => {
    const d = await daemon()
    try {
      await d.post('/graph/proposals', { ...origin, edges: [edge] })
      expect((await d.post('/graph/proposals/refuse', { candidateId: 'cand-1' })).json()).toEqual({ dropped: 1 })
      expect((await d.post('/graph/proposals/refuse', { candidateId: 'cand-1' })).json()).toEqual({ dropped: 0 })
      await d.post('/graph/proposals', { ...origin, candidateId: 'cand-2', edges: [edge] })
      const cull = await d.post('/graph/proposals/cull', { pr: { repo: 'acme/shop', number: 7 } })
      expect(cull.statusCode).toBe(200)
      expect(cull.json()).toEqual({ dropped: 1 })
      expect((await d.post('/graph/proposals/cull', { pr: { repo: 'acme/shop', number: 7 } })).json()).toEqual({ dropped: 0 })
      expect(d.graph.hasEdge('CALLS:service:web->service:api')).toBe(true)
      expect(d.graph.hasEdge('CALLS:FRONTIER:service:api->service:web')).toBe(true)
    } finally {
      await d.app.close()
    }
  })

  it('answers 400 on a body the schema rejects, including more than 500 edges', async () => {
    const d = await daemon()
    try {
      const many = Array.from({ length: 501 }, () => edge)
      expect((await d.post('/graph/proposals', { ...origin, edges: many })).statusCode).toBe(400)
      expect((await d.post('/graph/proposals', { ...origin, edges: [] })).statusCode).toBe(400)
      expect((await d.post('/graph/proposals', { ...origin, proposer: 'someone', edges: [edge] })).statusCode).toBe(400)
      expect((await d.post('/graph/proposals', { ...origin, edges: [{ ...edge, body: 'source code' }] })).statusCode).toBe(400)
      expect((await d.post('/graph/proposals/refuse', {})).statusCode).toBe(400)
      expect((await d.post('/graph/proposals/cull', { pr: { repo: 'acme/shop' } })).statusCode).toBe(400)
      expect(d.graph.size).toBe(2)
    } finally {
      await d.app.close()
    }
  })

  it('answers 401 without the bearer and 403 on a public-read daemon', async () => {
    const d = await daemon()
    const pub = await daemon({ publicRead: true })
    try {
      expect((await d.post('/graph/proposals', { ...origin, edges: [edge] }, false)).statusCode).toBe(401)
      for (const [url, body] of [['/graph/proposals', { ...origin, edges: [edge] }], ['/graph/proposals/refuse', { candidateId: 'c' }], ['/graph/proposals/cull', { pr: { repo: 'a/b', number: 1 } }]] as const) {
        expect((await pub.post(url, body)).statusCode).toBe(403)
      }
      expect(pub.graph.size).toBe(2)
    } finally {
      await d.app.close()
      await pub.app.close()
    }
  })

  it('on a durable tenant answers only after the commit, and 503 with Retry-After when it is refused', async () => {
    const ok = await daemon({ commit: 'ok' })
    const refused = await daemon({ commit: 'refused' })
    try {
      expect((await ok.post('/graph/proposals', { ...origin, edges: [edge] })).statusCode).toBe(201)
      expect(ok.commits).toEqual(['shop'])
      const res = await refused.post('/graph/proposals', { ...origin, edges: [edge] })
      expect(res.statusCode).toBe(503)
      expect(res.headers['retry-after']).toBeDefined()
      // The retry the 503 asks for stages nothing twice.
      const retry = await refused.post('/graph/proposals', { ...origin, edges: [edge] })
      expect(retry.statusCode).toBe(503)
      expect(refused.graph.size).toBe(3)
    } finally {
      await ok.app.close()
      await refused.app.close()
    }
  })

  it('answers on the root mount as well, for the default project', async () => {
    const d = await daemon({ project: 'default' })
    try {
      expect((await d.post('/graph/proposals', { ...origin, edges: [edge] })).statusCode).toBe(201)
      const res = await d.post('/graph/proposals/refuse', { candidateId: 'cand-1' })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({ dropped: 1 })
    } finally {
      await d.app.close()
    }
  })
})
