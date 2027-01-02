import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { InfraNode } from '@neat.is/types'
import { buildApi } from '../src/api.js'
import { extractFromDirectory } from '../src/extract.js'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { handleSpan, markStaleEdges } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'
import { SCHEMA_VERSION } from '../src/persist.js'

// A column the code stopped naming (divergence-query.md section 5c-1, #2743), the way a project gets there:
// captured requests, a push of the code through the route, and the answer read through the route.

const ORDERS = 'infra:sql-table:orders'
const FIXTURE = path.join(__dirname, 'fixtures', 'otel-node-pg-table')
const HOUR = 3_600_000
const DAY = 24 * HOUR

describe('a column renamed in the code', () => {
  let root: string
  let shop: string
  let graph: NeatGraph
  let app: FastifyInstance
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-renamed-')))
    shop = path.join(root, 'shop')
    await fs.cp(path.join(FIXTURE, 'shop'), shop, { recursive: true })
    await fs.writeFile(path.join(shop, 'package.json'), JSON.stringify({ name: 'shop', version: '1.0.0', scripts: { start: 'node server.js' }, dependencies: { pg: '8.23.1' } }))
    graph = makeGraph()
    app = await buildApi({ graph })
  })
  afterEach(async () => {
    await app.close()
    await fs.rm(root, { recursive: true, force: true })
  })

  /** The code's one query reads `columns`, and the project is synced. */
  async function push(columns: string, more = ''): Promise<void> {
    await fs.writeFile(
      path.join(shop, 'lib', 'db.js'),
      `const { Pool } = require('pg')\nconst pool = new Pool({ connectionString: process.env.DATABASE_URL })\nexports.listOrders = async () => {\n  ${more}\n  return pool.query('SELECT ${columns} FROM orders')\n}\n`,
    )
    const fresh = makeGraph()
    await extractFromDirectory(fresh, shop, { announce: false })
    const res = await app.inject({ method: 'POST', url: '/snapshot', payload: { snapshot: { schemaVersion: SCHEMA_VERSION, exportedAt: new Date().toISOString(), graph: fresh.export() } } })
    expect(res.statusCode, res.body).toBe(200)
  }

  /** The captured request, reading `columns`, at `fromNow`. */
  async function request(columns: string, fromNow: number, service = 'shop'): Promise<void> {
    const text = (await fs.readFile(path.join(FIXTURE, 'healthy.otlp.ndjson'), 'utf8')).replaceAll('__SHOP__', shop).replaceAll(/SELECT id(?:, total)? FROM orders/g, `SELECT ${columns} FROM orders`)
    const first = BigInt(/"startTimeUnixNano":"(\d+)"/.exec(text)![1]!)
    const by = BigInt(Date.now() + fromNow) * 1_000_000n - first
    const moved = text
      .replaceAll(/"(startTimeUnixNano|endTimeUnixNano|timeUnixNano)":"(\d+)"/g, (_m, key, at) => `"${key}":"${BigInt(at) + by}"`)
      .replaceAll('"key":"service.name","value":{"stringValue":"shop"}', `"key":"service.name","value":{"stringValue":"${service}"}`)
    for (const line of moved.trim().split('\n')) {
      for (const span of parseOtlpRequest(JSON.parse(line) as never)) await handleSpan({ graph, errorsPath: path.join(root, 'errors.ndjson'), scanPath: shop }, span)
    }
  }

  async function found(): Promise<{ column: string; cannotTell: boolean; reason: string }[]> {
    const res = await app.inject({ url: '/graph/divergences' })
    const { divergences } = res.json() as { divergences: { column?: string; cannotTell?: boolean; reason: string }[] }
    return divergences.flatMap((d) => (d.column ? [{ column: d.column, cannotTell: d.cannotTell === true, reason: d.reason }] : []))
  }
  const column = (name: string) => (graph.getNodeAttributes(ORDERS) as InfraNode).columns?.find((c) => c.name === name)

  async function renamed(): Promise<void> {
    await push('id, old_total')
    await request('id, old_total', -DAY)
    expect(await found()).toEqual([])
    await push('id, new_total')
  }

  it("can't be told right after the change, and is settled after a day of traffic without it", async () => {
    await renamed()
    expect(await found()).toMatchObject([{ column: 'old_total', cannotTell: true, reason: expect.stringMatching(/but not since the code stopped naming it on \d{4}-\d\d-\d\d\. NEAT can't tell yet/) }])
    await request('id, new_total', 23 * HOUR)
    expect(await found()).toMatchObject([{ column: 'old_total', cannotTell: true }])
    await request('id, new_total', 25 * HOUR)
    expect(await found()).toEqual([])
  })

  it('is reported while production still uses it after the change, and again if it comes back', async () => {
    await renamed()
    await request('id, old_total', HOUR)
    expect(await found()).toMatchObject([{ column: 'old_total', cannotTell: false, reason: expect.stringContaining('and production used it after that') }])
    await request('id, new_total', 26 * HOUR)
    expect(await found()).toEqual([])
    await request('id, old_total', 27 * HOUR)
    expect(await found()).toMatchObject([{ column: 'old_total', cannotTell: false }])
  })

  it('is not settled by silence, from everything or from one service that used the table', async () => {
    await push('id, old_total')
    await request('id, old_total', -DAY)
    await request('id, old_total', -DAY, 'reports')
    await push('id, new_total')
    await request('id, new_total', 48 * HOUR)
    expect(await found()).toMatchObject([{ column: 'old_total', cannotTell: true }])
    await request('id, new_total', 48 * HOUR, 'reports')
    expect(await found()).toEqual([])
  })

  it("stays can't tell after a week in which one service never touched the table, and says which", async () => {
    await push('id, old_total')
    await request('id, old_total', -DAY)
    await request('id, old_total', -DAY, 'reports')
    await push('id, new_total')
    for (let day = 1; day <= 7; day++) {
      await request('id, new_total', day * DAY)
      await markStaleEdges(graph, { now: Date.now() + day * DAY })
    }
    expect(await found()).toMatchObject([{ column: 'old_total', cannotTell: true, reason: expect.stringMatching(/from every service that used it, and is waiting for reports\.$/) }])
  })

  it('is reported again when production goes back to the old version after it was settled', async () => {
    await renamed()
    await request('id, new_total', 2 * DAY)
    expect(await found()).toEqual([])
    await request('id, old_total', 3 * DAY)
    expect(await found()).toMatchObject([{ column: 'old_total', cannotTell: false, reason: expect.stringContaining('and production used it after that') }])
    // Saved and read again, it's still there.
    const saved = graph.export()
    graph.clear()
    graph.import(saved)
    expect(await found()).toMatchObject([{ column: 'old_total', cannotTell: false }])
  })

  it('is settled the same way when its name is also a word of SQL', async () => {
    await push('id, date')
    await request('id, date', -DAY)
    expect(await found()).toMatchObject([{ column: 'date', cannotTell: true, reason: expect.stringContaining('has the word "date"') }])
    await push('id, due_on')
    await request('id, date', HOUR)
    expect(await found()).toMatchObject([{ column: 'date', cannotTell: false }])
    await request('id, due_on', 26 * HOUR)
    expect(await found()).toEqual([])
  })

  it('stays reported when the code never named it, however quiet production is', async () => {
    await push('id')
    await request('id, old_total', -DAY)
    await push('id, new_total')
    await request('id, new_total', 72 * HOUR)
    expect(await found()).toMatchObject([{ column: 'old_total', cannotTell: false }])
  })

  it('goes back to normal when the code names it again', async () => {
    await renamed()
    expect(column('old_total')?.unnamedSince).toBeDefined()
    await push('id, old_total')
    expect(column('old_total')?.unnamedSince).toBeUndefined()
    expect(await found()).toEqual([])
  })

  it("can't be told when it was recorded before NEAT kept dates, until production uses it again", async () => {
    await push('id')
    await request('id, old_total', -DAY)
    const node = graph.getNodeAttributes(ORDERS) as InfraNode
    graph.replaceNodeAttributes(ORDERS, { ...node, columns: node.columns!.map(({ lastObserved: _d, ...c }) => c) })
    expect(await found()).toMatchObject([{ column: 'old_total', cannotTell: true, reason: expect.stringContaining("didn't keep when") }])
    await request('id, old_total', 0)
    expect(await found()).toMatchObject([{ column: 'old_total', cannotTell: false }])
  })

  it('keeps its dates through a push and a later date over an earlier one', async () => {
    await push('id, old_total')
    await request('id, old_total', 0)
    const at = column('old_total')?.lastObserved
    await request('id, old_total', -DAY)
    await push('id, new_total')
    await push('id, newer_total')
    expect(at).toBeDefined()
    expect(column('old_total')?.lastObserved).toBe(at)
  })

  it('works the same when a schema declares the columns', async () => {
    const schema = (name: string) => fs.writeFile(path.join(shop, 'lib', 'schema.js'), `const { pgTable, serial, integer } = require('drizzle-orm/pg-core')\nexports.orders = pgTable('orders', { id: serial('id').primaryKey(), total: integer('${name}') })\n`)
    await schema('old_total')
    await push('id')
    await request('id, old_total', -DAY)
    expect(await found()).toEqual([])
    await schema('new_total')
    await push('id')
    expect((await found()).find((d) => d.column === 'old_total')).toMatchObject({ cannotTell: true })
    await request('id, new_total', 25 * HOUR)
    expect(await found()).toEqual([])
  })
})
