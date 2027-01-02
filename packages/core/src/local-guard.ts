// Requests that reach a daemon on this machine's loopback interface come from
// this machine. A web page in the developer's browser is on this machine too, so
// loopback alone says nothing about who is asking. Two things a page can't hide
// tell it apart from the CLI, the MCP server, an editor extension or an app's
// exporter:
//
// - the Host header, which a page reached through a rebound DNS name sends as
//   that name, never as a loopback address;
// - the Origin and Sec-Fetch-Site headers, which a browser adds to a request a
//   page makes to another site, and which first-party clients never send.
//
// So on a loopback connection a request is refused when its Host names anything
// but this machine (or a container's name for it, or NEAT_ALLOWED_HOSTS), or when it carries an Origin (including `null`) or a
// cross-site Sec-Fetch-Site. NEAT_ALLOWED_ORIGINS lists origins to let through
// anyway, matched exactly, for an operator who really serves a page that calls
// the daemon. The check runs in onRequest, before the body is read.
//
// A connection on any other interface is left to the bearer token, which a
// daemon off loopback must have (auth.ts, assertBindAuthority).

import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { isLoopbackHost } from './loopback.js'

export type LocalRequestVerdict = { ok: true } | { ok: false; reason: 'host' | 'origin' | 'cross-site' }

/** The host a Host header names, lower-cased, without its port or a trailing dot. Undefined for an empty header. */
export function hostFromHeader(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  let h = value.trim().toLowerCase()
  if (h.length === 0) return undefined
  if (h.startsWith('[')) {
    const end = h.indexOf(']')
    if (end < 0) return h
    h = h.slice(0, end + 1)
  } else if (h.split(':').length === 2) {
    h = h.slice(0, h.indexOf(':'))
  }
  while (h.endsWith('.')) h = h.slice(0, -1)
  return h
}

// Names a container uses to reach its host (Docker Desktop, Podman). They resolve
// only on this machine, so no page can be served from them: letting them through
// keeps an app in a container able to send spans to the daemon.
const CONTAINER_HOST_NAMES: ReadonlySet<string> = new Set(['host.docker.internal', 'gateway.docker.internal', 'host.containers.internal'])

/** NEAT_ALLOWED_HOSTS: extra Host names to answer, comma-separated, matched without port or case. */
export function allowedHostsFromEnv(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  const extra = (env.NEAT_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((s) => hostFromHeader(s))
    .filter((s): s is string => s !== undefined)
  return new Set([...CONTAINER_HOST_NAMES, ...extra])
}

export function allowedOriginsFromEnv(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  const raw = env.NEAT_ALLOWED_ORIGINS ?? ''
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s !== 'null' && s !== '*'),
  )
}

function single(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v
}

/**
 * The verdict for a request that arrived on a loopback connection. A missing
 * Host is let through: a browser always sends one, so its absence isn't a page.
 */
export function localRequestVerdict(
  headers: IncomingHttpHeaders,
  allowedOrigins: ReadonlySet<string> = new Set(),
  allowedHosts: ReadonlySet<string> = CONTAINER_HOST_NAMES,
): LocalRequestVerdict {
  const host = hostFromHeader(single(headers.host))
  if (host !== undefined && !isLoopbackHost(host) && !allowedHosts.has(host)) return { ok: false, reason: 'host' }
  const origin = single(headers.origin)
  if (origin !== undefined && !allowedOrigins.has(origin.trim())) return { ok: false, reason: 'origin' }
  const site = single(headers['sec-fetch-site'])
  if (site !== undefined && site !== 'none' && site !== 'same-origin' && origin === undefined) {
    return { ok: false, reason: 'cross-site' }
  }
  return { ok: true }
}


export function isLoopbackConnection(req: IncomingMessage): boolean {
  return isLoopbackHost(req.socket?.localAddress ?? undefined)
}

// A Host refused once is said once, so an app in a container addressing the daemon by
// an alias of its own isn't dropped silently. The name comes from the request, so it is
// stripped of control characters and cut short, and only so many names are remembered.
const REFUSED_HOSTS_REMEMBERED = 32
const refusedHosts = new Set<string>()
function noteRefusedHost(raw: string | string[] | undefined): void {
  const name = (hostFromHeader(single(raw)) ?? '').replace(/[^\x21-\x7e]/g, '').slice(0, 100)
  if (name.length === 0 || refusedHosts.has(name) || refusedHosts.size >= REFUSED_HOSTS_REMEMBERED) return
  refusedHosts.add(name)
  console.warn(`neat: refused a request addressed to "${name}"; if that name is this machine (a container's alias for it, say), add it to NEAT_ALLOWED_HOSTS`)
}

const MESSAGES: Record<'host' | 'origin' | 'cross-site', string> = {
  host: 'this daemon only answers requests addressed to localhost or a loopback address',
  origin: 'this daemon does not answer requests from web pages',
  'cross-site': 'this daemon does not answer requests from web pages',
}

/** Mount the check on a Fastify app. Register it before any other hook. */
export function mountLocalGuard(
  app: FastifyInstance,
  opts: { allowedOrigins?: ReadonlySet<string>; allowedHosts?: ReadonlySet<string> } = {},
): void {
  const allowed = opts.allowedOrigins ?? allowedOriginsFromEnv()
  const hosts = opts.allowedHosts ?? allowedHostsFromEnv()
  app.addHook('onRequest', (req: FastifyRequest, reply: FastifyReply, done: (err?: Error) => void) => {
    if (!isLoopbackConnection(req.raw)) {
      done()
      return
    }
    const verdict = localRequestVerdict(req.headers, allowed, hosts)
    if (verdict.ok) {
      done()
      return
    }
    if (verdict.reason === 'host') noteRefusedHost(req.headers.host)
    void reply.code(403).header('connection', 'close').send({ error: 'forbidden', reason: MESSAGES[verdict.reason] })
  })
}

/** The same check for a plain node:http handler. Returns false after answering 403. */
export function passLocalGuard(
  req: IncomingMessage,
  res: ServerResponse,
  allowedOrigins: ReadonlySet<string> = allowedOriginsFromEnv(),
  allowedHosts: ReadonlySet<string> = allowedHostsFromEnv(),
): boolean {
  if (!isLoopbackConnection(req)) return true
  const verdict = localRequestVerdict(req.headers, allowedOrigins, allowedHosts)
  if (verdict.ok) return true
  res.writeHead(403, { 'content-type': 'application/json', connection: 'close' })
  res.end(JSON.stringify({ error: 'forbidden', reason: MESSAGES[verdict.reason] }))
  return false
}
