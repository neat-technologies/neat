import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import { MultiDirectedGraph } from 'graphology'
import type { GraphEdge, GraphNode } from '@neat.is/types'
import { handleSpan, type IngestContext } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'
import type { NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { expandNode, getTransitiveDependencies, relate } from '../src/traverse.js'
import { computeDivergences } from '../src/divergences.js'
interface Span {
  service: string
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind: number
  attributes: Record<string, string | number>
  ok?: boolean
}
const hex = (v: string, n: number) => Buffer.from(v).toString('hex').padEnd(n, '0').slice(0, n)

async function send(ctx: IngestContext, sp: Span): Promise<void> {
  const body = {
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: sp.service } }] },
        scopeSpans: [
          {
            spans: [
              {
                traceId: hex(sp.traceId, 32),
                spanId: hex(sp.spanId, 16),
                ...(sp.parentSpanId ? { parentSpanId: hex(sp.parentSpanId, 16) } : {}),
                name: sp.name,
                kind: sp.kind,
                startTimeUnixNano: '1765400000000000000',
                endTimeUnixNano: '1765400000010000000',
                attributes: Object.entries(sp.attributes).map(([key, v]) => ({
                  key,
                  value: typeof v === 'number' ? { intValue: String(v) } : { stringValue: v },
                })),
                status: sp.ok ? {} : { code: 2 },
              },
            ],
          },
        ],
      },
    ],
  }
  for (const span of parseOtlpRequest(body as never)) await handleSpan(ctx, span)
}

// One request through the shop. With the database down every span errors; with it
// up the pg call and both handlers succeed.
async function request(ctx: IngestContext, i: number, dbUp = false): Promise<void> {
  const t = `trace${i}`
  const ok = dbUp
  await send(ctx, {
    service: 'service-b', traceId: t, spanId: `db${i}`, parentSpanId: `bsrv${i}`, name: 'pg.query:SELECT shop', kind: 3, ok,
    attributes: {
      'db.system': 'postgresql', 'db.name': 'shop', 'db.user': 'postgres', 'db.statement': 'SELECT * FROM items',
      'db.connection_string': 'postgresql://localhost:5432/shop', 'net.peer.name': 'localhost', 'net.peer.port': 5432,
      'code.filepath': 'index.js', 'code.lineno': 9,
    },
  })
  await send(ctx, {
    service: 'service-b', traceId: t, spanId: `bsrv${i}`, parentSpanId: `acli${i}`, name: 'GET /query', kind: 2, ok,
    attributes: { 'http.method': 'GET', 'http.route': '/query', 'http.target': '/query', 'http.status_code': ok ? 200 : 500 },
  })
  await send(ctx, {
    service: 'service-a', traceId: t, spanId: `acli${i}`, parentSpanId: `asrv${i}`, name: 'GET', kind: 3, ok,
    attributes: {
      'http.method': 'GET', 'http.url': 'http://service-b:3001/query', 'http.target': '/query',
      'net.peer.name': 'service-b', 'net.peer.port': 3001, 'http.status_code': ok ? 200 : 500,
      'code.filepath': 'index.js', 'code.lineno': 8,
    },
  })
  await send(ctx, {
    service: 'service-a', traceId: t, spanId: `asrv${i}`, name: 'GET /data', kind: 2, ok,
    attributes: { 'http.method': 'GET', 'http.route': '/data', 'http.target': '/data', 'http.status_code': ok ? 200 : 500 },
  })
}

// #1971, on the shop from #1961: service-a's GET /data calls service-b's GET
// /query over axios, service-b reads PostgreSQL through `pg`, and Postgres is
// stopped. The shop is extracted for real and its traffic goes through the OTLP
// parser, so the graph has the shape the dogfood run had: the OBSERVED database
// edge leaves service-b's file, not the service.
const FILES: Record<string, string> = {
  'service-a/package.json': JSON.stringify({ name: 'service-a', version: '1.0.0', main: 'index.js', dependencies: { axios: '^1.6.0', express: '^4.18.2' } }),
  'service-a/index.js': [
    "const express = require('express')",
    "const axios = require('axios')",
    'const app = express()',
    "app.get('/data', async (req, res) => {",
    '  try {',
    "    const r = await axios.get('http://service-b:3001/query')",
    '    res.json(r.data)',
    '  } catch (e) { res.status(500).json({ error: e.message }) }',
    '})',
    'app.listen(3000)',
  ].join('\n'),
  'service-b/package.json': JSON.stringify({ name: 'service-b', version: '1.0.0', main: 'index.js', dependencies: { express: '^4.18.2', pg: '8.11.3' } }),
  'service-b/index.js': [
    "const express = require('express')",
    "const { Pool } = require('pg')",
    'const app = express()',
    "const pool = new Pool({ host: 'localhost', port: 5432, database: 'shop', user: 'postgres' })",
    "app.get('/query', async (req, res) => {",
    '  try {',
    "    const r = await pool.query('SELECT * FROM items')",
    '    res.json(r.rows)',
    '  } catch (e) { res.status(500).json({ error: e.message }) }',
    '})',
    'app.listen(3001)',
  ].join('\n'),
  'service-b/db-config.yaml': 'database:\n  engine: postgresql\n  host: localhost\n  port: 5432\n  name: shop\n',
}

const DB = 'database:postgresql:localhost'
let dir: string
let graph: NeatGraph

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-1971-'))
  const shop = path.join(dir, 'shop')
  for (const [rel, body] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(shop, rel)), { recursive: true })
    await fs.writeFile(path.join(shop, rel), body)
  }
  graph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  await extractFromDirectory(graph, shop)
  const ctx: IngestContext = { graph, errorsPath: path.join(dir, 'errors.ndjson') }
  for (let i = 0; i < 40; i++) await request(ctx, i)
})
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

describe('navigation follows the observed failing path (#1971)', () => {
  it('relate finds the observed path and says it carries the failure', () => {
    const r = relate(graph, DB, 'service:service-a')
    expect(r.direction).toBe('b->a')
    expect(r.paths[0]!.nodes).toEqual([DB, 'file:service-b:index.js', 'service:service-b', 'file:service-a:index.js', 'service:service-a'])
    expect(r.paths[0]!.carriesSignal).toBe(true)
  })

  it('a path of ownership hops alone carries no signal', () => {
    const r = relate(graph, 'service:service-b', 'file:service-b:index.js')
    expect(r.paths[0]!.edgeTypes).toEqual(['CONTAINS'])
    expect(r.paths[0]!.carriesSignal).toBe(false)
  })

  it('expand on a service steps through its files to the database', () => {
    const down = expandNode(graph, 'service:service-b', 'down').neighbours
    const db = down.find((n) => n.node === DB)
    expect(db).toMatchObject({ edgeType: 'CONNECTS_TO', provenance: 'OBSERVED', via: 'file:service-b:index.js' })
    expect(down.some((n) => n.node.startsWith('file:service-b:'))).toBe(false)
    const up = expandNode(graph, 'service:service-b', 'up').neighbours
    expect(up.find((n) => n.node === 'file:service-a:index.js')).toMatchObject({ edgeType: 'CALLS', provenance: 'OBSERVED' })
  })

  it('divergences scoped to a service include the files it owns', () => {
    const svc = computeDivergences(graph, { node: 'service:service-a' }).divergences
    const file = computeDivergences(graph, { node: 'file:service-a:index.js' }).divergences
    expect(file.length).toBeGreaterThan(0)
    expect(svc.map((d) => `${d.type} ${d.source} ${d.target}`)).toEqual(expect.arrayContaining(file.map((d) => `${d.type} ${d.source} ${d.target}`)))
  })

  // #1976 item 3: the declared route call and the observed call read as two
  // contradictory findings when the observed side only ever reached the service.
  it("the declared route call meets its observed twin, so the two findings agree", () => {
    const route = 'route:service-b:GET /query'
    const observed = graph.edges('file:service-a:index.js', route).map((id) => graph.getEdgeAttributes(id))
    expect(observed.find((e) => e.provenance === 'OBSERVED')).toMatchObject({ type: 'CALLS', signal: { errorCount: 40 } })
    const findings = computeDivergences(graph, { node: 'file:service-a:index.js' }).divergences
    expect(findings.filter((d) => d.target === route).map((d) => d.type)).toEqual(['observed-failing'])
    expect(findings.some((d) => d.type === 'missing-observed' || d.type === 'missing-extracted')).toBe(false)
  })

  it('get_dependencies reaches the database at the default depth', () => {
    const deps = getTransitiveDependencies(graph, 'service:service-a').dependencies
    expect(deps.find((d) => d.nodeId === DB)).toMatchObject({ distance: 2, edgeType: 'CONNECTS_TO', provenance: 'OBSERVED' })
    expect(deps.find((d) => d.nodeId === 'service:service-b')).toMatchObject({ distance: 1 })
    expect(deps.every((d) => d.edgeType !== 'CONTAINS')).toBe(true)
    expect(getTransitiveDependencies(graph, 'service:service-a', 1).dependencies.every((d) => d.distance === 1)).toBe(true)
  })
})
