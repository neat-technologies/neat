import { describe, it, expect, afterEach } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import type { ParsedSpan } from '../src/otel.js'
import { isDataApiCall } from '../src/compat.js'
import { handleSpan, resetParentSpanCache } from '../src/ingest.js'

// #2645: a call to a data provider's database API path is marked on its edge, so a Supabase sign-in isn't read as
// the database. The path is matched at ingest and never stored.

const dirs: string[] = []
afterEach(async () => {
  resetParentSpanCache()
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})

describe('database API calls (#2645)', () => {
  it('matches Supabase database paths only, on Supabase hosts only', () => {
    expect(isDataApiCall('abcd.supabase.co', '/rest/v1/users')).toBe(true)
    expect(isDataApiCall('abcd.supabase.co', '/graphql/v1')).toBe(true)
    expect(isDataApiCall('abcd.supabase.co', '/auth/v1/token')).toBe(false)
    expect(isDataApiCall('abcd.supabase.co', '/storage/v1/object/x')).toBe(false)
    expect(isDataApiCall('abcd.supabase.co', '/rest/v10')).toBe(false)
    expect(isDataApiCall('example.com', '/rest/v1/users')).toBe(false)
    expect(isDataApiCall('abcd.supabase.co', undefined)).toBe(false)
  })

  it('sets dataApi on the edge to the provider for a database call, and not for sign-in', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-dataapi-'))
    dirs.push(dir)
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:web', { id: 'service:web', type: NodeType.ServiceNode, name: 'web', language: 'typescript' } as unknown as GraphNode)
    const span = (n: number, p: string): ParsedSpan =>
      ({
        service: 'web', traceId: `t${n}`, spanId: `s${n}`, name: 'GET', kind: 3,
        startTimeUnixNano: '1767052800000000000', endTimeUnixNano: '1767052800001000000', durationNanos: 1000000n, env: 'production',
        attributes: { 'http.request.method': 'GET', 'server.address': 'abcd.supabase.co', 'url.full': `https://abcd.supabase.co${p}`, 'url.path': p },
        httpMethod: 'GET', statusCode: 0,
      }) as unknown as ParsedSpan
    const ctx = { graph: g, errorsPath: path.join(dir, 'errors.ndjson') }
    await handleSpan(ctx, span(1, '/auth/v1/token'))
    const edge = () => g.filterEdges((_e, a) => (a as GraphEdge).type === EdgeType.CALLS && (a as GraphEdge).target === 'frontier:abcd.supabase.co')
    expect(edge()).toHaveLength(1)
    expect((g.getEdgeAttributes(edge()[0]!) as GraphEdge & { dataApi?: boolean }).dataApi).toBeUndefined()
    await handleSpan(ctx, span(2, '/rest/v1/users'))
    expect((g.getEdgeAttributes(edge()[0]!) as GraphEdge & { dataApi?: boolean }).dataApi).toBe(true)
  })
})
