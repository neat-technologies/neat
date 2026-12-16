import { describe, expect, it } from 'vitest'
import { HttpError, ProjectNotFoundError, type HttpClient } from '../src/client.js'
import { listNodes } from '../src/tools/navigation.js'

// list_nodes (mcp-tools.md, neat#2218): what the graph holds, by kind, as the whole list rather than a search.

const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join('\n')

function graphClient(nodes: unknown[] | Error): { client: HttpClient; paths: string[] } {
  const paths: string[] = []
  return {
    paths,
    client: {
      async get<T>(p: string): Promise<T> {
        paths.push(p)
        if (nodes instanceof Error) throw nodes
        return { nodes, edges: [] } as T
      },
    },
  }
}

const graph = [
  { id: 'service:web', type: 'ServiceNode', name: 'web', discoveredVia: 'merged', language: 'typescript' },
  { id: 'service:api', type: 'ServiceNode', name: 'api', discoveredVia: 'static', language: 'javascript' },
  { id: 'service:worker', type: 'ServiceNode', name: 'worker', discoveredVia: 'otel', language: 'unknown', env: 'production' },
  { id: 'database:orders', type: 'DatabaseNode', name: 'orders' },
  { id: 'file:api/index.ts', type: 'FileNode' },
  { id: 'file:web/app.ts', type: 'FileNode' },
]

describe('list_nodes', () => {
  it("lists the graph's services by name, with each one's provenance, and counts every kind", async () => {
    const { client, paths } = graphClient(graph)
    const out = text(await listNodes(client, {}))
    expect(paths).toEqual(['/graph'])
    expect(out).toMatch(/3 ServiceNodes in the graph/)
    expect(out).toMatch(/3 ServiceNode, 2 FileNode, 1 DatabaseNode/)
    expect(out).toMatch(/not a search/)
    const lines = out.split('\n').filter((l) => l.startsWith('  ') && l.includes('service:'))
    expect(lines.map((l) => l.trim().split(' ')[0])).toEqual(['api', 'web', 'worker'])
    expect(out).toContain('api  (service:api) · EXTRACTED · javascript')
    expect(out).toContain('web  (service:web) · EXTRACTED and OBSERVED · typescript')
    expect(out).toContain('worker  (service:worker) · OBSERVED · env production')
  })

  it('lists another kind, bounds the list but never the count, and names an empty kind', async () => {
    const { client } = graphClient(graph)
    expect(text(await listNodes(client, { kind: 'DatabaseNode' }))).toMatch(/1 DatabaseNode in the graph/)
    const bounded = text(await listNodes(client, { limit: 1 }))
    expect(bounded).toMatch(/3 ServiceNodes in the graph/)
    expect(bounded).toMatch(/and 2 more; raise limit/)
    expect(text(await listNodes(client, { kind: 'RouteNode' }))).toMatch(/holds no RouteNode\. It holds 6 nodes/)
    expect(text(await listNodes(graphClient([]).client, {}))).toMatch(/graph is empty/)
  })

  it("reads the named project's graph, and says why when it can't", async () => {
    const { client, paths } = graphClient(graph)
    await listNodes(client, { project: 'shop' })
    expect(paths).toEqual(['/projects/shop/graph'])
    const missing = await listNodes(graphClient(new ProjectNotFoundError('shop', 'GET /projects/shop/graph')).client, { project: 'shop' })
    expect(missing.isError).toBe(true)
    const down = await listNodes(graphClient(new HttpError(502, 'bad gateway')).client, {})
    expect(text(down)).toMatch(/Could not read the graph/)
  })
})
