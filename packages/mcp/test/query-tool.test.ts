// The one query tool (mcp-tools.md, the one query tool). Fourteen reads that were tools of their own are its
// ops. For each old name, the old name and `query` with its op are called on the same fixture: the answers
// must match item for item (the old name adds one note line at the end), and the daemon must be asked for
// the same paths, so the same read ran with the same arguments. That is "nothing lost" as a test.

import { afterEach, describe, expect, it } from 'vitest'
import { MCP_TOOL_NAMES } from '@neat.is/types'
import type { HttpClient } from '../src/client.js'
import { createNeatMcpServer } from '../src/server.js'
import { TOOL_ALIASES } from '../src/tool-aliases.js'
import { QUERY_OP_NAMES } from '../src/tools/registry.js'
import { queryOps } from '../src/tools/query.js'
import { navigationOps } from '../src/tools/navigation.js'
import { opsOps } from '../src/tools/ops.js'
import { sessionOps } from '../src/tools/sessions.js'
import { QUERY_OP_FAMILIES, TOOL_GROUPS } from '../src/session-surface.js'
import { call, connectTo, type Connected } from './support/same-payload.js'

const graph = {
  nodes: [
    { id: 'service:api', type: 'ServiceNode', name: 'api', discoveredVia: 'merged', language: 'typescript' },
    { id: 'database:postgresql:orders', type: 'DatabaseNode', name: 'orders', engine: 'postgresql' },
  ],
  edges: [
    { id: 'CONNECTS_TO:service:api->database:postgresql:orders', source: 'service:api', target: 'database:postgresql:orders', type: 'CONNECTS_TO', provenance: 'OBSERVED', confidence: 0.9 },
  ],
}

// What the daemon answers, by path: a body every read can answer from.
function body(path: string): unknown {
  const p = path.replace(/^\/projects\/[^/]+/, '')
  if (p === '/graph') return graph
  if (p.startsWith('/search')) return { query: 'orders', provider: 'substring', matches: [{ ...graph.nodes[1], score: 1 }] }
  if (p.startsWith('/graph/dependencies/')) return { origin: 'service:api', depth: 2, dependencies: [], total: 0 }
  if (p.startsWith('/graph/blast-radius/')) return { origin: 'service:api', affectedNodes: [], totalAffected: 0 }
  if (p.startsWith('/graph/observed-dependencies/')) return { origin: 'service:api', dependencies: [], observed: true, inboundObservedCount: 0 }
  if (p.startsWith('/graph/expand/')) {
    const context = { errorsEmittedHere: 0, errorsFromCallers: 0, callCount: 0 }
    return { origin: 'service:api', direction: 'up', node: { id: 'service:api', classification: 'unrelated', context }, neighbours: [] }
  }
  if (p.startsWith('/graph/relate')) return { a: 'service:api', b: 'database:postgresql:orders', related: false, direction: null, paths: [], note: 'no path within 4 hops' }
  if (p.startsWith('/graph/diff')) {
    const none = { nodes: [], edges: [] }
    return { base: { exportedAt: '2026-12-31T00:00:00.000Z' }, current: { exportedAt: '2027-01-01T00:00:00.000Z' }, added: none, removed: none, changed: none }
  }
  if (p.startsWith('/graph/changes')) return { at: '2027-01-01T00:00:00.000Z', base: null, from: 'service:api', changes: [] }
  if (p.startsWith('/graph/file-sessions/')) return { count: 0, sessions: [] }
  if (p.startsWith('/graph/edges/')) return { nodeId: 'service:api', inbound: [], outbound: graph.edges }
  if (p.startsWith('/stale-events')) return { events: [] }
  if (p.startsWith('/graph/divergences')) return { divergences: [], totalAffected: 0, computedAt: '2027-01-01T00:00:00.000Z' }
  if (p.startsWith('/health')) return { ok: true, project: 'default', nodeCount: 2, edgeCount: 1 }
  throw Object.assign(new Error(`no fixture for ${p}`), { status: 404 })
}

function recordingClient(): { client: HttpClient; paths: string[] } {
  const paths: string[] = []
  const client: HttpClient = {
    async get<T>(path: string): Promise<T> {
      paths.push(`GET ${path}`)
      return body(path) as T
    },
    async post<T>(path: string, payload: unknown): Promise<T> {
      paths.push(`POST ${path} ${JSON.stringify(payload)}`)
      return body(path) as T
    },
  } as HttpClient
  return { client, paths }
}

const open: Connected[] = []
afterEach(async () => {
  for (const c of open.splice(0)) await c.close()
})

async function session(env: Record<string, string> = {}, remote = false) {
  const rec = recordingClient()
  const connected = await connectTo(createNeatMcpServer({ client: rec.client, env, remote }))
  open.push(connected)
  return { ...rec, client: connected.client }
}

// Each old name, the arguments it was called with, and its op.
const CASES: Array<[string, Record<string, unknown>, string]> = [
  ['get_dependencies', { nodeId: 'service:api', depth: 2 }, 'dependencies'],
  ['get_blast_radius', { nodeId: 'service:api', depth: 12 }, 'dependents'],
  ['get_observed_dependencies', { nodeId: 'service:api' }, 'observed'],
  ['get_edges', { nodeId: 'service:api' }, 'edges'],
  ['expand', { nodeId: 'service:api', direction: 'up' }, 'step'],
  ['relate', { a: 'service:api', b: 'database:postgresql:orders', maxDepth: 4 }, 'path'],
  ['list_nodes', { kind: 'DatabaseNode', limit: 5 }, 'nodes'],
  ['semantic_search', { query: 'orders' }, 'search'],
  ['get_divergences', { type: ['host-mismatch'], minConfidence: 0.5, node: 'service:api' }, 'divergences'],
  ['get_recent_stale_edges', { limit: 10, edgeType: 'CALLS' }, 'stale'],
  ['get_graph_diff', { againstSnapshot: 'https://example.invalid/before.json' }, 'diff'],
  ['get_changes', { from: 'service:api', at: '2027-01-01T00:00:00.000Z' }, 'changes'],
  ['graph_trust', {}, 'health'],
  ['get_file_sessions', { nodeId: 'file:api:src/index.ts' }, 'sessions'],
]

describe('query answers as each old tool did', () => {
  it('covers every op and every old name once', () => {
    expect(CASES.map((c) => c[2]).sort()).toEqual([...QUERY_OP_NAMES].sort())
    expect(CASES.map((c) => c[0]).sort()).toEqual(queryOps.map((d) => d.name).sort())
    expect(TOOL_ALIASES.map((a) => a.from).sort()).toEqual(queryOps.map((d) => d.name).sort())
  })

  for (const [oldName, args, op] of CASES) {
    it(`${oldName} is query with op ${op}`, async () => {
      // Every family on, so the ops that come with `ops` and `sessions` are on too.
      const s = await session({ NEAT_MCP_TOOLS: 'all' })
      const before = await call(s.client, oldName, args)
      const asked = s.paths.splice(0)
      const after = await call(s.client, 'query', { op, ...args })
      expect(s.paths).toEqual(asked)
      expect(asked.length).toBeGreaterThan(0)
      expect(after.isError, after.texts.join('\n')).toBe(false)
      expect(before.isError).toBe(false)
      expect(before.texts.at(-1)).toBe(`\`${oldName}\` is now \`query\` with \`op: "${op}"\`. The old name still works for now; call the new one.`)
      expect(before.texts.slice(0, -1)).toEqual(after.texts)
    })
  }
})

// Each op keeps its old tool's family (session-surface.ts QUERY_OP_FAMILIES): a session reads what it read
// before `query`, by its op or its old name, and nothing more.
describe("query keeps each op in its old tool's family", () => {
  const OPS_FAMILY = ['edges', 'changes', 'health']
  const byOp = new Map(CASES.map(([name, args, op]) => [op, { name, args }]))

  it('matches the ops each family file defines', () => {
    const family = (op: string) => QUERY_OP_FAMILIES[op as keyof typeof QUERY_OP_FAMILIES]
    expect(navigationOps.map((d) => d.op).every((op) => family(op) === 'navigation')).toBe(true)
    expect(opsOps.map((d) => d.op).every((op) => family(op) === 'ops')).toBe(true)
    expect(sessionOps.map((d) => d.op).every((op) => family(op) === 'sessions')).toBe(true)
  })

  for (const tools of ['ops', 'investigation,ops']) {
    it(`NEAT_MCP_TOOLS=${tools} lists query and answers the ops that came with ops, as on main`, async () => {
      const s = await session({ NEAT_MCP_TOOLS: tools })
      expect((await s.client.listTools()).tools.map((t) => t.name)).toContain('query')
      for (const op of OPS_FAMILY) {
        const { name, args } = byOp.get(op)!
        const byQuery = await call(s.client, 'query', { op, ...args })
        expect(byQuery.isError, byQuery.texts.join('\n')).toBe(false)
        const byOldName = await call(s.client, name, args)
        expect(byOldName.isError, byOldName.texts.join('\n')).toBe(false)
      }
      const off = await call(s.client, 'query', { op: 'dependencies', nodeId: 'service:api' })
      expect(off.isError).toBe(true)
      expect(off.texts.join('\n')).toContain('add `navigation` to NEAT_MCP_TOOLS')
    })
  }

  for (const tools of ['sessions', 'investigation,sessions']) {
    it(`NEAT_MCP_TOOLS=${tools} answers the sessions op and get_file_sessions, as on main`, async () => {
      const s = await session({ NEAT_MCP_TOOLS: tools })
      const { name, args } = byOp.get('sessions')!
      expect((await call(s.client, 'query', { op: 'sessions', ...args })).isError).toBe(false)
      expect((await call(s.client, name, args)).isError).toBe(false)
      const off = await call(s.client, 'query', { op: 'health' })
      expect(off.isError).toBe(true)
      expect(off.texts.join('\n')).toContain('add `ops` to NEAT_MCP_TOOLS')
    })
  }

  it('the default session reads the navigation ops and leaves the ops and sessions ones off, as on main', async () => {
    const s = await session()
    expect((await call(s.client, 'query', { op: 'dependencies', nodeId: 'service:api' })).isError).toBe(false)
    for (const op of [...OPS_FAMILY, 'sessions']) {
      const { args } = byOp.get(op)!
      expect((await call(s.client, 'query', { op, ...args })).isError, op).toBe(true)
    }
  })

  // Over HTTP the server's disk isn't the caller's: the extend tools, which write files, stay off unless the value is
  // `all` or names `extend` (main's namesExtend), whatever `query` brings in with the families it rides on.
  it('over HTTP lists query with its families and keeps the extend tools off unless extend is named', async () => {
    const listed = async (env: Record<string, string>) => (await (await session(env, true)).client.listTools()).tools.map((t) => t.name)
    for (const env of [{}, { NEAT_MCP_TOOLS: 'ops' }, { NEAT_MCP_TOOLS: 'investigation,ops' }, { NEAT_MCP_TOOLS: 'sessions' }, { NEAT_MCP_TOOLS: 'core' }, { NEAT_MCP_TOOLS: 'navigaton' }, { NEAT_MCP_TOOLS: 'legacy' }]) {
      const names = await listed(env)
      expect(names, JSON.stringify(env)).toContain('query')
      for (const t of TOOL_GROUPS.extend) expect(names, `${JSON.stringify(env)} ${t}`).not.toContain(t)
    }
    for (const env of [{ NEAT_MCP_TOOLS: 'all' }, { NEAT_MCP_TOOLS: 'ops,extend' }]) {
      const names = await listed(env)
      expect(names).toContain('query')
      for (const t of TOOL_GROUPS.extend) expect(names, `${JSON.stringify(env)} ${t}`).toContain(t)
    }
  })

  it("lists only the ops the session answers in query's description, so none it would refuse is offered", async () => {
    const described = async (env: Record<string, string>) =>
      (await (await session(env)).client.listTools()).tools.find((t) => t.name === 'query')!.description ?? ''
    const opsOnly = await described({ NEAT_MCP_TOOLS: 'ops' })
    for (const op of ['edges', 'changes', 'health']) expect(opsOnly).toContain(`- \`${op}\``)
    for (const op of ['dependencies', 'nodes', 'search', 'sessions']) expect(opsOnly).not.toContain(`- \`${op}\``)
    const all = await described({ NEAT_MCP_TOOLS: 'all' })
    for (const op of QUERY_OP_NAMES) expect(all).toContain(`- \`${op}\``)
  })

  it('a session with none of the three families has no query', async () => {
    const s = await session({ NEAT_MCP_TOOLS: 'investigation' })
    expect((await s.client.listTools()).tools.map((t) => t.name)).not.toContain('query')
  })
})

describe('the query tool', () => {
  it('is listed, and the fourteen old names are not', async () => {
    const s = await session()
    const names = (await s.client.listTools()).tools.map((t) => t.name)
    expect(names).toContain('query')
    for (const d of queryOps) expect(names).not.toContain(d.name)
    expect(MCP_TOOL_NAMES).toContain('query')
    for (const d of queryOps) expect(MCP_TOOL_NAMES as readonly string[]).not.toContain(d.name)
  })

  it('names every op in its description, with every family on', async () => {
    const s = await session({ NEAT_MCP_TOOLS: 'all' })
    const tool = (await s.client.listTools()).tools.find((t) => t.name === 'query')!
    for (const op of QUERY_OP_NAMES) expect(tool.description).toContain(`\`${op}\``)
  })

  it("holds each op to its old tool's own bounds", async () => {
    const s = await session()
    // depth 15 is in range for dependents (up to 20) and not for dependencies (up to 10).
    const deps = await call(s.client, 'query', { op: 'dependencies', nodeId: 'service:api', depth: 15 })
    expect(deps.isError).toBe(true)
    expect(deps.texts.join('\n')).toMatch(/`query` with `op: "dependencies"`: depth: too_big/)
    expect(s.paths).toEqual([])
    // A required argument is required by its op.
    const step = await call(s.client, 'query', { op: 'step', nodeId: 'service:api' })
    expect(step.isError).toBe(true)
    expect(step.texts.join('\n')).toMatch(/direction: invalid_type/)
  })

  it('refuses an op it does not have', async () => {
    const s = await session()
    const answer = await call(s.client, 'query', { op: 'everything' })
    expect(answer.isError).toBe(true)
    expect(s.paths).toEqual([])
  })
})
