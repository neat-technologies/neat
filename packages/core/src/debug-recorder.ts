// The daemon side of debug mode (#878, debug-mode.ts). While the switch is on,
// each REST query the daemon answers becomes one row in the debug log: the
// route, who asked (the `x-neat-client` header the MCP server and the CLI send),
// the status, how long it took, and a few counts read from the answer — the
// blast radius size, and how many items each top-level list held — so an empty
// or failed answer shows up without the answer itself being stored.
//
// Off is the default, and off costs one cached flag check per response. The
// recorder never changes a response and never fails one: a write error is
// dropped.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { appendDebugRecord, debugEnabledCached, type DaemonDebugRecord } from './debug-mode.js'

// Routes that are not an agent asking the graph something: liveness, the
// streams, OTLP ingest (one request per span batch), and the console's
// bootstrap reads. Matched on the route with any `/projects/:project` prefix
// removed.
const SKIP_ROUTES = new Set([
  '/health',
  '/events',
  '/incident-triggers',
  '/finding-triggers',
  '/api/config',
  '/projects',
  '/v1/traces',
  '/v1/logs',
  '/v1/metrics',
])

// Answers larger than this are not parsed for counts (a whole-graph read).
const MAX_SUMMARY_BYTES = 1_000_000
const MAX_PATH = 300
const MAX_ERROR = 200

export function normalizeRoute(routeUrl: string | undefined, rawUrl: string): string {
  const base = routeUrl ?? rawUrl.split('?')[0] ?? rawUrl
  return base.replace(/^\/projects\/:project(?=\/|$)/, '') || '/'
}

export function shouldRecord(method: string, route: string): boolean {
  if (method === 'OPTIONS' || method === 'HEAD') return false
  if (SKIP_ROUTES.has(route)) return false
  if (route.startsWith('/v1/')) return false
  return true
}

export interface PayloadSummary {
  totalAffected?: number
  counts?: Record<string, number>
  error?: string
}

// A few numbers from a JSON answer. Anything that is not a JSON object string
// under the size cap summarises to nothing.
export function summarizePayload(payload: unknown): PayloadSummary {
  if (typeof payload !== 'string' || payload.length === 0 || payload.length > MAX_SUMMARY_BYTES) return {}
  if (payload[0] !== '{') return {}
  let body: unknown
  try {
    body = JSON.parse(payload)
  } catch {
    return {}
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {}
  const obj = body as Record<string, unknown>
  const out: PayloadSummary = {}
  if (typeof obj.totalAffected === 'number') out.totalAffected = obj.totalAffected
  if (typeof obj.error === 'string') out.error = obj.error.slice(0, MAX_ERROR)
  const counts: Record<string, number> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (Array.isArray(value)) counts[key] = value.length
  }
  if (Object.keys(counts).length > 0) out.counts = counts
  return out
}

function projectOf(req: FastifyRequest, singleProject: string | undefined): string | undefined {
  const named = (req.params as { project?: unknown } | undefined)?.project
  if (typeof named === 'string' && named.length > 0) return named
  return singleProject
}

export interface DebugRecorderOptions {
  singleProject?: string
  // Injected by tests; production reads the flag and appends to the log.
  enabled?: () => boolean
  append?: (record: DaemonDebugRecord) => Promise<void>
  now?: () => Date
}

export function mountDebugRecorder(app: FastifyInstance, opts: DebugRecorderOptions = {}): void {
  const enabled = opts.enabled ?? (() => debugEnabledCached())
  const append = opts.append ?? appendDebugRecord
  const now = opts.now ?? (() => new Date())
  // Appends run one after another so the log keeps the order responses went out.
  let chain: Promise<void> = Promise.resolve()
  // A callback hook, not an async one: it hands the payload on in the same
  // tick, so the response is timed exactly as it is without the recorder.
  app.addHook('onSend', (req, reply, payload, done) => {
    if (enabled()) record(req, reply, payload)
    done(null, payload)
  })

  function record(req: FastifyRequest, reply: FastifyReply, payload: unknown): void {
    try {
      const route = normalizeRoute(req.routeOptions?.url, req.url)
      if (!shouldRecord(req.method, route)) return
      const client = req.headers['x-neat-client']
      // `neat debug watch` polls the graph, and an MCP server polls incidents and
      // violations for its resource notifications; neither is the agent's usage.
      if (client === 'debug' || client === 'mcp-poll') return
      const project = projectOf(req, opts.singleProject)
      const row: DaemonDebugRecord = {
        ts: now().toISOString(),
        source: 'daemon',
        ...(project ? { project } : {}),
        ...(typeof client === 'string' && client.length > 0 ? { client: client.slice(0, 40) } : {}),
        method: req.method,
        route,
        path: req.url.slice(0, MAX_PATH),
        status: reply.statusCode,
        ms: Math.round(reply.elapsedTime),
        ...summarizePayload(payload),
      }
      chain = chain.then(() => append(row)).catch(() => {})
    } catch {
      // Recording is best-effort; the response goes out unchanged.
    }
  }
}
