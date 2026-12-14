import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, Provenance, type ErrorEvent, type GraphEdge, type GraphNode } from '@neat.is/types'
import { handleSpan, readErrorEvents, type IngestContext } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'
import type { NeatGraph } from '../src/graph.js'
import { confidenceForEdge, getBlastRadius, getRootCause, incidentConcernsNode, incidentMatchesNode } from '../src/traverse.js'
import { buildApi } from '../src/api.js'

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
const failingRequest = (ctx: IngestContext, i: number) => request(ctx, i)

const DB = 'database:postgresql:localhost'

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
    // /data's 500 is its handler waiting on the failing call to service-b, so the
    // route walks out of its handler file to service-b and on to the database.
    const rc = getRootCause(ctx.graph, route, undefined, incidents)!
    expect(rc.traversalPath[0]).toBe(route)
    expect(rc.traversalPath).toContain('service:service-b')
    expect(rc.rootCauseNode).toBe(DB)
  })

  // ADR-306 (Deniz, 2026-12-11, option C): the caller keeps the incident, and the
  // incident carries the dependency it was reaching.
  it('stamps the dependency each failing call was reaching, on calling spans only', () => {
    const byNode = (n: string) => incidents.filter((e) => e.affectedNode === n)
    for (const e of byNode('file:service-b:index.js')) expect(e.dependencyNode).toBe(DB)
    for (const e of byNode('file:service-a:index.js')) expect(e.dependencyNode).toBe('service:service-b')
    for (const e of [...byNode('service:service-a'), ...byNode('service:service-b')]) expect(e.dependencyNode).toBeUndefined()
  })

  it("puts the failing calls in the database's history without counting them as its own errors", () => {
    expect(incidents.filter((e) => incidentConcernsNode(e, DB))).toHaveLength(3)
    expect(incidents.filter((e) => incidentMatchesNode(e, DB))).toHaveLength(0)
  })

  it('root cause takes the failing database edge as the last hop, worded as evidence', () => {
    for (const from of ['service:service-b', 'service:service-a']) {
      const rc = getRootCause(ctx.graph, from, undefined, incidents)!
      expect(rc.rootCauseNode).toBe(DB)
      expect(rc.traversalPath.at(-1)).toBe(DB)
      expect(rc.traversalPath).toContain('file:service-b:index.js')
      expect(rc.edgeProvenances.at(-1)).toBe(Provenance.OBSERVED)
      expect(rc.rootCauseReason).toContain("service-b's calls to database:postgresql:localhost are failing: 3 of 3 observed calls errored")
      expect(rc.rootCauseReason).toContain('surfaced at index.js:9')
      expect(rc.rootCauseReason).toContain('NEAT has not observed')
      expect(rc.fixRecommendation).toContain('index.js:9')
    }
  })
})

describe('blast-radius confidence over the stopped database (ADR-307, #1976 item 4)', () => {
  let dir: string
  let ctx: IngestContext
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-1976-'))
    ctx = { graph: shop(), errorsPath: path.join(dir, 'errors.ndjson') }
    for (let i = 0; i < 3; i++) await failingRequest(ctx, i)
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('keeps the confidence the failing OBSERVED chain earns, and root cause still discounts it', async () => {
    const now = Date.now()
    const dbEdge = ctx.graph
      .edges('file:service-b:index.js', DB)
      .map((id) => ctx.graph.getEdgeAttributes(id))
      .find((e) => e.provenance === Provenance.OBSERVED)!
    expect(dbEdge.signal?.errorCount).toBe(3)
    const full = confidenceForEdge(dbEdge, now)
    const evidence = confidenceForEdge(dbEdge, now, { cleanliness: false })
    // Every call failed, so the full formula takes cleanliness's floor.
    expect(full).toBeCloseTo(evidence * 0.3, 10)

    const blast = getBlastRadius(ctx.graph, DB)
    const caller = blast.affectedNodes.find((n) => n.nodeId === 'file:service-b:index.js')!
    expect(caller.edgeProvenance).toBe(Provenance.OBSERVED)
    expect(caller.confidence).toBeCloseTo(evidence, 2)
    expect(caller.confidence).toBeGreaterThan(full)

    const rc = getRootCause(ctx.graph, 'service:service-b', undefined, await readErrorEvents(ctx.errorsPath!))!
    expect(rc.rootCauseNode).toBe(DB)
    expect(rc.confidence).toBeLessThanOrEqual(full + 1e-9)
  })
})

describe('what the REST surfaces carry for the stopped database (#1969)', () => {
  let dir: string
  let ctx: IngestContext
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-1969-api-'))
    ctx = { graph: shop(), errorsPath: path.join(dir, 'errors.ndjson') }
    for (let i = 0; i < 3; i++) await failingRequest(ctx, i)
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('history, the card and ask all carry the failing calls as evidence', async () => {
    const app = await buildApi({ graph: ctx.graph, errorsPath: ctx.errorsPath! })
    try {
      const history = (await app.inject({ method: 'GET', url: `/graph/incident-history/${encodeURIComponent(DB)}` })).json()
      expect(history.total).toBe(3)
      for (const e of history.events) {
        expect(e.affectedNode).toBe('file:service-b:index.js')
        expect(e.dependencyNode).toBe(DB)
      }

      const card = (await app.inject({ method: 'GET', url: `/graph/incident-card/${encodeURIComponent(DB)}` })).json()
      expect(card.noIncident).toBeUndefined()
      expect(card.affectedNode).toBe('file:service-b:index.js')
      expect(card.rootCause.node).toBe(DB)
      expect(card.rootCause.reason).toContain('NEAT has not observed')
      expect(card.rootCause.fix).toContain('index.js:9')
      expect(card.rootCause.chain.map((h: { node: string }) => h.node)).toEqual(['file:service-b:index.js', DB])

      const ask = (await app.inject({ method: 'GET', url: `/graph/ask?q=${encodeURIComponent('why is service-b failing?')}` })).json()
      expect(JSON.stringify(ask)).toContain(DB)
    } finally {
      await app.close()
    }
  })
})

describe('the database stopped and started, several times (#1969)', () => {
  let dir: string
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-1969-cycle-'))
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('stamps every outage, and a healthy database adds nothing', async () => {
    const ctx: IngestContext = { graph: shop(), errorsPath: path.join(dir, 'errors.ndjson') }
    let i = 0
    // Healthy first: no incident, no evidence, no root cause.
    for (let k = 0; k < 3; k++) await request(ctx, i++, true)
    expect(await readErrorEvents(ctx.errorsPath!)).toEqual([])
    expect(getRootCause(ctx.graph, 'service:service-b', undefined, [])).toBeNull()

    for (let round = 1; round <= 3; round++) {
      for (let k = 0; k < 2; k++) await request(ctx, i++) // stopped
      for (let k = 0; k < 2; k++) await request(ctx, i++, true) // started
      const incidents = await readErrorEvents(ctx.errorsPath!)
      expect(incidents.filter((e) => e.dependencyNode === DB)).toHaveLength(2 * round)
      expect(incidents.filter((e) => incidentConcernsNode(e, DB))).toHaveLength(2 * round)
      expect(getRootCause(ctx.graph, 'service:service-b', undefined, incidents)?.rootCauseNode).toBe(DB)
    }
  })

  it('names the file, not the database, when the database call is clean and the handler throws', async () => {
    const ctx: IngestContext = { graph: shop(), errorsPath: path.join(dir, 'errors.ndjson') }
    await request(ctx, 0, true)
    await send(ctx, {
      service: 'service-b', traceId: 'boom', spanId: 'boom', name: 'GET /query', kind: 2,
      attributes: { 'http.method': 'GET', 'http.route': '/query', 'http.status_code': 500, 'code.filepath': 'index.js', 'code.lineno': 20 },
    })
    const incidents = await readErrorEvents(ctx.errorsPath!)
    expect(incidents.every((e) => e.dependencyNode === undefined)).toBe(true)
    const rc = getRootCause(ctx.graph, 'service:service-b', undefined, incidents)
    expect(rc?.rootCauseNode).toBe('file:service-b:index.js')
  })
})
