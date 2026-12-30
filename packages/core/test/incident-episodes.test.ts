import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import { MultiDirectedGraph } from 'graphology'
import { IncidentEpisodesSchema, type ErrorEvent, type GraphEdge, type GraphNode } from '@neat.is/types'
import { extractFromDirectory } from '../src/extract.js'
import { handleSpan, readErrorEvents, type IngestContext } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'
import type { NeatGraph } from '../src/graph.js'
import { makeGraph } from '../src/graph.js'
import { upsertObservedEdge } from '../src/ingest/edges.js'
import { buildApi } from '../src/api.js'
import {
  groupEpisodes,
  incidentEpisodes,
  MITIGATION_MIN_HEALTHY_SPANS,
  MITIGATION_QUIET_MS,
} from '../src/incident-episodes.js'

// ADR-317, incident-mitigation.md: an incident is mitigated when its failing
// edges carry healthy traffic again and nothing has failed for H, never because a
// fix merged. Replayed on the real otel-node shop capture (#1961): service-a's
// GET /data calls service-b's GET /query, which reads Postgres. `failing` was
// captured with Postgres stopped, `healthy` with it up. One replay is five requests.

const FIXTURE = path.join(__dirname, 'fixtures', 'otel-node-shop')

let dir: string
let shop: string

// Replay one captured phase as a new set of requests: fresh trace and span ids per
// replay (the ledger collapses a repeated (traceId, spanId)), and times shifted so
// the phase ends at `endMs`.
async function replay(ctx: IngestContext, phase: 'failing' | 'healthy', tag: number, endMs: number): Promise<void> {
  const lines = (await fs.readFile(path.join(FIXTURE, `${phase}.otlp.ndjson`), 'utf8')).trim().split('\n')
  // service-a's batch first: the caller's client span is cached before the
  // callee's server span looks it up (the parent-span fallback, ADR-033), the order
  // a run with steady traffic settles into.
  const bodies = lines
    .map((l) => JSON.parse(l.replaceAll('__SHOP__', shop)) as OtlpBody)
    .sort((a, b) => serviceOf(a).localeCompare(serviceOf(b)))
  let latest = 0n
  for (const b of bodies) forEachSpan(b, (s) => { if (BigInt(s.endTimeUnixNano) > latest) latest = BigInt(s.endTimeUnixNano) })
  const shift = BigInt(endMs) * 1_000_000n - latest
  const id = (v: string | undefined) => (v ? (tag.toString(16).padStart(4, '0') + v).slice(0, v.length) : v)
  for (const b of bodies) {
    forEachSpan(b, (s) => {
      s.traceId = id(s.traceId)!
      s.spanId = id(s.spanId)!
      if (s.parentSpanId) s.parentSpanId = id(s.parentSpanId)
      s.startTimeUnixNano = String(BigInt(s.startTimeUnixNano) + shift)
      s.endTimeUnixNano = String(BigInt(s.endTimeUnixNano) + shift)
      for (const e of s.events ?? []) e.timeUnixNano = String(BigInt(e.timeUnixNano) + shift)
    })
    for (const span of parseOtlpRequest(b as never)) await handleSpan(ctx, span)
  }
}
function serviceOf(b: OtlpBody): string {
  const attr = b.resourceSpans[0]!.resource.attributes.find((a) => a.key === 'service.name')
  return attr?.value.stringValue ?? ''
}
interface OtlpSpan { traceId: string; spanId: string; parentSpanId?: string; startTimeUnixNano: string; endTimeUnixNano: string; events?: { timeUnixNano: string }[] }
interface OtlpBody {
  resourceSpans: {
    resource: { attributes: { key: string; value: { stringValue?: string } }[] }
    scopeSpans: { spans: OtlpSpan[] }[]
  }[]
}
function forEachSpan(b: OtlpBody, f: (s: OtlpSpan) => void): void {
  for (const rs of b.resourceSpans) for (const ss of rs.scopeSpans) for (const s of ss.spans) f(s)
}

async function freshShop(): Promise<IngestContext> {
  const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  await extractFromDirectory(graph, shop)
  return { graph, errorsPath: path.join(dir, `errors-${Math.random().toString(36).slice(2)}.ndjson`), scanPath: shop }
}

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-otel-node-shop-'))
  shop = path.join(dir, 'shop')
  await fs.cp(path.join(FIXTURE, 'shop'), shop, { recursive: true })
})
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})


type Phase = 'healthy' | 'failing' | 'idle'
// Replay one phase a minute, from `start`. Returns the context and the time of the last minute.
async function scenario(phases: Phase[]): Promise<{ ctx: IngestContext; end: number; events: ErrorEvent[] }> {
  const ctx = await freshShop()
  const start = Date.now() - (phases.length + 1) * 60_000
  let tag = 0
  phases.forEach(() => {})
  for (let i = 0; i < phases.length; i++) {
    const p = phases[i]!
    if (p === 'idle') continue
    await replay(ctx, p, ++tag, start + (i + 1) * 60_000)
  }
  return { ctx, end: start + phases.length * 60_000, events: await readErrorEvents(ctx.errorsPath!) }
}
const MIN = 60_000
const at = (end: number, extraMs: number) => ({ now: end + extraMs })

describe('incident episodes on the real shop capture (ADR-317)', () => {
  it('one Postgres outage is one episode, not 84 rows or four keys', async () => {
    const { ctx, events, end } = await scenario(['healthy', 'failing', 'failing', 'failing'])
    expect(events.length).toBeGreaterThan(50)
    expect(groupEpisodes(events)).toHaveLength(1)
    const read = incidentEpisodes(ctx.graph, events, at(end, MIN))
    expect(IncidentEpisodesSchema.parse(read)).toEqual(read)
    expect(read.total).toBe(1)
    const ep = read.episodes[0]!
    expect(ep.rows).toBe(events.length)
    expect(ep.source).toBe('spans')
    expect(ep.services).toEqual(['service-a', 'service-b'])
    expect(ep.nodes).toContain('database:postgresql:localhost')
    expect(ep.state).toBe('open')
    // All four failing edges, the pg connect edge (no exemplar) included.
    expect(ep.evidence.edges.map((e) => e.id).sort()).toEqual([
      'CALLS:OBSERVED:file:service-a:index.js->service:service-b',
      'CONNECTS_TO:OBSERVED:file:service-b:index.js->database:postgresql:localhost',
      'CONTAINS:OBSERVED:service:service-a->route:service-a:GET /data',
      'CONTAINS:OBSERVED:service:service-b->route:service-b:GET /query',
    ])
  }, 60_000)

  it('recovered with steady traffic: open until H, then mitigated', async () => {
    const { ctx, events, end } = await scenario(['healthy', 'failing', 'failing', 'failing', 'healthy', 'healthy', 'healthy'])
    const lastFail = Date.parse(incidentEpisodes(ctx.graph, events, { now: end }).episodes[0]!.lastAt)
    expect(lastFail).toBeGreaterThan(end - 4 * MIN)
    const before = incidentEpisodes(ctx.graph, events, { now: lastFail + MITIGATION_QUIET_MS - 1 }).episodes[0]!
    expect(before.state).toBe('open')
    const after = incidentEpisodes(ctx.graph, events, { now: lastFail + MITIGATION_QUIET_MS + MIN }).episodes[0]!
    expect(after.state).toBe('mitigated')
    expect(after.reason).toBeUndefined()
    for (const e of after.evidence.edges) expect(e.okSinceError).toBeGreaterThanOrEqual(MITIGATION_MIN_HEALTHY_SPANS)
  }, 60_000)

  it('one healthy burst then silence is quiet, the repo side, not mitigated', async () => {
    const { ctx, events, end } = await scenario(['healthy', 'failing', 'failing', 'healthy', 'idle', 'idle'])
    const ep = incidentEpisodes(ctx.graph, events, at(end, MITIGATION_QUIET_MS)).episodes[0]!
    expect(ep).toMatchObject({ state: 'unconfirmed', reason: 'quiet', side: 'repo' })
    expect(Math.min(...ep.evidence.edges.map((e) => e.okSinceError))).toBeLessThan(MITIGATION_MIN_HEALTHY_SPANS)
  }, 60_000)

  it('a failure within the hour reopens the same episode', async () => {
    const phases: Phase[] = ['failing', ...Array<Phase>(12).fill('healthy'), 'failing', 'healthy']
    const { ctx, events, end } = await scenario(phases)
    const read = incidentEpisodes(ctx.graph, events, at(end, MIN))
    expect(read.total).toBe(1)
    expect(read.episodes[0]!.state).toBe('open')
  }, 120_000)
})

describe('episode rules without a replay (ADR-317)', () => {
  const T = Date.parse('2026-12-20T10:00:00Z')
  const iso = (ms: number) => new Date(ms).toISOString()
  const spanRow = (i: number, ms: number, over: Partial<ErrorEvent> = {}): ErrorEvent => ({
    id: `t${i}:s${i}`, timestamp: iso(ms), service: 'api', traceId: `t${i}`, spanId: `s${i}`,
    errorMessage: 'boom', affectedNode: 'service:api', ...over,
  })
  const connectorRow = (id: string, ms: number, errorType: string, affectedNode = 'service:api'): ErrorEvent => ({
    id, timestamp: iso(ms), service: 'api', traceId: id, spanId: id, errorType, errorMessage: 'x', affectedNode,
  })

  it('the same failure key past the reopen window is a new episode', () => {
    const rows = [spanRow(1, T), spanRow(2, T + 61 * MIN)]
    expect(groupEpisodes(rows)).toHaveLength(2)
    expect(groupEpisodes([spanRow(1, T), spanRow(2, T + 59 * MIN)])).toHaveLength(1)
  })

  it('a failure no edge carries is unconfirmed, NEAT side', () => {
    const ep = incidentEpisodes(makeGraph(), [spanRow(1, T)], { now: T + MITIGATION_QUIET_MS }).episodes[0]!
    expect(ep).toMatchObject({ state: 'unconfirmed', reason: 'no-runtime-evidence', side: 'neat' })
  })

  it('a k8s deploy fault is mitigated while the poll sees its workload Ready', () => {
    const g = makeGraph()
    g.addNode('service:api', { id: 'service:api', type: 'ServiceNode', name: 'api', language: 'javascript' } as never)
    const rows = [connectorRow('k8s:prod:api:crash-loop', T, 'k8s-deploy-failure')]
    expect(incidentEpisodes(g, rows, { now: T + MIN }).episodes[0]).toMatchObject({ source: 'connector', state: 'open', evidence: { ready: false } })
    g.mergeNodeAttributes('service:api', { observedReadyReplicas: 1 } as never)
    expect(incidentEpisodes(g, rows, { now: T + MIN }).episodes[0]).toMatchObject({ state: 'mitigated', evidence: { ready: true } })
  })

  it("another connector's fault is open, then unconfirmed: the connector can't see it clear", () => {
    const rows = [connectorRow('stripe:evt_1', T, 'stripe-payment-error')]
    expect(incidentEpisodes(makeGraph(), rows, { now: T + MIN }).episodes[0]!.state).toBe('open')
    expect(incidentEpisodes(makeGraph(), rows, { now: T + MITIGATION_QUIET_MS }).episodes[0]).toMatchObject({
      state: 'unconfirmed', reason: 'connector-cannot-confirm', side: 'neat',
    })
  })

  it('caps the read and keeps newest first', () => {
    const rows = Array.from({ length: 5 }, (_, i) => spanRow(i, T + i * 2 * 60 * MIN, { affectedNode: `service:s${i}` }))
    const read = incidentEpisodes(makeGraph(), rows, { now: T, limit: 2 })
    expect(read.total).toBe(5)
    expect(read.episodes.map((e) => e.id)).toEqual(['t4:s4', 't3:s3'])
  })
})

describe('the edge records its last failure and the healthy calls after it (ADR-317)', () => {
  it('counts healthy calls after the failure, ignores older ones, and resets on a new failure', () => {
    const g = makeGraph()
    for (const id of ['service:a', 'service:b']) g.addNode(id, { id, type: 'ServiceNode', name: id, language: 'javascript' } as never)
    const sig = () => (g.getEdgeAttributes('CALLS:OBSERVED:service:a->service:b') as GraphEdge).signal!
    upsertObservedEdge(g, 'CALLS', 'service:a', 'service:b', '2026-12-20T10:00:00.000Z', false)
    expect(sig().lastErrorAt).toBeUndefined()
    expect(sig().okSinceError).toBeUndefined()
    upsertObservedEdge(g, 'CALLS', 'service:a', 'service:b', '2026-12-20T10:01:00.000Z', true)
    expect(sig()).toMatchObject({ lastErrorAt: '2026-12-20T10:01:00.000Z', okSinceError: 0 })
    upsertObservedEdge(g, 'CALLS', 'service:a', 'service:b', '2026-12-20T10:00:30.000Z', false) // older: not recovery
    upsertObservedEdge(g, 'CALLS', 'service:a', 'service:b', '2026-12-20T10:02:00.000Z', false)
    upsertObservedEdge(g, 'CALLS', 'service:a', 'service:b', '2026-12-20T10:03:00.000Z', false)
    expect(sig().okSinceError).toBe(2)
    upsertObservedEdge(g, 'CALLS', 'service:a', 'service:b', '2026-12-20T10:00:45.000Z', true) // older failure
    expect(sig()).toMatchObject({ lastErrorAt: '2026-12-20T10:01:00.000Z', okSinceError: 2 })
    upsertObservedEdge(g, 'CALLS', 'service:a', 'service:b', '2026-12-20T10:04:00.000Z', true)
    expect(sig()).toMatchObject({ lastErrorAt: '2026-12-20T10:04:00.000Z', okSinceError: 0 })
  })
})

describe('GET /incidents/episodes (ADR-317)', () => {
  it('serves the episodes from the ledger and the graph', async () => {
    const d = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-episodes-'))
    const errorsPath = path.join(d, 'errors.ndjson')
    const row: ErrorEvent = {
      id: 't1:s1', timestamp: new Date(Date.now() - MITIGATION_QUIET_MS - MIN).toISOString(), service: 'api',
      traceId: 't1', spanId: 's1', errorMessage: 'boom', affectedNode: 'service:api',
    }
    await fs.writeFile(errorsPath, JSON.stringify(row) + '\n')
    const app = await buildApi({ graph: makeGraph(), errorsPath })
    const res = await app.inject({ method: 'GET', url: '/incidents/episodes?limit=10' })
    expect(res.statusCode).toBe(200)
    const body = IncidentEpisodesSchema.parse(res.json())
    expect(body.episodes[0]).toMatchObject({ id: 't1:s1', state: 'unconfirmed', reason: 'no-runtime-evidence', side: 'neat' })
    await app.close()
    await fs.rm(d, { recursive: true, force: true })
  })
})
