import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { parseOtlpRequest, type ParsedSpan } from '../src/otel.js'
import { handleSpan, heldChildrenOf, heldChildStats, resetParentSpanCache, sweepHeldChildren } from '../src/ingest.js'
import { resetDbSpanPairs } from '../src/ingest/db-span-pair.js'
import { CALL_PAIR_HELD_MAX_BYTES, CALL_PAIR_LIMIT, CALL_PAIR_TTL_MS, HELD_ERROR_TYPE_MAX } from '../src/ingest/call-pair.js'

// One count per cross-service call, whichever span arrives first (otel-ingest.md, neat#2408).
// The two sides of a call reach the daemon in whatever order their exporters flush. These check
// that every arrival order gives the same graph: the same edges, call and error counts, and
// incidents, over the real two-service capture and over each address shape a caller can use.

let dir: string
let clock = Date.parse('2026-12-24T00:00:00Z')
const now = () => clock

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-pairs-'))
  clock = Date.parse('2026-12-24T00:00:00Z')
  resetParentSpanCache()
  resetDbSpanPairs()
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

async function ingest(spans: ParsedSpan[]): Promise<{ graph: NeatGraph; edges: Record<string, string>; incidents: number }> {
  resetParentSpanCache()
  resetDbSpanPairs()
  const graph = makeGraph()
  const errorsPath = path.join(dir, `errors-${Math.random().toString(16).slice(2)}.ndjson`)
  const ctx = { graph, errorsPath, now }
  for (const s of spans) await handleSpan(ctx as never, s)
  const edges: Record<string, string> = {}
  graph.forEachEdge((_k, a) => {
    const e = a as { id: string; provenance: string; signal?: { spanCount: number; errorCount: number } }
    if (e.provenance === 'OBSERVED' || e.provenance === 'INFERRED') edges[e.id] = `${e.signal?.spanCount ?? ''}/${e.signal?.errorCount ?? ''}`
  })
  const incidents = (await fs.readFile(errorsPath, 'utf8').catch(() => '')).split('\n').filter(Boolean).length
  return { graph, edges, incidents }
}

// A seeded shuffle, so a failure names an order that can be replayed.
function shuffled<T>(xs: T[], seed: number): T[] {
  const out = [...xs]
  let s = seed
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2 ** 31
    const j = s % (i + 1)
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}

function* permutations<T>(xs: T[]): Generator<T[]> {
  if (xs.length <= 1) {
    yield xs
    return
  }
  for (let i = 0; i < xs.length; i++) for (const p of permutations([...xs.slice(0, i), ...xs.slice(i + 1)])) yield [xs[i]!, ...p]
}

const span = (o: Partial<ParsedSpan> & Pick<ParsedSpan, 'service' | 'traceId' | 'spanId' | 'kind'>): ParsedSpan => ({
  name: o.kind === 2 ? 'GET /ping' : 'GET',
  startTimeUnixNano: '1798070400000000000',
  endTimeUnixNano: '1798070400001000000',
  durationNanos: 1_000_000n,
  env: 'unknown',
  attributes: {},
  statusCode: 0,
  ...o,
})

// A caller's CLIENT span to `host` and the callee's SERVER span under it, failing when `fail`.
function call(trace: string, host: string, fail = false): ParsedSpan[] {
  const client = span({
    service: 'caller',
    traceId: trace,
    spanId: `${trace}-c`,
    kind: 3,
    attributes: { 'http.request.method': 'GET', 'server.address': host, 'server.port': 8080, 'url.full': `http://${host}:8080/ping`, ...(fail ? { 'http.response.status_code': 500 } : {}) },
    statusCode: fail ? 2 : 0,
  })
  const server = span({
    service: 'callee',
    traceId: trace,
    spanId: `${trace}-s`,
    parentSpanId: `${trace}-c`,
    kind: 2,
    attributes: { 'http.request.method': 'GET', 'http.route': '/ping', 'url.path': '/ping', ...(fail ? { 'http.response.status_code': 500 } : {}) },
    statusCode: fail ? 2 : 0,
  })
  return [client, server]
}

const SHAPES: Record<string, string> = {
  loopback: '127.0.0.1',
  'service name (Compose)': 'callee',
  'Kubernetes name.namespace': 'callee.shop',
  'Kubernetes FQDN': 'callee.shop.svc.cluster.local',
  'platform internal host': 'callee.railway.internal',
  'public host behind a gateway': 'api.example.com',
  'bare IP': '10.0.3.7',
}

const serviceEdge = (edges: Record<string, string>) => Object.entries(edges).find(([id]) => id.startsWith('CALLS:') && id.includes('->service:callee'))

describe('every arrival order gives the same graph', () => {
  it('over the real two-service capture, spans shuffled one by one in 50 orders', async () => {
    const dirOf = path.join(__dirname, 'fixtures', 'otel-node-shop')
    for (const file of ['healthy.otlp.ndjson', 'failing.otlp.ndjson']) {
      const spans = readFileSync(path.join(dirOf, file), 'utf8').split('\n').filter(Boolean).flatMap((l) => parseOtlpRequest(JSON.parse(l)))
      const first = await ingest(spans)
      expect(Object.keys(first.edges).some((id) => id.startsWith('CALLS:') && id.includes('->service:service-b'))).toBe(true)
      for (let seed = 1; seed <= 50; seed++) {
        const r = await ingest(shuffled(spans, seed))
        expect(r.edges, `${file} order ${seed}`).toEqual(first.edges)
        expect(r.incidents, `${file} order ${seed}`).toBe(first.incidents)
      }
    }
  })

  for (const [shape, host] of Object.entries(SHAPES)) {
    it(`for a caller that reaches the callee by ${shape}: every order of four batches, one count per call`, async () => {
      // Four batches, as two services exporting on their own timers: each service's spans of two
      // traces per batch. Six calls, two failing, so counts and errors are both checked.
      const calls = [call('t1', host), call('t2', host, true), call('t3', host), call('t4', host), call('t5', host, true), call('t6', host)]
      const clients = calls.map((c) => c[0]!)
      const servers = calls.map((c) => c[1]!)
      const batches = [clients.slice(0, 3), clients.slice(3), servers.slice(0, 3), servers.slice(3)]
      let expected: Awaited<ReturnType<typeof ingest>> | undefined
      for (const order of permutations([0, 1, 2, 3])) {
        const r = await ingest(order.flatMap((i) => batches[i]!))
        const edge = serviceEdge(r.edges)
        expect(edge, `${shape}, order ${order.join('')}`).toBeDefined()
        expect(edge![1], `${shape}, order ${order.join('')}`).toBe('6/2')
        if (!expected) expected = r
        // A caller that names the callee by its service name reaches `frontier:callee` until the
        // callee's ServiceNode exists, which depends on order. That's a first-arrival effect this
        // rule doesn't cover (neat#2409), so the frontier is left out of the comparison for it.
        const stable = (edges: Record<string, string>) =>
          host === 'callee' ? Object.fromEntries(Object.entries(edges).filter(([id]) => !id.includes('->frontier:callee'))) : edges
        expect(stable(r.edges), `${shape}, order ${order.join('')}`).toEqual(stable(expected.edges))
        expect(r.incidents).toBe(expected.incidents)
        expect(heldChildStats(r.graph).count).toBe(0)
      }
    })
  }
})

describe('what counts', () => {
  it('counts a callee that arrives first once its caller arrives, with the callee span time', async () => {
    const [client, server] = call('t1', '127.0.0.1')
    const r = await ingest([server!, client!])
    const edge = serviceEdge(r.edges)
    expect(edge?.[1]).toBe('1/0')
    const attrs = r.graph.getEdgeAttributes(edge![0]) as { signal: { pairCountedSince?: string } }
    expect(attrs.signal.pairCountedSince).toBe(new Date(1798070400000).toISOString())
  })

  it('counts a call once when the caller resolved the callee by name, in either order', async () => {
    const [client, server] = call('t1', 'callee')
    expect(serviceEdge((await ingest([client!, server!])).edges)?.[1]).toBe('1/0')
    expect(serviceEdge((await ingest([server!, client!])).edges)?.[1]).toBe('1/0')
  })

  it("adds a callee's failure the caller's span didn't mark to the counted edge, without another call", async () => {
    const [client, server] = call('t1', 'callee')
    const failing = { ...server!, statusCode: 2, attributes: { ...server!.attributes, 'http.response.status_code': 500 } }
    for (const order of [[client!, failing], [failing, client!]]) {
      const r = await ingest(order)
      expect(serviceEdge(r.edges)?.[1]).toBe('1/1')
    }
  })

  it('counts a resent caller span once, whichever path counted the pair (Compose host)', async () => {
    const [client, server] = call('t1', 'callee')
    for (const order of [[client!, client!, server!], [server!, client!, client!], [client!, server!, client!]]) {
      expect(serviceEdge((await ingest(order)).edges)?.[1]).toBe('1/0')
    }
  })

  it('counts a retry or a sidecar span under one client span once, and each client span its own call', async () => {
    const [client, server] = call('t1', '127.0.0.1')
    const retry = { ...server!, spanId: 't1-s2' }
    for (const order of [[client!, server!, retry], [server!, retry, client!], [server!, client!, retry]]) {
      expect(serviceEdge((await ingest(order)).edges)?.[1]).toBe('1/0')
    }
    const two = [...call('t1', '127.0.0.1'), ...call('t2', '127.0.0.1')]
    expect(serviceEdge((await ingest(two.reverse())).edges)?.[1]).toBe('2/0')
  })

  it('pairs a callee with a gateway parent, and with an INTERNAL parent of another service', async () => {
    const gateway = span({ service: 'gateway', traceId: 't1', spanId: 'g1', kind: 1 })
    const server = span({ service: 'callee', traceId: 't1', spanId: 's1', parentSpanId: 'g1', kind: 2 })
    for (const order of [[gateway, server], [server, gateway]]) {
      const r = await ingest(order)
      expect(Object.entries(r.edges).find(([id]) => id.includes('service:gateway->service:callee'))?.[1]).toBe('1/0')
    }
  })

  it("counts a pair once in each project's graph: a pair counted in one graph says nothing about another", async () => {
    const [client, server] = call('t1', 'callee')
    const a = makeGraph()
    const b = makeGraph()
    for (const graph of [a, b]) {
      const ctx = { graph, errorsPath: path.join(dir, 'e.ndjson'), now }
      await handleSpan(ctx as never, client!)
      await handleSpan(ctx as never, server!)
    }
    for (const graph of [a, b]) {
      const edge = graph.edges().find((e) => e.includes('->service:callee'))!
      expect((graph.getEdgeAttributes(edge) as { signal: { spanCount: number } }).signal.spanCount).toBe(1)
    }
  })

  it('mints nothing for a held callee whose caller arrives after the window', async () => {
    const [client, server] = call('t1', '127.0.0.1')
    resetParentSpanCache()
    const graph = makeGraph()
    const ctx = { graph, errorsPath: path.join(dir, 'e.ndjson'), now }
    await handleSpan(ctx as never, server!)
    expect(heldChildStats(graph).count).toBe(1)
    clock += CALL_PAIR_TTL_MS + 1
    await handleSpan(ctx as never, client!)
    expect(graph.edges().filter((e) => e.includes('->service:callee'))).toEqual([])
  })

  it('loses a held callee across a restart, as the contract says', async () => {
    const [client, server] = call('t1', '127.0.0.1')
    const graph = makeGraph()
    const ctx = { graph, errorsPath: path.join(dir, 'e.ndjson'), now }
    await handleSpan(ctx as never, server!)
    resetParentSpanCache() // what a restart does to the in-memory window
    await handleSpan(ctx as never, client!)
    expect(graph.edges().filter((e) => e.includes('->service:callee'))).toEqual([])
  })

  it('holds no error message and stays under its caps for 10k hostile orphans, then empties after expiry', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const graph = makeGraph()
      // The incidents these failing spans write are another store's; /dev/null keeps the test on the held one.
      const ctx = { graph, errorsPath: '/dev/null', now }
      for (let i = 0; i < 10_000; i++) {
        // A failing callee span with a long service name, a long type and a message, whose caller never comes.
        const s = span({
          service: `svc-${'y'.repeat(1000)}-${i % 50}`,
          traceId: `orphan-${i}`,
          spanId: `s-${i}`,
          parentSpanId: `never-${i}`,
          kind: 2,
          statusCode: 2,
          attributes: { 'http.response.status_code': 500 },
          exception: { type: `T${'z'.repeat(500)}`, message: `MESSAGE-MARKER-${i}` },
        } as never)
        await handleSpan(ctx as never, s)
      }
      const stats = heldChildStats(graph)
      expect(stats.bytes).toBeLessThanOrEqual(CALL_PAIR_HELD_MAX_BYTES)
      expect(stats.count).toBeGreaterThan(0)
      expect(stats.count).toBeLessThanOrEqual(CALL_PAIR_LIMIT)
      // What is held carries no message, and the type is clipped.
      const kept = heldChildrenOf(graph)
      expect(JSON.stringify(kept)).not.toContain('MESSAGE-MARKER')
      expect(kept.every((c) => (c.errorType?.length ?? 0) <= HELD_ERROR_TYPE_MAX)).toBe(true)
      expect(warn.mock.calls.some((c) => String(c[0]).includes('held-span store is full'))).toBe(true)
      // Expired, swept as the timer sweeps, with no new traffic: the store is empty.
      sweepHeldChildren(clock + CALL_PAIR_TTL_MS + 1)
      expect(heldChildStats(graph)).toEqual({ count: 0, bytes: 0 })
    } finally {
      warn.mockRestore()
    }
  }, 120_000)

  it("keeps an error's type, clipped, and never its message, on an edge counted from a held span", async () => {
    const [client, server] = call('t1', '127.0.0.1')
    const failing = { ...server!, statusCode: 2, exception: { type: 'E'.repeat(300), message: 'secret value 4111-1111' } } as never
    const r = await ingest([failing, client!])
    const edge = serviceEdge(r.edges)!
    const last = (r.graph.getEdgeAttributes(edge[0]) as { signal: { lastError?: { exceptionType?: string; message?: string } } }).signal.lastError
    expect(last?.exceptionType).toHaveLength(HELD_ERROR_TYPE_MAX)
    expect(last?.message).toBeUndefined()
  })

  it("keeps each project's held spans its own: a busy project can't push out another's", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const quiet = makeGraph()
      const busy = makeGraph()
      const [client, server] = call('q1', '127.0.0.1')
      await handleSpan({ graph: quiet, errorsPath: path.join(dir, 'q.ndjson'), now } as never, server!)
      for (let i = 0; i <= CALL_PAIR_LIMIT; i++) await handleSpan({ graph: busy, errorsPath: path.join(dir, 'b.ndjson'), now } as never, call(`b${i}`, '127.0.0.1')[1]!)
      expect(heldChildStats(quiet).count).toBe(1)
      await handleSpan({ graph: quiet, errorsPath: path.join(dir, 'q.ndjson'), now } as never, client!)
      expect(quiet.edges().filter((e) => e.includes('->service:callee'))).toHaveLength(1)
    } finally {
      warn.mockRestore()
    }
  }, 60_000)

  it('drops the oldest held callee at the cap, and says so in the log', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const graph = makeGraph()
      const ctx = { graph, errorsPath: path.join(dir, 'e.ndjson'), now }
      for (let i = 0; i <= CALL_PAIR_LIMIT; i++) await handleSpan(ctx as never, call(`t${i}`, '127.0.0.1')[1]!)
      expect(heldChildStats(graph).count).toBe(CALL_PAIR_LIMIT)
      expect(warn.mock.calls.some((c) => String(c[0]).includes('held-span store is full'))).toBe(true)
      // The newest is still held and pairs when its caller arrives; the dropped oldest doesn't.
      await handleSpan(ctx as never, call(`t${CALL_PAIR_LIMIT}`, '127.0.0.1')[0]!)
      await handleSpan(ctx as never, call('t0', '127.0.0.1')[0]!)
      const edge = graph.edges().find((e) => e.includes('->service:callee'))!
      expect((graph.getEdgeAttributes(edge) as { signal: { spanCount: number } }).signal.spanCount).toBe(1)
    } finally {
      warn.mockRestore()
    }
  }, 60_000)
})
