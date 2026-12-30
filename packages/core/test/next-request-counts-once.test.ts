import { describe, it, expect } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, Provenance, routeId, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { handleSpan, type IngestContext } from '../src/ingest.js'
import { parseOtlpRequest, type OtlpTracesRequest, type ParsedSpan } from '../src/otel.js'

// One request counts once on its route (otel-ingest.md). Both captures are real exports from a Next.js 16.5.1 app
// (`next build`, `next start`) with NEAT's hook, scrubbed of machine paths.
//  - page-route-post-proxy: one request each to a page (/), a route handler (/api/orders), a POST
//    (/api/interest) and a page behind proxy.ts (/check/business). The proxied request is three spans that each
//    name its route: an outer SERVER span with the concrete path, an inner SERVER span with the template, and a
//    middleware span with the method and path.
//  - http-instrumentation-double: three rounds of / and /api/orders, from an otel-node before the Next fix. From
//    the second round the http instrumentation wraps Next's SERVER span in one of its own.

const FIXTURES = fileURLToPath(new URL('./fixtures/next16-request-spans/', import.meta.url))
const SERVICE = 'web'

function capture(name: string): ParsedSpan[] {
  return readFileSync(path.join(FIXTURES, name), 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => parseOtlpRequest(JSON.parse(line) as OtlpTracesRequest))
}

async function ingest(spans: ParsedSpan[]): Promise<{ calls: Record<string, number>; cleanup: () => Promise<void> }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-next-once-'))
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  const ctx: IngestContext = { graph: g, errorsPath: path.join(dir, 'errors.ndjson') }
  for (const s of spans) await handleSpan(ctx, s)
  const calls: Record<string, number> = {}
  g.forEachEdge((_e, a) => {
    const edge = a as GraphEdge
    if (edge.type !== EdgeType.CONTAINS || edge.provenance !== Provenance.OBSERVED) return
    if (g.getNodeAttributes(edge.target).type !== NodeType.RouteNode) return
    calls[edge.target] = (calls[edge.target] ?? 0) + (edge.callCount ?? 0)
  })
  return { calls, cleanup: () => fs.rm(dir, { recursive: true, force: true }) }
}

describe('one request counts once on its route', () => {
  it('a page, a route handler, a POST and a proxied page, each requested twice: two each', async () => {
    const spans = capture('page-route-post-proxy.otlp.ndjson')
    // The proxied request really is three spans naming the route (the shape that counted it more than once).
    const proxied = spans.filter((s) => s.attributes['http.target'] === '/check/business' || s.httpRoute === '/check/[slug]')
    expect(proxied.filter((s) => s.httpMethod === 'GET').length).toBeGreaterThanOrEqual(3)
    // The same requests again in new traces. From the second request the route exists, so the proxy's outer and
    // middleware spans join it by their path: that is where a request was counted three times.
    const second = spans.map((s) => ({ ...s, traceId: `${s.traceId.slice(0, -1)}${s.traceId.endsWith('e') ? 'f' : 'e'}` }))
    const { calls, cleanup } = await ingest([...spans, ...second])
    try {
      expect(calls).toEqual({
        [routeId(SERVICE, 'GET', '/')]: 2,
        [routeId(SERVICE, 'GET', '/api/orders')]: 2,
        [routeId(SERVICE, 'POST', '/api/interest')]: 2,
        [routeId(SERVICE, 'GET', '/check/[slug]')]: 2,
      })
    } finally {
      await cleanup()
    }
  })

  it('an http SERVER span around Next’s own counts with it as one request', async () => {
    const spans = capture('http-instrumentation-double.otlp.ndjson')
    const servers = spans.filter((s) => s.kind === 2)
    expect(servers.length).toBe(10) // 6 requests, 4 of them wrapped
    const { calls, cleanup } = await ingest(spans)
    try {
      expect(calls).toEqual({ [routeId(SERVICE, 'GET', '/')]: 3, [routeId(SERVICE, 'GET', '/api/orders')]: 3 })
    } finally {
      await cleanup()
    }
  })

  it('two calls to the route in one trace, from two client spans, are two requests', async () => {
    const spans = capture('page-route-post-proxy.otlp.ndjson')
    const server = spans.find((s) => s.kind === 2 && s.httpRoute === '/api/orders')!
    const trace = spans.filter((s) => s.traceId === server.traceId)
    // The same request again in the same trace, answering a second client span.
    const again = trace.map((s) => ({
      ...s,
      spanId: `${s.spanId.slice(0, -1)}f`,
      parentSpanId: s.spanId === server.spanId ? 'aaaaaaaaaaaaaaab' : s.parentSpanId && `${s.parentSpanId.slice(0, -1)}f`,
    }))
    const first = trace.map((s) => (s.spanId === server.spanId ? { ...s, parentSpanId: 'aaaaaaaaaaaaaaaa' } : s))
    const { calls, cleanup } = await ingest([...first, ...again])
    try {
      expect(calls[routeId(SERVICE, 'GET', '/api/orders')]).toBe(2)
    } finally {
      await cleanup()
    }
  })
  it('a client retrying inside one span: two requests with the same parent both count, Next or not', async () => {
    const spans = capture('page-route-post-proxy.otlp.ndjson')
    const server = spans.find((s) => s.kind === 2 && s.httpRoute === '/api/orders')!
    const trace = spans.filter((s) => s.traceId === server.traceId)
    const parent = 'cccccccccccccccc'
    // The whole request twice, both answering the same client span.
    const attempt = (n: string, strip: boolean): ParsedSpan[] =>
      trace.map((s) => {
        const attributes = strip ? Object.fromEntries(Object.entries(s.attributes).filter(([k]) => !k.startsWith('next.'))) : s.attributes
        return {
          ...s,
          attributes,
          spanId: `${s.spanId.slice(0, -1)}${n}`,
          parentSpanId: s.spanId === server.spanId ? parent : s.parentSpanId && `${s.parentSpanId.slice(0, -1)}${n}`,
        }
      })
    for (const strip of [false, true]) {
      const { calls, cleanup } = await ingest([...attempt('1', strip), ...attempt('2', strip)])
      try {
        expect(calls[routeId(SERVICE, 'GET', '/api/orders')], strip ? 'plain http spans' : 'Next spans').toBe(2)
      } finally {
        await cleanup()
      }
    }
  })
})
