import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import { observedEdgeId, type GraphEdge, type GraphNode } from '@neat.is/types'
import { computeDivergences } from '../src/divergences.js'
import { extractFromDirectory } from '../src/extract.js'
import type { NeatGraph } from '../src/graph.js'
import { handleSpan, markStaleEdges } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'

// Calls that start in a named function (#2701). fixtures/otel-node-named-calls is one real request
// under @neat.is/otel-node: lib/work.js fetches a page in `rates` and queries Postgres in `listOrders`.
const FIXTURE = path.join(__dirname, 'fixtures', 'otel-node-named-calls')
const FILE = 'file:shop:lib/work.js'
const HOST = 'frontier:example.com'
const DB = 'database:postgresql:127.0.0.1'
const ORDERS = 'infra:sql-table:orders'

describe('a call production makes from a named function', () => {
  let root: string
  let shop: string
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-named-calls-'))
    shop = path.join(root, 'shop')
    await fs.cp(path.join(FIXTURE, 'shop'), shop, { recursive: true })
  })
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  const DAY = 86_400_000
  // The fixture's request, `days` later, and from a service that labels its environment when `env` is given.
  async function replay(graph: NeatGraph, days = 0, env?: string): Promise<number> {
    const text = (await fs.readFile(path.join(FIXTURE, 'healthy.otlp.ndjson'), 'utf8'))
      .replaceAll('__SHOP__', shop)
      .replace(/("(?:start|end)?[tT]imeUnixNano":\s*")(\d+)"/g, (_m, key: string, at: string) => `${key}${BigInt(at) + BigInt(days * DAY) * 1_000_000n}"`)
    let last = 0
    for (const line of text.trim().split('\n')) {
      const body = JSON.parse(line) as { resourceSpans: Array<{ resource: { attributes: unknown[] } }> }
      if (env) for (const r of body.resourceSpans) r.resource.attributes.push({ key: 'deployment.environment.name', value: { stringValue: env } })
      for (const span of parseOtlpRequest(body as never)) {
        await handleSpan({ graph, errorsPath: path.join(root, 'errors.ndjson'), scanPath: shop }, span)
        last = Math.max(last, Number(BigInt(span.endTimeUnixNano) / 1_000_000n))
      }
    }
    return last
  }
  async function run(): Promise<NeatGraph> {
    const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    await extractFromDirectory(graph, shop)
    await replay(graph)
    return graph
  }
  const about = (graph: NeatGraph, target: string) =>
    computeDivergences(graph).divergences.filter((d) => d.target === target && d.source !== d.target).map((d) => `${d.type} ${d.source}`).sort()
  const callers = (graph: NeatGraph, target: string) =>
    graph.mapEdges((_id, e) => e).filter((e) => e.target === target && e.provenance === 'OBSERVED').map((e) => e.source).sort()

  it('is reported when the code never names what it reaches', async () => {
    // The statement comes from a setting, so the code names no table.
    const work = path.join(shop, 'lib/work.js')
    await fs.writeFile(work, (await fs.readFile(work, 'utf8')).replace("'SELECT id FROM orders'", 'process.env.ORDERS_SQL'))
    const graph = await run()
    // The control: every one of them starts at a function, and none at the file.
    expect(callers(graph, HOST)).toEqual(['symbol:shop:lib/work.js#rates'])
    expect(callers(graph, ORDERS)).toEqual(['symbol:shop:lib/work.js#listOrders'])
    expect(callers(graph, DB)).toEqual(['symbol:shop:lib/work.js#listOrders'])
    expect(about(graph, HOST)).toEqual([`missing-extracted ${FILE}`])
    expect(about(graph, ORDERS)).toEqual([`missing-extracted ${FILE}`])
    expect(about(graph, DB)).toEqual(['missing-extracted service:shop'])
  })

  it('meets the statement its file sends', async () => {
    const graph = await run()
    expect(callers(graph, ORDERS)).toEqual(['symbol:shop:lib/work.js#listOrders'])
    expect(about(graph, ORDERS)).toEqual([])
  })

  it('meets what its file, or its service for a database, declares', async () => {
    await fs.appendFile(path.join(shop, 'lib/work.js'), "\nconst { pgTable, serial } = require('drizzle-orm/pg-core')\nexports.orders = pgTable('orders', { id: serial('id') })\n")
    await fs.writeFile(path.join(shop, 'db-config.yaml'), 'host: 127.0.0.1\nport: 5432\ndatabase: shop\nengine: postgresql\nengineVersion: "15"\n')
    const graph = await run()
    expect(graph.hasEdge(`CALLS:${FILE}->${ORDERS}`)).toBe(true)
    expect(about(graph, ORDERS)).toEqual([])
    expect(about(graph, DB)).toEqual([])
    expect(about(graph, HOST)).toEqual([`missing-extracted ${FILE}`])
  })

  it('is one finding for several functions, and one live call speaks for a quiet one', async () => {
    await fs.appendFile(path.join(shop, 'lib/work.js'), "\nconst { pgTable, serial } = require('drizzle-orm/pg-core')\nexports.orders = pgTable('orders', { id: serial('id') })\n")
    const graph = await run()
    for (const order of [['OBSERVED', 'STALE'], ['STALE', 'OBSERVED']] as const) {
      const g = graph.copy() as NeatGraph
      const [id] = g.filterEdges((_id, e) => e.target === ORDERS && e.provenance === 'OBSERVED')
      const live = g.getEdgeAttributes(id!) as GraphEdge
      g.dropEdge(id!)
      for (const [i, fn] of ['rates', 'listOrders'].entries()) {
        const source = `symbol:shop:lib/work.js#${fn}`
        const key = `CALLS:OBSERVED:${source}->${ORDERS}`
        g.addEdgeWithKey(key, source, ORDERS, { ...live, id: key, source, provenance: order[i] } as GraphEdge)
      }
      expect(about(g, ORDERS)).toEqual([])
      for (const key of g.filterEdges((_id, e) => e.target === ORDERS && e.provenance === 'OBSERVED')) g.setEdgeAttribute(key, 'provenance', 'STALE')
      expect(about(g, ORDERS)).toEqual([`missing-observed ${FILE}`])
    }
  })

  it.each<[string, string | undefined, string | undefined, string[]]>([
    ['another environment', 'staging', 'production', ['in production', 'Still seen in staging.']],
    ['no named environment, when the quiet one has a name', undefined, 'production', ['in production', 'Still seen in traffic that names no environment.']],
  ])('is not spoken for by a live call in %s', async (_what, live, quiet, says) => {
    await fs.appendFile(path.join(shop, 'lib/work.js'), "\nconst { pgTable, serial } = require('drizzle-orm/pg-core')\nexports.orders = pgTable('orders', { id: serial('id') })\n")
    const graph = await run()
    const [id] = graph.filterEdges((_id, e) => e.target === ORDERS && e.provenance === 'OBSERVED')
    const seen = graph.getEdgeAttributes(id!) as GraphEdge
    graph.dropEdge(id!)
    const add = (fn: string, env: string | undefined, provenance: 'OBSERVED' | 'STALE') => {
      const source = `symbol:shop:lib/work.js#${fn}`
      const key = observedEdgeId(source, ORDERS, 'CALLS', env)
      graph.addEdgeWithKey(key, source, ORDERS, { ...seen, id: key, source, provenance, ...(env ? { env } : {}) } as GraphEdge)
      return key
    }
    // One function, so this holds for the edges main compares too, in either order.
    const quietId = add('listOrders', quiet, 'STALE')
    add('listOrders', live, 'OBSERVED')
    const found = computeDivergences(graph).divergences.filter((d) => d.target === ORDERS && d.source !== d.target)
    expect(found.map((d) => `${d.type} ${d.source}`)).toEqual([`missing-observed ${FILE}`])
    expect(found[0]).toMatchObject({ stale: { id: quietId } })
    for (const text of says) expect(found[0]!.reason).toContain(text)
    // Another function still calling it from the environment that went quiet settles it.
    add('rates', quiet, 'OBSERVED')
    expect(about(graph, ORDERS)).toEqual([])
  })

  it('is not reported as gone when the project starts labelling its traffic', async () => {
    await fs.appendFile(path.join(shop, 'lib/work.js'), "\nconst { pgTable, serial } = require('drizzle-orm/pg-core')\nexports.orders = pgTable('orders', { id: serial('id') })\n")
    await fs.writeFile(path.join(shop, 'db-config.yaml'), 'host: 127.0.0.1\nport: 5432\ndatabase: shop\nengine: postgresql\nengineVersion: "15"\n')
    const calls = (g: NeatGraph) =>
      g.mapEdges((_id, e) => e).filter((e) => (e.target === ORDERS || e.target === DB) && /OBSERVED|STALE/.test(e.provenance) && e.source !== e.target)
        .map((e) => `${e.provenance} ${e.env ?? 'no name'} ${e.target}`).sort()
    const missing = (g: NeatGraph) => computeDivergences(g).divergences.filter((d) => d.type === 'missing-observed' && (d.target === ORDERS || d.target === DB))

    const graph = await run()
    const labelled = await replay(graph, 10, 'production')
    await markStaleEdges(graph, { now: labelled + 60_000 })
    // The control: every call from before the label went quiet, and the same ones are live in production.
    expect(calls(graph)).toEqual([`OBSERVED production ${DB}`, `OBSERVED production ${ORDERS}`, `STALE no name ${DB}`, `STALE no name ${ORDERS}`])
    expect(missing(graph)).toEqual([])

    // Production going quiet too is still news, and it is production's call the finding carries.
    await markStaleEdges(graph, { now: labelled + 10 * DAY })
    const gone = missing(graph)
    expect(gone.map((d) => d.target).sort()).toEqual([DB, ORDERS])
    for (const d of gone) expect(d).toMatchObject({ stale: { env: 'production' } })

    // Staging speaks for the calls that name no environment, and not for production's.
    await replay(graph, 20, 'staging')
    const left = missing(graph)
    expect(left.map((d) => d.target).sort()).toEqual([DB, ORDERS])
    for (const d of left) {
      expect(d).toMatchObject({ stale: { env: 'production' } })
      expect(d.reason).toContain('Still seen in staging.')
      expect(d.reason).not.toContain('names no environment')
    }
  })

  // Staging is labelled and production isn't: the live label was there all along, so it didn't take over.
  it('is reported when it names no environment and a labelled one was already calling', async () => {
    await fs.appendFile(path.join(shop, 'lib/work.js'), "\nconst { pgTable, serial } = require('drizzle-orm/pg-core')\nexports.orders = pgTable('orders', { id: serial('id') })\n")
    const graph = await run()
    await replay(graph, 1, 'staging')
    await replay(graph, 10)
    const last = await replay(graph, 11, 'staging')
    await markStaleEdges(graph, { now: last + 60_000 })
    const edges = graph.mapEdges((_id, e) => e).filter((e) => e.target === ORDERS && e.provenance !== 'EXTRACTED')
    expect(edges.map((e) => `${e.provenance} ${e.env ?? 'no name'}`).sort()).toEqual(['OBSERVED staging', 'STALE no name'])
    const found = computeDivergences(graph).divergences.filter((d) => d.target === ORDERS && d.type === 'missing-observed')
    expect(found).toHaveLength(1)
    expect(found[0]!.reason).toContain('in traffic that names no environment')
    expect(found[0]!.reason).toContain('Still seen in staging.')

    // Without `firstObserved`, when staging started isn't known, and its call settles it.
    const staging = edges.find((e) => e.env === 'staging')!
    graph.updateEdgeAttributes(staging.id, (e) => ({ ...e, firstObserved: undefined }))
    expect(about(graph, ORDERS)).toEqual([])
  })

  it.each([
    ['as the other ended', 0, []],
    ['during an hour of rollout', -60, []],
    ['before that', -61, [`missing-observed ${FILE}`]],
  ])('is settled by a labelled call only when that one took over: it started %s', async (_what, minutes, expected) => {
    await fs.appendFile(path.join(shop, 'lib/work.js'), "\nconst { pgTable, serial } = require('drizzle-orm/pg-core')\nexports.orders = pgTable('orders', { id: serial('id') })\n")
    const graph = await run()
    await markStaleEdges(graph, { now: (await replay(graph, 10, 'production')) + 60_000 })
    const edges = graph.mapEdges((_id, e) => e).filter((e) => e.target === ORDERS)
    const quiet = edges.find((e) => e.provenance === 'STALE')!
    const firstObserved = new Date(Date.parse(quiet.lastObserved!) + minutes * 60_000).toISOString()
    graph.updateEdgeAttributes(edges.find((e) => e.env === 'production')!.id, (e) => ({ ...e, firstObserved }))
    expect(about(graph, ORDERS)).toEqual(expected)
  })

  it('is reported when it names no environment and is live nowhere', async () => {
    await fs.appendFile(path.join(shop, 'lib/work.js'), "\nconst { pgTable, serial } = require('drizzle-orm/pg-core')\nexports.orders = pgTable('orders', { id: serial('id') })\n")
    const graph = await run()
    await markStaleEdges(graph, { now: Date.now() + 3650 * DAY })
    expect(about(graph, ORDERS)).toEqual([`missing-observed ${FILE}`])
  })

  it('leaves calls between functions and inheritance out', async () => {
    await fs.writeFile(path.join(shop, 'lib/shapes.js'), 'class Shape {}\nclass Square extends Shape {}\nfunction area() { return side() }\nfunction side() { return 2 }\nmodule.exports = { Square, area }\n')
    const graph = await run()
    const between = graph.filterEdges((_id, e) => e.source.startsWith('symbol:') && e.target.startsWith('symbol:'))
    expect(between.length).toBeGreaterThan(0)
    expect(computeDivergences(graph).divergences.filter((d) => d.source.includes('shapes.js'))).toEqual([])
  })
})
