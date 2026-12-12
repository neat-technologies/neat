import { describe, it, expect, vi, afterEach } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GraphEdge, GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { handleSpan, resetFirstSpansLog } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'

// Nothing used to say tracing attached: the services print nothing and the
// daemon logged no span ingest, so querying was the only check (#1975). The
// daemon now logs one line the first time each service's spans arrive, and
// nothing goes into the app's own output.
function spanFrom(service: string) {
  const [parsed] = parseOtlpRequest({
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }] },
        scopeSpans: [
          {
            spans: [
              {
                traceId: 'a1'.repeat(16),
                spanId: 'b1'.repeat(8),
                name: 'GET /orders',
                startTimeUnixNano: '1700000000000000000',
                endTimeUnixNano: '1700000000010000000',
              },
            ],
          },
        ],
      },
    ],
  })
  return parsed!
}

describe('first spans from a service (#1975)', () => {
  afterEach(() => vi.restoreAllMocks())

  it('logs once per service, the first time its spans arrive', async () => {
    resetFirstSpansLog()
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    const errorsPath = join(mkdtempSync(join(tmpdir(), 'first-spans-')), 'errors.ndjson')
    const ctx = { graph, errorsPath, project: 'shop' }
    await handleSpan(ctx, spanFrom('service-b'))
    await handleSpan(ctx, spanFrom('service-b'))
    await handleSpan(ctx, spanFrom('service-a'))
    const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('first spans'))
    expect(lines).toEqual([
      'neatd: first spans from service-b (project shop)',
      'neatd: first spans from service-a (project shop)',
    ])
  })
})
