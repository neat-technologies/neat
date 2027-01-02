import { hasObservedIn } from '../runtime-env.js'
import type {
  EdgeSignal,
  GraphEdge,
  ObservedVia,
} from '@neat.is/types'
import {
  ENV_UNKNOWN,
  EdgeType,
  Provenance,
  confidenceForObservedSignal,
  normalizeEnv,
  inferredEdgeId,
  observedEdgeId,
  type EdgeErrorExemplar,
  type EdgeTypeValue,
} from '@neat.is/types'
import { recordLatency, latencyPercentiles } from '../latency-digest.js'
import { ranWithoutOwning, type NeatGraph } from '../graph.js'
import type { ParsedSpan } from '../otel.js'
import { httpResponseStatus } from './span.js'
import { redactAndClip } from '../credential-scrub.js'

// OBSERVED and INFERRED edge upserts, the last-error exemplar, and the trace
// stitcher.
// Moved out of ingest.ts; ingest.ts re-exports the public names.

// Edge id helpers live in @neat.is/types/identity.ts (ADR-029). The local
// signatures below preserve the (type, source, target) argument order ingest.ts
// has used historically while delegating to the canonical wire-format helpers.
export function makeObservedEdgeId(type: EdgeTypeValue, source: string, target: string, env?: string, ranBy?: string): string {
  return observedEdgeId(source, target, type, env, ranBy)
}

export function makeInferredEdgeId(type: EdgeTypeValue, source: string, target: string, env?: string): string {
  return inferredEdgeId(source, target, type, env)
}

// Whether the graph holds an OBSERVED edge of this type between the two nodes in
// any environment (ADR-280). A runtime edge id carries its environment, so a
// question about the hop itself (is it seen at all?) asks every environment's id.
export function hasObservedEdge(graph: NeatGraph, source: string, target: string, type: EdgeTypeValue): boolean {
  if (!graph.hasNode(source) || !graph.hasNode(target)) return false
  if (graph.hasEdge(observedEdgeId(source, target, type))) return true
  return graph.someDirectedEdge(source, target, (_id, attrs) => {
    const e = attrs as GraphEdge
    return e.type === type && e.provenance === Provenance.OBSERVED
  })
}

// The `env` attribute a runtime edge carries: the normalised environment, absent
// for `unknown` so an edge minted with no environment label is byte-for-byte the
// edge NEAT minted before ADR-280.
function envField(env: string | undefined): { env?: string } {
  const e = normalizeEnv(env)
  return e === ENV_UNKNOWN ? {} : { env: e }
}

export const INFERRED_CONFIDENCE = 0.6

export const STITCH_MAX_DEPTH = 2

// The trace stitcher only reasons about runtime *dependency* edges — the ones an
// error actually propagates along (a service calling a service, connecting to a
// datastore, a declared runtime dependency). Structural edges (CONTAINS a file,
// IMPORTS a module, CONFIGURED_BY a ConfigNode, RUNS_ON a host) are static facts
// learned by extraction; a 500 says nothing new about them. Minting an INFERRED
// twin of a structural EXTRACTED edge would corrupt the trust signal — the twin
// (conf 0.6) outranks the ground-truth EXTRACTED edge (0.85) under PROV_RANK, so
// consumer queries would surface the inference in place of the hard fact
// (docs/contracts/trace-stitcher.md — dependency-edge-type allowlist).
export const STITCH_EDGE_TYPES = new Set<EdgeTypeValue>([
  EdgeType.CALLS,
  EdgeType.CONNECTS_TO,
  EdgeType.DEPENDS_ON,
])

// Exported so the connectors plane (connectors/index.ts) mints edges through
// the identical primitive OTel ingest uses — a connector-sourced edge and a
// span-sourced edge are meant to be indistinguishable to traversal,
// divergence, and staleness (docs/connectors/README.md).
export interface UpsertResult {
  edge: GraphEdge
  created: boolean
}

// Bounded ceiling for an edge exemplar's message (ADR-236). The full exception
// text lives in the incident ledger; the edge carries only enough to name the
// failure's nature, so a pathological stack-dump message never bloats the edge.
export const EDGE_ERROR_MESSAGE_MAX = 512

// Build the bounded last-error exemplar written onto `signal.lastError`
// (ADR-236). `at` is the span's own observation time (ts), mirroring
// `lastObserved`. Only fields the caller actually resolved are set — a failure
// may carry a type, a message, a status, or only some of these — and `message`
// is trimmed defensively here too, so no caller can route an unbounded string
// onto the edge. The message also goes through the credential scrub (#1759),
// the same value redaction the incident ledger applies to the full exception:
// a failed connection's message can quote its connection string. The scrub runs
// before the trim, so a credential straddling the ceiling is still redacted.
export function buildEdgeErrorExemplar(
  detail: { exceptionType?: string; message?: string; httpStatusCode?: number },
  ts: string,
): EdgeErrorExemplar {
  return {
    ...(detail.exceptionType !== undefined ? { exceptionType: detail.exceptionType } : {}),
    ...(detail.message !== undefined
      ? { message: redactAndClip(detail.message, EDGE_ERROR_MESSAGE_MAX).text }
      : {}),
    ...(detail.httpStatusCode !== undefined ? { httpStatusCode: detail.httpStatusCode } : {}),
    at: ts,
  }
}

// The detail for a failing span's edge exemplar (ADR-236): the real span
// exception type/message (the `exception` event, parsed in `otel.ts`) plus the
// HTTP response status when the failure is an HTTP one (`httpResponseStatus`,
// the same helper the incident path reads). Returns `undefined` when the span
// carries none of these — a failure with no detail leaves any prior exemplar
// untouched (`upsertObservedEdge`). A non-exception, non-HTTP failure (a bare
// gRPC status with no exception event) resolves to no detail here and rides as a
// plain error count, honestly — the exemplar never fabricates a reason.
export function edgeErrorDetailFromSpan(
  span: ParsedSpan,
): { exceptionType?: string; message?: string; httpStatusCode?: number } | undefined {
  const exceptionType = span.exception?.type
  const message = span.exception?.message
  const httpStatusCode = httpResponseStatus(span)
  if (exceptionType === undefined && message === undefined && httpStatusCode === undefined) {
    return undefined
  }
  return {
    ...(exceptionType !== undefined ? { exceptionType } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(httpStatusCode !== undefined ? { httpStatusCode } : {}),
  }
}

/**
 * The union of two plane lists, sorted and de-duplicated, capped at the schema's 16
 * (#1979). Over the cap, `otel` always stays, since losing it would misreport the
 * plane, and the connectors fill the rest in order.
 */
export function mergeObservedVia(
  a: readonly ObservedVia[] | undefined,
  b: readonly ObservedVia[] | undefined,
): ObservedVia[] {
  const all = [...new Set([...(a ?? []), ...(b ?? [])])].filter((v) => v.length > 0).sort()
  if (all.length <= 16) return all
  if (!all.includes('otel')) return all.slice(0, 16)
  return [...all.filter((v) => v !== 'otel').slice(0, 15), 'otel' as const].sort()
}

/**
 * Note that `via` reached a node it didn't mint (#2084, otel-ingest.md): only while the node is still
 * runtime-only (`discoveredVia: 'otel'`). A static or merged node is left alone, since its OBSERVED
 * edges already say which plane watched it. Writes nothing when the plane is already listed.
 */
export function addRuntimePlane(graph: NeatGraph, nodeId: string, via: ObservedVia): void {
  if (!graph.hasNode(nodeId)) return
  const attrs = graph.getNodeAttributes(nodeId) as { discoveredVia?: string; observedVia?: ObservedVia[] }
  if (attrs.discoveredVia !== 'otel' || attrs.observedVia?.includes(via)) return
  graph.mergeNodeAttributes(nodeId, { observedVia: mergeObservedVia(attrs.observedVia, [via]) } as never)
}

/**
 * What an observation carries beyond its endpoints (#1979 moved these out of
 * positional arguments). Every field is optional; an OTel span passes what it
 * has, a connector signal usually only `via`.
 */
export interface ObservedEdgeOptions {
  // Call-site evidence from span code.* semconv (file-awareness.md §4 + §6).
  evidence?: { file: string; line?: number }
  // Span duration in ms (ADR-190). Present on span-derived edges; absent on a
  // connector edge with no provider latency, which then carries no latency.
  durationMs?: number
  // The failing observation's exception detail (ADR-236). When `isError` and
  // this is present, it is written/overwritten onto `signal.lastError` as a
  // bounded exemplar (last-write-wins, no history) so the edge carries WHAT
  // failed. A non-error call, or an error without detail, leaves any prior
  // exemplar untouched — mirrors the latency "absent leaves prior untouched"
  // rule above. The caller trims `message` before passing it.
  errorDetail?: { exceptionType?: string; message?: string; httpStatusCode?: number }
  // The environment the observation came from (ADR-280 decision 2). The edge id
  // includes it, so each environment's evidence is its own edge. Omitted (a
  // connector signal, which names no environment) means `unknown`.
  env?: string
  // The service whose process made this observation. Recorded as `ranBy`, and in
  // the edge id, only when it ran a file another package owns (#2647).
  service?: string
  // Which plane is observing (#1979): `otel` for span ingest, the default so the
  // OTel callers pass nothing, or `connector:<provider>` from a connector poll.
  via?: ObservedVia
  // This observation is a cross-service call counted under the one-count-per-pair rule
  // (otel-ingest.md, neat#2408): the edge records when its counts started following it.
  pairCounted?: boolean
}

// Incident mitigation (ADR-317, otel-ingest.md): when the edge last failed, on the
// span clock, and how many healthy observations came after it. A failure older
// than the one held changes nothing, and a healthy observation older than the
// last failure doesn't count toward recovery. O(1).
function recoveryAfter(
  prev: EdgeSignal | undefined,
  ts: string,
  isError: boolean,
): { lastErrorAt?: string; okSinceError?: number } {
  const at = prev?.lastErrorAt
  if (isError) {
    if (at === undefined || Date.parse(ts) >= Date.parse(at)) return { lastErrorAt: ts, okSinceError: 0 }
    return { lastErrorAt: at, okSinceError: prev?.okSinceError ?? 0 }
  }
  if (at === undefined) return {}
  const ok = prev?.okSinceError ?? 0
  return { lastErrorAt: at, okSinceError: Date.parse(ts) > Date.parse(at) ? ok + 1 : ok }
}

// One failure on an OBSERVED edge whose call was already counted: the second
// span of a nested database pair (otel-ingest.md, #2270) errored where the
// counted span did not. errorCount, the last-error exemplar and lastErrorAt move
// as upsertObservedEdge would move them on a failing span; the call count does not.
export function addErrorToObservedEdge(
  graph: NeatGraph,
  id: string,
  ts: string,
  errorDetail?: ReturnType<typeof edgeErrorDetailFromSpan>,
): void {
  if (!graph.hasEdge(id)) return
  const existing = graph.getEdgeAttributes(id) as GraphEdge
  const lastError = errorDetail ? buildEdgeErrorExemplar(errorDetail, ts) : existing.signal?.lastError
  const signal = {
    ...(existing.signal ?? { spanCount: existing.callCount ?? 0, lastObservedAgeMs: 0 }),
    errorCount: (existing.signal?.errorCount ?? 0) + 1,
    ...(lastError ? { lastError } : {}),
    ...recoveryAfter(existing.signal, ts, true),
  } as EdgeSignal
  graph.replaceEdgeAttributes(id, { ...existing, signal, confidence: confidenceForObservedSignal(signal) })
}

// When an edge's counts started following the one-count-per-pair rule: kept once set, set on
// the first pair-counted observation (the earlier span time wins if a held child lands late).
function pairSince(prev: string | undefined, pairCounted: boolean, ts: string): { pairCountedSince?: string } {
  if (!pairCounted) return prev ? { pairCountedSince: prev } : {}
  if (!prev || Date.parse(ts) < Date.parse(prev)) return { pairCountedSince: ts }
  return { pairCountedSince: prev }
}

export function upsertObservedEdge(
  graph: NeatGraph,
  type: EdgeTypeValue,
  source: string,
  target: string,
  ts: string,
  isError = false,
  { evidence, durationMs, errorDetail, env, service, via = 'otel', pairCounted = false }: ObservedEdgeOptions = {},
): UpsertResult | null {
  if (!graph.hasNode(source) || !graph.hasNode(target)) return null

  // ADR-142 — grain is a stored fact, not a re-derivation. A `file:` source means
  // a call site was captured (observedSource / the connector's callSite path both
  // mint a FileNode only when they have one), so the edge is file-grained;
  // anything else (service:/infra:/frontier:) is the coarse service-grained
  // fallback. Set on both the OTel and the connector path — they share this mint.
  // A `symbol:` source is finer still (ADR-158) — the call site landed on the
  // calling symbol under its file — and belongs in the same call-site-captured
  // bucket as `file:`, never the coarse service fallback.
  const grain: 'file' | 'service' =
    source.startsWith('file:') || source.startsWith('symbol:') ? 'file' : 'service'

  const ranBy = service !== undefined && grain === 'file' && ranWithoutOwning(graph, service, source) ? service : undefined
  const id = makeObservedEdgeId(type, source, target, env, ranBy)
  if (graph.hasEdge(id)) {
    const existing = graph.getEdgeAttributes(id) as GraphEdge
    const newSpanCount = (existing.signal?.spanCount ?? existing.callCount ?? 0) + 1
    const newErrorCount = (existing.signal?.errorCount ?? 0) + (isError ? 1 : 0)
    // Fold this span's duration into the bounded per-edge latency histogram and
    // re-derive p50/p95 (latency-digest.ts, ADR-190). A call with no duration
    // (a connector signal) leaves the prior latency untouched, never clears it.
    const latencyHist =
      durationMs !== undefined
        ? recordLatency({ ...(existing.signal?.latencyHist ?? {}) }, durationMs)
        : existing.signal?.latencyHist
    const latencyMs = latencyPercentiles(latencyHist) ?? existing.signal?.latencyMs
    // Bounded last-error exemplar (ADR-236): a failing observation that carries
    // detail overwrites it (last-write-wins, O(1)); a clean call or a failure
    // without detail leaves the prior exemplar untouched, mirroring latency.
    const lastError =
      isError && errorDetail
        ? buildEdgeErrorExemplar(errorDetail, ts)
        : existing.signal?.lastError
    const recovery = recoveryAfter(existing.signal, ts, isError)
    const newSignal = {
      spanCount: newSpanCount,
      errorCount: newErrorCount,
      lastObservedAgeMs: 0,
      ...(latencyHist ? { latencyHist } : {}),
      ...(latencyMs ? { latencyMs } : {}),
      ...(existing.signal?.anomalous !== undefined
        ? { anomalous: existing.signal.anomalous }
        : {}),
      ...(lastError ? { lastError } : {}),
      ...recovery,
      ...pairSince(existing.signal?.pairCountedSince, pairCounted, ts),
    }
    // ADR-066 §2 — confidence grades from the signal block. PROV_RANK stays;
    // the grade reflects volume + recency + error ratio within the OBSERVED
    // tier.
    const updated: GraphEdge = {
      ...existing,
      provenance: Provenance.OBSERVED,
      lastObserved: ts,
      callCount: newSpanCount,
      signal: newSignal,
      confidence: confidenceForObservedSignal(newSignal),
      grain, // backfills legacy edges that predate ADR-142
      observedVia: mergeObservedVia(existing.observedVia, [via]),
    }
    graph.replaceEdgeAttributes(id, updated)
    return { edge: updated, created: false }
  }

  const latencyHist = durationMs !== undefined ? recordLatency({}, durationMs) : undefined
  const latencyMs = latencyHist ? latencyPercentiles(latencyHist) : undefined
  const lastError = isError && errorDetail ? buildEdgeErrorExemplar(errorDetail, ts) : undefined
  const signal = {
    spanCount: 1,
    errorCount: isError ? 1 : 0,
    lastObservedAgeMs: 0,
    ...(latencyHist ? { latencyHist } : {}),
    ...(latencyMs ? { latencyMs } : {}),
    ...(lastError ? { lastError } : {}),
    ...recoveryAfter(undefined, ts, isError),
    ...pairSince(undefined, pairCounted, ts),
  }
  const edge: GraphEdge = {
    id,
    source,
    target,
    type,
    provenance: Provenance.OBSERVED,
    confidence: confidenceForObservedSignal(signal),
    lastObserved: ts,
    firstObserved: ts,
    callCount: 1,
    signal,
    observedVia: [via],
    grain,
    ...envField(env),
    ...(ranBy !== undefined ? { ranBy } : {}),
    // Call-site evidence from span code.* semconv (file-awareness.md §4 + §6).
    // Only set when code.filepath was present on the span — never fabricated.
    ...(evidence ? { evidence } : {}),
  }
  graph.addEdgeWithKey(id, source, target, edge)
  return { edge, created: true }
}

// When a span errors, the system is exercising its dependencies right now even
// if some of them aren't auto-instrumented (pg 7.4.0 in the demo, see ADR-014).
// Walk EXTRACTED edges out from the erroring service for a couple of hops and
// promote them to INFERRED twins so traversal can prefer them over the bare
// static edges without claiming OBSERVED-grade certainty.
// The INFERRED twins it mints carry the failing span's environment (ADR-280), the
// same as the OBSERVED evidence they stand in for.
export function stitchTrace(graph: NeatGraph, sourceServiceId: string, ts: string, env?: string): void {
  if (!graph.hasNode(sourceServiceId)) return

  const visited = new Set<string>([sourceServiceId])
  const queue: { nodeId: string; depth: number }[] = [{ nodeId: sourceServiceId, depth: 0 }]

  while (queue.length > 0) {
    const { nodeId, depth } = queue.shift()!
    if (depth >= STITCH_MAX_DEPTH) continue

    const outbound = graph.outboundEdges(nodeId)
    for (const edgeId of outbound) {
      const edge = graph.getEdgeAttributes(edgeId) as GraphEdge
      if (edge.provenance !== Provenance.EXTRACTED) continue

      // Only runtime dependency edges get stitched. Structural edges (CONTAINS /
      // IMPORTS / CONFIGURED_BY / RUNS_ON) are never mirrored into INFERRED twins
      // and the BFS does not recurse through them — an error propagates along
      // dependencies, not static containment (trace-stitcher.md allowlist).
      if (!STITCH_EDGE_TYPES.has(edge.type)) continue

      // OBSERVED twin already covers this hop with ground truth — no inference
      // needed (ADR-034). Stomping it with INFERRED erases the gap NEAT exists
      // to surface; skipping it keeps the OBSERVED edge as the authoritative
      // record and avoids cluttering the graph with a redundant INFERRED twin.
      if (hasObservedIn(graph, edge.source, edge.target, edge.type, normalizeEnv(env))) continue

      upsertInferredEdge(graph, edge.type, edge.source, edge.target, ts, env)

      if (!visited.has(edge.target)) {
        visited.add(edge.target)
        queue.push({ nodeId: edge.target, depth: depth + 1 })
      }
    }
  }
}

export function upsertInferredEdge(
  graph: NeatGraph,
  type: EdgeTypeValue,
  source: string,
  target: string,
  ts: string,
  env?: string,
): void {
  const id = makeInferredEdgeId(type, source, target, env)
  if (graph.hasEdge(id)) {
    const existing = graph.getEdgeAttributes(id) as GraphEdge
    const updated: GraphEdge = { ...existing, lastObserved: ts }
    graph.replaceEdgeAttributes(id, updated)
    return
  }

  const edge: GraphEdge = {
    id,
    source,
    target,
    type,
    provenance: Provenance.INFERRED,
    confidence: INFERRED_CONFIDENCE,
    lastObserved: ts,
    ...envField(env),
  }
  graph.addEdgeWithKey(id, source, target, edge)
}
