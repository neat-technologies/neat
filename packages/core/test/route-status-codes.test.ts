import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { resetGraph, getGraph } from '../src/graph.js'
import { parseOtlpRequest, type OtlpTracesRequest } from '../src/otel.js'
import { handleSpan, type IngestContext } from '../src/ingest.js'
import { countStatusCode } from '../src/ingest/route.js'
import { loadGraphFromDisk, saveGraphToDisk } from '../src/persist.js'
import {
  EdgeType,
  GraphEdgeSchema,
  ROUTE_STATUS_CODES_LIMIT,
  observedEdgeId,
  routeId,
  serviceId,
  type GraphEdge,
} from '@neat.is/types'

// ADR-297 decision 4, otel-ingest.md: the OBSERVED service -> route CONTAINS edge
// counts the response status codes its serving spans reported, clean and failing
// alike, capped at 16 distinct codes with the rest under `other`.

let dir: string
let ctx: IngestContext

beforeEach(async () => {
  resetGraph()
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-route-status-'))
  ctx = { graph: getGraph(), errorsPath: path.join(dir, 'errors.ndjson') }
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

let spanSeq = 0
function serverSpan(attrs: Record<string, string | number>, statusCode = 0): OtlpTracesRequest {
  spanSeq++
  const attributes = Object.entries({ 'http.route': '/orders/:id', 'http.request.method': 'GET', ...attrs }).map(([key, value]) =>
    typeof value === 'number' ? { key, value: { intValue: String(value) } } : { key, value: { stringValue: value } },
  )
  return {
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'shop' } }] },
        scopeSpans: [
          {
            spans: [
              {
                traceId: 'aabbccddeeff00112233445566778899',
                spanId: spanSeq.toString(16).padStart(16, '0'),
                name: 'GET /orders/:id',
                kind: 2,
                startTimeUnixNano: '1000000000000000000',
                endTimeUnixNano: '1000000000050000000',
                attributes,
                status: { code: statusCode },
              },
            ],
          },
        ],
      },
    ],
  }
}

async function serve(attrs: Record<string, string | number>, statusCode = 0): Promise<void> {
  for (const span of parseOtlpRequest(serverSpan(attrs, statusCode))) await handleSpan(ctx, span)
}

const routeEdge = (): GraphEdge =>
  getGraph().getEdgeAttributes(observedEdgeId(serviceId('shop'), routeId('shop', 'GET', '/orders/:id'), EdgeType.CONTAINS)) as GraphEdge

describe('route edges count the status codes they serve', () => {
  it('counts each code across clean and failing spans', async () => {
    await serve({ 'http.response.status_code': 200 })
    await serve({ 'http.response.status_code': 200 })
    await serve({ 'http.response.status_code': 404 })
    await serve({ 'http.response.status_code': 500 }, 2)
    expect(routeEdge().statusCodes).toEqual({ '200': 2, '404': 1, '500': 1 })
  })

  it('falls back to the older http.status_code attribute', async () => {
    await serve({ 'http.status_code': 201 })
    expect(routeEdge().statusCodes).toEqual({ '201': 1 })
  })

  it('leaves the edge without counts when the span names no status', async () => {
    await serve({})
    expect(routeEdge().statusCodes).toBeUndefined()
    await serve({ 'http.response.status_code': 204 })
    await serve({})
    expect(routeEdge().statusCodes).toEqual({ '204': 1 })
  })

  it('keeps the counts through a snapshot save and load', async () => {
    await serve({ 'http.response.status_code': 200 })
    await serve({ 'http.response.status_code': 409 })
    const file = path.join(dir, 'graph.json')
    await saveGraphToDisk(getGraph(), file)
    resetGraph()
    await loadGraphFromDisk(getGraph(), file)
    expect(routeEdge().statusCodes).toEqual({ '200': 1, '409': 1 })
  })
})

describe('countStatusCode', () => {
  it(`keeps ${ROUTE_STATUS_CODES_LIMIT} distinct codes and counts the rest under other`, () => {
    let counts: Record<string, number> | undefined
    for (let i = 0; i < ROUTE_STATUS_CODES_LIMIT + 3; i++) counts = countStatusCode(counts, 200 + i)
    expect(Object.keys(counts!).filter((k) => k !== 'other')).toHaveLength(ROUTE_STATUS_CODES_LIMIT)
    expect(counts!.other).toBe(3)
    // A code already kept still counts as itself once the cap is reached.
    counts = countStatusCode(counts, 200)
    expect(counts!['200']).toBe(2)
    expect(counts!.other).toBe(3)
  })

  it('ignores values that are not HTTP status codes', () => {
    expect(countStatusCode(undefined, 0)).toBeUndefined()
    expect(countStatusCode(undefined, 42)).toBeUndefined()
    expect(countStatusCode(undefined, 1000)).toBeUndefined()
    expect(countStatusCode(undefined, 200.5)).toBeUndefined()
  })

  it('does not change the counts it was given', () => {
    const prior = { '200': 1 }
    countStatusCode(prior, 200)
    expect(prior).toEqual({ '200': 1 })
  })
})

describe('the statusCodes field', () => {
  const base = { id: 'e', source: 'a', target: 'b', type: EdgeType.CONTAINS, provenance: 'OBSERVED' }
  it('takes three-digit codes and other', () => {
    expect(GraphEdgeSchema.safeParse({ ...base, statusCodes: { '200': 3, other: 1 } }).success).toBe(true)
  })
  it('refuses any other key or a negative count', () => {
    expect(GraphEdgeSchema.safeParse({ ...base, statusCodes: { ok: 1 } }).success).toBe(false)
    expect(GraphEdgeSchema.safeParse({ ...base, statusCodes: { '200': -1 } }).success).toBe(false)
  })
})
