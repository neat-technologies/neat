import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import Fastify, { type FastifyInstance } from 'fastify'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { buildApi, SNAPSHOT_BODY_LIMIT, SNAPSHOT_WIRE_LIMIT } from '../src/api.js'
import { Projects, pathsForProject } from '../src/projects.js'
import { SCHEMA_VERSION } from '../src/persist.js'
import { pushSnapshotToRemote, SnapshotTooLargeError } from '../src/cli-client.js'
import { runSync } from '../src/cli-verbs.js'
import { addProject } from '../src/registry.js'

// #1963: a real repo's snapshot push answered 413 because `/snapshot` sat on
// Fastify's 1 MiB default, and the CLI then printed `pushed:` anyway. The route
// now takes a gzipped body under two explicit caps, the CLI gzips its push and
// falls back to plain JSON for an older daemon, and a refused push never prints
// `pushed`.

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

// Service nodes with long names: enough of them to put the JSON well past 1 MiB.
const pad = 'x'.repeat(200)
const svc = (i: number) => {
  const name = `svc-${i}-${pad}`
  return { key: `service:${name}`, attributes: { id: `service:${name}`, type: 'ServiceNode', name, language: 'javascript', discoveredVia: 'static' } }
}
const bigSnapshot = (count: number) => ({
  schemaVersion: SCHEMA_VERSION,
  exportedAt: new Date().toISOString(),
  graph: { options: {}, attributes: {}, nodes: Array.from({ length: count }, (_, i) => svc(i)), edges: [] },
})

async function daemon(): Promise<{ app: FastifyInstance; graph: NeatGraph }> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-1963-'))
  dirs.push(base)
  const graph = makeGraph()
  const registry = new Projects()
  registry.set('shop', { graph, paths: pathsForProject('shop', base) })
  const app = await buildApi({ projects: registry })
  return { app, graph }
}

describe('POST /snapshot body limits and gzip (#1963)', () => {
  const snap = bigSnapshot(6000)
  const json = Buffer.from(JSON.stringify({ snapshot: snap }))

  it('the fixture is past the old 1 MiB default', () => {
    expect(json.length).toBeGreaterThan(1024 * 1024)
    expect(SNAPSHOT_WIRE_LIMIT).toBeLessThan(32 * 1024 * 1024)
    expect(SNAPSHOT_BODY_LIMIT).toBeGreaterThanOrEqual(SNAPSHOT_WIRE_LIMIT)
  })

  it('accepts a plain push past 1 MiB, as an older CLI sends it', async () => {
    const { app, graph } = await daemon()
    const res = await app.inject({
      method: 'POST',
      url: '/projects/shop/snapshot',
      headers: { 'content-type': 'application/json' },
      payload: json,
    })
    expect(res.statusCode).toBe(200)
    expect(graph.order).toBe(6000)
    await app.close()
  })

  it('accepts a gzipped push and merges every node', async () => {
    const { app, graph } = await daemon()
    const res = await app.inject({
      method: 'POST',
      url: '/projects/shop/snapshot',
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
      payload: gzipSync(json),
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().nodeCount).toBe(6000)
    expect(graph.order).toBe(6000)
    await app.close()
  })

  it('stops a zip bomb at the inflated cap with a 413', async () => {
    const { app, graph } = await daemon()
    const bomb = gzipSync(Buffer.alloc(SNAPSHOT_BODY_LIMIT + 1024 * 1024, 0x20))
    expect(bomb.length).toBeLessThan(SNAPSHOT_WIRE_LIMIT)
    const res = await app.inject({
      method: 'POST',
      url: '/projects/shop/snapshot',
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
      payload: bomb,
    })
    expect(res.statusCode).toBe(413)
    expect(graph.order).toBe(0)
    await app.close()
  })

  it('refuses a body past the wire cap with its own 413', async () => {
    const { app } = await daemon()
    const res = await app.inject({
      method: 'POST',
      url: '/projects/shop/snapshot',
      headers: { 'content-type': 'application/json' },
      payload: Buffer.alloc(SNAPSHOT_WIRE_LIMIT + 1, 0x20),
    })
    expect(res.statusCode).toBe(413)
    expect(res.json().code).toBe('NEAT_SNAPSHOT_TOO_LARGE')
    await app.close()
  })

  it('answers 415 for an encoding it does not decode, and 400 for a broken gzip body', async () => {
    const { app } = await daemon()
    const br = await app.inject({
      method: 'POST',
      url: '/projects/shop/snapshot',
      headers: { 'content-type': 'application/json', 'content-encoding': 'br' },
      payload: json,
    })
    expect(br.statusCode).toBe(415)
    const broken = await app.inject({
      method: 'POST',
      url: '/projects/shop/snapshot',
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
      payload: Buffer.from('not gzip at all'),
    })
    expect(broken.statusCode).toBe(400)
    await app.close()
  })
})

describe('pushSnapshotToRemote compresses and falls back (#1963)', () => {
  const input = { baseUrl: 'http://tenant.example', token: undefined, project: 'shop', snapshot: bigSnapshot(3) }
  const ok = { project: 'shop', nodesAdded: 3, edgesAdded: 0, nodeCount: 3, edgeCount: 0 }

  it('sends the snapshot gzipped', async () => {
    const seen: Array<{ encoding?: string; body: Buffer }> = []
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>
      seen.push({ encoding: headers['content-encoding'], body: init.body as Buffer })
      return new Response(JSON.stringify(ok), { status: 200 })
    }) as unknown as typeof fetch
    await pushSnapshotToRemote(input, { fetchImpl })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.encoding).toBe('gzip')
    expect(JSON.parse(gunzipSync(seen[0]!.body).toString('utf8'))).toEqual({ snapshot: input.snapshot })
  })

  it('pushes plain JSON to a daemon that predates gzip', async () => {
    // A daemon as it was before #1963: no preParsing, Fastify's default limit.
    const old = Fastify({ logger: false })
    const encodings: Array<string | undefined> = []
    old.post<{ Body: { snapshot?: unknown } }>('/projects/:project/snapshot', async (req) => {
      encodings.push(req.headers['content-encoding'])
      if (!req.body?.snapshot) throw new Error('no snapshot')
      return ok
    })
    await old.listen({ host: '127.0.0.1', port: 0 })
    const addr = old.server.address()
    if (!addr || typeof addr === 'string') throw new Error('no address')
    try {
      const result = await pushSnapshotToRemote({ ...input, baseUrl: `http://127.0.0.1:${addr.port}` })
      expect(result.nodesAdded).toBe(3)
      // The gzipped attempt never reached the handler (the old JSON parser
      // refused it with a 400); the plain one did.
      expect(encodings).toEqual([undefined])
    } finally {
      await old.close()
    }
  })

  it('turns a 413 into SnapshotTooLargeError with the sizes sent', async () => {
    const fetchImpl = (async () =>
      new Response('{"code":"FST_ERR_CTP_BODY_TOO_LARGE"}', { status: 413 })) as unknown as typeof fetch
    const err = await pushSnapshotToRemote(input, { fetchImpl }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(SnapshotTooLargeError)
    const e = err as SnapshotTooLargeError
    expect(e.status).toBe(413)
    expect(e.gzipped).toBe(true)
    expect(e.jsonBytes).toBeGreaterThan(e.sentBytes)
  })
})

describe('neat sync --to never prints pushed on a refused upload (#1963)', () => {
  const prevLog = console.log
  const prevErr = console.error
  let prevHome: string | undefined
  let out: string[]
  let err: string[]
  let fake: FastifyInstance | undefined

  beforeEach(() => {
    prevHome = process.env.NEAT_HOME
    out = []
    err = []
    console.log = (...a: unknown[]) => void out.push(a.join(' '))
    console.error = (...a: unknown[]) => void err.push(a.join(' '))
  })

  afterEach(async () => {
    console.log = prevLog
    console.error = prevErr
    if (prevHome === undefined) delete process.env.NEAT_HOME
    else process.env.NEAT_HOME = prevHome
    await fake?.close()
    fake = undefined
  })

  it('a daemon answering 413 leaves no pushed line and a non-zero exit', async () => {
    // The fake daemon refuses every snapshot the way the hosted tenant did.
    // It answers before reading the body, as Fastify does when Content-Length is
    // over its limit.
    fake = Fastify({ logger: false })
    fake.get('/projects', async () => [])
    fake.post(
      '/projects/:project/snapshot',
      {
        onRequest: (_req, reply, done) => {
          void reply.code(413).send({ statusCode: 413, code: 'FST_ERR_CTP_BODY_TOO_LARGE', error: 'Payload Too Large', message: 'Request body is too large' })
          done()
        },
      },
      async () => ({}),
    )
    await fake.listen({ host: '127.0.0.1', port: 0 })
    const addr = fake.server.address()
    if (!addr || typeof addr === 'string') throw new Error('no address')

    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-1963-home-'))
    const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-1963-proj-'))
    dirs.push(home, proj)
    await fs.writeFile(path.join(proj, 'package.json'), JSON.stringify({ name: 'refused', version: '1.0.0', main: 'index.ts' }))
    await fs.writeFile(path.join(proj, 'index.ts'), 'export const x = 1\n')
    process.env.NEAT_HOME = home
    await addProject({ name: 'refused', path: proj, languages: ['typescript'] })

    const result = await runSync({
      project: 'refused',
      to: `http://127.0.0.1:${addr.port}`,
      dryRun: false,
      noInstrument: true,
      json: false,
    })

    expect(result.exitCode).not.toBe(0)
    expect(result.daemon).not.toBe('remote-ok')
    expect(out.some((l) => l.startsWith('pushed'))).toBe(false)
    expect(out.some((l) => l.startsWith('not pushed: refused'))).toBe(true)
    expect(err.join('\n')).toMatch(/refused the snapshot as too large \(.* MiB of JSON, sent gzipped as .* MiB\)/)
  })
})
