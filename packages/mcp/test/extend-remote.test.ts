import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { HttpClient } from '../src/client.js'
import { createNeatMcpServer } from '../src/server.js'

// The extend tools served over HTTP: the project's files are on the server, so apply returns the diff and
// rollback says what to change, and neither posts a write to the daemon.

function recordingClient(): { client: HttpClient; posts: string[] } {
  const posts: string[] = []
  return {
    posts,
    client: {
      async get<T>(): Promise<T> {
        return {} as T
      },
      async post<T>(path: string): Promise<T> {
        posts.push(path)
        if (path.endsWith('/extend/dry-run')) {
          return { filesTouched: ['package.json', 'neat-otel.mjs'], depsToAdd: ['@prisma/instrumentation@^6.0.0'], templatePatch: '+ new PrismaInstrumentation()' } as T
        }
        return { undone: true, message: 'done', applied: true } as T
      },
    },
  }
}

async function remoteClient(client: HttpClient, remote: boolean): Promise<Client> {
  const built = createNeatMcpServer({ client, remote, env: { NEAT_MCP_TOOLS: 'extend' } })
  const [c, s] = InMemoryTransport.createLinkedPair()
  await built.server.connect(s)
  const mcp = new Client({ name: 't', version: '0' })
  await mcp.connect(c)
  return mcp
}

const args = { library: '@prisma/client', instrumentation_package: '@prisma/instrumentation', version: '^6.0.0', registration_snippet: 'new PrismaInstrumentation()' }
const text = (r: unknown) => ((r as { content: { text: string }[] }).content ?? []).map((c) => c.text).join('\n')

describe('extend tools over HTTP', () => {
  it('apply returns the dry-run diff and posts no apply', async () => {
    const { client, posts } = recordingClient()
    const mcp = await remoteClient(client, true)
    const out = text(await mcp.callTool({ name: 'neat_apply_extension', arguments: args }))
    expect(out).toMatch(/nothing was written on its machine/)
    expect(out).toMatch(/2 files would be touched/)
    expect(posts.every((p) => p.endsWith('/extend/dry-run'))).toBe(true)
    await mcp.close()
  })

  it('rollback says what to change and posts nothing', async () => {
    const { client, posts } = recordingClient()
    const mcp = await remoteClient(client, true)
    const res = (await mcp.callTool({ name: 'neat_rollback_extension', arguments: { library: '@prisma/client' } })) as { isError?: boolean }
    expect(res.isError).toBe(true)
    expect(text(res)).toMatch(/changes no files on its machine/)
    expect(posts).toEqual([])
    await mcp.close()
  })

  it('locally apply still posts the apply', async () => {
    const { client, posts } = recordingClient()
    const mcp = await remoteClient(client, false)
    await mcp.callTool({ name: 'neat_apply_extension', arguments: args })
    expect(posts.some((p) => p.endsWith('/extend/apply'))).toBe(true)
    await mcp.close()
  })
})
