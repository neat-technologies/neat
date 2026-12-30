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
  // One row per provider: a database call, then the same provider's other products.
  it.each([
    ['Neon /sql', 'ep-cool-1.eu-central-1.aws.neon.tech', '/sql', true],
    ['Neon websocket', 'ep-cool-1.eu-central-1.aws.neon.tech', '/v2', true],
    ['Neon console API', 'console.neon.tech', '/api/v2/projects', false],
    ['Supabase REST', 'abcd.supabase.co', '/rest/v1/users', true],
    ['Supabase GraphQL', 'abcd.supabase.co', '/graphql/v1', true],
    ['Supabase auth', 'abcd.supabase.co', '/auth/v1/token', false],
    ['Supabase storage', 'abcd.supabase.co', '/storage/v1/object/x', false],
    ['Supabase near-miss path', 'abcd.supabase.co', '/rest/v10', false],
    ['PlanetScale Database', 'aws.connect.psdb.cloud', '/psdb.v1alpha1.Database/Execute', true],
    ['PlanetScale other', 'aws.connect.psdb.cloud', '/health', false],
    ['Turso database host', 'shop-acme.turso.io', '/v2/pipeline', true],
    ['Turso management API', 'api.turso.io', '/v1/organizations/acme/databases', false],
    ['Turso app', 'app.turso.io', '/', false],
    ['Upstash Redis', 'us1-happy-cat.upstash.io', '/get/k', true],
    ['Upstash QStash', 'qstash.upstash.io', '/v2/publish/x', false],
    ['Upstash Vector', 'my-index-us1-vector.upstash.io', '/query', false],
    ['Vercel Blob', 'abc.public.blob.vercel-storage.com', '/x.png', false],
    ['a path on an unknown host', 'example.com', '/rest/v1/users', false],
    ['a path-identified provider with no path', 'abcd.supabase.co', undefined, false],
  ])('%s', (_name, host, path, expected) => {
    expect(isDataApiCall(host as string, path as string | undefined)).toBe(expected)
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
