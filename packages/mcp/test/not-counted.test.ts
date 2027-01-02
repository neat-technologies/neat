// mcp-tools.md, "An answer says what it couldn't count": the sentence core writes reaches the agent through every
// tool, once, and only when there is one.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createHttpClient, type HttpClient } from '../src/client.js'
import { createNeatMcpServer } from '../src/server.js'

const SAID = "2 workflows aren't counted here, because their connection doesn't say which environment they belong to."
const NODE = 'service:orders'
const blast = { origin: NODE, affectedNodes: [], totalAffected: 0 }

async function call(client: HttpClient, name: string, args: Record<string, unknown>): Promise<string> {
  const built = createNeatMcpServer({ client })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await built.server.connect(serverSide)
  const agent = new Client({ name: 'test', version: '0.0.0' })
  await agent.connect(clientSide)
  try {
    const result = (await agent.callTool({ name, arguments: args })) as { content: Array<{ text?: string }> }
    return result.content.map((c) => c.text ?? '').join('\n')
  } finally {
    await agent.close()
    built.stop()
  }
}

const answering = (bodies: (path: string) => unknown): HttpClient => ({ get: async <T>(path: string) => bodies(path) as T })

afterEach(() => vi.unstubAllGlobals())

describe('what an answer could not count', () => {
  it('is in the answer, above the footer', async () => {
    const text = await call(answering((p) => (p.includes('/health') ? {} : { ...blast, notCounted: SAID })), 'get_blast_radius', { nodeId: NODE })
    expect(text).toMatch(new RegExp(`${NODE} has no dependents[^]*\\n\\n${SAID.replace('.', '\\.')}\\n\\nconfidence:`))
  })

  it('is absent when nothing was left out, and never carried into the next call', async () => {
    let said: string | undefined = SAID
    const client = answering((p) => (p.includes('/health') ? {} : { ...blast, ...(said ? { notCounted: said } : {}) }))
    expect(await call(client, 'get_blast_radius', { nodeId: NODE })).toContain(SAID)
    said = undefined
    expect(await call(client, 'get_blast_radius', { nodeId: NODE })).not.toContain("aren't counted")
  })

  it('is said once by a tool that reads several answers', async () => {
    const text = await call(answering(() => ({ notCounted: SAID, matches: [], events: [], count: 0, total: 0, ranked: [], nodes: [] })), 'investigate', { target: 'orders' })
    expect(text.split(SAID)).toHaveLength(2)
  })

  it('is said with a root cause that was not found', async () => {
    vi.stubGlobal('fetch', async (url: string) =>
      String(url).includes('/root-cause/')
        ? new Response(JSON.stringify({ error: 'no root cause found', id: NODE, notCounted: SAID }), { status: 404 })
        : new Response('{}', { status: 200 }))
    expect(await call(createHttpClient('http://127.0.0.1:1', 'not-real'), 'get_root_cause', { errorNode: NODE })).toContain(SAID)
  })
})
