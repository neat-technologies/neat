// Old tool names (neat#2630, mcp-tools.md "Old tool names"): an old name answers through the tool that
// replaced it, with its mapped arguments checked against the new tool's schema, is left out of tools/list
// unless NEAT_MCP_TOOLS names `legacy`, and ends its answer with a line naming the new tool. `legacy` never
// changes which tools are on. These use their own rows over `query`; the real rows are in query-tool.test.ts.

import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { MCP_TOOL_NAMES } from '@neat.is/types'
import type { HttpClient } from '../src/client.js'
import { createNeatMcpServer } from '../src/server.js'
import { hiddenTools } from '../src/session-surface.js'
import { aliasNote, oldNamesListed, TOOL_ALIASES, type ToolAlias } from '../src/tool-aliases.js'
import { queryOps } from '../src/tools/query.js'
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

const listNodesSchema = queryOps.find((d) => d.op === 'nodes')!.schema

// Two old names over `query`'s nodes op: one with the same arguments, one whose argument was renamed.
const testAliases: ToolAlias[] = [
  {
    from: 'old_list_nodes',
    to: 'query',
    schema: listNodesSchema,
    description: 'An old name for the nodes read.',
    args: (input) => ({ op: 'nodes', ...input }),
    says: '`query` with `op: "nodes"`',
  },
  {
    from: 'nodes_of_type',
    to: 'query',
    schema: { type: z.string().optional(), project: z.string().optional() },
    description: 'An old name for the nodes read by kind.',
    args: ({ type, ...rest }) => ({ op: 'nodes', ...rest, ...(type === undefined ? {} : { kind: type }) }),
    says: '`query` with `op: "nodes"` and `kind`',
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
  it('answers an old name with the new tool payload, then one line naming the new tool', async () => {
    const { client } = await server()
    await expectSamePayload(client, { name: 'old_list_nodes', args: {} }, { name: 'query', args: { op: 'nodes' } })
    await expectSamePayload(
      client,
      { name: 'nodes_of_type', args: { type: 'DatabaseNode' } },
      { name: 'query', args: { op: 'nodes', kind: 'DatabaseNode' } },
    )
    const answer = await call(client, 'nodes_of_type', { type: 'DatabaseNode' })
    expect(answer.texts.at(-1)).toBe(aliasNote(testAliases[1]!))
    expect(answer.texts.slice(0, -1).join('\n')).toMatch(/1 DatabaseNode in the graph/)
  })

  it('leaves old names out of tools/list, and lists them when NEAT_MCP_TOOLS names legacy', async () => {
    const quiet = (await (await server()).client.listTools()).tools.map((t) => t.name)
    expect(quiet).toContain('query')
    expect(quiet).not.toContain('old_list_nodes')
    expect(quiet).not.toContain('nodes_of_type')

    const listed = (await (await server({ NEAT_MCP_TOOLS: 'all,legacy' })).client.listTools()).tools.map((t) => t.name)
    expect(listed).toEqual(expect.arrayContaining(['query', 'old_list_nodes', 'nodes_of_type']))
  })

  it('lists the same tools as before when there are no old names', async () => {
    const withNone = (await (await server({}, [])).client.listTools()).tools.map((t) => t.name).sort()
    const withSome = (await (await server()).client.listTools()).tools.map((t) => t.name).sort()
    expect(withSome).toEqual(withNone)
  })

  it("checks the mapped arguments against the new tool's schema, and names only paths and codes", async () => {
    const badMapping: ToolAlias = { ...testAliases[0]!, from: 'bad_list', args: () => ({ op: 'nodes', limit: 'not-a-number-secret' }) }
    const { client } = await server({}, [badMapping])
    const answer = await call(client, 'bad_list', {})
    expect(answer.isError).toBe(true)
    expect(answer.texts.join('\n')).toMatch(/`bad_list` could not be passed to `query`: limit: invalid_type/)
    expect(answer.texts.join('\n')).not.toContain('not-a-number-secret')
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

describe('legacy only lists old names', () => {
  const names = (set: ReadonlySet<string>) => [...set].sort()
  it.each([
    ['legacy', undefined],
    ['all,legacy', 'all'],
    ['core,legacy', 'core'],
    ['legacy, ops', 'ops'],
  ])('%s hides the same tools as %s, locally and over HTTP', (withLegacy, without) => {
    for (const remote of [false, true]) {
      const env = without === undefined ? {} : { NEAT_MCP_TOOLS: without }
      expect(names(hiddenTools({ NEAT_MCP_TOOLS: withLegacy }, { remote }))).toEqual(names(hiddenTools(env, { remote })))
    }
  })

  it('all,legacy hides nothing, and legacy alone keeps the extend tools off over HTTP', () => {
    expect(hiddenTools({ NEAT_MCP_TOOLS: 'all,legacy' }).size).toBe(0)
    const remote = hiddenTools({ NEAT_MCP_TOOLS: 'legacy' }, { remote: true })
    for (const tool of ['neat_apply_extension', 'neat_rollback_extension', 'neat_dry_run_extension', 'neat_list_uninstrumented']) {
      expect(remote.has(tool as never)).toBe(true)
    }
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
