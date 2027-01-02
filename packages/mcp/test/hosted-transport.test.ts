// MCP from any laptop to a NEAT running elsewhere (#1919 item 5, ADR-296).
//
// Two ways in, both driven against the BUILT server (dist/index.cjs):
// - stdio, the way `npx @neat.is/mcp` runs on a laptop: a hosted login profile
//   (NEAT_PROFILE + ~/.neat/profiles.json) or the env pin (NEAT_CORE_URL +
//   NEAT_AUTH_TOKEN) reaches the remote daemon with its bearer;
// - streamable HTTP (NEAT_MCP_HTTP_PORT), the way a hosted MCP endpoint runs:
//   the client sends its own bearer, the server checks it and reaches the daemon
//   with the daemon's bearer, never the client's.
//
// The "hosted daemon" here is a stand-in HTTP server in this test: it answers
// /health and one graph route the way a real daemon does, refuses requests
// without its bearer, and records every Authorization header it sees. It is a
// test double and lives only in this file.
import { spawn, type ChildProcess } from 'node:child_process'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { bearerMatches, readHttpTransportConfig, startHttpTransport } from '../src/http-transport.js'

const here = dirname(fileURLToPath(import.meta.url))
const serverEntry = join(here, '..', 'dist', 'index.cjs')

const DAEMON_TOKEN = 'daemon-bearer-test-0001'
const MCP_TOKEN = 'mcp-endpoint-bearer-test-0002'

interface StandIn {
  url: string
  seenAuth: string[]
  close: () => Promise<void>
}

// With `prefix`, the stand-in answers only under that path, the way the hosted
// relay serves a project at /me/projects/<id>/agent (neat-infra#359), and
// records anything that arrives outside it.
async function startStandInDaemon(prefix = ''): Promise<StandIn & { outside: string[] }> {
  const seenAuth: string[] = []
  const outside: string[] = []
  const server = http.createServer((req, res) => {
    if (prefix) {
      const raw = req.url ?? '/'
      if (!(raw === prefix || raw.startsWith(`${prefix}/`) || raw.startsWith(`${prefix}?`))) {
        outside.push(`${req.method} ${raw}`)
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'outside the prefix' }))
        return
      }
      req.url = raw.slice(prefix.length) || '/'
    }
    seenAuth.push(req.headers.authorization ?? '')
    if (req.headers.authorization !== `Bearer ${DAEMON_TOKEN}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    const url = new URL(req.url ?? '/', 'http://x')
    res.setHeader('content-type', 'application/json')
    if (url.pathname === '/health') {
      res.end(JSON.stringify({ ok: true, uptimeMs: 1234 }))
      return
    }
    if (url.pathname === '/graph/dependencies/service%3Acheckout' || url.pathname === '/graph/dependencies/service:checkout') {
      res.end(
        JSON.stringify({
          origin: 'service:checkout',
          depth: 3,
          total: 1,
          dependencies: [
            { nodeId: 'database:orders', edgeType: 'CONNECTS_TO', provenance: 'OBSERVED', distance: 1, confidence: 1, path: [] },
          ],
        }),
      )
      return
    }
    // Everything else (the incidents lead read at session start, etc.): empty.
    res.writeHead(404)
    res.end(JSON.stringify({ error: 'not found' }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}${prefix}`,
    seenAuth,
    outside,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

// Env for a spawned server: no inherited NEAT_* so this machine's own config
// (a login, a pinned URL) can't leak into the run.
function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith('NEAT_')) env[k] = v
  }
  return { ...env, NEAT_RESOURCE_POLL_MS: '0', NEAT_SESSION_LEAD: '0', ...extra }
}

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? []
  return content.map((c) => c.text ?? '').join('\n')
}

let daemon: StandIn & { outside: string[] }
let home: string

beforeAll(async () => {
  daemon = await startStandInDaemon()
  home = mkdtempSync(join(os.tmpdir(), 'neat-mcp-hosted-'))
  // What `neat login` writes: a named profile carrying the hosted endpoint and
  // its token, and `active` pointing at it.
  writeFileSync(
    join(home, 'profiles.json'),
    JSON.stringify({ active: 'hosted', profiles: [{ name: 'hosted', endpoint: daemon.url, authToken: DAEMON_TOKEN }] }),
  )
})

afterAll(async () => {
  await daemon?.close()
  if (home) rmSync(home, { recursive: true, force: true })
})

describe('stdio to a hosted daemon', () => {
  let client: Client | undefined
  let stderr = ''

  afterEach(async () => {
    await client?.close().catch(() => {})
    client = undefined
  })

  async function connectStdio(env: Record<string, string>): Promise<Client> {
    stderr = ''
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry],
      // A directory with no NEAT project: the laptop case.
      cwd: home,
      env: cleanEnv(env),
      stderr: 'pipe',
    })
    transport.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString()
    })
    const c = new Client({ name: 'hosted-stdio-test', version: '0.0.0' })
    await c.connect(transport)
    return c
  }

  it('reaches the daemon through a `neat login` profile with its bearer', async () => {
    client = await connectStdio({ NEAT_HOME: home, NEAT_PROFILE: 'hosted' })
    const res = await client.callTool({ name: 'get_dependencies', arguments: { nodeId: 'service:checkout' } })
    const text = textOf(res)
    expect(res.isError).toBeFalsy()
    expect(text).toContain('database:orders')
    expect(text).toContain('binding=pinned')
    expect(text).not.toContain(DAEMON_TOKEN)
    expect(daemon.seenAuth.at(-1)).toBe(`Bearer ${DAEMON_TOKEN}`)
    expect(stderr).not.toContain(DAEMON_TOKEN)
  }, 30_000)

  it('reaches the daemon through the env pin', async () => {
    client = await connectStdio({ NEAT_HOME: home, NEAT_CORE_URL: daemon.url, NEAT_AUTH_TOKEN: DAEMON_TOKEN })
    const res = await client.callTool({ name: 'get_dependencies', arguments: { nodeId: 'service:checkout' } })
    expect(res.isError).toBeFalsy()
    expect(textOf(res)).toContain('database:orders')
    expect(stderr).not.toContain(DAEMON_TOKEN)
  }, 30_000)

  it('says where the token goes when the daemon refuses it, without echoing it', async () => {
    client = await connectStdio({ NEAT_HOME: home, NEAT_CORE_URL: daemon.url, NEAT_AUTH_TOKEN: 'wrong-token-xyz' })
    const res = await client.callTool({ name: 'get_dependencies', arguments: { nodeId: 'service:checkout' } })
    const text = textOf(res)
    expect(res.isError).toBe(true)
    expect(text).toContain('401')
    expect(text).toContain('NEAT_AUTH_TOKEN')
    expect(text).not.toContain('wrong-token-xyz')
  }, 30_000)
})

describe('streamable HTTP transport', () => {
  let child: ChildProcess
  let mcpUrl: string
  let stderr = ''

  beforeAll(async () => {
    child = spawn(process.execPath, [serverEntry], {
      cwd: home,
      env: cleanEnv({
        NEAT_HOME: home,
        NEAT_CORE_URL: daemon.url,
        NEAT_AUTH_TOKEN: DAEMON_TOKEN,
        NEAT_MCP_HTTP_PORT: '0',
        NEAT_MCP_HTTP_TOKEN: MCP_TOKEN,
      }),
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    mcpUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`server never bound; stderr:\n${stderr}`)), 20_000)
      child.stderr!.on('data', (d: Buffer) => {
        stderr += d.toString()
        const m = /serving MCP over HTTP at (\S+)/.exec(stderr)
        if (m) {
          clearTimeout(timer)
          resolve(m[1]!)
        }
      })
      child.once('exit', (code) => reject(new Error(`server exited ${code}; stderr:\n${stderr}`)))
    })
  }, 30_000)

  afterAll(() => {
    child?.kill()
  })

  async function connectHttp(token: string | undefined): Promise<Client> {
    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: token ? { headers: { authorization: `Bearer ${token}` } } : {},
    })
    const c = new Client({ name: 'hosted-http-test', version: '0.0.0' })
    await c.connect(transport)
    return c
  }

  it('answers tools over HTTP and reaches the daemon with the daemon bearer, not the client one', async () => {
    const before = daemon.seenAuth.length
    const c = await connectHttp(MCP_TOKEN)
    try {
      const tools = await c.listTools()
      const names = tools.tools.map((t) => t.name)
      expect(names).toContain('query')
      // The extend tools write the server's disk, not the caller's: off by default here.
      expect(names).not.toContain('neat_apply_extension')
      const res = await c.callTool({ name: 'query', arguments: { op: 'dependencies', nodeId: 'service:checkout' } })
      expect(res.isError).toBeFalsy()
      expect(textOf(res)).toContain('database:orders')
      // An old name still answers over HTTP, through `query`.
      const old = await c.callTool({ name: 'get_dependencies', arguments: { nodeId: 'service:checkout' } })
      expect(old.isError).toBeFalsy()
      expect(textOf(old)).toContain('database:orders')
      expect(textOf(old)).toContain('`get_dependencies` is now `query` with `op: "dependencies"`')
    } finally {
      await c.close()
    }
    const sent = daemon.seenAuth.slice(before)
    expect(sent.length).toBeGreaterThan(0)
    expect(sent.every((h) => h === `Bearer ${DAEMON_TOKEN}`)).toBe(true)
    expect(sent.some((h) => h.includes(MCP_TOKEN))).toBe(false)
    expect(stderr).not.toContain(MCP_TOKEN)
    expect(stderr).not.toContain(DAEMON_TOKEN)
  }, 30_000)

  it('keeps two sessions apart', async () => {
    const a = await connectHttp(MCP_TOKEN)
    const b = await connectHttp(MCP_TOKEN)
    try {
      const [ra, rb] = await Promise.all([
        a.callTool({ name: 'get_dependencies', arguments: { nodeId: 'service:checkout' } }),
        b.callTool({ name: 'get_dependencies', arguments: { nodeId: 'service:checkout' } }),
      ])
      expect(textOf(ra)).toContain('database:orders')
      expect(textOf(rb)).toContain('database:orders')
    } finally {
      await a.close()
      await b.close()
    }
  }, 30_000)

  it('refuses a request with no bearer or the wrong one', async () => {
    const init = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '0' } },
    }
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
    const none = await fetch(mcpUrl, { method: 'POST', headers, body: JSON.stringify(init) })
    expect(none.status).toBe(401)
    expect(none.headers.get('www-authenticate')).toContain('Bearer')
    const wrong = await fetch(mcpUrl, {
      method: 'POST',
      headers: { ...headers, authorization: 'Bearer not-the-token' },
      body: JSON.stringify(init),
    })
    expect(wrong.status).toBe(401)
    expect(await wrong.text()).not.toContain(MCP_TOKEN)
    await expect(connectHttp(undefined)).rejects.toThrow()
  }, 30_000)

  it('rejects a non-initialize request without a session, and an unknown session', async () => {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${MCP_TOKEN}`,
    }
    const body = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const noSession = await fetch(mcpUrl, { method: 'POST', headers, body })
    expect(noSession.status).toBe(400)
    const unknown = await fetch(mcpUrl, { method: 'POST', headers: { ...headers, 'mcp-session-id': 'nope' }, body })
    expect(unknown.status).toBe(404)
  }, 30_000)
})

describe('HTTP transport settings', () => {
  it('stays on stdio when NEAT_MCP_HTTP_PORT is unset', () => {
    expect(readHttpTransportConfig({})).toBeUndefined()
  })

  it('refuses to run without a token', () => {
    expect(() => readHttpTransportConfig({ NEAT_MCP_HTTP_PORT: '8787' })).toThrow(/NEAT_MCP_HTTP_TOKEN/)
  })

  it('refuses a port that is not a port', () => {
    expect(() => readHttpTransportConfig({ NEAT_MCP_HTTP_PORT: 'abc', NEAT_MCP_HTTP_TOKEN: 't' })).toThrow(/port/)
  })

  it('binds loopback unless told otherwise', () => {
    expect(readHttpTransportConfig({ NEAT_MCP_HTTP_PORT: '8787', NEAT_MCP_HTTP_TOKEN: 't' })?.host).toBe('127.0.0.1')
    expect(
      readHttpTransportConfig({ NEAT_MCP_HTTP_PORT: '8787', NEAT_MCP_HTTP_TOKEN: 't', NEAT_MCP_HTTP_HOST: '0.0.0.0' })?.host,
    ).toBe('0.0.0.0')
  })

  it('matches only the exact bearer', () => {
    expect(bearerMatches('Bearer abc', 'abc')).toBe(true)
    expect(bearerMatches('bearer abc', 'abc')).toBe(true)
    expect(bearerMatches('Bearer abcd', 'abc')).toBe(false)
    expect(bearerMatches('Basic abc', 'abc')).toBe(false)
    expect(bearerMatches(undefined, 'abc')).toBe(false)
  })
})

describe('an endpoint with a path prefix (a hosted relay URL)', () => {
  const PREFIX = '/me/projects/p1/agent'
  let relay: StandIn & { outside: string[] }
  let relayHome: string

  beforeAll(async () => {
    relay = await startStandInDaemon(PREFIX)
    relayHome = mkdtempSync(join(os.tmpdir(), 'neat-mcp-relay-'))
    writeFileSync(
      join(relayHome, 'profiles.json'),
      JSON.stringify({ active: 'hosted', profiles: [{ name: 'hosted', endpoint: relay.url, authToken: DAEMON_TOKEN }] }),
    )
  })

  afterAll(async () => {
    await relay?.close()
    if (relayHome) rmSync(relayHome, { recursive: true, force: true })
  })

  async function callThrough(env: Record<string, string>): Promise<string> {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry],
      cwd: relayHome,
      env: cleanEnv({ NEAT_HOME: relayHome, ...env }),
      stderr: 'pipe',
    })
    const c = new Client({ name: 'relay-prefix-test', version: '0.0.0' })
    await c.connect(transport)
    try {
      const res = await c.callTool({ name: 'get_dependencies', arguments: { nodeId: 'service:checkout' } })
      expect(res.isError).toBeFalsy()
      return textOf(res)
    } finally {
      await c.close()
    }
  }

  it('keeps the path through a `neat login` profile', async () => {
    expect(await callThrough({ NEAT_PROFILE: 'hosted' })).toContain('database:orders')
    expect(relay.outside).toEqual([])
  }, 30_000)

  it('keeps the path through NEAT_CORE_URL, with and without a trailing slash', async () => {
    expect(await callThrough({ NEAT_CORE_URL: relay.url, NEAT_AUTH_TOKEN: DAEMON_TOKEN })).toContain('database:orders')
    expect(await callThrough({ NEAT_CORE_URL: `${relay.url}/`, NEAT_AUTH_TOKEN: DAEMON_TOKEN })).toContain('database:orders')
    expect(relay.outside).toEqual([])
  }, 30_000)
})

// Session lifetime over HTTP, driven against startHttpTransport directly with a
// real McpServer per session. `stopped` counts the per-session stop() calls,
// which is what ends a session's incidents poll in the real server.
describe('HTTP sessions are reclaimed (ADR-296 decision 4)', () => {
  const TOKEN = 'session-reclaim-test-token'
  async function serve(maxSessions: number, idleMs: number) {
    let built = 0
    let stopped = 0
    const running = await startHttpTransport(
      { port: 0, host: '127.0.0.1', token: TOKEN, maxSessions, idleMs },
      async () => {
        built++
        const server = new McpServer({ name: 'neat-test', version: '0.0.0' })
        server.tool('ping', 'ping', {}, async () => ({ content: [{ type: 'text', text: 'pong' }] }))
        return { server, stop: () => void stopped++ }
      },
      () => {},
    )
    return { running, counts: () => ({ built, stopped }) }
  }
  async function connect(url: string): Promise<Client> {
    const client = new Client({ name: 'reclaim-test', version: '0.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }),
    )
    return client
  }
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

  it('frees the cap once a closed client goes idle, and stops its session', async () => {
    const { running, counts } = await serve(1, 150)
    try {
      const first = await connect(running.url)
      await first.close() // no DELETE: the SDK client's close() doesn't send one
      await expect(connect(running.url)).rejects.toThrow(/503|too many open MCP sessions/)
      await sleep(500)
      expect(counts().stopped).toBe(1)
      const again = await connect(running.url)
      expect(textOf(await again.callTool({ name: 'ping', arguments: {} }))).toBe('pong')
      await again.close()
    } finally {
      await running.close()
    }
  })

  it('a refused initialize leaves nothing running and takes no slot', async () => {
    const { running, counts } = await serve(1, 60_000)
    try {
      const res = await fetch(running.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', accept: 'text/plain' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '0' } },
        }),
      })
      expect(res.status).toBe(406)
      expect(counts()).toEqual({ built: 1, stopped: 1 })
      const client = await connect(running.url)
      expect(textOf(await client.callTool({ name: 'ping', arguments: {} }))).toBe('pong')
      await client.close()
    } finally {
      await running.close()
    }
  })
})
