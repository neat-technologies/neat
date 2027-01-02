import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import { authorityHost, plainHost } from '../src/identity/host.js'
import { parseConnectionString } from '../src/extract/databases/shared.js'
import { databaseTarget } from '../src/ingest/database.js'
import { datastoreTarget } from '../src/ingest/peer.js'
import { redisEndpointsFromFile } from '../src/extract/calls/redis.js'
import { scrubEdgeText } from '../src/credential-scrub.js'
import { maskCredentialUrls, redactText } from '../src/connectors/kubernetes/process-context.js'
import { migrateSnapshot, SCHEMA_VERSION, type PersistedGraph } from '../src/persist.js'
import { extractFromDirectory } from '../src/extract.js'
import { resetGraph, getGraph, type NeatGraph } from '../src/graph.js'
import { DB_PARSERS } from '../src/extract/databases/index.js'
import { upsertObservedEdge } from '../src/ingest/edges.js'
import { EdgeType, type GraphEdge } from '@neat.is/types'
import type { ParsedSpan } from '../src/otel.js'

// A password holding an unencoded `@` could leave part of itself in a database's
// host name (`postgres://user:p@ss@db.internal/app` read as host `ss@db.internal`),
// and from there in the DatabaseNode id. Every password below is made up.

describe('a connection string keeps no part of a password in its host', () => {
  const cases: Array<[string, string | null, string?]> = [
    ['postgres://user:s3cret@db.internal:5432/app', 'db.internal', 'app'],
    ['postgres://user:p@ss@db.internal/app', 'db.internal', 'app'],
    ['redis://:tok@en@cache:6379', 'cache'],
    ['postgres://user:pa/ss@db.internal/app', 'db.internal', 'app'],
    // A raw `/` and a raw `@` in the same password.
    ['postgres://user:p/a@ss@db.internal/app', 'db.internal', 'app'],
    ['postgres://user:pa:ss@db/app', 'db', 'app'],
    ['postgres://user:pa?ss@h/db', 'h', 'db'],
    ['postgres://user:pa#ss@h/db', 'h', 'db'],
    ['mongodb://u:p%40ss@h/app', 'h', 'app'],
    ['postgres://:onlypass@h/app', 'h', 'app'],
    ['postgres://u:a@x:1@h/db', 'h', 'db'],
    ['mongodb+srv://u:fakepw@cluster0.abc.mongodb.net/shop?retryWrites=true', 'cluster0.abc.mongodb.net', 'shop'],
    ['mongodb://u:fakepw@h1:27017,h2:27017/shop', 'h1'],
    ['postgres://h/db?password=fakepw', 'h', 'db'],
    ['postgres://[::1]:5432/app', '::1', 'app'],
    // Could name either host: keep none.
    ['postgres://user:p@evil/x@db.internal/app', null],
    ['postgres://user:p@1.2.3.4/x@db.internal/app', null],
    ['postgres://h/db?email=a@b.example', null],
    // The only reading leaves an `@` after the host: keep none.
    ['postgres://u:p@evil/x@%2Fvar%2Frun/db', null],
    ['postgres://user:fakepw@', null],
  ]
  for (const [url, host, db] of cases) {
    it(url, () => {
      const parsed = parseConnectionString(url)
      if (host === null) {
        expect(parsed).toBeNull()
        return
      }
      expect(parsed?.host).toBe(host)
      if (db !== undefined) expect(parsed?.database).toBe(db)
      expect(JSON.stringify(parsed)).not.toMatch(/fakepw|s3cret|onlypass|tok@|p@ss|pa\/ss|pa:ss|pa\?ss|pa#ss/)
    })
  }

  it('reads a host only when it is a plain name or address', () => {
    for (const ok of ['db', 'db.internal', 'db-1.example.com', '10.0.0.5', '::1', '[::1]', 'my_db', 'localhost.']) {
      expect(plainHost(ok)).toBeDefined()
    }
    for (const bad of ['ss@db.internal', 'u:p', 'a/b', 'a b', '%2Fsock', 'x=y', "a'b", '', '-db', 'db-', ':::x']) {
      expect(plainHost(bad)).toBeUndefined()
    }
  })

  it('gives one reading or none', () => {
    expect(authorityHost('user:p@ss@db.internal/app')?.host).toBe('db.internal')
    expect(authorityHost('user:p@evil/x@db.internal/app')).toBeNull()
  })
})

describe('no database node is named from a host holding a password', () => {
  const span = (attrs: Partial<ParsedSpan>): ParsedSpan =>
    ({ service: 'svc', traceId: 't', spanId: 's', name: 'q', attributes: {}, ...attrs }) as ParsedSpan
  const graph = (): NeatGraph => new MultiDirectedGraph() as unknown as NeatGraph

  it('an OBSERVED server.address that is not a plain host names no networked database', () => {
    const target = databaseTarget(graph(), span({ dbSystem: 'postgresql', attributes: { 'server.address': 'ss@db.internal' } }), 'service:svc')
    expect(target?.id ?? '').not.toContain('@')
    expect(target && 'host' in target).toBe(false)
  })

  it('a plain server.address still names its database', () => {
    const target = databaseTarget(graph(), span({ dbSystem: 'postgresql', attributes: { 'server.address': 'db.internal' } }), 'service:svc')
    expect(target?.id).toBe('database:postgresql:db.internal')
  })

  it('an opentracing peer.hostname that is not a plain host names no datastore', () => {
    expect(datastoreTarget(span({ peerService: 'redis', peerHostname: 'en@cache' }))).toBeUndefined()
  })

  it('a Redis URL literal in source names the host after the password', () => {
    const file = { path: '/repo/svc/index.js', content: "const r = createClient({ url: 'redis://:tok@en@cache:6379' })\n" }
    const found = redisEndpointsFromFile(file as never, '/repo/svc')
    expect(found.map((f) => f.name)).toEqual(['cache'])
    expect(found[0]!.infraId).toBe('infra:redis:cache')
  })
})

describe('an extracted .env with a raw @ in its password', () => {
  let dir: string
  beforeEach(async () => {
    resetGraph()
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-credential-host-'))
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'api', version: '1.0.0', dependencies: { pg: '^8.11.0' } }))
    await fs.writeFile(path.join(dir, '.env'), 'DATABASE_URL=postgres://app:p@ss@db.internal:5432/app\n')
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('names the database by its real host and keeps no fragment anywhere in the graph', async () => {
    await extractFromDirectory(getGraph(), dir)
    const g = getGraph()
    expect(g.hasNode('database:postgresql:db.internal')).toBe(true)
    const all = JSON.stringify(g.export())
    expect(all).not.toContain('ss@db.internal')
    expect(all).not.toContain('p@ss')
  })
})

describe('a snapshot that already holds such a host', () => {
  const bad = 'database:postgresql:ss@db.internal'
  const clean = 'database:postgresql:db.internal'
  const snapshot = (nodes: unknown[], edges: unknown[]): PersistedGraph =>
    ({ schemaVersion: SCHEMA_VERSION, exportedAt: '2027-01-01T00:00:00.000Z', graph: { options: { type: 'directed', multi: true, allowSelfLoops: false }, attributes: {}, nodes, edges } }) as unknown as PersistedGraph
  const api = { key: 'service:api', attributes: { id: 'service:api', type: 'ServiceNode', name: 'api' } }
  const db = (id: string, host: string) => ({ key: id, attributes: { id, type: 'DatabaseNode', name: host, host, engine: 'postgresql' } })
  const observed = (target: string, callCount: number, lastObserved: string) => ({
    key: `CONNECTS_TO:OBSERVED:service:api->${target}`, source: 'service:api', target,
    attributes: { id: `CONNECTS_TO:OBSERVED:service:api->${target}`, source: 'service:api', target, type: 'CONNECTS_TO', provenance: 'OBSERVED', callCount, lastObserved, signal: { spanCount: callCount, errorCount: 1 } },
  })
  const nodesOf = (p: PersistedGraph) => (p.graph as { nodes: Array<{ key: string; attributes: Record<string, unknown> }> }).nodes
  const edgesOf = (p: PersistedGraph) => (p.graph as { edges: Array<{ key: string; source: string; target: string; attributes: Record<string, unknown> }> }).edges

  it('moves the database, and its runtime history, to the clean host', () => {
    const out = migrateSnapshot(snapshot(
      [api, db(bad, 'ss@db.internal'), { key: 'infra:redis:en@cache', attributes: { id: 'infra:redis:en@cache', type: 'InfraNode', name: 'en@cache', kind: 'redis' } }],
      [observed(bad, 7, '2026-12-31T10:00:00.000Z'), { key: 'CALLS:service:api->infra:redis:en@cache', source: 'service:api', target: 'infra:redis:en@cache', attributes: { type: 'CALLS', provenance: 'EXTRACTED' } }],
    ))
    expect(JSON.stringify(out)).not.toMatch(/ss@|en@/)
    const node = nodesOf(out).find((n) => n.key === clean)!
    expect(node.attributes).toMatchObject({ id: clean, host: 'db.internal', name: 'db.internal' })
    const edge = edgesOf(out).find((e) => e.target === clean)!
    expect(edge.key).toBe(`CONNECTS_TO:OBSERVED:service:api->${clean}`)
    expect(edge.attributes).toMatchObject({ id: edge.key, target: clean, callCount: 7, lastObserved: '2026-12-31T10:00:00.000Z' })
    expect(nodesOf(out).map((n) => n.key)).toContain('infra:redis:cache')
    expect(edgesOf(out).map((e) => e.target)).toContain('infra:redis:cache')
  })

  it('merges into a clean node that is already there, adding the counts', () => {
    const out = migrateSnapshot(snapshot(
      [api, db(clean, 'db.internal'), db(bad, 'ss@db.internal')],
      [observed(clean, 3, '2026-12-30T10:00:00.000Z'), observed(bad, 7, '2026-12-31T10:00:00.000Z')],
    ))
    expect(JSON.stringify(out)).not.toContain('ss@')
    expect(nodesOf(out).filter((n) => n.key === clean)).toHaveLength(1)
    const edges = edgesOf(out).filter((e) => e.target === clean)
    expect(edges).toHaveLength(1)
    expect(edges[0]!.attributes).toMatchObject({ callCount: 10, lastObserved: '2026-12-31T10:00:00.000Z', signal: { spanCount: 10, errorCount: 2 } })
  })

  it('drops a database whose clean host cannot be worked out', () => {
    const out = migrateSnapshot(snapshot([api, db('database:postgresql:x@%2Fsock', 'x@%2Fsock')], [observed('database:postgresql:x@%2Fsock', 2, '2026-12-31T10:00:00.000Z')]))
    expect(JSON.stringify(out)).not.toContain('x@')
    expect(edgesOf(out)).toHaveLength(0)
  })
})

describe('a database named after a piece of a password with no @ left in it', () => {
  let dir: string
  beforeEach(async () => {
    resetGraph()
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-credential-fragment-'))
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'api', version: '1.0.0', dependencies: { pg: '^8.11.0' } }))
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  // What the parser before identity/host.ts made of these strings: the host `ss`, with no `@` left in it.
  async function olderExtraction(hosts: Record<string, string[]> = { '.env': ['ss'] }): Promise<void> {
    const at = DB_PARSERS.findIndex((p) => p.name === '.env')
    const current = DB_PARSERS[at]!
    DB_PARSERS[at] = {
      name: '.env',
      async parse(serviceDir: string) {
        return Object.entries(hosts).flatMap(([file, list]) =>
          list.map((host) => ({ host, port: 5432, database: 'app', engine: 'postgresql', engineVersion: 'unknown', sourceFile: path.join(serviceDir, file) })))
      },
    }
    try {
      await extractFromDirectory(getGraph(), dir)
    } finally {
      DB_PARSERS[at] = current
    }
  }

  it('moves its runtime history to the real database, and drops it', async () => {
    await fs.writeFile(path.join(dir, '.env'), 'DATABASE_URL=postgres://app:p@ss:w0rd@db.internal:5432/app\n')
    await olderExtraction()
    const g = getGraph()
    expect(g.hasNode('database:postgresql:ss')).toBe(true)
    // A host-less Prisma-style span fused onto the declared database (ADR-141).
    upsertObservedEdge(g, EdgeType.CONNECTS_TO, 'service:api', 'database:postgresql:ss', '2027-01-01T00:00:00.000Z')
    upsertObservedEdge(g, EdgeType.CONNECTS_TO, 'service:api', 'database:postgresql:ss', '2027-01-01T00:00:01.000Z')
    await extractFromDirectory(g, dir)
    expect(g.hasNode('database:postgresql:ss')).toBe(false)
    expect(JSON.stringify(g.export())).not.toContain('postgresql:ss')
    const onClean = g.edges('service:api', 'database:postgresql:db.internal').map((e) => g.getEdgeAttributes(e) as GraphEdge & { callCount?: number })
    expect(onClean.some((e) => e.provenance === 'OBSERVED')).toBe(true)
  })

  it('drops it when the string can be read two ways and names no real database', async () => {
    await fs.writeFile(path.join(dir, '.env'), 'DATABASE_URL=postgres://app:p@ss/x@db.internal/app\n')
    await olderExtraction()
    upsertObservedEdge(getGraph(), EdgeType.CONNECTS_TO, 'service:api', 'database:postgresql:ss', '2027-01-01T00:00:00.000Z')
    await extractFromDirectory(getGraph(), dir)
    expect(getGraph().hasNode('database:postgresql:ss')).toBe(false)
    expect(JSON.stringify(getGraph().export())).not.toContain('postgresql:ss')
  })

  it('keeps a real database that is no longer declared, beside a password that merely contains its name', async () => {
    await fs.writeFile(path.join(dir, '.env'), 'DATABASE_URL=postgres://app:mydbpass@other.internal/x\n')
    await olderExtraction({ '.env': ['db'] })
    upsertObservedEdge(getGraph(), EdgeType.CONNECTS_TO, 'service:api', 'database:postgresql:db', '2027-01-01T00:00:00.000Z')
    await extractFromDirectory(getGraph(), dir)
    expect(getGraph().hasNode('database:postgresql:db')).toBe(true)
    expect(getGraph().edges('service:api', 'database:postgresql:db').length).toBeGreaterThan(0)
  })

  for (const [where, files] of [
    ['in the same file', { '.env': 'DATABASE_URL=postgres://app:p@ss/x@primary.internal/app\nPOSTGRES_URL=postgres://app:pw@analytics.internal/app\n' }],
    ['in another file', { '.env': 'DATABASE_URL=postgres://app:p@ss/x@primary.internal/app\n', '.env.local': 'POSTGRES_URL=postgres://app:pw@analytics.internal/app\n' }],
  ] as Array<[string, Record<string, string>]>) {
    it(`never moves a fragment's history onto another database of the same engine ${where}`, async () => {
      for (const [f, body] of Object.entries(files)) await fs.writeFile(path.join(dir, f), body)
      const analyticsFile = Object.keys(files).find((f) => files[f]!.includes('analytics'))!
      const older = analyticsFile === '.env' ? { '.env': ['ss', 'analytics.internal'] } : { '.env': ['ss'], '.env.local': ['analytics.internal'] }
      await olderExtraction(older)
      const g = getGraph()
      upsertObservedEdge(g, EdgeType.CONNECTS_TO, 'service:api', 'database:postgresql:ss', '2027-01-01T00:00:00.000Z')
      upsertObservedEdge(g, EdgeType.CONNECTS_TO, 'service:api', 'database:postgresql:ss', '2027-01-01T00:00:01.000Z')
      upsertObservedEdge(g, EdgeType.CONNECTS_TO, 'service:api', 'database:postgresql:analytics.internal', '2027-01-01T00:00:02.000Z')
      const analytics = () => g.edges('service:api', 'database:postgresql:analytics.internal').map((e) => JSON.stringify(g.getEdgeAttributes(e))).sort()
      const before = analytics()
      await extractFromDirectory(g, dir)
      expect(g.hasNode('database:postgresql:ss')).toBe(false)
      expect(JSON.stringify(g.export())).not.toContain('postgresql:ss')
      expect(analytics()).toEqual(before)
    })
  }

  it("moves a fragment's history only to the database its own string names now", async () => {
    await fs.writeFile(path.join(dir, '.env'), 'DATABASE_URL=postgres://app:p@ss:w0rd@primary.internal/app\nPOSTGRES_URL=postgres://app:pw@analytics.internal/app\n')
    await olderExtraction({ '.env': ['ss', 'analytics.internal'] })
    const g = getGraph()
    upsertObservedEdge(g, EdgeType.CONNECTS_TO, 'service:api', 'database:postgresql:ss', '2027-01-01T00:00:00.000Z')
    const analyticsBefore = g.edges('service:api', 'database:postgresql:analytics.internal').length
    await extractFromDirectory(g, dir)
    expect(g.hasNode('database:postgresql:ss')).toBe(false)
    const onPrimary = g.edges('service:api', 'database:postgresql:primary.internal').map((e) => (g.getEdgeAttributes(e) as GraphEdge).provenance)
    expect(onPrimary).toContain('OBSERVED')
    expect(g.edges('service:api', 'database:postgresql:analytics.internal').length).toBe(analyticsBefore)
  })

  it('keeps a real host that also appears as the user name', async () => {
    await fs.writeFile(path.join(dir, '.env'), 'DATABASE_URL=postgres://db:secretpw@db:5432/app\n')
    await extractFromDirectory(getGraph(), dir)
    await extractFromDirectory(getGraph(), dir)
    expect(getGraph().hasNode('database:postgresql:db')).toBe(true)
  })
})

describe('the scrubbers mask a password holding a raw @', () => {
  const urls = ['postgres://app:p@ss@db.internal/app', 'redis://:tok@en@cache:6379', 'postgres://app:p/a@ss@db.internal/app']

  it('in edge text', () => {
    for (const u of urls) {
      const out = scrubEdgeText({ evidence: { snippet: `const url = '${u}'` } }) as { evidence: { snippet: string } }
      expect(out.evidence.snippet).not.toMatch(/p@ss|tok@en|p\/a@ss/)
      expect(out.evidence.snippet).toContain(u.includes('cache') ? 'cache' : 'db.internal')
    }
  })

  it('in a workload process log and env', () => {
    for (const u of urls) {
      expect(redactText(`connecting to ${u}`)).not.toMatch(/p@ss|tok@en|p\/a@ss/)
      expect(maskCredentialUrls(u)).not.toMatch(/p@ss|tok@en|p\/a@ss/)
    }
    // A path holding `@` with no credentials is left alone.
    expect(redactText('see https://www.npmjs.com/package/@neat.is/core')).toBe('see https://www.npmjs.com/package/@neat.is/core')
  })
})

