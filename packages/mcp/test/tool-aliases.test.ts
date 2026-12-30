// Old tool names (neat#2630, mcp-tools.md "Old tool names"): an old name answers through the tool that
// replaced it, is left out of tools/list unless NEAT_MCP_TOOLS names `legacy`, starts its answer with a line
// naming the new tool, and is counted. The real table starts empty, so these use their own rows over
// list_nodes, which stays.

import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { MCP_TOOL_NAMES } from '@neat.is/types'
import type { HttpClient } from '../src/client.js'
import { createNeatMcpServer } from '../src/server.js'
import { aliasNote, oldNamesListed, TOOL_ALIASES, type ToolAlias } from '../src/tool-aliases.js'
import { allTools } from '../src/tools.js'
import { call, connectTo, expectSamePayload, type Connected } from './support/same-payload.js'

const graph = {
  nodes: [
    { id: 'service:web', type: 'ServiceNode', name: 'web', discoveredVia: 'merged', language: 'typescript' },
    { id: 'service:api', type: 'ServiceNode', name: 'api', discoveredVia: 'static', language: 'javascript' },
    { id: 'database:orders', type: 'DatabaseNode', name: 'orders' },
  ],
  edges: [],
}

const graphClient: HttpClient = {
  async get<T>(): Promise<T> {
    return graph as T
  },
}

const listNodesSchema = allTools.find((d) => d.name === 'list_nodes')!.schema

// Two old names over list_nodes: one with the same arguments, one whose argument was renamed.
const testAliases: ToolAlias[] = [
  {
    from: 'old_list_nodes',
    to: 'list_nodes',
    schema: listNodesSchema,
    description: 'The old name for list_nodes.',
    args: (input) => input,
    says: '`list_nodes`',
  },
  {
    from: 'nodes_of_type',
    to: 'list_nodes',
    schema: { type: z.string().optional(), project: z.string().optional() },
    description: 'The old name for list_nodes by kind.',
    args: ({ type, ...rest }) => ({ ...rest, ...(type === undefined ? {} : { kind: type }) }),
    says: '`list_nodes` with `kind`',
  },
]

const open: Connected[] = []
afterEach(async () => {
  for (const c of open.splice(0)) await c.close()
})

async function server(env: Record<string, string> = {}, aliases: readonly ToolAlias[] = testAliases) {
  const built = createNeatMcpServer({ client: graphClient, env, aliases })
  const connected = await connectTo(built)
  open.push(connected)
  return { built, client: connected.client }
}

describe('old tool names', () => {
  it('answers an old name with the new tool payload, after one line naming the new tool', async () => {
    const { client } = await server()
    await expectSamePayload(client, { name: 'old_list_nodes', args: {} }, { name: 'list_nodes', args: {} })
    await expectSamePayload(
      client,
      { name: 'nodes_of_type', args: { type: 'DatabaseNode' } },
      { name: 'list_nodes', args: { kind: 'DatabaseNode' } },
    )
    const answer = await call(client, 'nodes_of_type', { type: 'DatabaseNode' })
    expect(answer.texts[0]).toBe(aliasNote(testAliases[1]!))
    expect(answer.texts.join('\n')).toMatch(/1 DatabaseNode in the graph/)
  })

  it('leaves old names out of tools/list, and lists them when NEAT_MCP_TOOLS names legacy', async () => {
    const quiet = (await (await server()).client.listTools()).tools.map((t) => t.name)
    expect(quiet).toContain('list_nodes')
    expect(quiet).not.toContain('old_list_nodes')
    expect(quiet).not.toContain('nodes_of_type')

    const listed = (await (await server({ NEAT_MCP_TOOLS: 'all,legacy' })).client.listTools()).tools.map((t) => t.name)
    expect(listed).toEqual(expect.arrayContaining(['list_nodes', 'old_list_nodes', 'nodes_of_type']))
  })

  it('lists the same tools as before when there are no old names', async () => {
    const withNone = (await (await server({}, [])).client.listTools()).tools.map((t) => t.name).sort()
    const withSome = (await (await server()).client.listTools()).tools.map((t) => t.name).sort()
    expect(withSome).toEqual(withNone)
  })

  it('counts each call to an old name on that server', async () => {
    const { built, client } = await server()
    await call(client, 'old_list_nodes', {})
    await call(client, 'old_list_nodes', {})
    await call(client, 'nodes_of_type', {})
    await call(client, 'list_nodes', {})
    expect(built.oldNameCalls()).toEqual({ old_list_nodes: 2, nodes_of_type: 1 })
  })

  it('hides an old name with its new tool when the session hides that tool', async () => {
    const hiddenTarget: ToolAlias = { ...testAliases[0]!, from: 'old_logs', to: 'get_logs', says: '`get_logs`' }
    const { client } = await server({}, [hiddenTarget])
    const answer = await call(client, 'old_logs', {})
    expect(answer.isError).toBe(true)
  })

  it('reads legacy from a comma list only', () => {
    expect(oldNamesListed({})).toBe(false)
    expect(oldNamesListed({ NEAT_MCP_TOOLS: 'core' })).toBe(false)
    expect(oldNamesListed({ NEAT_MCP_TOOLS: 'legacy' })).toBe(true)
    expect(oldNamesListed({ NEAT_MCP_TOOLS: 'core, legacy' })).toBe(true)
    expect(oldNamesListed({ NEAT_MCP_TOOLS: 'legacyx' })).toBe(false)
  })
})

describe('the alias table', () => {
  it('names only removed tools, each once, each answered by a tool in the manifest', () => {
    const manifest = new Set<string>(MCP_TOOL_NAMES)
    const seen = new Set<string>()
    for (const alias of TOOL_ALIASES) {
      expect(manifest.has(alias.from), `${alias.from} is still a tool`).toBe(false)
      expect(manifest.has(alias.to), `${alias.to} is not a tool`).toBe(true)
      expect(seen.has(alias.from), `${alias.from} appears twice`).toBe(false)
      seen.add(alias.from)
    }
  })
})
