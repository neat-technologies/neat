import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import type { GraphEdge, GraphNode } from '@neat.is/types'
import { computeDivergences } from '../src/divergences.js'
import { extractFromDirectory } from '../src/extract.js'
import { rawSqlJsEndpointsFromFile } from '../src/extract/calls/raw-sql-js.js'
import type { NeatGraph } from '../src/graph.js'
import { handleSpan } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'

// Plain SQL on the Postgres clients (#2684). fixtures/otel-node-pg-table is one real request
// under @neat.is/otel-node to a small app whose lib/db.js runs `pool.query('SELECT id FROM orders')`.
// The pool hands out a connection first, so the query's span has no call site.
const FIXTURE = path.join(__dirname, 'fixtures', 'otel-node-pg-table')
const ORDERS = 'infra:sql-table:orders'

const tables = (content: string, file = '/svc/q.ts'): string[] =>
  rawSqlJsEndpointsFromFile({ path: file, content }, '/svc').map((e) => e.name)

describe('the statements a Postgres client is handed', () => {
  const pg = "import { Pool } from 'pg'\nconst pool = new Pool()\n"
  const js = "import postgres from 'postgres'\nconst sql = postgres(process.env.DATABASE_URL)\n"

  it('reads pg, typed and multi-line', () => {
    expect(tables(pg + "await pool.query('SELECT id FROM orders')")).toEqual(['orders'])
    expect(tables(pg + 'await pool.query<Row>(`\n  INSERT INTO public.line_items (order_id) VALUES ($1)`, [id])')).toEqual(['line_items'])
    expect(tables(pg + "await client.query('BEGIN')")).toEqual([])
  })

  it('reads a postgres.js tag whole, and claims no columns from it', () => {
    const text = js + 'await sql`SELECT id, total FROM orders WHERE customer_id = ${id} AND state = ${s}`'
    const [endpoint] = rawSqlJsEndpointsFromFile({ path: '/svc/q.ts', content: text }, '/svc')
    expect(endpoint).toMatchObject({ infraId: ORDERS, edgeType: 'CALLS', evidence: { confirmsOnly: true } })
    // A query names the columns it uses; it isn't the table's schema.
    expect(endpoint!.columns).toBeUndefined()
    expect(endpoint!.evidence).toMatchObject({ namedColumns: ['customer_id', 'id', 'state', 'total'] })
    const unread = (statement: string) => rawSqlJsEndpointsFromFile({ path: '/svc/q.ts', content: js + statement }, '/svc')[0]!.evidence.columnsUnread === true
    expect(unread('await sql`SELECT id FROM orders WHERE id IN ${sql(ids)}`')).toBe(false)
    for (const s of ['SELECT id FROM orders WHERE id = 1 ${more}', 'SELECT ${sql(columns)} FROM orders', 'UPDATE orders SET ${sql(row)}', 'SELECT id FROM orders WHERE total = ${sql`legacy_total`}']) expect(unread('await sql`' + s + '`'), s).toBe(true)
    // The join comes after a value: read whole, it names no single table, as production's text doesn't.
    expect(tables(js + 'await sql`SELECT ${cols} FROM orders JOIN items ON true`')).toEqual([])
    expect(tables(js + 'await sql`SELECT id FROM ${sql(table)}`')).toEqual([])
    expect(tables(js + 'const where = sql`AND id IN (1) from orders`')).toEqual([])
  })

  it('only confirms, whichever client runs it', () => {
    const own = { mysql: "import mysql from 'mysql2'\nconst pool = mysql.createPool({})\n", pg, both: "import mysql from 'mysql2'\n" + pg }
    for (const client of Object.values(own)) {
      const [endpoint] = rawSqlJsEndpointsFromFile({ path: '/svc/q.ts', content: client + "await pool.query('INSERT INTO orders (id, total) VALUES (1, 2)')" }, '/svc')
      expect(endpoint!.evidence.confirmsOnly).toBe(true)
      expect(endpoint!.columns).toBeUndefined()
      expect(endpoint!.evidence.namedColumns).toEqual(['id', 'total'])
    }
  })

  it('reads a tag only for a client that is one, and nothing without a client', () => {
    expect(tables(pg + 'gql`select id from orders`')).toEqual([])
    expect(tables("await pool.query('SELECT id FROM orders')")).toEqual([])
    // Calls over HTTP: its spans name no table, so the code's tables aren't claimed either.
    expect(tables("import { neon } from '@neondatabase/serverless'\nconst sql = neon(u)\nawait sql`SELECT id FROM orders`")).toEqual([])
  })
})

describe('a service on the graph', () => {
  let root: string
  let shop: string
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-pg-sql-'))
    shop = path.join(root, 'shop')
    await fs.cp(path.join(FIXTURE, 'shop'), shop, { recursive: true })
  })
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })
  const write = async (file: string, text: string) => {
    await fs.mkdir(path.dirname(path.join(shop, file)), { recursive: true })
    await fs.writeFile(path.join(shop, file), text)
  }
  // The fixture itself doesn't say where it starts.
  const start = async () => write('package.json', JSON.stringify({ name: 'shop', version: '1.0.0', scripts: { start: 'node server.js', 'fix-orders': 'node fix-orders.js' }, dependencies: { pg: '8.23.1' } }))
  async function extracted(): Promise<NeatGraph> {
    const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    await extractFromDirectory(graph, shop)
    return graph
  }
  async function traffic(graph: NeatGraph, edit = (x: string) => x): Promise<void> {
    const text = edit((await fs.readFile(path.join(FIXTURE, 'healthy.otlp.ndjson'), 'utf8')).replaceAll('__SHOP__', shop))
    for (const line of text.trim().split('\n')) {
      for (const span of parseOtlpRequest(JSON.parse(line) as never)) await handleSpan({ graph, errorsPath: path.join(root, 'errors.ndjson'), scanPath: shop }, span)
    }
  }
  const edges = (graph: NeatGraph, provenance: string, target = ORDERS) =>
    graph.mapEdges((_id, e) => e).filter((e) => e.provenance === provenance && e.target === target).map((e) => e.source)
  const about = (graph: NeatGraph, target = ORDERS) =>
    computeDivergences(graph).divergences.filter((d) => d.target === target).map((d) => [d.type, d.source])

  it('reports neither half of one access seen at two grains', async () => {
    await start()
    const graph = await extracted()
    await traffic(graph)
    expect(edges(graph, 'EXTRACTED')).toEqual(['file:shop:lib/db.js'])
    expect(edges(graph, 'OBSERVED')).toEqual(['service:shop'])
    expect(about(graph)).toEqual([])
  })

  it('still reports a table production calls and the code never names', async () => {
    const graph = await extracted()
    await traffic(graph, (x) => x.replaceAll('FROM orders', 'FROM refunds'))
    // The statement in the code only confirms: not having seen `orders` yet is no finding.
    expect(about(graph)).toEqual([])
    expect(about(graph, 'infra:sql-table:refunds')).toEqual([['missing-extracted', 'service:shop']])
  })

  it("does not take another service's traffic for this one's", async () => {
    const graph = await extracted()
    await traffic(graph, (x) => x.replaceAll('"stringValue":"shop"', '"stringValue":"billing"').replaceAll(shop, '/other'))
    expect(edges(graph, 'OBSERVED')).toEqual(['service:billing'])
    expect(about(graph)).toEqual([['missing-extracted', 'service:billing']])
  })

  it('keeps a declaration in the same file, which is reported when unseen', async () => {
    await fs.appendFile(path.join(shop, 'lib/db.js'), "\nconst { pgTable, serial } = require('drizzle-orm/pg-core')\nexports.orders = pgTable('orders', { id: serial('id') })\n")
    expect(about(await extracted())).toEqual([['missing-observed', 'file:shop:lib/db.js']])
  })

  it('reads no statement in a test', async () => {
    await fs.mkdir(path.join(shop, 'test'))
    await fs.rename(path.join(shop, 'lib/db.js'), path.join(shop, 'test/db.js'))
    await fs.writeFile(path.join(shop, 'test/run.js'), "const { pool } = require('./db')\npool.query('SELECT id FROM orders')\n")
    expect(edges(await extracted(), 'EXTRACTED')).toEqual([])
  })

  it('says a table went quiet, once its service-level traffic is stale', async () => {
    await start()
    const graph = await extracted()
    await traffic(graph)
    graph.forEachEdge((id, e) => { if (e.provenance === 'OBSERVED' && e.target === ORDERS) graph.setEdgeAttribute(id, 'provenance', 'STALE') })
    expect(about(graph)).toEqual([['missing-observed', 'file:shop:lib/db.js']])
  })

  describe('a table only code nobody runs in production names', () => {
    const items = "const { Pool } = require('pg')\nconst pool = new Pool({ connectionString: process.env.DATABASE_URL })\nexports.listOrders = () => pool.query('SELECT id FROM items')\n"
    const once = (sql: string) => `const { Pool } = require('pg')\nnew Pool().query(${JSON.stringify(sql)})\n`

    it.each([
      ['no other file', null, ''],
      ['a backfill script', 'scripts/backfill.js', once('UPDATE orders SET total = 0')],
      ['a migration', 'migrations/001_init.js', once('CREATE TABLE orders (id int)')],
      ['a seed file', 'db/seed.js', once('INSERT INTO orders (id) VALUES (1)')],
    ])('is still reported with %s', async (_what, file, text) => {
      await write('lib/db.js', items)
      if (file) await write(file, text)
      for (const known of [false, true]) {
        if (known) await start()
        const graph = await extracted()
        await traffic(graph)
        expect(about(graph)).toEqual([['missing-extracted', 'service:shop']])
      }
    })

    it('is still reported when the script has an ordinary name, once the start command says what runs', async () => {
      await write('lib/db.js', items)
      await write('fix-orders.js', once('UPDATE orders SET total = 0'))
      await start()
      const graph = await extracted()
      await traffic(graph)
      expect(edges(graph, 'EXTRACTED')).toEqual(['file:shop:fix-orders.js'])
      expect(about(graph)).toEqual([['missing-extracted', 'service:shop']])
    })

    it.each([
      ['a file nothing imports', 'lib/admin.js', once('DELETE FROM orders'), items],
      ['an export nobody uses, in a file the app imports', 'lib/stats.js', "const { Pool } = require('pg')\nconst pool = new Pool()\nexports.count = () => pool.query('SELECT count(*) FROM items')\nexports.unused = () => pool.query('SELECT id FROM orders')\n", items + "const { count } = require('./stats')\nexports.count = count\n"],
    ])("is reported when only %s names it, and NEAT says when it can't tell", async (_what, file, text, db) => {
      await write('lib/db.js', db)
      await write(file, text)
      for (const known of [false, true]) {
        if (known) await start()
        const graph = await extracted()
        await traffic(graph)
        const found = computeDivergences(graph).divergences.filter((d) => d.target === ORDERS)
        expect(found.map((d) => [d.type, d.source, 'cannotTell' in d && d.cannotTell === true])).toEqual([['missing-extracted', 'service:shop', !known]])
        if (!known) {
          expect(found[0]!.reason).toContain("can't tell where the service starts")
          expect(`${found[0]!.reason} ${found[0]!.recommendation}`).not.toMatch(/static analysis|not (?:in|declared in) (?:the )?code/)
        }
      }
    })

    it('is explained when what the start command runs reaches it', async () => {
      await start()
      const graph = await extracted()
      await traffic(graph)
      expect(about(graph)).toEqual([])
    })
  })

  it('follows an import to the file that makes the client', async () => {
    await write('lib/db.js', "const { Pool } = require('pg')\nconst pool = new Pool()\nmodule.exports = { pool, query: (text, values) => pool.query(text, values) }\n")
    await write('tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['./*'] } } }))
    const sources: Record<string, string> = {
      'a.js': "const { pool } = require('./lib/db')\nexports.f = () => pool.query('SELECT id FROM a_table')\n",
      'b.js': "const { query } = require('./lib/db')\nexports.f = () => query('SELECT id FROM b_table WHERE id = $1', [1])\n",
      'c.ts': "import * as db from '@/lib/db'\nexport const f = async () => (await db.pool.connect()).query('DELETE FROM c_table')\n",
      // Not the client: another receiver, text that is no statement, and a module that makes none.
      'd.js': "const { pool } = require('./lib/db')\nexports.f = (http) => [http.query('SELECT id FROM d_table'), pool.query('a note from d_table')]\n",
      'e.js': "const { pool } = require('./lib/other')\nexports.f = () => pool.query('SELECT id FROM e_table')\n",
      'lib/other.js': 'exports.pool = {}\n',
    }
    for (const [file, text] of Object.entries(sources)) await write(file, text)
    const graph = await extracted()
    const read = (t: string) => edges(graph, 'EXTRACTED', `infra:sql-table:${t}`)
    expect(read('a_table')).toEqual(['file:shop:a.js'])
    expect(read('b_table')).toEqual(['file:shop:b.js'])
    expect(read('c_table')).toEqual(['file:shop:c.ts'])
    expect([graph.hasNode('infra:sql-table:d_table'), graph.hasNode('infra:sql-table:e_table')]).toEqual([false, false])
  })
})
