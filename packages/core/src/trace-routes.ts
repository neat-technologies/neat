// Which request a span ran in, and the route that request served (neat#2674). A span whose call site names only a
// build chunk (`.next/server/chunks/...`) still happened inside a request to a known route, and that route's source
// file is the nearest real file. The spans that name the route usually end, and so arrive, after the calls made inside
// them, so the receiver notes every span here as soon as it is parsed, before any span of its request is handled.
//
// One trace can hold many requests to one service, so a route is only ever read by following a span's own parents up
// to the request it ran in. Anything that breaks that chain gives no route: never the trace's only route, since
// another request's may not have arrived. No imports: both the receiver and ingest use it.

export interface SpanNote {
  service: string
  spanId?: string
  parentSpanId?: string
  // The span's own kind (2 = SERVER, 3 = CLIENT, 4 = PRODUCER, 5 = CONSUMER) and name, and the route fields it carries, as parsed.
  kind?: number
  name?: string
  nextSpanName?: string
  httpRoute?: string
  httpMethod?: string
}

export interface TraceRouteHint {
  name?: string
  nextSpanName?: string
  httpRoute?: string
  httpMethod?: string
}

interface Link {
  parent?: string
  // The span where its request starts: nothing above it belongs to that request.
  entry?: true
  // An outgoing call (a client or producer span).
  out?: true
  // The route the span names.
  hint?: TraceRouteHint
  // Two different spans came under this id, so it says nothing about either.
  unclear?: true
}

interface Trace {
  links: Map<string, Link>
  hints: number
  expiresAt: number
}

const TTL_MS = 5 * 60 * 1000
const MAX_TRACES = 20_000
// Spans kept for one trace, and for every trace together.
const MAX_LINKS_PER_TRACE = 512
const MAX_LINKS = 200_000
// Spans kept with a route, for every trace together.
const MAX_HINTS = 80_000
const MAX_STEPS = 64

const traces = new Map<string, Trace>()
let linkCount = 0
let hintCount = 0

// A span id is only looked up within its own service: a request served by another service is another request, and
// some tracers give a call and the server span it reaches one id.
const keyOf = (service: string, spanId: string): string => `${service}\n${spanId}`

function drop(traceId: string): void {
  const trace = traces.get(traceId)
  if (!trace) return
  linkCount -= trace.links.size
  hintCount -= trace.hints
  traces.delete(traceId)
}

// Whether a span names the route its request serves: a server span with a route, or Next.js's own route span.
function namesRoute(note: SpanNote): boolean {
  if (note.kind === 2 && note.httpRoute) return true
  return /^executing api route /.test(note.nextSpanName ?? note.name ?? '')
}

function linkOf(note: SpanNote): Link {
  const named = namesRoute(note)
  // A server span's method is kept even when it names no route: its request's route span doesn't carry one.
  const hint: TraceRouteHint | undefined =
    named || (note.kind === 2 && note.httpMethod)
      ? {
          ...(named && note.name ? { name: note.name } : {}),
          ...(named && note.nextSpanName ? { nextSpanName: note.nextSpanName } : {}),
          ...(named && note.httpRoute ? { httpRoute: note.httpRoute } : {}),
          ...(note.httpMethod ? { httpMethod: note.httpMethod } : {}),
        }
      : undefined
  return {
    ...(note.parentSpanId ? { parent: note.parentSpanId } : {}),
    ...(note.kind === 2 || note.kind === 5 ? { entry: true as const } : {}),
    ...(note.kind === 3 || note.kind === 4 ? { out: true as const } : {}),
    ...(hint ? { hint } : {}),
  }
}

const sameLink = (a: Link, b: Link): boolean =>
  a.parent === b.parent &&
  a.entry === b.entry &&
  a.out === b.out &&
  a.hint?.name === b.hint?.name &&
  a.hint?.nextSpanName === b.hint?.nextSpanName &&
  a.hint?.httpRoute === b.hint?.httpRoute &&
  a.hint?.httpMethod === b.hint?.httpMethod

/** Note one parsed span. Past a limit it is left out, and a call that needs it gets no route. */
export function noteSpan(traceId: string | undefined, note: SpanNote, now: number = Date.now()): void {
  if (!traceId || !note.spanId) return
  let trace = traces.get(traceId)
  if (trace && trace.expiresAt <= now) {
    drop(traceId)
    trace = undefined
  }
  if (!trace) {
    trace = { links: new Map(), hints: 0, expiresAt: now + TTL_MS }
    traces.set(traceId, trace)
  }
  const key = keyOf(note.service, note.spanId)
  const link = linkOf(note)
  const held = trace.links.get(key)
  if (held) {
    // A span sent twice says the same thing twice.
    if (!held.unclear && !sameLink(held, link)) {
      if (held.hint) {
        trace.hints--
        hintCount--
      }
      trace.links.set(key, { unclear: true })
    }
    return
  }
  if (trace.links.size >= MAX_LINKS_PER_TRACE) return
  trace.links.set(key, link)
  linkCount++
  if (link.hint) {
    trace.hints++
    hintCount++
  }
  while (linkCount > MAX_LINKS || hintCount > MAX_HINTS || traces.size > MAX_TRACES) {
    const oldest = traces.keys().next().value
    if (oldest === undefined) break
    drop(oldest)
  }
}

/**
 * The route of the request a span ran in: the nearest span that names one, from the span itself up to the server or
 * consumer span its request starts at. Work directly under an outgoing call that isn't itself one (an ORM's query over
 * its driver's) may be the other side of that call, so the walk ends there too. Undefined when that chain is broken (a parent not here yet, never sent, past a
 * limit, or unclear) or ends without a route. The method comes from the request's server span when the route span has
 * none.
 */
export function routeHintForSpan(traceId: string | undefined, spanId: string | undefined, service: string, now: number = Date.now()): TraceRouteHint | undefined {
  const trace = traceId ? traces.get(traceId) : undefined
  if (!trace || trace.expiresAt <= now) return undefined
  let route: TraceRouteHint | undefined
  let at = spanId
  let below: Link | undefined
  for (let i = 0; at && i < MAX_STEPS; i++) {
    const link = trace.links.get(keyOf(service, at))
    if (!link || link.unclear || (link.out && below && !below.out)) break
    const names = link.hint && (link.hint.httpRoute || link.hint.name || link.hint.nextSpanName)
    if (!route && names) route = link.hint
    if (route && (route.httpMethod || link.hint?.httpMethod)) return { ...route, httpMethod: route.httpMethod ?? link.hint?.httpMethod }
    if (link.entry) break
    below = link
    at = link.parent
  }
  return route
}

/** How much is held now, for the limits' tests. */
export function traceRouteCounts(): { traces: number; spans: number; routes: number } {
  return { traces: traces.size, spans: linkCount, routes: hintCount }
}

export function resetTraceRoutes(): void {
  traces.clear()
  linkCount = 0
  hintCount = 0
}
