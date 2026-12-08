import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { buildApi } from '../src/api.js'
import { Projects, pathsForProject } from '../src/projects.js'
import { SCHEMA_VERSION, saveGraphToDisk } from '../src/persist.js'
import { graphCommitterFromEnv, sidecarGraphCommitter } from '../src/durable-graph.js'
import { HttpError, PUSH_ATTEMPTS, pushSnapshotToRemote } from '../src/cli-client.js'

// ADR-302 (Deniz, option A of neat-infra #401): on a durable hosted tenant a graph
// write is acknowledged only after graph.json is saved and the snapshot sidecar has
// committed it; a refused commit is a 503 with Retry-After.

const TOKEN = 'x'.repeat(40)
const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

const svc = (name: string) => ({ key: `service:${name}`, attributes: { id: `service:${name}`, type: 'ServiceNode', name, language: 'javascript', discoveredVia: 'static' } })
const snapshot = (names: string[]) => ({ schemaVersion: SCHEMA_VERSION, exportedAt: new Date().toISOString(), graph: { options: {}, attributes: {}, nodes: names.map(svc), edges: [] } })

async function tenant(sidecar: (snapshotPath: string) => Response | Promise<Response>, flag = true) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-durable-'))
  dirs.push(base)
  const graph: NeatGraph = makeGraph()
  const paths = pathsForProject('shop', base)
  const registry = new Projects()
  registry.set('shop', { graph, paths })
  const calls: Array<{ url: string; body: string; auth: string; onDisk: string | null }> = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const onDisk = await fs.readFile(paths.snapshotPath, 'utf8').catch(() => null)
    calls.push({ url, body: String(init.body), auth: String((init.headers as Record<string, string>).authorization), onDisk })
    return sidecar(paths.snapshotPath)
  }) as unknown as typeof fetch
  const env = flag ? { NEAT_GRAPH_DURABLE: '1', NEAT_INCIDENT_DURABLE_TOKEN: TOKEN } : { NEAT_INCIDENT_DURABLE_TOKEN: TOKEN }
  const app = await buildApi({ projects: registry, graphCommit: graphCommitterFromEnv(env, fetchImpl) ?? null })
  return { app, graph, paths, calls }
}

describe('a graph write on a durable tenant is committed before it is acknowledged', () => {
  it('saves graph.json, has the sidecar commit it, and answers only after the 204', async () => {
    const t = await tenant(() => new Response(null, { status: 204 }))
    try {
      const res = await t.app.inject({ method: 'POST', url: '/projects/shop/snapshot', payload: { snapshot: snapshot(['a', 'b']) } })
      expect(res.statusCode).toBe(200)
      expect(res.json().nodesAdded).toBe(2)
      expect(t.calls).toHaveLength(1)
      expect(t.calls[0]!.url).toBe('http://127.0.0.1:8081/graph-commit')
      expect(JSON.parse(t.calls[0]!.body)).toEqual({ project: 'shop' })
      expect(t.calls[0]!.auth).toBe(`Bearer ${TOKEN}`)
      // The commit was asked for with the write already on disk.
      expect(JSON.parse(t.calls[0]!.onDisk!).graph.nodes.map((n: { key: string }) => n.key).sort()).toEqual(['service:a', 'service:b'])
    } finally {
      await t.app.close()
    }
  })

  it('answers a commit the fence refuses with 503 and Retry-After, never the acknowledgement', async () => {
    const t = await tenant(() => new Response(null, { status: 503 }))
    try {
      const res = await t.app.inject({ method: 'POST', url: '/projects/shop/snapshot', payload: { snapshot: snapshot(['a']) } })
      expect(res.statusCode).toBe(503)
      expect(res.headers['retry-after']).toBe('5')
      expect(res.json()).not.toHaveProperty('nodesAdded')
      expect(res.json().reason).toMatch(/refused \(sidecar 503\)/)
    } finally {
      await t.app.close()
    }
  })

  it('treats POST /graph/scan the same way', async () => {
    const t = await tenant(() => new Response(null, { status: 503 }))
    const scan = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-durable-scan-'))
    dirs.push(scan)
    await fs.writeFile(path.join(scan, 'package.json'), JSON.stringify({ name: 'svc' }))
    const registry = new Projects()
    registry.set('shop', { graph: t.graph, paths: t.paths, scanPath: scan })
    await t.app.close()
    const app = await buildApi({ projects: registry, graphCommit: sidecarGraphCommitter({ token: TOKEN, fetchImpl: (async () => new Response(null, { status: 409 })) as unknown as typeof fetch }) })
    try {
      const res = await app.inject({ method: 'POST', url: '/projects/shop/graph/scan' })
      expect(res.statusCode).toBe(503)
      expect(res.headers['retry-after']).toBe('5')
      expect(res.json()).not.toHaveProperty('nodesAdded')
    } finally {
      await app.close()
    }
  })

  it('refuses when the sidecar is unreachable or there is no strong token', async () => {
    const down = sidecarGraphCommitter({ token: TOKEN, fetchImpl: (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch, save: async () => undefined })
    expect(await down({ project: 'shop', graph: makeGraph(), snapshotPath: '/nowhere' })).toMatchObject({ ok: false })
    const weak = sidecarGraphCommitter({ token: 'short', save: async () => { throw new Error('must not save') } })
    expect(await weak({ project: 'shop', graph: makeGraph(), snapshotPath: '/nowhere' })).toEqual({ ok: false, reason: 'graph commit unavailable: no sidecar token' })
  })

  it('changes nothing without the flag: no save, no sidecar call', async () => {
    expect(graphCommitterFromEnv({ NEAT_INCIDENT_DURABLE_TOKEN: TOKEN })).toBeUndefined()
    const t = await tenant(() => new Response(null, { status: 503 }), false)
    try {
      const res = await t.app.inject({ method: 'POST', url: '/projects/shop/snapshot', payload: { snapshot: snapshot(['a']) } })
      expect(res.statusCode).toBe(200)
      expect(t.calls).toHaveLength(0)
      await expect(fs.access(t.paths.snapshotPath)).rejects.toThrow()
    } finally {
      await t.app.close()
    }
  })
})

describe('saves to one path run one at a time', () => {
  it('two concurrent saves leave a whole graph.json of the later state', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-durable-save-'))
    dirs.push(base)
    const out = path.join(base, 'graph.json')
    const big = makeGraph()
    for (let i = 0; i < 3000; i++) big.addNode(`service:s${i}`, svc(`s${i}`).attributes as never)
    const small = makeGraph()
    small.addNode('service:only', svc('only').attributes as never)
    await Promise.all([saveGraphToDisk(big, out), saveGraphToDisk(small, out)])
    const saved = JSON.parse(await fs.readFile(out, 'utf8'))
    expect(saved.graph.nodes.map((n: { key: string }) => n.key)).toEqual(['service:only'])
  })
})

describe('neat sync --to retries a 503', () => {
  const input = { baseUrl: 'http://tenant.example', token: 't', project: 'shop', snapshot: snapshot(['a']) }

  it('retries after the Retry-After it is given, then takes the acknowledgement', async () => {
    const answers = [503, 503, 200]
    const waits: number[] = []
    const fetchImpl = (async () => {
      const status = answers.shift()!
      return status === 200
        ? new Response(JSON.stringify({ project: 'shop', nodesAdded: 1, edgesAdded: 0, nodeCount: 1, edgeCount: 0 }), { status })
        : new Response('{"error":"graph write not committed; retry"}', { status, headers: { 'retry-after': '5' } })
    }) as unknown as typeof fetch
    const result = await pushSnapshotToRemote(input, { fetchImpl, sleep: async (ms) => { waits.push(ms) } })
    expect(result.nodesAdded).toBe(1)
    expect(waits).toEqual([5000, 5000])
  })

  it('backs off without a Retry-After and gives up after the bounded attempts', async () => {
    let tries = 0
    const waits: number[] = []
    const fetchImpl = (async () => {
      tries++
      return new Response('', { status: 503 })
    }) as unknown as typeof fetch
    await expect(pushSnapshotToRemote(input, { fetchImpl, sleep: async (ms) => { waits.push(ms) } })).rejects.toBeInstanceOf(HttpError)
    expect(tries).toBe(PUSH_ATTEMPTS)
    expect(waits).toEqual([1000, 2000, 4000, 8000])
  })

  it('does not retry another error', async () => {
    let tries = 0
    const fetchImpl = (async () => {
      tries++
      return new Response('', { status: 400 })
    }) as unknown as typeof fetch
    await expect(pushSnapshotToRemote(input, { fetchImpl, sleep: async () => undefined })).rejects.toMatchObject({ status: 400 })
    expect(tries).toBe(1)
  })
})
