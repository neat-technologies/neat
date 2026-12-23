import { describe, it, expect } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, Provenance, routeId, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract/index.js'
import { handleSpan, type IngestContext } from '../src/ingest.js'
import { parseOtlpRequest, type OtlpTracesRequest, type ParsedSpan } from '../src/otel.js'
import { spanServesHttpRoute } from '../src/ingest/span.js'

// #2271. Express's instrumentation writes `http.route` on the INTERNAL span of
// every layer a request passes, with no method: `/` for a root middleware and a
// root-mounted router. Those landed on a declared `GET /` several times per
// request, whatever the request was. The spans are a real capture from
// fixtures/express4-root-middleware/app.cjs with NEAT's preload attached.

const FIXTURE = fileURLToPath(new URL('./fixtures/express4-root-middleware/', import.meta.url))
const CAPTURE = JSON.parse(readFileSync(path.join(FIXTURE, 'spans.otlp.json'), 'utf8')) as OtlpTracesRequest
const SPANS = parseOtlpRequest(CAPTURE)
const SERVICE = 'repro-api'
const ROOT = routeId(SERVICE, 'GET', '/')

async function freshGraph(): Promise<{ g: NeatGraph; ctx: IngestContext; cleanup: () => Promise<void> }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-2271-root-'))
  for (const f of ['package.json', 'app.cjs']) await fs.copyFile(path.join(FIXTURE, f), path.join(dir, f))
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  await extractFromDirectory(g, dir)
  return { g, ctx: { graph: g, errorsPath: path.join(dir, 'errors.ndjson') }, cleanup: () => fs.rm(dir, { recursive: true, force: true }) }
}

function routeCalls(g: NeatGraph): Record<string, number> {
  const out: Record<string, number> = {}
  g.forEachEdge((_e, a) => {
    const edge = a as GraphEdge
    if (edge.type !== EdgeType.CONTAINS || edge.provenance !== Provenance.OBSERVED) return
    if (g.getNodeAttributes(edge.target).type !== NodeType.RouteNode) return
    out[edge.target] = (out[edge.target] ?? 0) + (edge.callCount ?? 0)
  })
  return out
}

function trace(serverName: string, path: string): ParsedSpan[] {
  const server = SPANS.find((s) => s.kind === 2 && s.attributes['http.target'] === path && s.name === serverName)
  expect(server, `${serverName} ${path}`).toBeDefined()
  return SPANS.filter((s) => s.traceId === server!.traceId)
}

describe('the captured express spans', () => {
  it('carry `/` on INTERNAL middleware and router spans with no method, on requests that never went to /', () => {
    const tags = trace('GET /api/tags', '/api/tags')
    const rootInternal = tags.filter((s) => s.kind === 1 && s.httpRoute === '/')
    expect(rootInternal.length).toBeGreaterThanOrEqual(3)
    expect(rootInternal.every((s) => s.httpMethod === undefined)).toBe(true)
    expect(rootInternal.map((s) => s.name)).toContain('middleware - __neatHandler')
  })
})

describe('only the span that stands for the request counts toward a route (#2271)', () => {
  it('GET / gets no observation from requests to other paths', async () => {
    const { g, ctx, cleanup } = await freshGraph()
    try {
      expect(g.hasNode(ROOT)).toBe(true)
      for (const [name, p] of [
        ['GET /api/tags', '/api/tags'],
        ['GET /articles/:slug', '/api/articles/x'],
        ['POST /users', '/api/users'],
      ] as const) {
        for (const s of trace(name, p)) await handleSpan(ctx, s)
      }
      const calls = routeCalls(g)
      expect(calls[ROOT]).toBeUndefined()
      // Each request counts once, on its own route.
      expect(calls[routeId(SERVICE, 'GET', '/api/tags')]).toBe(1)
      expect(calls[routeId(SERVICE, 'GET', '/api/articles/:slug')]).toBe(1)
      expect(calls[routeId(SERVICE, 'POST', '/api/users')]).toBe(1)
      expect(Object.values(calls).reduce((a, b) => a + b, 0)).toBe(3)
    } finally {
      await cleanup()
    }
  })

  it('a 404 under /api gives GET / nothing', async () => {
    const { g, ctx, cleanup } = await freshGraph()
    try {
      for (const s of trace('GET /', '/api/no/such')) await handleSpan(ctx, s)
      expect(routeCalls(g)[ROOT]).toBeUndefined()
    } finally {
      await cleanup()
    }
  })

  it('a real GET / still counts once', async () => {
    const { g, ctx, cleanup } = await freshGraph()
    try {
      const root = trace('GET /', '/')
      expect(root.filter((s) => s.kind === 1 && s.httpRoute === '/').length).toBeGreaterThan(0)
      for (const s of root) await handleSpan(ctx, s)
      expect(routeCalls(g)).toEqual({ [ROOT]: 1 })
    } finally {
      await cleanup()
    }
  })

  it('the whole capture: five requests, one of them to /, gives GET / one call', async () => {
    const { g, ctx, cleanup } = await freshGraph()
    try {
      for (const s of SPANS) await handleSpan(ctx, s)
      expect(routeCalls(g)[ROOT]).toBe(1)
    } finally {
      await cleanup()
    }
  })
})

describe('spanServesHttpRoute', () => {
  it('admits SERVER and unkinded spans, and INTERNAL only with a method', () => {
    expect(spanServesHttpRoute(2, undefined)).toBe(true)
    expect(spanServesHttpRoute(undefined, undefined)).toBe(true)
    expect(spanServesHttpRoute(0, 'GET')).toBe(true)
    // NestJS's request-context span names the method beside the route.
    expect(spanServesHttpRoute(1, 'GET')).toBe(true)
    // Express's middleware / router / request_handler spans do not.
    expect(spanServesHttpRoute(1, undefined)).toBe(false)
    expect(spanServesHttpRoute(1, '')).toBe(false)
    expect(spanServesHttpRoute(3, 'GET')).toBe(false)
    expect(spanServesHttpRoute(4, 'GET')).toBe(false)
    expect(spanServesHttpRoute(5, 'GET')).toBe(false)
  })
})
