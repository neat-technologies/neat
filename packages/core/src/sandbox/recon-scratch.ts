import { isPageRoute, type ErrorEvent } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { handleSpan, readErrorEvents, type IngestContext } from '../ingest.js'
import { httpResponseStatus, incidentMessage, peerAddressFromAttrs } from '../ingest/span.js'
import { parseOtlpRequest, type OtlpTracesRequest, type ParsedSpan } from '../otel.js'
import { RECON_ENV } from '../recon-coverage.js'
import { canonicalizeTemplate, normalizePathTemplate } from '../identity/route.js'
import { CODE_FILEPATH_ATTR, CODE_FILE_PATH_ATTR } from '../otel-code-attrs.js'

// A Recon run's scratch graph, one per side (recon-oracles.md section 1, neat#1982). A copy
// of that side's extracted graph with the run's own spans ingested into it through the
// ordinary ingest path: no new ingest code. In memory only; nothing here is persisted or
// merged into the project graph.

export { RECON_ENV }

/** One side of a run, as the oracles read it. */
export interface ScratchSide {
  /** The extracted graph plus the run's runtime edges. */
  graph: NeatGraph
  /** The incidents the run's spans recorded, from the side's own temporary errors file. */
  incidents: ErrorEvent[]
  /** How many spans the side's sink held. 0 means the run produced none (`no-run-spans`). */
  spans: number
  /** The sink hit its cap and stopped storing spans (`sink-truncated`): the graph is missing some. */
  truncated: boolean
  /** What the side's spans showed, by kind (recon-oracles.md section 3, "A pass says what the run saw"). */
  observed: ObservedKinds
  /**
   * Per service (the span's `service.name`): its server spans, and how many of them carry an `http.route`
   * or a call site (`code.file.path`/`code.filepath`), so a request can be told from another (neat#2448).
   */
  serverByService: Record<string, { server: number; located: number }>
  /**
   * The services the checkout's extracted graph holds routes for (RouteNode `service`), and whether it
   * holds any. A service with none, such as a plain `node:http` app, never had routes to lose.
   */
  routedServices: string[]
  /** The service names the extracted graph knows, to tell a span's service from one it can't match. */
  knownServices: string[]
  /**
   * A package.json in the checkout declares `@neat.is/otel-node`, so the app may load its own copy beside
   * the sandbox's (recon-oracles.md, "An app that loads its own otel-node", neat#2448).
   */
  ownOtelNode?: boolean
  /** By trace and span (`spanKey`): the route whose request the span belongs to. Absent for a span under none. */
  routeOf: ReadonlyMap<string, ServedRoute>
  /** The `key` of every route the side served. */
  served: ReadonlySet<string>
  /** By `spanKey`: a call that never reached what it called, with the address it tried, '' when it names none. */
  unreached: ReadonlyMap<string, string>
}

/** A route as a run's server span names it. */
export interface ServedRoute {
  /** Service, method and template, parameter names dropped, so a renamed parameter is the same route. */
  key: string
  /** `GET /orders/:id`, as declared. */
  name: string
}

export const spanKey = (s: { traceId: string; spanId: string }): string => `${s.traceId}/${s.spanId}`

/** Each span's nearest server span that names a route, itself included. */
function routesOf(spans: readonly ParsedSpan[]): Pick<ScratchSide, 'routeOf' | 'served'> {
  const byKey = new Map(spans.map((s) => [spanKey(s), s]))
  const routeOf = new Map<string, ServedRoute>()
  const served = new Set<string>()
  const read = new Set<string>()
  for (const span of spans) {
    // Up to a span already read, so each is walked through once.
    const below: string[] = []
    let route: ServedRoute | undefined
    for (let at: ParsedSpan | undefined = span; at; ) {
      const id = spanKey(at)
      if (read.has(id)) {
        route = routeOf.get(id)
        break
      }
      read.add(id)
      below.push(id)
      if (at.kind === SPAN_KIND_SERVER && at.httpRoute) {
        const method = (at.httpMethod ?? 'ANY').toUpperCase()
        route = { key: `${at.service} ${method} ${normalizePathTemplate(at.httpRoute)}`, name: `${method} ${canonicalizeTemplate(at.httpRoute)}` }
        served.add(route.key)
        break
      }
      at = at.parentSpanId ? byKey.get(spanKey({ traceId: at.traceId, spanId: at.parentSpanId })) : undefined
    }
    if (route) for (const id of below) routeOf.set(id, route)
  }
  return { routeOf, served }
}

// How a runtime says that nothing answered: no such host, nothing listening, no way there, or no connection in
// time. A server that answered with an error, a refused login or a failed query, is none of these.
const NOT_REACHED =
  /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT)\b|connection refused|connect(?:ion)? timeout|\bconnection to \S+ failed\b/i
const ADDRESS_TRIED = /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT)\s+(\S+)/
// The span of one raw connection, which holds no more than the address and whether it was made.
const CONNECT_SPAN = 'tcp.connect'

/** Where a span's call went, `host:port`. A server span's address is its own. */
function addressOf(span: ParsedSpan): string | undefined {
  const peer = span.kind === SPAN_KIND_SERVER ? undefined : peerAddressFromAttrs(span.attributes)
  const port = span.attributes['server.port'] ?? span.attributes['net.peer.port']
  return peer && `${peer}${port === undefined ? '' : `:${String(port)}`}`.toLowerCase()
}

/**
 * The failed calls that never reached what they called: the span says so, or no connection to its address was
 * made in the whole run. A database call's own words are gone by here (otel-ingest.md, redaction), so for one it
 * is the connections that tell.
 */
function unreachedOf(spans: readonly ParsedSpan[]): Map<string, string> {
  const failed = (span: ParsedSpan): boolean => span.statusCode === 2
  const connected = new Set<string>()
  const refused = new Set<string>()
  const clean = new Set<string>()
  for (const span of spans) {
    const address = addressOf(span)
    if (!address) continue
    if (span.name === CONNECT_SPAN) (failed(span) ? refused : connected).add(address)
    else if (span.kind !== SPAN_KIND_CLIENT) continue
    else if ((httpResponseStatus(span) ?? 0) > 0) connected.add(address)
    else if (!failed(span)) clean.add(address)
  }
  // A client can end its own span clean though nothing answered (ioredis does), so a refused connection outweighs it.
  for (const address of clean) if (!refused.has(address)) connected.add(address)
  const out = new Map<string, string>()
  for (const span of spans) {
    if (!failed(span)) continue
    const address = addressOf(span)
    const said = [span.errorMessage, span.exception?.type, incidentMessage(span), span.attributes['error.type']].filter((s) => typeof s === 'string').join('\n')
    if (address && connected.has(address)) continue
    if (NOT_REACHED.test(said) || (address && refused.has(address))) out.set(spanKey(span), address ?? (ADDRESS_TRIED.exec(said)?.[1] ?? '').toLowerCase())
  }
  return out
}

/** Counts of what a run's spans showed: an oracle's pass names them, so "nothing new" says how much it saw. */
export interface ObservedKinds {
  server: number
  routed: number
  outbound: number
  database: number
  messaging: number
}

const SPAN_KIND_SERVER = 2
const SPAN_KIND_CLIENT = 3

function kindOf(span: ParsedSpan, observed: ObservedKinds): void {
  if (span.dbSystem) observed.database++
  else if (span.messagingSystem) observed.messaging++
  else if (span.kind === SPAN_KIND_SERVER) {
    observed.server++
    if (typeof span.attributes['http.route'] === 'string' && span.attributes['http.route'] !== '') observed.routed++
  } else if (span.kind === SPAN_KIND_CLIENT) observed.outbound++
}

const present = (v: unknown) => typeof v === 'string' && v !== ''
// A server span the oracles can tell from another: it names its route or the code that served it.
const isLocated = (span: ParsedSpan): boolean =>
  present(span.attributes['http.route']) || present(span.attributes[CODE_FILE_PATH_ATTR]) || present(span.attributes[CODE_FILEPATH_ATTR])

/**
 * The sink's span file: one OTLP/JSON export body per line (recon-oracles.md section 2). A line
 * that is not JSON is counted and skipped; the bodies that parsed are still read. Truncation is
 * never read from here: the sink records it out of band (`readSink`, sink.ts), so no body can
 * fake or hide it.
 */
export function readSinkBodies(text: string): { bodies: OtlpTracesRequest[]; malformed: number } {
  const bodies: OtlpTracesRequest[] = []
  let malformed = 0
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      bodies.push(JSON.parse(line) as OtlpTracesRequest)
    } catch {
      malformed++
    }
  }
  return { bodies, malformed }
}

/**
 * Build one side's scratch graph. Every span is ingested under `RECON_ENV`, so the run's
 * runtime edges are keyed apart from production's (env-dimension.md) even when an app's SDK
 * drops the resource attribute NEAT sets.
 */
export async function buildScratchGraph(input: {
  extracted: NeatGraph
  bodies: readonly OtlpTracesRequest[]
  scanPath: string
  errorsPath: string
  /** From `readSink`: the sink's out-of-band flag says it hit its cap. */
  truncated?: boolean
}): Promise<ScratchSide> {
  const graph = input.extracted.copy() as NeatGraph
  const ctx: IngestContext = { graph, errorsPath: input.errorsPath, scanPath: input.scanPath }
  const all: ParsedSpan[] = []
  const serverByService: Record<string, { server: number; located: number }> = {}
  const observed: ObservedKinds = { server: 0, routed: 0, outbound: 0, database: 0, messaging: 0 }
  for (const body of input.bodies) {
    for (const span of parseOtlpRequest(body)) {
      all.push(span)
      kindOf(span, observed)
      if (span.kind === SPAN_KIND_SERVER && !span.dbSystem && !span.messagingSystem) {
        const c = (serverByService[span.service] ??= { server: 0, located: 0 })
        c.server++
        if (isLocated(span)) c.located++
      }
      await handleSpan(ctx, { ...span, env: RECON_ENV })
    }
  }
  const routed = new Set<string>()
  const known = new Set<string>()
  input.extracted.forEachNode((_id, a) => {
    const n = a as { type?: string; service?: unknown; name?: unknown }
    if (n.type === 'RouteNode' && !isPageRoute(n) && typeof n.service === 'string') routed.add(n.service)
    if (n.type === 'ServiceNode' && typeof n.name === 'string') known.add(n.name)
  })
  return {
    graph,
    incidents: await readErrorEvents(input.errorsPath),
    spans: all.length,
    truncated: input.truncated ?? false,
    observed,
    serverByService,
    routedServices: [...routed].sort(),
    knownServices: [...known].sort(),
    ...routesOf(all),
    unreached: unreachedOf(all),
  }
}
