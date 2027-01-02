import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import { observedEdgeId, type GraphEdge, type GraphNode } from '@neat.is/types'
import { extractFromDirectory } from '../src/extract.js'
import { handleSpan, readErrorEvents } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'
import type { NeatGraph } from '../src/graph.js'
import { computeDivergences } from '../src/divergences.js'
import { composeNodeCard } from '../src/goodybag.js'
import { clientEngineOf, compatPairs, isSameTenantHost, packageOwnsHost } from '../src/compat.js'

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

  // The captured traffic twice, the second time with the database at `host`.
  const alsoAt = (host: string, edit = (x: string) => x) => ({ edit: (x: string) => `${x.trim()}\n${edit(x.trim()).replaceAll('127.0.0.1', host)}\n` })

  it('reports every database of an engine once production reached a second one', async () => {
    const { found, observed } = await run(alsoAt('10.9.9.9'))
    expect(observed).toContain('database:postgresql:10.9.9.9')
    const both = found.filter((d) => d.target.startsWith('database:'))
    expect(both.map((d) => `${d.type} ${d.target}`).sort()).toEqual(['missing-extracted database:postgresql:10.9.9.9', `missing-extracted ${DB}`])
    for (const d of both) {
      expect(d).toMatchObject({ cannotTell: true })
      expect(d.reason).toContain("can't tell which one the code means")
      expect(d.reason).toContain('10.9.9.9')
      expect(d.reason).toContain('127.0.0.1')
      expect(d.reason).toMatch(/replica or a pooled address/)
      expect(`${d.reason} ${d.recommendation}`).not.toMatch(/static analysis|not (?:in|declared in) (?:the )?code/)
    }
  })

  it('counts a database gone quiet, and not one of another environment', async () => {
    const { graph } = await run(alsoAt('10.9.9.9'))
    const databases = () => computeDivergences(graph).divergences.filter((d) => d.target.startsWith('database:')).map((d) => d.target).sort()
    const second = graph.filterEdges((_id, e) => e.target === 'database:postgresql:10.9.9.9' && e.provenance === 'OBSERVED')
    expect(second.length).toBeGreaterThan(0)
    for (const id of second) graph.mergeEdgeAttributes(id, { provenance: 'STALE' } as never)
    expect(databases()).toEqual(['database:postgresql:10.9.9.9', DB])
    const envs = (first: string, other: string) => graph.forEachEdge((id, e) => {
      if (e.provenance !== 'EXTRACTED') graph.setEdgeAttribute(id, 'env', e.target === 'database:postgresql:10.9.9.9' ? other : first)
    })
    envs('production', 'preview')
    expect(databases()).toEqual([])
    envs('production', 'production')
    expect(databases()).toEqual(['database:postgresql:10.9.9.9', DB])
  })

  it('asks each environment a database was reached in, and puts it on the card', async () => {
    const AWS = 'database:postgresql:10.9.9.9'
    const { graph } = await run(alsoAt('10.9.9.9'))
    // Staging uses the first database only. Production uses both.
    const copies: GraphEdge[] = []
    graph.forEachEdge((id, e) => {
      if (e.provenance === 'EXTRACTED') return
      graph.setEdgeAttribute(id, 'env', 'production')
      if (e.target === DB) copies.push({ ...e, env: 'staging' })
    })
    expect(copies.length).toBeGreaterThan(0)
    const inStaging = copies.map((e) => observedEdgeId(e.source, e.target, e.type, 'staging'))
    copies.forEach((e, i) => graph.addEdgeWithKey(inStaging[i]!, e.source, e.target, { ...e, id: inStaging[i]! }))

    const onCard = () => (composeNodeCard(graph, 'service:shop', [], []).divergence ?? []).filter((d) => d.summary.includes('database:'))
    expect(onCard().map((d) => d.summary).sort()).toEqual([`service:shop → ${AWS}`, `service:shop → ${DB}`])
    for (const d of onCard()) {
      expect(d).toMatchObject({ type: 'missing-extracted', cannotTell: true })
      expect(d.reason).toContain("can't tell which one the code means")
      expect(d.reason).toContain('reached 2 in production: ')
    }
    // Each environment with one database of its own: the code explains both, and the card says nothing.
    for (const id of graph.filterEdges((_id, e) => e.target === DB && e.env === 'production')) graph.dropEdge(id)
    expect(onCard()).toEqual([])
  })

  it('leaves the two fields off a mismatch the card is sure of', async () => {
    await manifest({ dependencies: {} })
    const { graph } = await run()
    const sure = (composeNodeCard(graph, 'service:shop', [], []).divergence ?? []).filter((d) => d.summary.includes(DB))
    expect(sure).toEqual([{ type: 'missing-extracted', summary: `service:shop → ${DB}` }])
  })

  it("takes a provider's pooled and direct address of one database as one", async () => {
    const direct = 'ep-calm-1.us-east-2.aws.neon.tech'
    const at = (second: string) => run({ edit: (x) => `${x.trim().replaceAll('127.0.0.1', direct)}\n${x.trim().replaceAll('127.0.0.1', second)}\n` })
    const same = await at('ep-calm-1-pooler.us-east-2.aws.neon.tech')
    expect(same.observed).toContain('database:postgresql:ep-calm-1-pooler.us-east-2.aws.neon.tech')
    expect(same.about(`database:postgresql:${direct}`)).toEqual([])
    const other = await at('ep-wild-2.us-east-2.aws.neon.tech')
    expect(other.about(`database:postgresql:${direct}`)).toEqual(['missing-extracted'])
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

// Each provider that gives a customer an address of its own. `code` names one; production calls
// `same` or `other`. The captured sign-in call, with its host set to the one each case needs.
describe("a provider's customer address (#2670)", () => {
  const providers = [
    { pkg: '@supabase/supabase-js', code: "'https://abcdefgh.supabase.co'", same: 'abcdefgh.supabase.co', other: 'xyz.supabase.co' },
    { pkg: '@neondatabase/serverless', code: "'postgresql://app:hunter2@ep-calm-1.us-east-2.aws.neon.tech/shop?sslmode=require'", same: 'api.us-east-2.aws.neon.tech', other: 'api.eu-central-1.aws.neon.tech' },
    { pkg: '@vercel/postgres', code: "'postgres://app:hunter2@ep-calm-1-pooler.us-east-2.aws.neon.tech/shop'", same: 'ep-calm-1.us-east-2.aws.neon.tech', other: 'ep-wild-2.us-east-2.aws.neon.tech' },
    { pkg: '@libsql/client', code: "'libsql://shop-acme.turso.io'", same: 'shop-acme.turso.io', other: 'shop-dev-acme.turso.io' },
    { pkg: '@upstash/redis', code: "'https://eu1-calm-cat-1.upstash.io'", same: 'eu1-calm-cat-1.upstash.io', other: 'eu1-wild-dog-2.upstash.io' },
    { pkg: '@planetscale/database', code: "'mysql://app:hunter2@aws.connect.psdb.cloud/shop'", same: 'aws.connect.psdb.cloud', other: 'us-east.connect.psdb.cloud' },
    { pkg: 'auth0', code: "'acme.eu.auth0.com'", same: 'acme.eu.auth0.com', other: 'acme-dev.eu.auth0.com' },
    { pkg: '@kinde-oss/kinde-auth-nextjs', code: "'https://acme.kinde.com'", same: 'acme.kinde.com', other: 'acmedev.kinde.com' },
  ]
  const calls = (host: string) => ({ edit: (x: string) => x.replaceAll('api.clerk.com', host) })
  const uses = (pkg: string) => manifest({ dependencies: { pg: '8.23.1', [pkg]: '1.0.0' } })
  const code = (text: string, file = 'lib/provider.js') => fs.writeFile(path.join(shop, file), text)

  for (const { pkg, code: literal, same, other } of providers) {
    it(`${pkg}: reports another address than the one the code names, and not that one`, async () => {
      await uses(pkg)
      // The code leaves the address to the environment: either one is fine.
      const silent = await run(calls(other))
      expect(silent.observed).toContain(`frontier:${other}`)
      expect(silent.about(`frontier:${other}`)).toEqual([])

      await code(`module.exports = { address: ${literal} }\n`)
      const wrong = await run(calls(other))
      expect(wrong.about(`frontier:${other}`)).toEqual(['missing-extracted'])
      const right = await run(calls(same))
      expect(right.observed).toContain(`frontier:${same}`)
      expect(right.about(`frontier:${same}`)).toEqual([])
      // The host is kept and nothing else of a connection string.
      expect(JSON.stringify(right.graph.export())).not.toContain('hunter2')
    })
  }

  it('tells a client built on an address from the other project production called', async () => {
    await uses('@supabase/supabase-js')
    await code("const { createClient } = require('@supabase/supabase-js')\nexports.db = createClient('https://abcdefgh.supabase.co', process.env.KEY)\n")
    const declared = 'infra:supabase:abcdefgh.supabase.co'
    const right = await run(calls('abcdefgh.supabase.co'))
    expect(right.graph.hasNode(declared)).toBe(true)
    expect([right.about(declared), right.about('frontier:abcdefgh.supabase.co')]).toEqual([[], []])
    const wrong = await run(calls('xyz.supabase.co'))
    expect([wrong.about(declared), wrong.about('frontier:xyz.supabase.co')]).toEqual([['missing-observed'], ['missing-extracted']])
  })

  it("can't tell two customer addresses apart when the code names none", async () => {
    await uses('@supabase/supabase-js')
    const { found } = await run({ edit: (x) => `${x.trim().replaceAll('api.clerk.com', 'abcdefgh.supabase.co')}\n${x.trim().replaceAll('api.clerk.com', 'xyz.supabase.co')}\n` })
    const about = found.filter((d) => d.target.endsWith('.supabase.co'))
    expect([...new Set(about.map((d) => d.target))].sort()).toEqual(['frontier:abcdefgh.supabase.co', 'frontier:xyz.supabase.co'])
    for (const d of about) expect(d).toMatchObject({ type: 'missing-extracted', cannotTell: true })
  })

  it('reports it when one service names the address and another one calls', async () => {
    await uses('@supabase/supabase-js')
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'repo', private: true, workspaces: ['shop', 'web'] }))
    await fs.mkdir(path.join(root, 'web'))
    await fs.writeFile(path.join(root, 'web', 'package.json'), JSON.stringify({ name: 'web', version: '1.0.0', dependencies: { '@supabase/supabase-js': '2.45.0' } }))
    const web = path.join(root, 'web', 'client.js')
    await fs.writeFile(web, "import { createClient } from '@supabase/supabase-js'\nexport const db = createClient('https://abcdefgh.supabase.co', process.env.KEY)\n")
    const { found } = await run({ ...calls('xyz.supabase.co'), scan: root })
    expect(found.filter((d) => d.target === 'frontier:xyz.supabase.co')).toEqual([expect.objectContaining({ type: 'missing-extracted', source: expect.stringContaining('shop') })])
    expect((await run({ ...calls('abcdefgh.supabase.co'), scan: root })).about('frontier:abcdefgh.supabase.co')).toEqual([])
  })

  it('reads only an address the code gives', async () => {
    await uses('@supabase/supabase-js')
    const other = calls('xyz.supabase.co')
    const notGiven = [
      "module.exports = process.env.SUPABASE_URL ?? 'https://abcdefgh.supabase.co'\n",
      "module.exports = process.env.SUPABASE_URL || ('https://abcdefgh.supabase.co')\n",
      '// https://abcdefgh.supabase.co\nmodule.exports = 1\n',
      'module.exports = (ref) => `https://${ref}.supabase.co`\n',
      "module.exports = 'see abcdefgh.supabase.co for the project'\n",
    ]
    for (const text of notGiven) {
      await code(text)
      expect((await run(other)).about('frontier:xyz.supabase.co'), text).toEqual([])
    }
    await code('module.exports = 1\n')
    await code("module.exports = 'https://abcdefgh.supabase.co'\n", 'lib/provider.test.js')
    expect((await run(other)).about('frontier:xyz.supabase.co')).toEqual([])
    for (const text of ['module.exports = (p) => `https://abcdefgh.supabase.co/rest/v1/${p}`\n', "module.exports = process.env.LOCAL ? 'http://localhost:54321' : 'https://abcdefgh.supabase.co'\n"]) {
      await code(text)
      expect((await run(other)).about('frontier:xyz.supabase.co'), text).toEqual(['missing-extracted'])
    }
  })

  it('forgets an address the code no longer names', async () => {
    await code("module.exports = 'https://abcdefgh.supabase.co'\n")
    const { graph } = await run()
    expect(graph.getNodeAttributes('file:shop:lib/provider.js')).toMatchObject({ providerHosts: ['abcdefgh.supabase.co'] })
    await code('module.exports = 1\n')
    await extractFromDirectory(graph, shop)
    expect(graph.getNodeAttributes('file:shop:lib/provider.js')).not.toHaveProperty('providerHosts')
  })

  it('leaves a provider with fixed hosts alone when the code names one of them', async () => {
    await uses('stripe')
    await code("module.exports = 'https://api.stripe.com/v1'\n")
    expect((await run(calls('files.stripe.com'))).about('frontier:files.stripe.com')).toEqual([])
    // A host the provider keeps for itself is no customer's address.
    await uses('auth0')
    await code("module.exports = 'acme.eu.auth0.com'\n")
    expect((await run(calls('cdn.auth0.com'))).about('frontier:cdn.auth0.com')).toEqual([])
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

  it('knows the hosts an SDK derives from a customer address', () => {
    expect(isSameTenantHost('abc.supabase.co', 'abc.storage.supabase.co')).toBe(true)
    expect(isSameTenantHost('abc.supabase.co', 'xyz.storage.supabase.co')).toBe(false)
    expect(isSameTenantHost('ep-a.us-east-2.aws.neon.tech', 'ep-a-pooler.us-east-2.aws.neon.tech')).toBe(true)
    expect(isSameTenantHost('ep-a-pooler.us-east-2.aws.neon.tech', 'ep-b.us-east-2.aws.neon.tech')).toBe(false)
    expect(isSameTenantHost('acme.auth0.com', 'acme.eu.auth0.com')).toBe(false)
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
