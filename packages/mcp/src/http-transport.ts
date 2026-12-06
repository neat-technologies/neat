// The remote side of the MCP server (ADR-296): the same tool surface served over
// MCP streamable HTTP, so an agent on any laptop can reach a NEAT that runs
// somewhere else without installing anything. Claude Code and Codex speak this
// transport natively; the hosted platform runs this entry point in front of a
// tenant daemon, and a self-hoster can run it in front of their own.
//
// What it does, and what it deliberately doesn't:
// - Every request must carry `Authorization: Bearer <NEAT_MCP_HTTP_TOKEN>`. The
//   server refuses to start without that token, so there is no unauthenticated
//   remote MCP endpoint. The compare is constant time.
// - The inbound token is checked and then dropped. It is never forwarded to the
//   daemon (the server reaches the daemon with its own resolved bearer, exactly
//   as the stdio server does), never logged, and never reaches the graph.
// - One MCP session is one McpServer, built by the caller's factory when the
//   session initializes. That is the per-session story ADR-260 asked for: the
//   session-start lead is composed per session, as it is per stdio process.
// - Sessions are capped so a client that never closes them can't grow memory
//   without bound.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'

export const MCP_HTTP_PATH = '/mcp'
const DEFAULT_HOST = '127.0.0.1'
const MAX_BODY_BYTES = 4 * 1024 * 1024
const DEFAULT_MAX_SESSIONS = 64

export interface HttpTransportConfig {
  port: number
  host: string
  token: string
  maxSessions: number
}

export interface McpSession {
  server: McpServer
  // Called when the session ends: stop timers the server holds (the incidents poll).
  stop: () => void
}

export interface RunningHttpTransport {
  url: string
  close: () => Promise<void>
}

/**
 * Read the HTTP mode settings from the environment. Returns undefined when
 * NEAT_MCP_HTTP_PORT is unset (the server runs over stdio, as it always has),
 * and throws a plain-language error for a setting that can't work, so the
 * server never comes up half-configured.
 */
export function readHttpTransportConfig(env: NodeJS.ProcessEnv = process.env): HttpTransportConfig | undefined {
  const rawPort = env.NEAT_MCP_HTTP_PORT
  if (rawPort === undefined || rawPort === '') return undefined
  const port = Number(rawPort)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`NEAT_MCP_HTTP_PORT must be a port number (0-65535), got "${rawPort}"`)
  }
  const token = env.NEAT_MCP_HTTP_TOKEN
  if (!token || token.trim().length === 0) {
    throw new Error(
      'NEAT_MCP_HTTP_PORT is set but NEAT_MCP_HTTP_TOKEN is not. The HTTP transport only runs with a bearer token; ' +
        'set NEAT_MCP_HTTP_TOKEN to the token clients will send, then start again.',
    )
  }
  const rawMax = env.NEAT_MCP_HTTP_MAX_SESSIONS
  const max = rawMax ? Number(rawMax) : DEFAULT_MAX_SESSIONS
  return {
    port,
    host: env.NEAT_MCP_HTTP_HOST && env.NEAT_MCP_HTTP_HOST.length > 0 ? env.NEAT_MCP_HTTP_HOST : DEFAULT_HOST,
    token,
    maxSessions: Number.isInteger(max) && max > 0 ? max : DEFAULT_MAX_SESSIONS,
  }
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

/**
 * Whether an Authorization header carries the expected bearer. Both sides are
 * hashed first so the compare is constant time regardless of length.
 */
export function bearerMatches(header: string | string[] | undefined, expected: string): boolean {
  if (typeof header !== 'string') return false
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match) return false
  return timingSafeEqual(digest(match[1]!.trim()), digest(expected))
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) return
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}

function rpcError(res: http.ServerResponse, status: number, message: string, headers?: Record<string, string>): void {
  sendJson(res, status, { jsonrpc: '2.0', error: { code: -32000, message }, id: null }, headers)
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = chunk as Buffer
    size += buf.length
    if (size > MAX_BODY_BYTES) throw new BodyError(413, 'request body too large')
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.length === 0) return undefined
  try {
    return JSON.parse(text)
  } catch {
    throw new BodyError(400, 'request body is not JSON')
  }
}

class BodyError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

function headerValue(req: http.IncomingMessage, name: string): string | undefined {
  const v = req.headers[name]
  return Array.isArray(v) ? v[0] : v
}

/**
 * Serve MCP over streamable HTTP at `/mcp`. `createSession` builds one fresh
 * McpServer per MCP session. Resolves once the port is bound.
 */
export async function startHttpTransport(
  config: HttpTransportConfig,
  createSession: () => Promise<McpSession>,
  log: (line: string) => void = (line) => console.error(line),
): Promise<RunningHttpTransport> {
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; session: McpSession }>()
  const challenge = { 'www-authenticate': 'Bearer realm="neat-mcp"' }

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== MCP_HTTP_PATH) {
      sendJson(res, 404, { error: `not found; the MCP endpoint is ${MCP_HTTP_PATH}` })
      return
    }
    if (!bearerMatches(req.headers.authorization, config.token)) {
      rpcError(res, 401, 'missing or wrong bearer token', challenge)
      return
    }

    const sessionId = headerValue(req, 'mcp-session-id')
    if (sessionId) {
      const live = sessions.get(sessionId)
      if (!live) {
        rpcError(res, 404, 'unknown or expired MCP session; start a new one')
        return
      }
      const body = req.method === 'POST' ? await readJsonBody(req) : undefined
      await live.transport.handleRequest(req, res, body)
      return
    }

    // No session yet: only an initialize POST may open one.
    if (req.method !== 'POST') {
      rpcError(res, 400, 'no MCP session; send an initialize request first')
      return
    }
    const body = await readJsonBody(req)
    if (!isInitializeRequest(body)) {
      rpcError(res, 400, 'no MCP session; send an initialize request first')
      return
    }
    if (sessions.size >= config.maxSessions) {
      rpcError(res, 503, `too many open MCP sessions (${config.maxSessions}); close one and retry`)
      return
    }

    const session = await createSession()
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, { transport, session })
      },
    })
    transport.onclose = () => {
      const id = transport.sessionId
      if (id) sessions.delete(id)
      session.stop()
    }
    await session.server.connect(transport)
    await transport.handleRequest(req, res, body)
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (err instanceof BodyError) {
        rpcError(res, err.status, err.message)
        return
      }
      // The message never includes request headers, so the bearer can't leak here.
      log(`neat-mcp: HTTP request failed: ${err instanceof Error ? err.message : String(err)}`)
      rpcError(res, 500, 'internal error')
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const addr = server.address() as AddressInfo
  const host = addr.family === 'IPv6' ? `[${addr.address}]` : addr.address
  const url = `http://${host}:${addr.port}${MCP_HTTP_PATH}`

  return {
    url,
    close: async () => {
      for (const { transport } of [...sessions.values()]) {
        await transport.close().catch(() => {})
      }
      sessions.clear()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
