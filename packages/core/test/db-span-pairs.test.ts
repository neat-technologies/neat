import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { MultiDirectedGraph } from 'graphology'
import { Provenance, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import {
  dbStatementKey,
  handleSpan,
  resetDbSpanPairs,
  resetParentSpanCache,
  type IngestContext,
} from '../src/ingest.js'
import { parseOtlpRequest, type OtlpTracesRequest, type ParsedSpan } from '../src/otel.js'

// #2270. An ORM instrumentation over its driver's makes two CLIENT spans for one
// query. The spans here are real captures (fixtures/db-span-pairs/*-app.*):
//   knex-pg: @opentelemetry/instrumentation-knex 0.71.0 over instrumentation-pg
//     0.80.0, knex 3.3.0, pg 8.23.1. The knex span is the pg span's parent.
//   sqlalchemy-psycopg: opentelemetry-instrumentation-sqlalchemy and -psycopg
//     0.67b2, SQLAlchemy 2.1.10, psycopg 3.3.11. The two are siblings.

const FIXTURE = fileURLToPath(new URL('./fixtures/db-span-pairs/', import.meta.url))
// Loaded with ingest redaction off: these tests pick spans out by their statement
// text, which redaction masks. The pairing reads a key taken before masking, so
// it is the same either way; ingest-redaction-edges.test.ts replays these same
// captures with redaction on and checks the graph doesn't move.
const load = (f: string): ParsedSpan[] =>
  parseOtlpRequest(JSON.parse(readFileSync(path.join(FIXTURE, f), 'utf8')) as OtlpTracesRequest, { redact: false })
const KNEX = load('knex-pg.otlp.json')
const SQLALCHEMY = load('sqlalchemy-psycopg.otlp.json')

const DB = 'database:postgresql:127.0.0.1'
const USERS = 'infra:sql-table:users'

let dir: string
let g: NeatGraph
let ctx: IngestContext

beforeEach(async () => {
  resetParentSpanCache()
  resetDbSpanPairs()
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-2270-dbpair-'))
  g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  ctx = { graph: g, errorsPath: path.join(dir, 'errors.ndjson') }
})

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

async function ingest(spans: ParsedSpan[]): Promise<void> {
  for (const s of spans) await handleSpan(ctx, s)
}

function observedErrors(target: string): number {
  let n = 0
  g.forEachEdge((_e, a) => {
    const edge = a as GraphEdge
    if (edge.provenance === Provenance.OBSERVED && edge.target === target) n += edge.signal?.errorCount ?? 0
  })
  return n
}

function observedEdge(target: string): GraphEdge {
  let found: GraphEdge | undefined
  g.forEachEdge((_e, a) => {
    const edge = a as GraphEdge
    if (edge.provenance === Provenance.OBSERVED && edge.target === target) found = edge
  })
  return found!
}

function observedCalls(target: string): number {
  let n = 0
  g.forEachEdge((_e, a) => {
    const edge = a as GraphEdge
    if (edge.provenance === Provenance.OBSERVED && edge.target === target) n += edge.callCount ?? 0
  })
  return n
}

const stmt = (s: ParsedSpan): string | undefined =>
  (s.attributes['db.query.text'] ?? s.attributes['db.statement']) as string | undefined
const byStatement = (spans: ParsedSpan[], scope: 'knex' | 'pg', text: string): ParsedSpan[] =>
  spans.filter((s) => s.kind === 3 && stmt(s) === text && ('knex.version' in s.attributes) === (scope === 'knex'))
const clone = (s: ParsedSpan, over: Partial<ParsedSpan> & { attributes?: ParsedSpan['attributes'] }): ParsedSpan => ({
  ...s,
  ...over,
  attributes: { ...s.attributes, ...(over.attributes ?? {}) },
})

const KNEX_SELECT = 'select "id", "name" from "users" where "id" = ?'
const PG_SELECT = 'select "id", "name" from "users" where "id" = $1'
const COUNT = 'SELECT count(*) FROM users'

describe('the captured spans', () => {
  it('nest pg under knex, with knex writing ? where pg writes $1 for the same query', () => {
    const [knexSelect] = byStatement(KNEX, 'knex', KNEX_SELECT)
    const pgChild = KNEX.find((s) => s.parentSpanId === knexSelect!.spanId)!
    expect(stmt(pgChild)).toBe(PG_SELECT)
    expect(pgChild.dbSystem).toBe('postgresql')
    expect(knexSelect!.dbSystem).toBe('postgresql')
    expect(dbStatementKey(PG_SELECT)).toBe(KNEX_SELECT)
    // knex names the table; pg carries the connection.
    expect(knexSelect!.attributes['db.collection.name']).toBe('users')
    expect(pgChild.attributes['server.address']).toBe('127.0.0.1')
  })

  it('export the child before its parent', () => {
    const [knexSelect] = byStatement(KNEX, 'knex', KNEX_SELECT)
    const order = KNEX.map((s) => s.spanId)
    const pgChild = KNEX.find((s) => s.parentSpanId === knexSelect!.spanId)!
    expect(order.indexOf(pgChild.spanId)).toBeLessThan(order.indexOf(knexSelect!.spanId))
  })

  it('leave SQLAlchemy and psycopg as siblings with byte-identical statements', () => {
    const pairs = SQLALCHEMY.filter((s) => stmt(s) === 'SELECT count(*) FROM users')
    expect(pairs).toHaveLength(4)
    expect(new Set(pairs.map((s) => s.parentSpanId)).size).toBe(1)
    expect(pairs.every((s) => !pairs.some((p) => p.spanId === s.parentSpanId))).toBe(true)
  })
})

describe('a database span nested in one for the same statement', () => {
  it('counts the knex-over-pg capture once per query, with columns from both', async () => {
    await ingest(KNEX)
    // pg.connect + select version() + two selects + two counts.
    expect(observedCalls(DB)).toBe(6)
    // The two selects and the two counts, once each.
    expect(observedCalls(USERS)).toBe(4)
    const table = g.getNodeAttributes(USERS) as { columns?: Array<{ name: string }> }
    expect(table.columns?.map((c) => c.name).sort()).toEqual(['id', 'name'])
  })

  it('counts the same whichever order and batch the spans arrive in', async () => {
    const half = Math.floor(KNEX.length / 2)
    // Parents first, in a later "batch" than their children, then reversed.
    await ingest([...KNEX].reverse().slice(0, half))
    await ingest([...KNEX].reverse().slice(half))
    expect(observedCalls(DB)).toBe(6)
    expect(observedCalls(USERS)).toBe(4)
  })

  it('counts two sibling identical queries twice', async () => {
    const counts = byStatement(KNEX, 'pg', COUNT)
    expect(counts).toHaveLength(2)
    const server = KNEX.find((s) => s.kind === 2)!
    await ingest(counts.map((s) => clone(s, { parentSpanId: server.spanId })))
    expect(observedCalls(DB)).toBe(2)
    expect(observedCalls(USERS)).toBe(2)
  })

  it('counts the SQLAlchemy and psycopg siblings twice: they are not nested', async () => {
    await ingest(SQLALCHEMY.filter((s) => stmt(s) === COUNT))
    expect(observedCalls(DB)).toBe(4)
  })

  it('counts a parent and child with different statements twice', async () => {
    const [knexSelect] = byStatement(KNEX, 'knex', KNEX_SELECT)
    const version = byStatement(KNEX, 'pg', 'select version();')[0]!
    await ingest([clone(version, { parentSpanId: knexSelect!.spanId }), knexSelect!])
    expect(observedCalls(DB)).toBe(2)
  })

  it('counts a parent and child with different statements twice with ingest redaction on (#2384)', async () => {
    // Two queries that differ only in a literal mask to the same text; the
    // pairing must still read them as different queries, from the key parse
    // took before masking.
    const body = JSON.parse(readFileSync(path.join(FIXTURE, 'knex-pg.otlp.json'), 'utf8')) as OtlpTracesRequest
    const wire = body.resourceSpans!.flatMap((rs) => rs.scopeSpans!.flatMap((ss) => ss.spans!))
    const statementAttr = (s: (typeof wire)[number]) => s.attributes!.find((a) => a.key === 'db.statement' || a.key === 'db.query.text')!
    const knexWire = wire.find((s) => statementAttr(s)?.value?.stringValue === KNEX_SELECT)!
    const versionWire = wire.find((s) => s.attributes?.some((a) => (a.key === 'db.statement' || a.key === 'db.query.text') && a.value?.stringValue === 'select version();'))!
    versionWire.parentSpanId = knexWire.spanId
    statementAttr(knexWire).value = { stringValue: 'select "id" from "users" where "id" = 1' }
    statementAttr(versionWire).value = { stringValue: 'select "id" from "users" where "id" = 2' }
    const parsed = parseOtlpRequest(body, { redact: true })
    const pick = (id: string | undefined) => parsed.find((s) => s.spanId === id)!
    const [version, knexSelect] = [pick(versionWire.spanId), pick(knexWire.spanId)]
    const masked = (s: ParsedSpan) => s.attributes['db.statement'] ?? s.attributes['db.query.text']
    expect(masked(version)).toBe(masked(knexSelect))
    await ingest([version, knexSelect])
    expect(observedCalls(DB)).toBe(2)
  })

  it('never collapses into a non-database parent', async () => {
    const server = KNEX.find((s) => s.kind === 2)!
    const version = byStatement(KNEX, 'pg', 'select version();')[0]!
    expect(version.parentSpanId).toBe(server.spanId)
    // An HTTP CLIENT span carrying the same text as an attribute is still not a database span.
    const httpParent = clone(server, {
      kind: 3,
      attributes: { 'http.request.method': 'POST', 'server.address': '127.0.0.1', 'db.query.text': 'select version();' },
    })
    await ingest([server, httpParent, clone(version, { parentSpanId: httpParent.spanId })])
    expect(observedCalls(DB)).toBe(1)
  })

  it('takes one child per parent, so a retried query counts twice', async () => {
    const [knexSelect] = byStatement(KNEX, 'knex', KNEX_SELECT)
    const pgChild = KNEX.find((s) => s.parentSpanId === knexSelect!.spanId)!
    await ingest([knexSelect!, pgChild, clone(pgChild, { spanId: 'retry000000000001' })])
    expect(observedCalls(DB)).toBe(2)
  })

  it('counts a chain of three nested same-statement spans once, in any order', async () => {
    const [knexSelect] = byStatement(KNEX, 'knex', KNEX_SELECT)
    const pgChild = KNEX.find((s) => s.parentSpanId === knexSelect!.spanId)!
    const leaf = clone(pgChild, { spanId: 'leaf000000000001', parentSpanId: pgChild.spanId })
    for (const order of [
      [leaf, pgChild, knexSelect!],
      [knexSelect!, pgChild, leaf],
      [pgChild, knexSelect!, leaf],
    ]) {
      resetDbSpanPairs()
      g.clear()
      await ingest(order)
      expect(observedCalls(DB)).toBe(1)
    }
  })

  it('takes the table from the second span when the counted one resolved none', async () => {
    const [knexSelect] = byStatement(KNEX, 'knex', KNEX_SELECT)
    const pgChild = KNEX.find((s) => s.parentSpanId === knexSelect!.spanId)!
    // A joined statement degrades to no table; knex still names its collection.
    const join = 'select "users"."id" from "users" join "orders" on "orders"."user_id" = "users"."id"'
    const child = clone(pgChild, { dbTable: undefined, dbColumns: [], attributes: { 'db.query.text': join } })
    const parent = clone(knexSelect!, { attributes: { 'db.query.text': join } })
    expect(parent.dbTable).toBe('users')
    await ingest([child, parent])
    expect(observedCalls(DB)).toBe(1)
    expect(observedCalls(USERS)).toBe(1)
  })

  it('does not pair across services', async () => {
    const [knexSelect] = byStatement(KNEX, 'knex', KNEX_SELECT)
    const pgChild = KNEX.find((s) => s.parentSpanId === knexSelect!.spanId)!
    await ingest([pgChild, clone(knexSelect!, { service: 'other-service' })])
    expect(observedCalls(DB)).toBe(2)
  })
})

describe('an error on either span of a nested pair', () => {
  const pair = (): { parent: ParsedSpan; child: ParsedSpan } => {
    const [parent] = byStatement(KNEX, 'knex', KNEX_SELECT)
    return { parent: parent!, child: KNEX.find((s) => s.parentSpanId === parent!.spanId)! }
  }
  const failing = (s: ParsedSpan): ParsedSpan =>
    clone(s, { statusCode: 2, exception: { type: 'KnexTimeoutError', message: 'Defined query timeout of 1ms exceeded' } })

  it('lands on the counted edges when the child is counted clean and the parent errors', async () => {
    const { parent, child } = pair()
    await ingest([child, failing(parent)])
    expect(observedCalls(DB)).toBe(1)
    expect(observedErrors(DB)).toBe(1)
    expect(observedCalls(USERS)).toBe(1)
    expect(observedErrors(USERS)).toBe(1)
    const edge = observedEdge(DB)
    expect(edge.signal?.lastError?.exceptionType).toBe('KnexTimeoutError')
    expect(edge.signal?.lastErrorAt).toBeDefined()
    expect(edge.callCount).toBe(1)
  })

  it('lands on the counted edges when the parent is counted clean and the child errors', async () => {
    const { parent, child } = pair()
    await ingest([parent, failing(child)])
    expect(observedCalls(DB)).toBe(1)
    expect(observedErrors(DB)).toBe(1)
    expect(observedCalls(USERS)).toBe(1)
    expect(observedErrors(USERS)).toBe(1)
  })

  it('counts one error when both spans error, in either order', async () => {
    const { parent, child } = pair()
    for (const order of [
      [failing(child), failing(parent)],
      [failing(parent), failing(child)],
    ]) {
      resetDbSpanPairs()
      g.clear()
      await ingest(order)
      expect(observedCalls(DB)).toBe(1)
      expect(observedErrors(DB)).toBe(1)
      expect(observedErrors(USERS)).toBe(1)
    }
  })

  it('adds nothing when the counted span errored and the second is clean', async () => {
    const { parent, child } = pair()
    await ingest([failing(child), parent])
    expect(observedCalls(DB)).toBe(1)
    expect(observedErrors(DB)).toBe(1)
  })

  it('marks a table minted from the second span as failing when the call failed', async () => {
    const { parent, child } = pair()
    const join = 'select "users"."id" from "users" join "orders" on "orders"."user_id" = "users"."id"'
    const c = failing(clone(child, { dbTable: undefined, dbColumns: [], attributes: { 'db.query.text': join } }))
    await ingest([c, clone(parent, { attributes: { 'db.query.text': join } })])
    expect(observedCalls(USERS)).toBe(1)
    expect(observedErrors(USERS)).toBe(1)
    expect(observedErrors(DB)).toBe(1)
  })
})

describe('dbStatementKey', () => {
  it('reads numbered placeholders as ? and changes nothing else', () => {
    expect(dbStatementKey('a = $1 and b = $12')).toBe('a = ? and b = ?')
    expect(dbStatementKey('SELECT 1;')).not.toBe(dbStatementKey('SELECT 1'))
    expect(dbStatementKey('SELECT  1')).not.toBe(dbStatementKey('SELECT 1'))
    expect(dbStatementKey('select $$x$$')).toBe('select $$x$$')
  })
})
