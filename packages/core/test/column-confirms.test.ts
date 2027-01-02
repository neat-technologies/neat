import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import type { GraphEdge, GraphNode } from '@neat.is/types'
import { computeDivergences } from '../src/divergences.js'
import { extractFromDirectory } from '../src/extract.js'
import { columnsFromSqlStatement, namesInSqlStatement } from '../src/identity/sql-table.js'
import type { NeatGraph } from '../src/graph.js'
import { handleSpan } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'

// The columns a SQL statement names settle a column production touched, and are never reported themselves
// (divergence-query.md section 5c-1, #2716). On the captured requests of the two SQL fixtures.

const ORDERS = 'infra:sql-table:orders'

describe('the names in a statement', () => {
  const names = (sql: string) => namesInSqlStatement(sql)

  it('are read wherever they stand, and nothing else is', () => {
    expect(names('SELECT o.id, total AS amount, lower("note") FROM shop.orders o WHERE paid_at IS NOT NULL AND o.kind = \'old_kind\' GROUP BY region ORDER BY created_at DESC LIMIT $1')).toEqual({
      names: ['created_at', 'id', 'kind', 'note', 'paid_at', 'region', 'total'], perhaps: ['by'], whole: true,
    })
    expect(names('INSERT INTO orders (id, `total`) VALUES (?, ?) ON DUPLICATE KEY UPDATE total = ?')).toMatchObject({ whole: true, names: expect.arrayContaining(['id', 'total']) })
    expect(names("INSERT INTO orders (id, total) VALUES ($1, now()), ($2, 3) ON CONFLICT (id) DO UPDATE SET total = $3, seen = true")).toMatchObject({ whole: true, names: expect.arrayContaining(['id', 'seen', 'total']) })
    expect(names('UPDATE orders SET total = $1::numeric, kind = coalesce($2, kind) WHERE id IN ($3, $4) AND paid_at BETWEEN $5 AND $6')).toEqual({ names: ['id', 'kind', 'paid_at', 'total'], perhaps: ['between', 'set', 'update'], whole: true })
    expect(names('SELECT count(*), total * 2 FROM orders -- legacy_total')).toEqual({ names: ['total'], perhaps: [], whole: true })
  })

  it.each([
    ["SELECT id FROM orders WHERE created_at > DATE '2027-01-01'", 'date'],
    ["SELECT id FROM orders WHERE created_at > TIMESTAMP '2027-01-01'", 'timestamp'],
    ["SELECT id FROM orders WHERE created_at > now() - INTERVAL '1 day'", 'interval'],
    ['SELECT id FROM orders WHERE created_at > now() - INTERVAL 1 DAY', 'day'],
    ['UPDATE orders SET seen_at = CURRENT_TIMESTAMP', 'current_timestamp'],
    ['SELECT id FROM orders WHERE due = current_date AND owner = current_user', 'current_date'],
    ['SELECT id FROM orders ORDER BY id DESC NULLS LAST', 'nulls'],
    ['SELECT id FROM orders ORDER BY id DESC NULLS FIRST', 'first'],
    ['INSERT INTO orders (id) VALUES ($1) ON CONFLICT DO NOTHING', 'nothing'],
    ['SELECT id FROM orders ORDER BY id FETCH FIRST 10 ROWS ONLY', 'rows'],
    ["SELECT id FROM orders WHERE created_at AT TIME ZONE 'UTC' > $1", 'zone'],
    ['SELECT id FROM orders WHERE extract(year FROM created_at) = 2027', 'year'],
    ['SELECT id FROM orders WHERE timestampdiff(MINUTE, created_at, paid_at) > 5', 'minute'],
    ['SELECT id FROM orders WHERE id = $1 FOR UPDATE SKIP LOCKED', 'locked'],
    ['INSERT INTO orders (id) VALUES (?) ON DUPLICATE KEY UPDATE id = id', 'key'],
    ['SELECT date FROM orders', 'date'],
    // Not on any list: no column stands before a string, or after DESC.
    ["SELECT id FROM orders WHERE at_ip = INET '10.0.0.1'", 'inet'],
    ['SELECT id FROM orders ORDER BY id DESC SOMEDAY', 'someday'],
  ])('may be SQL\'s own words, as in %s', (sql, name) => {
    expect(names(sql).names).not.toContain(name)
    expect(names(sql).perhaps).toContain(name)
  })

  it.each([
    ['SELECT o.date FROM orders o', 'date'],
    ['SELECT "date" FROM orders', 'date'],
    ['SELECT `interval` FROM orders', 'interval'],
    ['SELECT id FROM orders WHERE orders.first = $1', 'first'],
    ['SELECT shop.orders.timestamp FROM shop.orders', 'timestamp'],
    ['INSERT INTO orders (id, "rows") VALUES ($1, $2)', 'rows'],
    ['SELECT o.year, o."offset" FROM orders o', 'offset'],
  ])('are surely a column when quoted or after their table, as in %s', (sql, name) => {
    expect(names(sql).names).toContain(name)
    expect(names(sql).perhaps).not.toContain(name)
  })

  it.each([
    ['SELECT total FROM a, b', ['total']],
    ['SELECT total FROM a x, b AS y WHERE x.id = y.ref', ['id', 'ref', 'total']],
    ['SELECT total FROM date d, b', ['total']],
    ['SELECT total FROM shop.a, shop.b, "c" WHERE paid', ['paid', 'total']],
    ['SELECT total FROM (SELECT id, kind FROM a, b WHERE seen) s, c', ['id', 'kind', 'seen', 'total']],
    ['SELECT total FROM a, (SELECT id, kind FROM b) s, c ORDER BY region', ['id', 'kind', 'region', 'total']],
    ['SELECT total FROM (a, b), c', ['total']],
    ['SELECT total FROM generate_series(1, 5) g, b', ['total']],
    ['SELECT total FROM a JOIN b ON a.id = b.ref, c', ['id', 'ref', 'total']],
    ['DELETE FROM a USING b, c WHERE a.id = b.ref', ['id', 'ref']],
    // And where the tables end, a comma brings a column again.
    ['SELECT id FROM a ORDER BY b, c', ['b', 'c', 'id']],
    ['SELECT id FROM a GROUP BY b, c HAVING d > 1', ['b', 'c', 'd', 'id']],
    ['SELECT id, (SELECT max(seen) FROM a), total FROM b', ['id', 'seen', 'total']],
    ['SELECT extract(year FROM created_at), total FROM a', ['total']],
    ['SELECT a IS DISTINCT FROM b, c FROM t', ['a', 'b', 'c']],
    ['UPDATE a SET b = 1, c = 2 WHERE d', ['b', 'c', 'd']],
    ['UPDATE a, x SET b = 1, c = 2', ['b', 'c']],
    ['INSERT INTO t (id) SELECT id FROM a ON DUPLICATE KEY UPDATE b = 1, c = 2', ['b', 'c', 'id']],
    ['INSERT INTO t (id, b) SELECT id, b FROM a ON CONFLICT (id) DO UPDATE SET b = 1, c = 2', ['b', 'c', 'id']],
  ])('tell a table in a list from a column, as in %s', (sql, columns) => {
    expect(names(sql).names).toEqual(columns)
  })

  it('leave out the type a value is cast to, as production\'s are read', () => {
    expect(columnsFromSqlStatement('SELECT id FROM orders WHERE ($1::bigint IS NULL OR id < $2::bigint) AND kind::text = ANY($3::text[])')).toEqual(['id', 'kind'])
  })

  it.each([
    'SELECT * FROM orders',
    'SELECT id, * FROM orders',
    'SELECT o.* FROM orders o',
    'DELETE FROM orders WHERE id = 1 RETURNING *',
    'INSERT INTO orders VALUES ($1, $2)',
    'INSERT INTO orders SET ?',
    'UPDATE orders SET ? WHERE id = ?',
    'SELECT ?? FROM orders',
    'SELECT id FROM orders WHERE id = $1 AND $2',
    'SELECT id FROM orders ORDER BY $1',
    'INSERT INTO orders ($1) VALUES ($2)',
  ])('are not all the columns of %s', (sql) => {
    expect(names(sql).whole).toBe(false)
  })

  it('takes time in line with the text, whatever is in it', () => {
    for (const part of ['/*', "'", '"', 'a.', '(', 'a ', '$1,', '?']) {
      const started = performance.now()
      names(`SELECT id FROM orders WHERE ${part.repeat(40_000)}`)
      expect(performance.now() - started, part).toBeLessThan(5_000)
    }
  })
})

describe.each([
  { db: 'mysql', driver: "const pool = require('mysql2/promise').createPool(process.env.DATABASE_URL)\n" },
  { db: 'pg', driver: "const { Pool } = require('pg')\nconst pool = new Pool({ connectionString: process.env.DATABASE_URL })\n" },
])('a column production touched on a table only $db statements name', ({ db, driver }) => {
  const FIXTURE = path.join(__dirname, 'fixtures', `otel-node-${db}-table`)
  let root: string
  let shop: string
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-columns-')))
    shop = path.join(root, 'shop')
    await fs.cp(path.join(FIXTURE, 'shop'), shop, { recursive: true })
    await write('package.json', JSON.stringify({ name: 'shop', version: '1.0.0', scripts: { start: 'node server.js' }, dependencies: { pg: '8.23.1', mysql: '2.18.1', mysql2: '3.11.0' } }))
  })
  afterEach(() => fs.rm(root, { recursive: true, force: true }))
  const write = async (file: string, text: string) => {
    await fs.mkdir(path.dirname(path.join(shop, file)), { recursive: true })
    await fs.writeFile(path.join(shop, file), text)
  }
  /** The app's own statements, and the request captured with `legacy_total` read beside the id. */
  async function columns(statements: string, touched = 'legacy_total'): Promise<[string, string, boolean][]> {
    await write('lib/db.js', `${driver}exports.listOrders = async (cond, rows) => {\n${statements}\n}\n`)
    const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    await extractFromDirectory(graph, shop)
    const text = (await fs.readFile(path.join(FIXTURE, 'healthy.otlp.ndjson'), 'utf8')).replaceAll('__SHOP__', shop).replaceAll(/SELECT id(?:, total)? FROM orders/g, `SELECT id, ${touched} FROM orders`)
    for (const line of text.trim().split('\n')) {
      for (const span of parseOtlpRequest(JSON.parse(line) as never)) await handleSpan({ graph, errorsPath: path.join(root, 'errors.ndjson'), scanPath: shop }, span)
    }
    return computeDivergences(graph).divergences.flatMap((d) => ('column' in d && d.column && d.target === ORDERS ? [[d.type, d.column, 'cannotTell' in d && d.cannotTell === true]] : []))
  }
  const LEGACY = (cannotTell: boolean) => [['missing-extracted', 'legacy_total', cannotTell]]
  // The MySQL request also inserts a total.
  const own = "await pool.query('UPDATE orders SET total = 1 WHERE id = 2')"

  it('is reported when no statement names it, and a statement\'s own unseen column never is', async () => {
    expect(await columns(`${own}\nawait pool.query('SELECT id, never_read FROM orders ORDER BY created_at')`)).toEqual(LEGACY(false))
  })

  it('is settled by a statement that names it, wherever in the text, and in any file the app runs', async () => {
    expect(await columns(`${own}\nawait pool.query('SELECT id FROM orders ORDER BY legacy_total LIMIT 5')`)).toEqual([])
    await write('lib/more.js', `${driver}exports.f = () => pool.query('SELECT legacy_total FROM orders')\n`)
    expect(await columns(`${own}\nreturn require('./more').f()`)).toEqual([])
  })

  it.each([
    ['reads every column', "await pool.query('SELECT * FROM orders')"],
    ['writes every column', "await pool.query('INSERT INTO orders VALUES (1, 2)')"],
    ['ends in text made as it runs', "await pool.query('SELECT id FROM orders WHERE ' + cond)"],
    ['holds text made as it runs', 'await pool.query(`SELECT id FROM orders WHERE ${cond}`)'],
    ['is added to later', "let q = 'SELECT id FROM orders'\nif (cond) q += ' ORDER BY ' + cond\nawait pool.query(q)"],
    ['is set in two places', "let q = 'SELECT legacy_total FROM orders'\nif (cond) q = 'SELECT id FROM orders'\nawait pool.query(q)"],
  ])("can't be told when a statement %s", async (_what, statement) => {
    expect(await columns(`${own}\n${statement}`)).toEqual(LEGACY(true))
  })

  it("isn't settled by a word of SQL, and is by the same word written as a name", async () => {
    const said = (sql: string, touched: string) => columns(`${own}\nawait pool.query(${JSON.stringify(sql)})`, touched)
    expect(await said("SELECT id FROM orders WHERE created_at > DATE '2027-01-01'", 'date')).toEqual([['missing-extracted', 'date', true]])
    expect(await said('SELECT o.date FROM orders o', 'date')).toEqual([])
    expect(await said('SELECT id FROM orders ORDER BY id DESC NULLS LAST', 'last')).toEqual([['missing-extracted', 'last', true]])
    // A word no statement has is a warning like any other column.
    expect(await said('SELECT id FROM orders ORDER BY id', 'date')).toEqual([['missing-extracted', 'date', false]])
  })

  it('is not settled by a script the app never runs', async () => {
    await write('fix-orders.js', `${driver}pool.query('UPDATE orders SET legacy_total = 0')\npool.query('SELECT * FROM orders')\n`)
    expect(await columns(own)).toEqual(LEGACY(false))
  })
})
