import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import { MultiDirectedGraph } from 'graphology'
import type { ErrorEvent, GraphEdge, GraphNode } from '@neat.is/types'
import { extractFromDirectory } from '../src/extract.js'
import { handleSpan, readErrorEvents, type IngestContext } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'
import type { NeatGraph } from '../src/graph.js'
import { getRootCause, incidentConcernsNode } from '../src/traverse.js'
import { computeDivergences } from '../src/divergences.js'
import { askGraph } from '../src/ask.js'

// #1969 / #1976 on real instrumentation output. The two-service shop from #1961
// (service-a's GET /data calls service-b's GET /query over axios at
// localhost:3102; service-b reads Postgres through pg's Pool) ran under
// @neat.is/otel-node, and fixtures/otel-node-shop holds what its exporter sent:
// `failing` with Postgres stopped, `healthy` with it up. Real spans differ from a
// hand-built set in ways that matter: pg's Pool fails at connect (pg.connect and
// pg-pool.connect, no pg.query), instrumentation-net adds an erroring tcp.connect
// span carrying only the peer, every call goes to localhost, and code locations
// arrive as code.file.path / code.line.number.
const FIXTURE = path.join(__dirname, 'fixtures', 'otel-node-shop')
const DB = 'database:postgresql:localhost'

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

// The e2e run (run.sh, three rounds of healthy, Postgres stopped, recovered),
// replayed from the captured spans. Each phase is a new set of requests a minute
// after the last.
describe('the #1961 shop on real otel-node spans, three stop/start rounds (#1969, #1976)', () => {
  let ctx: IngestContext
  const answers: Record<string, { rcA?: string; rcB?: string; rcRoute?: string; reasonA?: string; ask: string; div: string[]; divReasons: string[]; dbHistory: number }> = {}

  beforeAll(async () => {
    ctx = await freshShop()
    const start = Date.now() - 10 * 60_000
    let tag = 0
    for (let round = 1; round <= 3; round++) {
      for (const phase of ['healthy', 'failing', 'recovered'] as const) {
        tag++
        await replay(ctx, phase === 'failing' ? 'failing' : 'healthy', tag, start + tag * 30_000)
        const incidents = await readErrorEvents(ctx.errorsPath!)
        const now = start + tag * 30_000 + 1000
        const rc = (n: string) => getRootCause(ctx.graph, n, undefined, incidents)
        const div = computeDivergences(ctx.graph, { node: 'service:service-a', incidents }).divergences
        const ask = await askGraph(ctx.graph, 'why is GET /data on service-a returning 500s?', { incidents, now })
        answers[`r${round}-${phase}`] = {
          rcA: rc('service:service-a')?.rootCauseNode,
          reasonA: rc('service:service-a')?.rootCauseReason,
          rcB: rc('service:service-b')?.rootCauseNode,
          rcRoute: rc('route:service-a:GET /data')?.rootCauseNode,
          ask: JSON.stringify(ask),
          div: div.map((d) => d.type),
          divReasons: div.map((d) => d.reason),
          dbHistory: incidents.filter((e) => incidentConcernsNode(e, DB)).length,
        }
      }
    }
  })

  it('round 1 healthy: no incident, no root cause', () => {
    expect(answers['r1-healthy']!.dbHistory).toBe(0)
    expect(answers['r1-healthy']!.rcA).toBeUndefined()
  })

  for (const round of [1, 2, 3]) {
    it(`round ${round} failing: root cause from service-b, service-a and the route reaches the database`, () => {
      const a = answers[`r${round}-failing`]!
      expect(a.dbHistory).toBeGreaterThan(0)
      expect(a.rcB).toBe(DB)
      expect(a.rcA).toBe(DB)
      expect(a.rcRoute).toBe(DB)
      expect(a.reasonA).toContain('NEAT has not observed')
      expect(a.ask).toContain(DB)
      expect(a.ask).not.toMatch(/may be healthy/i)
      expect(a.reasonA).not.toMatch(/recovered/)
    })

    it(`round ${round} failing: one finding for service-a's call, carrying its failure`, () => {
      const a = answers[`r${round}-failing`]!
      expect(a.div.includes('missing-extracted') && a.div.includes('observed-failing')).toBe(false)
      expect(a.divReasons.join(' ')).toContain('Production observes this call failing')
    })

    it(`round ${round} recovered: root cause still answers and says the cause recovered`, () => {
      const a = answers[`r${round}-recovered`]!
      expect(a.rcA).toBe(DB)
      expect(a.reasonA).toMatch(/has since recovered: the last failing call was .* ago, and the calls observed since are healthy/)
      if (round > 1) expect(answers[`r${round}-healthy`]!.reasonA).toMatch(/has since recovered/)
    })
  }

  it('the database history grows with each outage and not while healthy', () => {
    const h = (k: string) => answers[k]!.dbHistory
    expect(h('r1-failing')).toBeGreaterThan(0)
    expect(h('r1-recovered')).toBe(h('r1-failing'))
    expect(h('r2-healthy')).toBe(h('r1-failing'))
    expect(h('r2-failing')).toBe(2 * h('r1-failing'))
    expect(h('r3-failing')).toBe(3 * h('r1-failing'))
  })

  it('names the failed raw connect instead of "unknown error"', async () => {
    const incidents = await readErrorEvents(ctx.errorsPath!)
    expect(incidents.some((e) => e.errorMessage === 'unknown error')).toBe(false)
    expect(incidents.some((e) => e.errorMessage === 'connection to localhost:5433 failed')).toBe(true)
  })

  it("stamps service-a's loopback call with the service that serves its path", async () => {
    const incidents = await readErrorEvents(ctx.errorsPath!)
    const client = incidents.filter((e) => e.errorMessage.startsWith('500 from localhost on GET /query'))
    expect(client.length).toBeGreaterThan(0)
    for (const e of client) expect(e.dependencyNode).toBe('service:service-b')
  })
})
