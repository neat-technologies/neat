/**
 * Delegated auth at the daemon boundary (ADR-073 §3 + §4).
 *
 * NEAT does not issue, rotate, or distribute the token — that is the deploy
 * platform's job. This module provides the two surfaces the daemon needs:
 *
 *   - `assertBindAuthority(host, token)` — fail-loud pre-bind check. When no
 *     token is set, the daemon refuses to bind on any non-loopback address.
 *     Loopback-only without a token stays unauthenticated (laptop dev path).
 *
 *   - `mountBearerAuth(app, opts)` — Fastify `onRequest` hook that requires
 *     `Authorization: Bearer <token>` on every request other than the
 *     unauthenticated health/readiness probes. Constant-time comparison. It
 *     runs before the body is read, unzipped or parsed.
 *
 * The same shape covers both the REST host and the OTLP receivers; the OTLP
 * side passes a different token (`NEAT_OTEL_TOKEN ?? NEAT_AUTH_TOKEN`) so the
 * two surfaces rotate independently.
 */

import { timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { isLoopbackHost } from './loopback.js'

// Hosts that count as loopback for the bind-authority gate come from the one
// definition in loopback.ts, re-exported here for this module's callers.
// `0.0.0.0` is explicitly not loopback: it binds on every interface, including
// any public one the operator's box happens to have.
export { isLoopbackHost }

export class BindAuthorityError extends Error {
  constructor(host: string) {
    super(
      `NEAT refuses to bind on a public interface without \`NEAT_AUTH_TOKEN\` set (host="${host}"). Set the token or bind to loopback only.`,
    )
    this.name = 'BindAuthorityError'
  }
}

export function assertBindAuthority(host: string, token: string | undefined): void {
  if (token && token.length > 0) return
  if (isLoopbackHost(host)) return
  throw new BindAuthorityError(host)
}

export interface AuthOptions {
  // Bearer token required on every protected route. Undefined / empty → the
  // middleware is not mounted and the route stays unauthenticated. The
  // loopback-only gate above is what keeps that case from being public.
  token?: string
  // When `true`, trust an upstream reverse proxy and skip the request-side
  // check. The fail-loud bind-authority gate still applies upstream. Wired
  // to `NEAT_AUTH_PROXY=true` in production.
  trustProxy?: boolean
  // ADR-073 §3 amendment — public-read mode for reference deployments.
  // When `true`, GET / HEAD / OPTIONS pass through without a bearer; every
  // other verb still requires the token. OTLP ingest is excluded — that
  // surface stays gated unconditionally (the receiver mounts its own
  // middleware without this flag).
  publicRead?: boolean
  // Extra paths to leave unauthenticated, matched exactly (no suffix
  // matching — see the note on DEFAULT_UNAUTH_PATHS below). Used by tests
  // and by ad-hoc callers that mount their own probes.
  extraUnauthenticatedSuffixes?: ReadonlyArray<string>
  // Diagnostic hook fired whenever a request is rejected with 401 for a
  // missing or invalid bearer. The REST host leaves this unset — a human
  // running `curl` doesn't need a server-side line for their own 401. The
  // OTLP receiver passes it so an app whose telemetry is being dropped for a
  // bad token leaves a signal on the daemon side instead of failing silently.
  // The hook does not change the response body or status; it only observes.
  onReject?: () => void
  // A second token that is also accepted until `until` (epoch milliseconds), and
  // never after (neat-infra#457). The OTLP receiver passes it during a token
  // rotation, so an exporter still holding the old ingest token keeps sending
  // while its own deploy picks up the new one. The REST host never sets it: the
  // graph token rotates at once.
  previous?: PreviousToken
  // The clock the overlap window is read against. Tests set it.
  now?: () => number
}

/** A rotated-out token and the moment it stops being accepted (epoch milliseconds). */
export interface PreviousToken {
  token: string
  until: number
}

/**
 * Whether `provided` is the expected bearer, or the previous one inside its window.
 * Both comparisons are constant-time and both always run, so a reply's timing says
 * nothing about which token a request came close to, or whether a window is open.
 */
export function bearerMatches(
  provided: Buffer,
  expected: Buffer,
  previous: { token: Buffer; until: number } | undefined,
  now: number,
): boolean {
  const same = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b)
  const current = same(provided, expected)
  const old = previous !== undefined && same(provided, previous.token)
  return current || (old && previous !== undefined && now < previous.until)
}

/** A previous token as the checks hold it: undefined when it is empty, the same as the current one, or has no usable expiry. */
export function previousTokenBuffer(
  previous: PreviousToken | undefined,
  current: string,
): { token: Buffer; until: number } | undefined {
  if (!previous || previous.token.length === 0 || previous.token === current) return undefined
  if (!Number.isFinite(previous.until)) return undefined
  return { token: Buffer.from(previous.token, 'utf8'), until: previous.until }
}

// Verbs the public-read split treats as reads. Everything else is a write
// and keeps the bearer requirement.
const PUBLIC_READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS'])

// A probe is a read with no body. Any other method on a probe's path is checked like the rest.
const PROBE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD'])

// Probes that always stay open. `/health` is dual-mounted under
// `/projects/:project/` too (registerRoutes mounts it both unprefixed and
// inside the `/projects/:project` plugin scope) — that's the one project-
// scoped variant a real route relies on today. ADR-073 §3 names `/healthz`
// and `/readyz` explicitly as reserved probe paths (no handler registers them
// yet); `/health` is the existing endpoint the web shell and CI smoke already
// lean on. `/api/config` is the public-read negotiation endpoint — the web
// shell hits it before any authed call to learn which mode the daemon is
// running in.
//
// Matching used to be `path === suffix || path.endsWith(suffix)`, which
// exempts *any* path that merely ends with one of these strings — a future
// protected route named e.g. `/admin/health` would slip through
// unauthenticated by accident. Matching is now exact on the root path, plus
// one explicit pattern for the `/projects/:project/<name>` shape. Nothing
// else qualifies.
const DEFAULT_UNAUTH_PATHS: ReadonlyArray<string> = [
  '/health',
  '/healthz',
  '/readyz',
  '/api/config',
]

// `/projects/<one segment>/health` (or /healthz, /readyz, /api/config) —
// exactly one path segment for the project name, nothing before `/projects`
// and nothing after the probe name. Built from DEFAULT_UNAUTH_PATHS so the
// two lists can't drift.
const PROJECT_SCOPED_UNAUTH_PATTERN = new RegExp(
  `^/projects/[^/]+/(?:${DEFAULT_UNAUTH_PATHS.map((p) => p.slice(1)).join('|')})$`,
)

/** Route config marking a route as authenticated by its own handler. */
export const BEARER_DELEGATED = { bearerDelegated: true } as const

function isBearerDelegated(req: FastifyRequest): boolean {
  const config = req.routeOptions?.config as { bearerDelegated?: unknown } | undefined
  return config?.bearerDelegated === true
}

/** The check `mountBearerAuth` puts on an app: it answers 401 itself, or calls `done`. */
export type BearerCheck = (req: FastifyRequest, reply: FastifyReply, done: (err?: Error) => void) => void

/**
 * Returns the check it mounted, or undefined when this app takes requests without a token. The returned check
 * applies to whatever request it is handed: standing aside for a delegated route is the mounted hook's part.
 */
export function mountBearerAuth(app: FastifyInstance, opts: AuthOptions): BearerCheck | undefined {
  if (!opts.token || opts.token.length === 0) return undefined
  if (opts.trustProxy) return undefined

  const expected = Buffer.from(opts.token, 'utf8')
  const previous = previousTokenBuffer(opts.previous, opts.token)
  const now = opts.now ?? Date.now
  const exactUnauthPaths = new Set([
    ...DEFAULT_UNAUTH_PATHS,
    ...(opts.extraUnauthenticatedSuffixes ?? []),
  ])
  const publicRead = opts.publicRead === true

  const check: BearerCheck = (req, reply, done) => {
    const path = (req.url.split('?')[0] ?? '').replace(/\/+$/, '')
    if (PROBE_METHODS.has(req.method) && (exactUnauthPaths.has(path) || PROJECT_SCOPED_UNAUTH_PATTERN.test(path))) {
      done()
      return
    }

    // Public-read split: GET / HEAD / OPTIONS pass through anonymously, every
    // other verb keeps the bearer check. The token still authorizes writes,
    // and the bind-authority gate above still demands a token for non-loopback
    // binds — public-read enables anonymous reads on top of that, it doesn't
    // replace either invariant.
    if (publicRead && PUBLIC_READ_METHODS.has(req.method)) {
      done()
      return
    }

    const header = req.headers.authorization
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      opts.onReject?.()
      void reply.code(401).send({ error: 'unauthorized' })
      return
    }
    const provided = Buffer.from(header.slice('Bearer '.length).trim(), 'utf8')
    if (!bearerMatches(provided, expected, previous, now())) {
      opts.onReject?.()
      void reply.code(401).send({ error: 'unauthorized' })
      return
    }
    done()
  }
  app.addHook('onRequest', (req: FastifyRequest, reply: FastifyReply, done: (err?: Error) => void) => {
    // A route that checks a different bearer itself. The OTLP routes served on
    // the REST listener are gated by the ingest token, not this one, so this
    // hook stands aside and the receiver's check decides (ADR-073 §4). The
    // flag lives on the route, so no path string can claim it by resemblance.
    if (isBearerDelegated(req)) done()
    else check(req, reply, done)
  })
  return check
}

export interface LocalWriteTokenOptions {
  // The local token (local-token.ts). Undefined: nothing is mounted. `unavailable`:
  // the daemon couldn't make one, so every change is refused with that reason.
  token: string | { unavailable: string } | undefined
  // Refuse every token-less write. Off for one release line, so a client from
  // before the local token keeps working; NEAT_LOCAL_TOKEN_STRICT=1 turns it on.
  strict: boolean
  // Called once per client name for a token-less write let through.
  onTokenless?: (client: string, method: string, path: string) => void
}

const WRITE_EXEMPT_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * On a daemon with no NEAT_AUTH_TOKEN (loopback only), require the local token on
 * every request that can change something: any method but GET, HEAD and OPTIONS.
 * Routes that check their own bearer (the OTLP routes on the REST listener) stand
 * aside, as they do for the operator token. A wrong token is always refused. A
 * missing one is let through, outside strict mode, only for a request with no
 * Origin and no Sec-Fetch-Site; it is logged once per client name.
 */
export function mountLocalWriteToken(app: FastifyInstance, opts: LocalWriteTokenOptions): void {
  if (opts.token === undefined) return
  if (typeof opts.token !== 'string') {
    const reason = opts.token.unavailable
    app.addHook('onRequest', (req: FastifyRequest, reply: FastifyReply, done: (err?: Error) => void) => {
      if (WRITE_EXEMPT_METHODS.has(req.method) || isBearerDelegated(req)) {
        done()
        return
      }
      void reply.code(503).send({ error: 'unavailable', reason })
    })
    return
  }
  if (opts.token.length === 0) return
  const expected = Buffer.from(opts.token, 'utf8')
  const warned = new Set<string>()
  app.addHook('onRequest', (req: FastifyRequest, reply: FastifyReply, done: (err?: Error) => void) => {
    if (WRITE_EXEMPT_METHODS.has(req.method) || isBearerDelegated(req)) {
      done()
      return
    }
    const header = req.headers.authorization
    if (typeof header === 'string' && header.startsWith('Bearer ')) {
      const provided = Buffer.from(header.slice('Bearer '.length).trim(), 'utf8')
      if (provided.length === expected.length && timingSafeEqual(provided, expected)) {
        done()
        return
      }
      void reply.code(401).send({ error: 'unauthorized' })
      return
    }
    // A browser sends Origin on every POST and Sec-Fetch-Site on every request. Node's own
    // fetch sends Sec-Fetch-Mode too, so that one says nothing.
    const browserish = req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined
    if (opts.strict || browserish) {
      void reply.code(401).send({
        error: 'unauthorized',
        reason: 'this daemon needs its local token for changes; upgrade the neat client that sent this',
      })
      return
    }
    const ua = req.headers['x-neat-client'] ?? req.headers['user-agent'] ?? 'unknown client'
    const client = Array.isArray(ua) ? ua[0] ?? 'unknown client' : ua
    if (!warned.has(client)) {
      warned.add(client)
      opts.onTokenless?.(client, req.method, (req.url.split('?')[0] ?? ''))
    }
    done()
  })
}

export function localTokenStrictFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBoolEnv(env.NEAT_LOCAL_TOKEN_STRICT)
}

// Read both tokens from the environment in one place so server.ts, daemon.ts,
// and the OTel receivers all agree on precedence (ADR-073 §4). `publicRead`
// rides the same shape so callers don't need a second env read.
export interface AuthEnv {
  authToken: string | undefined
  otelToken: string | undefined
  // The ingest token being rotated out, accepted until its expiry (neat-infra#457).
  // Undefined unless both NEAT_OTEL_TOKEN_PREVIOUS and a readable, future-or-past
  // NEAT_OTEL_TOKEN_PREVIOUS_UNTIL are set beside NEAT_OTEL_TOKEN.
  otelTokenPrevious: PreviousToken | undefined
  trustProxy: boolean
  publicRead: boolean
}

function parseBoolEnv(v: string | undefined): boolean {
  if (!v) return false
  return v === 'true' || v === '1'
}

export function readAuthEnv(env: NodeJS.ProcessEnv = process.env): AuthEnv {
  const t = env.NEAT_AUTH_TOKEN
  const ot = env.NEAT_OTEL_TOKEN
  return {
    authToken: t && t.length > 0 ? t : undefined,
    otelToken: ot && ot.length > 0 ? ot : t && t.length > 0 ? t : undefined,
    otelTokenPrevious: readPreviousOtelToken(env),
    trustProxy: env.NEAT_AUTH_PROXY === 'true',
    publicRead: parseBoolEnv(env.NEAT_PUBLIC_READ),
  }
}

/**
 * The ingest token being rotated out (neat-infra#457): `NEAT_OTEL_TOKEN_PREVIOUS`, accepted
 * until `NEAT_OTEL_TOKEN_PREVIOUS_UNTIL`, an ISO-8601 time with an offset or `Z`. It fails
 * closed: with no expiry, an expiry that can't be read, or no `NEAT_OTEL_TOKEN` to be the
 * previous one of, there is no previous token. An old token is never accepted without an end.
 * Only the ingest token has this; `NEAT_AUTH_TOKEN` rotates at once.
 */
export function readPreviousOtelToken(env: NodeJS.ProcessEnv = process.env): PreviousToken | undefined {
  const token = env.NEAT_OTEL_TOKEN_PREVIOUS
  const until = env.NEAT_OTEL_TOKEN_PREVIOUS_UNTIL
  if (!token || token.length === 0 || !until || !env.NEAT_OTEL_TOKEN) return undefined
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(until.trim())) return undefined
  const at = Date.parse(until.trim())
  return Number.isFinite(at) ? { token, until: at } : undefined
}

