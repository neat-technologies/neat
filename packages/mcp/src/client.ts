// Thin HTTP client for the neat-core REST surface. Tools call out via this
// instead of fetch() directly so tests can swap in a stub implementation
// without monkey-patching globals.

import { localTokenFor } from '@neat.is/core/project-resolve'
import { liveDaemons, PROJECT_FIX } from './base-url.js'

export interface HttpClient {
  get<T>(path: string): Promise<T>
  // POST and DELETE are optional on the interface so test stubs that only need
  // GET don't have to implement them. Production createHttpClient always
  // provides both. DELETE backs the connector disconnect tool (ADR-228).
  post?<T>(path: string, body: unknown): Promise<T>
  del?<T>(path: string): Promise<T>
}

// A daemon that has bound its port but isn't answering yet — mid-boot, wedged
// mid-extraction, deadlocked, or sitting behind a proxy that black-holes the
// request — accepts the TCP connection and then never writes a response. With
// no deadline on the fetch, undici only gives up at its 5-minute headers
// timeout, which to an interactive agent is indistinguishable from a hang. The
// MCP surface must stay queryable "at all times": a slow or wedged daemon has
// to surface as a clean, bounded error the agent can act on, never an open-
// ended wait. So every request carries a deadline; when it trips we translate
// the abort into a plain-language error the tool layer formats as isError.
const DEFAULT_TIMEOUT_MS = 30_000

function resolveTimeoutMs(explicit?: number): number {
  if (typeof explicit === 'number' && explicit > 0) return explicit
  const fromEnv = Number(process.env.NEAT_CORE_TIMEOUT_MS)
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv
  return DEFAULT_TIMEOUT_MS
}

// AbortSignal.timeout rejects the fetch with a DOMException named
// 'TimeoutError'; a caller-triggered abort surfaces as 'AbortError'. Match on
// the name rather than the type so this holds across Node's DOMException /
// Error representations.
function isTimeoutAbort(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name
  return name === 'TimeoutError' || name === 'AbortError'
}

// ADR-259 — a local target that doesn't answer. Name the daemons that ARE
// running, so an agent whose MCP server landed on the wrong port reads the exact
// fix instead of a bare connection error: the overnight arm sat on :8080 while
// the project's daemon ran on :8098.
export function localDaemonHint(origin: string): string {
  const live = liveDaemons()
  const restart = 'then restart the agent session so the MCP server picks it up.'
  if (live.length === 0) {
    return 'No NEAT daemon is running. Start one with `npx neat.is` (or `npx neat.is up`) in the project directory, then retry.'
  }
  const list = live.map((d) => `${d.record.project} → http://localhost:${d.record.ports.rest}`).join(', ')
  return `This MCP server is aimed at ${origin}, but no NEAT daemon answers there. Running: ${list}. ${PROJECT_FIX} — ${restart}`
}


function daemonRecoveryHint(url: string): string {
  let hostname = ''
  let origin = url
  try {
    const parsed = new URL(url)
    hostname = parsed.hostname
    origin = parsed.origin
  } catch {
    // An unparseable endpoint gets the generic hint below.
  }
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]') {
    return localDaemonHint(origin)
  }
  // Hosted tenant daemons run on Cloud Run or under neat.is. Anything else is a
  // self-hosted daemon pinned with NEAT_CORE_URL, which app.neat.is can't see.
  if (hostname.endsWith('.run.app') || hostname === 'neat.is' || hostname.endsWith('.neat.is')) {
    return "The hosted daemon isn't answering. Check its status at app.neat.is, then retry."
  }
  return `Check that the NEAT daemon at ${origin} is running and reachable, then retry.`
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  method: string,
  path: string,
): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    if (isTimeoutAbort(err)) {
      throw new RequestTimeoutError(
        `Timed out after ${timeoutMs}ms waiting for neat-core on ${method} ${path} — ` +
          `the daemon may be starting up, busy, or wedged. Confirm it is reachable ` +
          `(curl its /health endpoint) or raise NEAT_CORE_TIMEOUT_MS.`,
      )
    }
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(
      `Cannot reach the NEAT daemon on ${method} ${path}: ${detail}. ${daemonRecoveryHint(url)}`,
      { cause: err },
    )
  }
}

// ADR-073 §3 — the MCP server is a first-party read client, so it carries the
// operator's bearer on every call the same way the CLI does. `bearerToken`
// comes from `NEAT_AUTH_TOKEN` (sourced once in index.ts). Empty / undefined
// keeps the header off, so an unauthenticated loopback dev daemon still works.
// `timeoutMs` bounds every request; it defaults to NEAT_CORE_TIMEOUT_MS or 30s
// and is overridable for tests.
export function createHttpClient(
  baseUrl: string,
  bearerToken?: string,
  timeoutMs?: number,
  // `x-neat-client` names this caller to the daemon's debug recorder (#878), so
  // `neat debug report` can tell the agent's queries from a person's. The
  // resource poll sends `mcp-poll`, which the recorder leaves out.
  clientTag: 'mcp' | 'mcp-poll' = 'mcp',
): HttpClient {
  const root = baseUrl.replace(/\/$/, '')
  const deadline = resolveTimeoutMs(timeoutMs)
  // With no operator token, a loopback daemon gets the local token (core local-token.ts).
  const bearer = bearerToken && bearerToken.length > 0 ? bearerToken : localTokenFor(root)
  const authHeader: Record<string, string> = {
    'x-neat-client': clientTag,
    ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
  }
  return {
    async get<T>(path: string): Promise<T> {
      const res = await fetchWithTimeout(
        `${root}${path}`,
        { headers: { ...authHeader } },
        deadline,
        'GET',
        path,
      )
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        throw httpErrorFor(res.status, res.statusText, 'GET', path, body)
      }
      return (await res.json()) as T
    },
    async post<T>(path: string, body: unknown): Promise<T> {
      const res = await fetchWithTimeout(
        `${root}${path}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...authHeader },
          body: JSON.stringify(body),
        },
        deadline,
        'POST',
        path,
      )
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw httpErrorFor(res.status, res.statusText, 'POST', path, text)
      }
      return (await res.json()) as T
    },
    async del<T>(path: string): Promise<T> {
      const res = await fetchWithTimeout(
        `${root}${path}`,
        { method: 'DELETE', headers: { ...authHeader } },
        deadline,
        'DELETE',
        path,
      )
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        throw httpErrorFor(res.status, res.statusText, 'DELETE', path, body)
      }
      return (await res.json()) as T
    },
  }
}

export class HttpError extends Error {
  /** What core said the answer couldn't count (not-counted.ts). */
  notCounted?: string
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

// A 404 whose body is the core's `{"error":"project not found"}` — the daemon
// this MCP server is pointed at does not host that project (#884). This is a
// different failure from a node-not-found 404: the tool layer must NOT swallow
// it into an empty "no results" answer (which reads as a confident, wrong answer
// about a codebase the core isn't even serving). It carries the project name so
// the message can name it.
export class ProjectNotFoundError extends HttpError {
  constructor(public readonly project: string, where: string) {
    super(
      404,
      `neat-core does not serve project "${project}" (on ${where}). This MCP server is pointed at a daemon for a different codebase — it cannot answer about "${project}". Point it at that project's daemon (set NEAT_CORE_URL, or run the agent from the project directory so it discovers the local daemon), then retry.`,
    )
    this.name = 'ProjectNotFoundError'
  }
}

// Distinguish a project-not-found 404 (the core doesn't host the project) from
// any other error, so the client throws the right type once, centrally.
function httpErrorFor(
  status: number,
  statusText: string,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body: string,
): HttpError {
  if (status === 404) {
    try {
      const parsed = JSON.parse(body) as { error?: unknown; project?: unknown }
      if (parsed && parsed.error === 'project not found' && typeof parsed.project === 'string') {
        return new ProjectNotFoundError(parsed.project, `${method} ${path}`)
      }
    } catch {
      // Not JSON / not the project-not-found shape — fall through to a plain HttpError.
    }
  }
  // A daemon started with NEAT_AUTH_TOKEN refuses a client that carries none
  // (ADR-073 §3). Say where the token goes (ADR-259).
  if (status === 401) {
    return new HttpError(
      status,
      `${status} ${statusText} on ${method} ${path}: ${body}. This daemon requires a bearer token. ` +
        'Set NEAT_AUTH_TOKEN in mcpServers.neat.env (or export it and re-run `npx neat.is claude install` from the project directory), then restart the agent session.',
    )
  }
  const error = new HttpError(status, `${status} ${statusText} on ${method} ${path}: ${body}`)
  try {
    const said = (JSON.parse(body) as { notCounted?: unknown } | null)?.notCounted
    if (typeof said === 'string') error.notCounted = said
  } catch {
    // Not JSON: it says nothing about what wasn't counted.
  }
  return error
}

// Thrown when a request exceeds its deadline. Not an HttpError — there was no
// HTTP response — so the tool layer's 404 fallback doesn't swallow it; it lands
// in the generic branch and surfaces as a formatted isError the agent can read.
export class RequestTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RequestTimeoutError'
  }
}

/**
 * A client for a server that resolved no project (ADR-273): every call rejects
 * with the resolution's reason, so a tool says "no NEAT project here — …" and
 * names the running daemons instead of querying whatever answers on loopback.
 */
export function unresolvedClient(reason: string): HttpClient {
  function fail<T>(): Promise<T> {
    return Promise.reject(new Error(reason))
  }
  return { get: fail, post: fail, del: fail }
}
