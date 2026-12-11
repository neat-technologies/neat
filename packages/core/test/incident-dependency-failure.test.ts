import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, Provenance, type ErrorEvent, type GraphEdge, type GraphNode } from '@neat.is/types'
import { handleSpan, readErrorEvents, type IngestContext } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'
import type { NeatGraph } from '../src/graph.js'
import { getRootCause, incidentMatchesNode } from '../src/traverse.js'

// #1969 / #1976 item 2, on the shop from #1961: service-a's GET /data calls
// service-b's GET /query over axios, and service-b reads PostgreSQL through `pg`
// with the database stopped. Each request sends the four spans the Node
// instrumentation emits (instrumentation-pg and instrumentation-http, old
// semconv), as OTLP JSON through the real parser.

function shop(): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  for (const s of ['service-a', 'service-b']) {
    g.addNode(`service:${s}`, { id: `service:${s}`, type: NodeType.ServiceNode, name: s, language: 'javascript' } as GraphNode)
    const f = `file:${s}:index.js`
    g.addNode(f, { id: f, type: NodeType.FileNode, service: s, path: 'index.js' } as GraphNode)
    const e = `CONTAINS:EXTRACTED:service:${s}->${f}`
    g.addEdgeWithKey(e, `service:${s}`, f, {
      id: e,
      source: `service:${s}`,
      target: f,
      type: EdgeType.CONTAINS,
      provenance: Provenance.EXTRACTED,
      confidence: 0.85,
    } as GraphEdge)
  }
  return g
}

interface Span {
  service: string
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind: number
  attributes: Record<string, string | number>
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
                status: { code: 2 },
              },
            ],
          },
        ],
      },
    ],
  }
  for (const span of parseOtlpRequest(body as never)) await handleSpan(ctx, span)
}

async function failingRequest(ctx: IngestContext, i: number): Promise<void> {
  const t = `trace${i}`
  await send(ctx, {
    service: 'service-b', traceId: t, spanId: `db${i}`, parentSpanId: `bsrv${i}`, name: 'pg.query:SELECT shop', kind: 3,
    attributes: {
      'db.system': 'postgresql', 'db.name': 'shop', 'db.user': 'postgres', 'db.statement': 'SELECT * FROM items',
      'db.connection_string': 'postgresql://localhost:5432/shop', 'net.peer.name': 'localhost', 'net.peer.port': 5432,
      'code.filepath': 'index.js', 'code.lineno': 9,
    },
  })
  await send(ctx, {
    service: 'service-b', traceId: t, spanId: `bsrv${i}`, parentSpanId: `acli${i}`, name: 'GET /query', kind: 2,
    attributes: { 'http.method': 'GET', 'http.route': '/query', 'http.target': '/query', 'http.status_code': 500 },
  })
  await send(ctx, {
    service: 'service-a', traceId: t, spanId: `acli${i}`, parentSpanId: `asrv${i}`, name: 'GET', kind: 3,
    attributes: {
      'http.method': 'GET', 'http.url': 'http://service-b:3001/query', 'http.target': '/query',
      'net.peer.name': 'service-b', 'net.peer.port': 3001, 'http.status_code': 500,
      'code.filepath': 'index.js', 'code.lineno': 8,
    },
  })
  await send(ctx, {
    service: 'service-a', traceId: t, spanId: `asrv${i}`, name: 'GET /data', kind: 2,
    attributes: { 'http.method': 'GET', 'http.route': '/data', 'http.target': '/data', 'http.status_code': 500 },
  })
}

describe('a stopped database behind a two-service call (#1969)', () => {
  let dir: string
  let ctx: IngestContext
  let incidents: ErrorEvent[]

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-1969-'))
    ctx = { graph: shop(), errorsPath: path.join(dir, 'errors.ndjson') }
    for (let i = 0; i < 3; i++) await failingRequest(ctx, i)
    incidents = await readErrorEvents(ctx.errorsPath!)
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('names the database a failing pg call was talking to, not "unknown error"', () => {
    const db = incidents.filter((e) => e.affectedNode === 'file:service-b:index.js')
    expect(db).toHaveLength(3)
    for (const e of db) expect(e.errorMessage).toBe('postgresql call failed (shop at localhost)')
  })

  it("names the peer on the caller's incident, not the peer's route as its own (#1976 item 2)", () => {
    const client = incidents.filter((e) => e.affectedNode === 'file:service-a:index.js')
    expect(client).toHaveLength(3)
    for (const e of client) expect(e.errorMessage).toBe('500 from service-b on GET /query')
  })

  it("finds the route's own incidents, and only the ones served on it", () => {
    const route = 'route:service-a:GET /data'
    expect(ctx.graph.hasNode(route)).toBe(true)
    const onRoute = incidents.filter((e) => incidentMatchesNode(e, route))
    expect(onRoute.map((e) => e.errorMessage)).toEqual(['500 on GET /data', '500 on GET /data', '500 on GET /data'])
    // service-a's client call carries service-b's path, which is not service-a's route.
    expect(incidents.filter((e) => incidentMatchesNode(e, 'route:service-a:GET /query'))).toEqual([])
    const rc = getRootCause(ctx.graph, route, undefined, incidents)
    expect(rc?.rootCauseReason).toContain('500 on GET /data')
  })
})
