import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import type { GraphEdge, GraphNode } from '@neat.is/types'
import { extractFromDirectory } from '../src/extract.js'
import { handleSpan, readErrorEvents } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'
import type { NeatGraph } from '../src/graph.js'
import { computeDivergences } from '../src/divergences.js'
import { clientEngineOf, compatPairs, packageOwnsHost } from '../src/compat.js'

// #2670 on real instrumentation output. fixtures/otel-node-signin is a request to a
// small app under @neat.is/otel-node, once with Postgres up and once with it stopped:
// the handler calls a sign-in provider through its
// SDK, then reads Postgres through pg at an address that is only in DATABASE_URL.
const FIXTURE = path.join(__dirname, 'fixtures', 'otel-node-signin')
const DB = 'database:postgresql:127.0.0.1'
const SIGN_IN = 'frontier:api.clerk.com'

let root: string
let shop: string
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-declared-use-'))
  shop = path.join(root, 'shop')
  await fs.cp(path.join(FIXTURE, 'shop'), shop, { recursive: true })
})
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

async function manifest(patch: Record<string, unknown>): Promise<void> {
  const file = path.join(shop, 'package.json')
  await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, 'utf8')), ...patch }))
}

interface RunOptions { requests?: number; edit?: (otlp: string) => string; scan?: string; phase?: 'healthy' | 'database-down' }
async function run({ edit = (x) => x, scan = shop, phase = 'healthy', requests = 1 }: RunOptions = {}) {
  const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  await extractFromDirectory(graph, scan)
  const errorsPath = path.join(root, 'errors.ndjson')
  const text = edit((await fs.readFile(path.join(FIXTURE, `${phase}.otlp.ndjson`), 'utf8')).replaceAll('__SHOP__', shop))
  // Each request is the captured one with ids of its own: a repeated span id is one incident.
  const lines = Array.from({ length: requests }, (_, i) => text.trim().replace(/("(?:traceId|spanId|parentSpanId)":")../g, `$1${String(i + 10)}`).split('\n')).flat()
  for (const line of lines) {
    for (const span of parseOtlpRequest(JSON.parse(line) as never)) await handleSpan({ graph, errorsPath, scanPath: scan }, span)
  }
  // The positive control of every "not reported" below: the traffic did reach the graph.
  const observed = new Set<string>()
  graph.forEachEdge((_id, e) => { if (e.provenance === 'OBSERVED') observed.add(e.target) })
  const incidents = await readErrorEvents(errorsPath)
  const found = computeDivergences(graph, { incidents }).divergences
  const about = (target: string) => found.filter((d) => d.target === target).map((d) => d.type)
  return { graph, found, observed, about, incidents }
}

describe('a database or provider the code uses without giving its address (#2670)', () => {
  it('reports neither the database nor the sign-in provider', async () => {
    const { observed, about } = await run()
    expect(observed).toContain(DB)
    expect(observed).toContain(SIGN_IN)
    expect(about(DB)).toEqual([])
    expect(about(SIGN_IN)).toEqual([])
  })

  it('reports both when the service depends on neither package', async () => {
    await manifest({ dependencies: {} })
    const { about } = await run()
    expect(about(DB)).toEqual(['missing-extracted'])
    expect(about(SIGN_IN)).toEqual(['missing-extracted'])
  })

  it('still reports them when the packages are development dependencies only', async () => {
    await manifest({ dependencies: {}, devDependencies: { pg: '8.23.1', '@clerk/backend': '1.34.0' } })
    const { about } = await run()
    expect(about(DB)).toEqual(['missing-extracted'])
    expect(about(SIGN_IN)).toEqual(['missing-extracted'])
  })

  it('reports a database of an engine the service has no client for', async () => {
    await manifest({ dependencies: { '@clerk/backend': '1.34.0', mysql2: '3.11.0' } })
    const { about } = await run()
    expect(about(DB)).toEqual(['missing-extracted'])
    expect(about(SIGN_IN)).toEqual([])
  })

  it('reports a host the SDK does not own, whatever it looks like', async () => {
    for (const host of ['api.example.com', 'api.clerk.com.example.com', 'notapi.clerk.com']) {
      const { about } = await run({ edit: (x) => x.replaceAll('api.clerk.com', host) })
      expect(about(`frontier:${host}`), host).toEqual(['missing-extracted'])
    }
  })

  it('reports a database at another address than the one the code gives', async () => {
    await fs.writeFile(path.join(shop, 'db-config.yaml'), 'host: orders-db.internal\nport: 5432\ndatabase: shop\nengine: postgresql\nengineVersion: "15"\n')
    const { graph, about } = await run()
    expect(graph.hasNode('database:postgresql:orders-db.internal')).toBe(true)
    expect(about(DB)).toEqual(['host-mismatch'])
    // An address the code gives outside a config file has no host-mismatch to speak for it.
    graph.removeNodeAttribute('service:shop', 'dbConnectionTarget')
    expect(computeDivergences(graph).divergences.filter((d) => d.target === DB).map((d) => d.type)).toEqual(['missing-extracted'])
  })

  it('reads the clients of a workspace package the service depends on', async () => {
    const db = path.join(root, 'packages', 'db')
    await fs.mkdir(db, { recursive: true })
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'repo', private: true, workspaces: ['shop', 'packages/*'] }))
    await fs.writeFile(path.join(db, 'package.json'), JSON.stringify({ name: '@repo/db', version: '1.0.0', main: 'index.js', dependencies: { pg: '8.23.1' } }))
    await fs.writeFile(path.join(db, 'index.js'), "module.exports = require('pg')\n")
    await manifest({ dependencies: { '@repo/db': '*' } })
    const { about } = await run({ scan: root })
    expect(about(DB)).toEqual([])
    expect(about(SIGN_IN)).toEqual(['missing-extracted'])
  })

  it('leaves an outage to the incidents, which still carry it', async () => {
    const { incidents, observed, about } = await run({ phase: 'database-down', requests: 6 })
    expect(observed).toContain(DB)
    expect(about(DB)).toEqual([])
    expect(incidents.some((i) => i.dependencyNode === DB && i.affectedNode === 'symbol:shop:lib/db.js#exports.listOrders')).toBe(true)
  })

  it('reports a provider answering 5xx at the call site', async () => {
    const { found, about } = await run({ edit: (x) => x.replace(/("http\.response\.status_code","value":\{"intValue":)401/g, '$1503') })
    expect(about(SIGN_IN)).toEqual([])
    expect(found.filter((d) => d.type === 'observed-failing')).toEqual([expect.objectContaining({ source: 'file:shop:server.js', failureKind: 'server-error' })])
  })
})

describe('a stand-in host for an unresolved url (#2670)', () => {
  const sources = {
    prisma: ['prisma/schema.prisma', 'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\n'],
    drizzle: ['drizzle.config.ts', "export default { dialect: 'postgresql', dbCredentials: { url: process.env.DATABASE_URL } }\n"],
    knex: ['knexfile.js', "module.exports = { client: 'pg', connection: process.env.DATABASE_URL }\n"],
  } as const

  for (const [orm, [file, content]] of Object.entries(sources)) {
    it(`is never an address ${orm} gave`, async () => {
      // No driver in the manifest: the engine comes from the schema or config alone.
      await manifest({ dependencies: { '@clerk/backend': '1.34.0' } })
      await fs.mkdir(path.dirname(path.join(shop, file)), { recursive: true })
      await fs.writeFile(path.join(shop, file), content)
      const standIn = `database:postgresql:postgresql-${orm}`
      const { graph, observed, found, about } = await run()
      expect(graph.hasNode(standIn)).toBe(true)
      expect(observed).toContain(DB)
      expect(about(DB)).toEqual([])
      expect(about(standIn)).toEqual([])
      expect(JSON.stringify(found)).not.toContain(`postgresql-${orm}`)

      // Production never reached a database: the declared one is still unseen.
      const dark: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
      await extractFromDirectory(dark, shop)
      expect(computeDivergences(dark).divergences.filter((d) => d.target === standIn).map((d) => d.type)).toEqual(['missing-observed'])
    })
  }
})

describe('the package data behind it (compat.json)', () => {
  it('names the engine of a client in any language', () => {
    for (const pair of compatPairs()) expect(clientEngineOf(pair.driver)).toBe(pair.engine)
    expect(clientEngineOf('github.com/jackc/pgx/v5')).toBe('postgresql')
    expect(clientEngineOf('@prisma/client')).toBeUndefined()
    expect(clientEngineOf('left-pad')).toBeUndefined()
  })

  it("matches a provider's hosts on whole labels, and a data client's own exclusions", () => {
    expect(packageOwnsHost('stripe', 'api.stripe.com')).toBe(true)
    expect(packageOwnsHost('stripe', 'evil-api.stripe.com')).toBe(false)
    expect(packageOwnsHost('auth0', 'tenant.eu.auth0.com')).toBe(true)
    expect(packageOwnsHost('@supabase/supabase-js', 'abc.supabase.co')).toBe(true)
    expect(packageOwnsHost('@upstash/redis', 'qstash.upstash.io')).toBe(false)
    expect(packageOwnsHost('left-pad', 'api.stripe.com')).toBe(false)
    expect(packageOwnsHost('_comment', 'api.stripe.com')).toBe(false)
  })
})
