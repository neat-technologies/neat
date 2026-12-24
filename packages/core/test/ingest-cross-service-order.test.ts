import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { EdgeType, type GraphEdge } from '@neat.is/types'
import { resetGraph, getGraph } from '../src/graph.js'
import { parseOtlpRequest, type OtlpTracesRequest } from '../src/otel.js'
import { handleSpan, resetParentSpanCache, type IngestContext } from '../src/ingest.js'

// One real cross-service call, captured from @neat.is/otel-node on the SDK 2.x
// line (#2387): cjs-svc fetches http://127.0.0.1:55373/ping (undici CLIENT
// span, call site cjs-app.cjs:9) and esm-svc serves it (http SERVER span, its
// child). File paths are rewritten to synthetic ones; everything else is as
// exported. Each service exports its own batch, so either span can arrive
// first.
type Entry = { resource: unknown; scope: unknown; span: unknown }
const pair = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/otel-node-cross-service-fetch.json', import.meta.url)), 'utf8'),
) as { client: Entry; server: Entry }
const body = (e: Entry): OtlpTracesRequest =>
  ({ resourceSpans: [{ resource: e.resource, scopeSpans: [{ scope: e.scope, spans: [e.span] }] }] }) as OtlpTracesRequest

const callsToEsm = () =>
  getGraph()
    .edges()
    .map((k) => getGraph().getEdgeAttributes(k) as GraphEdge)
    .filter((e) => e.type === EdgeType.CALLS && e.source.includes('cjs-svc') && e.target === 'service:esm-svc')

describe('a cross-service fetch, by arrival order of its two spans', () => {
  let ctx: IngestContext
  beforeEach(() => {
    resetGraph()
    resetParentSpanCache()
    ctx = { graph: getGraph() }
  })
  const ingest = async (...entries: Entry[]) => {
    for (const e of entries) for (const s of parseOtlpRequest(body(e))) await handleSpan(ctx, s)
  }

  it('caller first: exactly one OBSERVED CALLS edge from the call site to the callee', async () => {
    await ingest(pair.client, pair.server)
    const edges = callsToEsm()
    expect(edges).toHaveLength(1)
    expect(edges[0]!.source).toContain('cjs-app.cjs')
  })

  // #2408: with the callee's span first, ingest can't resolve its parent and
  // mints nothing. Fixing #2408 makes this pass; it then moves to `it`.
  it.fails('callee first: the same single CALLS edge (#2408)', async () => {
    await ingest(pair.server, pair.client)
    const edges = callsToEsm()
    expect(edges).toHaveLength(1)
    expect(edges[0]!.source).toContain('cjs-app.cjs')
  })
})
