// mcp-tools.md, "Hosting the surface in another process" (#2110): a host that serves many projects from one
// process builds a server per session with createNeatMcpServer. These check the factory registers the surface
// the entry point does, that importing it starts nothing, and that two servers in one process each stamp their
// own binding line, even with their calls in flight together.
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { HttpClient } from '../src/client.js'
import { setBindingLine } from '../src/format.js'
import { hiddenTools } from '../src/session-surface.js'
import { allTools } from '../src/tools.js'
import { createNeatMcpServer, NEAT_SERVER_INSTRUCTIONS, type NeatMcpServer } from '../src/server.js'

const here = dirname(fileURLToPath(import.meta.url))

/** A daemon client that records each path and answers after a pause, so two servers' calls overlap. */
function slowClient(seen: string[], pauseMs: number): HttpClient {
  return {
    async get<T>(path: string): Promise<T> {
      seen.push(path)
      await new Promise((r) => setTimeout(r, pauseMs))
      throw new Error(`daemon unreachable for ${path}`)
    },
  }
}

const open: Array<{ built: NeatMcpServer; client: Client }> = []

async function connect(built: NeatMcpServer): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await built.server.connect(serverSide)
  const client = new Client({ name: 'test', version: '0.0.0' })
  await client.connect(clientSide)
  open.push({ built, client })
  return client
}

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? []
  return content.map((c) => c.text ?? '').join('\n')
}

afterEach(async () => {
  for (const { built, client } of open.splice(0)) {
    await client.close()
    built.stop()
  }
  setBindingLine(undefined)
})

describe('createNeatMcpServer', () => {
  it('registers every tool the surface settings leave on, and hands initialize the NEAT instructions', async () => {
    const client = await connect(createNeatMcpServer({ client: slowClient([], 0) }))
    const { tools } = await client.listTools()
    const hidden = hiddenTools({}, { remote: false })
    const expected = allTools.map((t) => t.name).filter((n) => !hidden.has(n))
    expect(tools.map((t) => t.name).sort()).toEqual([...expected].sort())
    expect(client.getInstructions()).toBe(NEAT_SERVER_INSTRUCTIONS)
  })

  it('lists each argument with its description and bounds, closed objects, and unions as anyOf', async () => {
    const client = await connect(createNeatMcpServer({ client: slowClient([], 0) }))
    const { tools } = await client.listTools()
    for (const tool of tools) {
      const def = allTools.find((t) => t.name === tool.name)!
      const listed = (tool.inputSchema.properties ?? {}) as Record<string, { description?: string }>
      expect(Object.keys(listed).sort()).toEqual(Object.keys(def.schema).sort())
      for (const [arg, schema] of Object.entries(def.schema)) expect(listed[arg]!.description).toBe((schema as { description?: string }).description)
      expect(tool.inputSchema.additionalProperties).toBe(false)
      expect(JSON.stringify(tool.inputSchema)).not.toContain('"oneOf"')
    }
    const conditions = tools.find((t) => t.name === 'check_conditions')!.inputSchema.properties!.conditions
    expect(conditions).toMatchObject({ type: 'array', minItems: 1, maxItems: 50, items: { anyOf: expect.any(Array) } })
  })

  it('drops the extend family for a remote server, as the HTTP entry point does', async () => {
    const local = await connect(createNeatMcpServer({ client: slowClient([], 0) }))
    const remote = await connect(createNeatMcpServer({ client: slowClient([], 0), remote: true }))
    const localNames = new Set((await local.listTools()).tools.map((t) => t.name))
    const remoteNames = (await remote.listTools()).tools.map((t) => t.name)
    const dropped = [...hiddenTools({}, { remote: true })].filter((n) => !hiddenTools({}, { remote: false }).has(n))
    expect(dropped.length).toBeGreaterThan(0)
    for (const n of dropped) {
      expect(localNames.has(n)).toBe(true)
      expect(remoteNames).not.toContain(n)
    }
  })

  it('stamps each server its own binding line and project, with two calls in flight in one process', async () => {
    // A process-wide line too, to prove a server's own line wins over it.
    setBindingLine('project=process-wide · binding=local · daemon=pid:1')
    const seenA: string[] = []
    const seenB: string[] = []
    const lineA = 'project=alpha (prj_a) · binding=hosted@org_1 · daemon=relay'
    const lineB = 'project=beta (prj_b) · binding=hosted@org_2 · daemon=relay'
    const a = await connect(createNeatMcpServer({ client: slowClient(seenA, 40), defaultProject: 'alpha', bindingLine: lineA }))
    const b = await connect(createNeatMcpServer({ client: slowClient(seenB, 10), defaultProject: 'beta', bindingLine: lineB }))

    const [ra, rb] = await Promise.all([
      a.callTool({ name: 'get_divergences', arguments: {} }),
      b.callTool({ name: 'get_divergences', arguments: {} }),
    ])
    const ta = textOf(ra)
    const tb = textOf(rb)
    expect(ta).toContain(lineA)
    expect(ta).not.toContain(lineB)
    expect(ta).not.toContain('process-wide')
    expect(tb).toContain(lineB)
    expect(tb).not.toContain(lineA)
    expect(seenA.every((p) => p.includes('/projects/alpha/'))).toBe(true)
    expect(seenB.every((p) => p.includes('/projects/beta/'))).toBe(true)
    expect(seenA.length).toBeGreaterThan(0)
    expect(seenB.length).toBeGreaterThan(0)
  })

  it('leaves the process-wide line in place for a server built without one', async () => {
    setBindingLine('project=entry · binding=local · daemon=pid:2')
    const c = await connect(createNeatMcpServer({ client: slowClient([], 0) }))
    expect(textOf(await c.callTool({ name: 'get_divergences', arguments: {} }))).toContain('project=entry')
  })
})

describe('@neat.is/mcp/server', () => {
  it("exports the error classes its own tools read, so a host's client can answer like createHttpClient", async () => {
    // Loaded from the built CJS entry, which is what a host imports: the class a host throws must be the one the
    // bundled tools check with instanceof.
    const dist = createRequire(import.meta.url)(join(here, '..', 'dist', 'server.cjs')) as typeof import('../src/server.js')
    const throwing = (err: Error): HttpClient => ({
      async get<T>(): Promise<T> {
        throw err
      },
    })
    const noGate = await connect(dist.createNeatMcpServer({ client: throwing(new dist.HttpError(404, 'not found')) }))
    expect(textOf(await noGate.callTool({ name: 'gate_verdict', arguments: {} }))).toContain('No gate has run for this project yet')

    const elsewhere = await connect(
      dist.createNeatMcpServer({ client: throwing(new dist.ProjectNotFoundError('other', 'GET /projects/other/gate/verdict')) }),
    )
    const r = await elsewhere.callTool({ name: 'gate_verdict', arguments: { project: 'other' } })
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain('does not serve project "other"')

    const slow = await connect(dist.createNeatMcpServer({ client: throwing(new dist.RequestTimeoutError('Timed out after 30000ms')) }))
    expect(textOf(await slow.callTool({ name: 'gate_verdict', arguments: {} }))).toContain('Timed out after 30000ms')
  })

  it('carries no engine: the built entries load no @neat.is/core module, and the package does not depend on it', () => {
    // A host installs @neat.is/mcp to build servers; it should not install the engine (tree-sitter, grammars,
    // grpc, pg) to do it. The few core helpers the tools use are bundled into dist at build time.
    const dist = join(here, '..', 'dist')
    for (const file of ['server.cjs', 'server.js', 'index.cjs', 'index.js']) {
      const code = readFileSync(join(dist, file), 'utf8')
      expect(code, file).not.toMatch(/(require\(|from\s*)["']@neat\.is\/core/)
    }
    for (const chunk of readdirSync(dist).filter((f) => /^chunk-.*\.js$/.test(f))) {
      expect(readFileSync(join(dist, chunk), 'utf8'), chunk).not.toMatch(/from\s*["']@neat\.is\/core/)
    }
    const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
    expect(Object.keys(pkg.dependencies ?? {})).not.toContain('@neat.is/core')
  })

  it('starts nothing when imported: no target resolution, no stdio server, no output', () => {
    const entry = join(here, '..', 'dist', 'server.cjs')
    const env = { ...process.env }
    delete env.NEAT_CORE_URL
    delete env.NEAT_MCP_HTTP_PORT
    const run = spawnSync(
      process.execPath,
      ['-e', `const m = require(${JSON.stringify(entry)}); process.stdout.write(typeof m.createNeatMcpServer)`],
      { env, encoding: 'utf8', timeout: 10_000, input: '' },
    )
    expect(run.status).toBe(0)
    expect(run.stdout).toBe('function')
    expect(run.stderr).toBe('')
  })
})
