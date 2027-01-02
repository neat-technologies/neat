import { describe, it, expect } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import type { GraphEdge, GraphNode } from '@neat.is/types'
import { parseOtlpRequest, type OtlpTracesRequest } from '../src/otel.js'
import { handleSpan, type IngestContext } from '../src/ingest.js'
import os from 'node:os'
import path from 'node:path'
import { mkdtempSync } from 'node:fs'

// #2737: a span open while Vercel paused the instance counts the paused time as its duration (measured: a database
// timeout recorded at up to 354 s). otel-node marks it with neat.paused_ms, and its duration stays out of latency.
// A span over the 60 s stream ceiling (ADR-208) was already kept out; the mark matters for a shorter pause, as here.

let seq = 0
const T0 = BigInt(Date.parse('2027-01-02T10:00:00.000Z')) * 1_000_000n
function call(ms: number, pausedMs?: number, error = false): OtlpTracesRequest {
  const start = T0 + BigInt(seq++) * 1_000_000_000n
  return { resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'web' } }] }, scopeSpans: [{ spans: [{
    traceId: 'aaaabbbbccccdddd00000000000000' + String(10 + (seq % 80)), spanId: '00000000000000' + String(10 + (seq % 80)), name: 'GET', kind: 3,
    startTimeUnixNano: start.toString(), endTimeUnixNano: (start + BigInt(ms * 1_000_000)).toString(),
    attributes: [
      { key: 'http.request.method', value: { stringValue: 'GET' } },
      { key: 'server.address', value: { stringValue: 'api.example.com' } },
      { key: 'url.full', value: { stringValue: 'https://api.example.com/items' } },
      ...(error ? [{ key: 'http.response.status_code', value: { intValue: 504 } }] : []),
      ...(pausedMs !== undefined ? [{ key: 'neat.paused_ms', value: { intValue: pausedMs } }] : []),
    ],
    ...(error ? { status: { code: 2 } } : {}),
  }] }] }] } as OtlpTracesRequest
}

function newCtx() {
  const graph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  const ctx = { graph, errorsPath: path.join(mkdtempSync(path.join(os.tmpdir(), 'neat-paused-')), 'errors.ndjson') } as IngestContext
  return { graph, ctx }
}
async function ingest(ctx: IngestContext, b: OtlpTracesRequest): Promise<void> {
  for (const s of parseOtlpRequest(b)) await handleSpan(ctx, s)
}
function edge(graph: MultiDirectedGraph<GraphNode, GraphEdge>): GraphEdge {
  const id = graph.edges().find((e) => (graph.getEdgeAttributes(e) as GraphEdge).provenance === 'OBSERVED')
  expect(id).toBeDefined()
  return graph.getEdgeAttributes(id!) as GraphEdge
}

describe('a span open while the instance was paused (#2737)', () => {
  it('adds no latency, but its call and its error still count', async () => {
    const { graph, ctx } = newCtx()
    await ingest(ctx, call(45_200, 45_000, true))
    const e = edge(graph)
    expect(e.signal?.latencyMs).toBeUndefined()
    expect(e.signal?.spanCount).toBe(1)
    expect(e.signal?.errorCount).toBe(1)
  })

  it('keeps the latency it had and adds the next unpaused call', async () => {
    const { graph, ctx } = newCtx()
    await ingest(ctx, call(120))
    await ingest(ctx, call(45_200, 45_000))
    expect(edge(graph).signal?.latencyMs?.p95).toBeLessThan(1000)
    await ingest(ctx, call(140))
    expect(edge(graph).signal?.spanCount).toBe(3)
    expect(edge(graph).signal?.latencyMs?.p95).toBeLessThan(1000)
  })

  it('records the full duration of a slow call with no pause (30 s)', async () => {
    const { graph, ctx } = newCtx()
    await ingest(ctx, call(30_000))
    expect(edge(graph).signal?.latencyMs?.p95).toBeGreaterThan(20_000)
  })
})
