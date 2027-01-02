// computeDivergences — the thesis surface, derived (ADR-060).
//
// Walks the live graph and surfaces the edge-grain divergence shapes:
// missing-observed, missing-extracted, version-mismatch, host-mismatch, and
// compat-violation. When the caller passes the recorded incidents, it also
// surfaces observed-symbol-mismatch (ADR-215) — a symbol/field-grain code↔runtime
// disagreement fused from an OBSERVED incident and the EXTRACTED code location it
// localized to, the one shape that never appears as a missing edge. It also
// surfaces observed-failing (ADR-220) — a declared dependency that IS observed
// but whose calls predominantly fail (a high edge error rate, or a declared
// external call whose incident shows a transport/5xx failure), the truest
// declared-intent-vs-observed-reality divergence, which is neither a missing edge
// nor a member mismatch and was falling through. Pure: no
// I/O, no mutation, no async. The function operates on a NeatGraph reference (and
// the in-memory incidents array the caller supplies) and returns a fresh
// DivergenceResult each call — there is no persistence (binding rule 2).
//
// Mutation authority (ADR-030 / contract #3) is locked to ingest.ts and
// extract/*; this module reads only. The contract test
// `packages/core/test/audits/contracts.test.ts` enforces it.

import type {
  CompatRuleRef,
  DatabaseNode,
  Divergence,
  DivergenceResult,
  DivergenceType,
  EdgeTypeValue,
  ErrorEvent,
  GraphEdge,
  GraphNode,
  InfraNode,
  ObservedFailureKind,
  RouteNode,
  ServiceNode,
  SymbolMismatchKind,
} from '@neat.is/types'
import {
  DivergenceResultSchema,
  EdgeType,
  NodeType,
  parseDatabaseId,
  parseEdgeId,
  fileId,
  parseFileId,
  parseSymbolId,
  Provenance,
  serviceId,
} from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { stagedTouching } from './staged.js'
import { columnIsDeclared, columnIsObserved } from './columns.js'
import { FLAG_STORE_KIND, flagFieldsChanged } from './flags.js'
import {
  checkCompatibility,
  checkDeprecatedApi,
  compatPairs,
  deprecatedApis,
} from './compat.js'
import { confidenceForEdge, nodeScope, serviceConnectsToEdges } from './traverse.js'
import { codeFilepathOf, codeLinenoOf } from './ingest.js'
import { detectConfigMismatches } from './config-drift.js'
import { declaredUse, isStandInHost, type DeclaredUse, type Unaddressed } from './declared-use.js'
import { edgeEnv, settlesQuietCall } from './runtime-env.js'
import { computeSpecDivergences, type SpecCoverage } from './spec-divergences.js'
import { statementColumns, tableUse, unnamedColumn } from './table-use.js'

export interface DivergenceQueryOpts {
  // Filter the result to a subset of divergence types. Undefined keeps all of
  // them. Empty set returns nothing.
  type?: ReadonlySet<DivergenceType>
  // Drop divergences below this confidence threshold. Undefined keeps all.
  minConfidence?: number
  // Scope to divergences that involve this node (as source or target).
  node?: string
  // The recorded incident store (ADR-215). Symbol/field-grain divergence is not
  // in the edge sets — it lives in the OBSERVED error content — so the detector
  // needs the incidents the caller has already read off the sidecar. Passing an
  // in-memory array keeps `computeDivergences` pure: no I/O, no mutation, no
  // async; the read stays at the call site. Omitted or empty means the
  // symbol-grain pass contributes nothing and the edge-grain result is identical
  // to before.
  incidents?: readonly ErrorEvent[]
  // The OpenAPI specs `openapi` policy rules name (ADR-297, §5k), parsed by the
  // caller from the project's policy sources (policy.ts loadPolicySources +
  // specCoverage). In-memory data like `incidents`, so the function stays pure.
  // Omitted or empty, the result is byte-identical to before.
  specs?: readonly SpecCoverage[]
}

// (source, target, type) → which provenance variants are present. Each
// bucket is the unit the missing-observed / missing-extracted detectors
// operate over.
interface EdgeBucket {
  source: string
  target: string
  type: GraphEdge['type']
  extracted?: GraphEdge
  observed?: GraphEdge
  inferred?: GraphEdge
  stale?: GraphEdge
  /** Every call production made here, live or quiet, from each of its environments. */
  runtime: GraphEdge[]
}

function bucketKey(source: string, target: string, type: string): string {
  return `${type}|${source}|${target}`
}

// A database CONNECTS_TO is *declared* in a config file (its connection string)
// but *executed* from a code file (the query call site) — inherently different
// files. Comparing them at file grain would flag both a `missing-observed` (on
// the config-file edge) and a `missing-extracted` (on the code-file edge) for a
// database the service both declares and drives — a false pair on every ORM app
// (ADR-141). So roll a database CONNECTS_TO's source up to its owning service:
// declared and observed then compare at the grain they actually share. The
// file-grained edges stay in the graph untouched — only this comparison
// coarsens, and only for database targets (a route or service edge keeps its
// file grain per the ADR-119 route-grained comparison).
function bucketSourceFor(graph: NeatGraph, edge: GraphEdge): string {
  if (edge.type !== EdgeType.CONNECTS_TO) return edge.source
  const parsed = parseFileId(edge.source)
  if (!parsed || !graph.hasNode(edge.target)) return edge.source
  const target = graph.getNodeAttributes(edge.target) as GraphNode
  // A flag store is a dependency the same way (ADR-242): the literal join
  // declares it from the file that holds the key, and an evaluation observes it
  // from wherever the span had a call site, often only the service.
  const isFlagStore = target.type === NodeType.InfraNode && target.kind === FLAG_STORE_KIND
  if (target.type !== NodeType.DatabaseNode && !isFlagStore) return edge.source
  return serviceId(parsed.service)
}

// A call production makes from a named function starts at that function's SymbolNode, while the
// declared side starts at a file or a service. Compared as it is, it has no declared twin to meet, so
// the function's file stands in for it (divergence-query.md §5d, #2701). Only what production was seen
// doing: a call to another function stays out by its target (detectMissingDivergences).
function callSourceFor(graph: NeatGraph, edge: GraphEdge): string {
  const fn = parseSymbolId(edge.source)
  const seen = edge.provenance === Provenance.OBSERVED || edge.provenance === Provenance.STALE
  if (!fn || !seen || isCrmStep(graph, edge.source)) return bucketSourceFor(graph, edge)
  const file = fileId(fn.service, fn.relPath)
  return graph.hasNode(file) ? bucketSourceFor(graph, { ...edge, source: file }) : edge.source
}

function bucketEdges(
  graph: NeatGraph,
  sourceFor: (graph: NeatGraph, edge: GraphEdge) => string = bucketSourceFor,
): Map<string, EdgeBucket> {
  const buckets = new Map<string, EdgeBucket>()
  graph.forEachEdge((id, attrs) => {
    const e = attrs as GraphEdge
    const parsed = parseEdgeId(id)
    // parseEdgeId can fall through to EXTRACTED for unknown shapes — fall
    // back to the edge's own provenance when the id doesn't parse cleanly.
    const provenance = parsed?.provenance ?? e.provenance
    const source = sourceFor(graph, e)
    const key = bucketKey(source, e.target, e.type)
    const cur =
      buckets.get(key) ?? { source, target: e.target, type: e.type, runtime: [] }
    switch (provenance) {
      case Provenance.EXTRACTED:
        cur.extracted = e
        break
      case Provenance.OBSERVED:
        cur.runtime.push(e)
        // Several calls can share a bucket: a live one says the access is there.
        if (cur.observed?.provenance !== Provenance.OBSERVED || e.provenance === Provenance.OBSERVED) cur.observed = e
        break
      case Provenance.INFERRED:
        cur.inferred = e
        break
      default:
        // STALE rides on what used to be an OBSERVED edge — the id format
        // stays OBSERVED per identity.ts, so this branch is mostly defensive.
        if (e.provenance === Provenance.STALE) cur.stale = e
    }
    buckets.set(key, cur)
  })
  return buckets
}

// The calls that went quiet with no live one that settles them, the latest first. One that is live in
// staging says nothing about production (divergence-query.md §5j).
function quietCalls(calls: readonly GraphEdge[]): GraphEdge[] {
  const live = calls.filter((e) => e.provenance === Provenance.OBSERVED)
  return calls
    .filter((e) => e.provenance === Provenance.STALE && !live.some((l) => settlesQuietCall(e, l)))
    .sort((a, b) => (b.lastObserved ?? '').localeCompare(a.lastObserved ?? '') || (a.env ?? '').localeCompare(b.env ?? ''))
}

function addressOf(graph: NeatGraph, nodeId: string): string {
  const n = graph.getNodeAttributes(nodeId) as GraphNode
  return (n.type === NodeType.DatabaseNode || n.type === NodeType.FrontierNode ? n.host : undefined) ?? nodeId
}

function nodeIsFrontier(graph: NeatGraph, nodeId: string): boolean {
  if (!graph.hasNode(nodeId)) return false
  const attrs = graph.getNodeAttributes(nodeId) as GraphNode
  return attrs.type === NodeType.FrontierNode
}

// A WebSocketChannelNode is minted OBSERVED-only from the HTTP upgrade span
// (ADR-125): a channel is known from observation, never from static extraction,
// so it has no declared twin to diverge against. Its edge is a `CONNECTS_TO`,
// which is in the OBSERVABLE_EDGE_TYPES allowlist, so an OBSERVED-only
// `service ──CONNECTS_TO──▶ ws-channel` would otherwise flag a spurious
// `missing-extracted`. Suppressing it where the target is a channel node is
// signal-preserving — there is no static edge that "should" exist — not
// signal-hiding. See docs/contracts/divergence-query.md.
// A workflow read from its platform's API with no export file (a HubSpot workflow,
// ADR-301). Its edges have no static producer, so an EXTRACTED twin can never
// exist: a source-keyed exclusion from missing-extracted, beside the WebSocket
// channel target exclusion. See docs/contracts/divergence-query.md section 5d.
function nodeIsPlatformWorkflow(graph: NeatGraph, nodeId: string): boolean {
  if (!graph.hasNode(nodeId)) return false
  const attrs = graph.getNodeAttributes(nodeId) as GraphNode
  return attrs.type === NodeType.WorkflowNode && attrs.file === undefined
}

function nodeIsWebsocketChannel(graph: NeatGraph, nodeId: string): boolean {
  if (!graph.hasNode(nodeId)) return false
  const attrs = graph.getNodeAttributes(nodeId) as GraphNode
  return attrs.type === NodeType.WebSocketChannelNode
}

// A ServerActionNode is minted EXTRACTED-only from a `"use server"` directive
// (ADR-168); its inbound `file ──CALLS──▶ action` client-stitch has no OBSERVED
// twin by construction (Next serialises actions to opaque `Next-Action` hashes,
// so runtime never names the action). CALLS is in OBSERVABLE_EDGE_TYPES, so an
// EXTRACTED-only CALLS onto an action would otherwise flag a spurious
// `missing-observed`. Suppressing it where the target is an action node is
// signal-preserving — the OBSERVED twin cannot exist yet — not signal-hiding.
// A bounded target-exclusion, mirroring nodeIsWebsocketChannel; not a taxonomy
// change. See docs/contracts/divergence-query.md.
function nodeIsServerAction(graph: NeatGraph, nodeId: string): boolean {
  if (!graph.hasNode(nodeId)) return false
  const attrs = graph.getNodeAttributes(nodeId) as GraphNode
  return attrs.type === NodeType.ServerActionNode
}

// A route whose declared mount prefix came from a pydantic settings default
// (static-extraction.md, Python mount prefixes) and that production has never
// served: the environment may have moved the prefix, so a declared-but-never-
// observed call onto it is unconfirmed rather than a confident gap
// (divergence-query.md §5m). Returns the settings the prefix read, or null.
const ASSUMED_PREFIX_CONFIDENCE_CAP = 0.3
function unconfirmedAssumedPrefix(graph: NeatGraph, nodeId: string): string[] | null {
  if (!graph.hasNode(nodeId)) return null
  const attrs = graph.getNodeAttributes(nodeId) as GraphNode
  if (attrs.type !== NodeType.RouteNode) return null
  const route = attrs as RouteNode
  if (route.prefixSource !== 'settings-default') return null
  if (route.discoveredVia === 'otel' || route.discoveredVia === 'merged') return null
  for (const edgeId of graph.inboundEdges(nodeId)) {
    const p = (graph.getEdgeAttributes(edgeId) as GraphEdge).provenance
    if (p === Provenance.OBSERVED || p === Provenance.STALE) return null
  }
  return route.prefixSettings?.length ? route.prefixSettings : ['settings']
}

// A SymbolNode endpoint marks a symbol-grained edge (static heritage, or a
// symbol→symbol EXTRACTED CALLS from Phase 2). Those live one grain below the
// file/service grain this query compares (file-awareness.md §7 — "compare
// CALLS-family edges at the shared grain"), and a static intra-process symbol
// call has no boundary-observed twin by construction (observed CALLS are
// boundary-grained, §5). Comparing them here would report every declared
// heritage link and every static call as a spurious `missing-observed`. This
// edge-bucket exclusion is independent of the symbol/field-grain divergence
// ADR-215 wires below (detectSymbolMismatches): that one is sourced from the
// incident store, not from comparing symbol edge buckets, so a symbol→symbol edge
// with no observed twin still stays out of this surface.
function nodeIsSymbol(graph: NeatGraph, nodeId: string): boolean {
  if (!graph.hasNode(nodeId)) return false
  const attrs = graph.getNodeAttributes(nodeId) as GraphNode
  return attrs.type === NodeType.SymbolNode
}

// A `workflow-step` that reads or writes a CRM object (ADR-304). Its edge to that
// object leaves the workflow, and the n8n connector observes it per run.
function isCrmStep(graph: NeatGraph, nodeId: string): boolean {
  if (!graph.hasNode(nodeId)) return false
  const attrs = graph.getNodeAttributes(nodeId) as GraphNode
  return attrs.type === NodeType.SymbolNode && attrs.kind === 'workflow-step' && (attrs.crmAccess?.objectTypes.length ?? 0) > 0
}

function clampConfidence(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.min(1, n))
}

function reasonForMissingObserved(source: string, target: string, type: string): string {
  return `Code declares ${source} → ${target} (${type}) but no production traffic has been observed for this edge.`
}

const environmentsOf = (calls: readonly GraphEdge[]): string =>
  [...new Set(calls.map((e) => e.env ?? 'traffic that names no environment'))].sort().join(', ')

function reasonForStaleObserved(source: string, target: string, type: string, quiet: readonly GraphEdge[], live: readonly GraphEdge[]): string {
  const when = quiet[0]?.lastObserved ? ` (last observed ${quiet[0].lastObserved})` : ''
  const named = live.length > 0 || quiet.some((e) => e.env !== undefined)
  const where = named ? ` in ${environmentsOf(quiet)}` : ''
  const elsewhere = live.length > 0 ? ` Still seen in ${environmentsOf(live)}.` : ''
  return `Code declares ${source} → ${target} (${type}) and production once observed it, but the edge has gone quiet${where}${when}: the declared dependency stopped being exercised.${elsewhere}`
}

function reasonForMissingExtracted(source: string, target: string, type: string): string {
  return `Production observed ${source} → ${target} (${type}) but static analysis did not surface this edge.`
}

// Production reached more than one of something the code uses without saying where it is (§5d-1).
function reasonForCannotTell(service: string, host: string, { what, others }: Unaddressed, env?: string): string {
  return `${service} uses a ${what}, its code doesn't say where that is, and production reached ${others.length + 1}${env ? ` in ${env}` : ''}: ${[host, ...others].join(', ')}. NEAT can't tell which one the code means. A replica or a pooled address of the same one looks like a second one.`
}

// Code of the service names the table, and nothing says where the service starts, so NEAT can't tell
// whether that code runs (§5c-1a).
function cannotTellWhoNames(d: Divergence): Divergence {
  if (d.type !== 'missing-extracted') return d
  return {
    ...d,
    cannotTell: true,
    reason: `Production observed ${d.source} → ${d.target} (${d.edgeType}), and there is code that names it. NEAT can't tell where the service starts, so it can't tell whether that code is what runs.`,
    recommendation: 'Give the service a start command NEAT can read: a `start` script, a Dockerfile, a Procfile, or `app.start` in neat.json. If nothing the service runs names this table, an old deployment may still be calling it.',
  }
}

const RECOMMENDATION_CANNOT_TELL =
  'If the addresses lead to the same one, nothing is wrong. If one of them is not expected, find what still points at it: an old deployment, or a setting left behind by a migration.'
const RECOMMENDATION_MISSING_OBSERVED =
  'Verify the code path is exercised in production; check feature flags or conditional branches that might gate the call.'
const RECOMMENDATION_STALE_OBSERVED =
  'A declared dependency that was serving and went quiet points at a severed path: blocked traffic, a network/DNS/policy change, or a dependency that stopped. Check what changed around the last-observed time; the dependency, not a coverage gap, is the likely fault.'
const RECOMMENDATION_MISSING_EXTRACTED =
  'Likely dynamic dispatch, reflection, or a coverage gap in tree-sitter extraction. Consider an `aliases` entry on the source service or file an extractor issue.'
const RECOMMENDATION_HOST_MISMATCH =
  'Check environment-specific config overrides; the runtime host differs from what static configuration declares.'

// ADR-066 §4 — reweight against graded confidence.
//
// `missing-extracted` (OBSERVED-led) cascades from the OBSERVED edge's
// graded confidence (signal-block grade per ADR-066 §2). `missing-observed`
// weights by the EXTRACTED edge's graded confidence (per-extractor grade
// per ADR-066 §1). Sub-floor EXTRACTED candidates never enter the graph
// (precision floor, §3) so what surfaces here is backed by structural or
// verified-call-site evidence.
//
// Falls back to confidenceForEdge for legacy edges loaded from a pre-v0.3.4
// snapshot that don't carry a stored `confidence` field.
function gradedConfidence(edge: GraphEdge): number {
  if (typeof edge.confidence === 'number') return clampConfidence(edge.confidence)
  return clampConfidence(confidenceForEdge(edge))
}

// Edge types production can actually emit as OBSERVED traffic — the CALLS
// family plus cross-service and connection edges. `missing-observed` only
// makes sense for these: an EXTRACTED edge of one of these types with no
// OBSERVED twin is a real "code declares it, production never ran it" finding.
//
// Structural / static-only edge types (IMPORTS, CONFIGURED_BY, CONTAINS,
// DEPENDS_ON, RUNS_ON) have no runtime span behind them, so there is never an
// OBSERVED twin to be "missing" — measuring their tiers would report every
// import and every config wire as a missing-observed divergence, which is
// noise, not signal. Keep this an allowlist (not a denylist) so a new
// structural edge type stays out of the missing-observed surface by default
// until it is deliberately added here (divergence-query.md — the five locked
// types compare CALLS-family edges at the shared grain).
const OBSERVABLE_EDGE_TYPES: ReadonlySet<EdgeTypeValue> = new Set([
  EdgeType.CALLS,
  EdgeType.CONNECTS_TO,
  EdgeType.PUBLISHES_TO,
  EdgeType.CONSUMES_FROM,
])

function detectMissingDivergences(
  graph: NeatGraph,
  bucket: EdgeBucket,
  use: DeclaredUse,
): Divergence[] {
  const out: Divergence[] = []

  // CONTAINS is structural ownership (service → file), not a declared-vs-
  // observed relationship — comparing its tiers would surface an OTel-only
  // file node as a spurious missing-extracted finding (file-awareness.md §2).
  // Divergence compares CALLS-family edges at the shared grain (§7).
  if (bucket.type === EdgeType.CONTAINS) return out

  // Symbol-grained buckets (heritage, symbol→symbol CALLS) are out of scope for
  // the file/service-grain divergence surface — see nodeIsSymbol. A call production makes
  // from a function to anything else is in its file's bucket already (callSourceFor).
  // One symbol source is compared: a workflow step's call to the CRM object it reads or
  // writes, which n8n executions observe (ADR-304), so its OBSERVED twin can exist.
  const crmStepCall = isCrmStep(graph, bucket.source) && !nodeIsSymbol(graph, bucket.target)
  if (!crmStepCall && (nodeIsSymbol(graph, bucket.source) || nodeIsSymbol(graph, bucket.target))) return out

  const quiet = quietCalls(bucket.runtime)
  if (bucket.extracted && !bucket.observed && OBSERVABLE_EDGE_TYPES.has(bucket.type)) {
    // Skip when the would-be target is a FrontierNode — those represent
    // unresolved span peers, not real entities we expect OBSERVED traffic
    // to. The coexistence contract is between EXTRACTED and OBSERVED on
    // real nodes; FRONTIER is unknown territory.
    // A stand-in database whose engine production reached is the same database at the
    // address the code didn't give (§5d-1).
    if (
      !nodeIsFrontier(graph, bucket.target) &&
      !nodeIsServerAction(graph, bucket.target) &&
      !use.reachedElsewhere(bucket.source, bucket.target)
    ) {
      // ADR-066 §4 — weight by the EXTRACTED edge's graded confidence.
      // Substring/hostname-shape candidates already dropped at the precision
      // floor; what remains is structural or verified-call-site evidence.
      const assumed = unconfirmedAssumedPrefix(graph, bucket.target)
      const confidence = gradedConfidence(bucket.extracted)
      const reason = reasonForMissingObserved(bucket.source, bucket.target, bucket.type)
      out.push({
        type: 'missing-observed',
        source: bucket.source,
        target: bucket.target,
        edgeType: bucket.type,
        extracted: bucket.extracted,
        confidence: assumed ? Math.min(confidence, ASSUMED_PREFIX_CONFIDENCE_CAP) : confidence,
        reason: assumed
          ? `${reason} Unconfirmed: prefix assumed from ${assumed.join(', ')} default; runtime may override.`
          : reason,
        recommendation: RECOMMENDATION_MISSING_OBSERVED,
      })
    }
  }

  // STALE-at-onset locus (ADR-271): a declared edge whose observed twin went
  // quiet. A STALE twin keeps its OBSERVED-format id, so it lands in
  // `bucket.observed` (not `bucket.stale`) and the never-observed branch above
  // does not fire for it — yet "declared, was running, stopped" is a real
  // divergence that neither missing-observed (the twin exists) nor
  // observed-failing (its provenance is not live OBSERVED) was surfacing. Report
  // it as a missing-observed carrying the `stale` twin, so a reader tells "went
  // quiet" (has `stale`, with its `lastObserved`) from "never ran" (no `stale`).
  else if (
    bucket.extracted &&
    quiet.length > 0 &&
    OBSERVABLE_EDGE_TYPES.has(bucket.type)
  ) {
    if (!nodeIsFrontier(graph, bucket.target) && !nodeIsServerAction(graph, bucket.target)) {
      out.push({
        type: 'missing-observed',
        source: bucket.source,
        target: bucket.target,
        edgeType: bucket.type,
        extracted: bucket.extracted,
        stale: quiet[0]!,
        confidence: gradedConfidence(bucket.extracted),
        reason: reasonForStaleObserved(
          bucket.source,
          bucket.target,
          bucket.type,
          quiet,
          bucket.runtime.filter((e) => e.provenance === Provenance.OBSERVED),
        ),
        recommendation: RECOMMENDATION_STALE_OBSERVED,
      })
    }
  }

  // One address can be alone in staging and the second in production, so each environment is asked.
  const asked = bucket.extracted ? [] : bucket.runtime.map((seen) => ({ seen, unaddressed: use.withoutAddress(bucket.source, bucket.target, edgeEnv(seen)) }))
  const uncertain = asked.find((a) => (a.unaddressed?.others.length ?? 0) > 0)
  const unaddressed = (uncertain ?? asked[0])?.unaddressed ?? null
  const cannotTell = uncertain !== undefined
  const observed = uncertain?.seen ?? bucket.observed
  if (
    observed &&
    !bucket.extracted &&
    !nodeIsWebsocketChannel(graph, bucket.target) &&
    !nodeIsPlatformWorkflow(graph, bucket.source) &&
    (unaddressed === null || cannotTell)
  ) {
    // ADR-066 §4 — cascade from the OBSERVED edge's graded confidence.
    // OBSERVED-led finding; the headline divergence type. A WebSocketChannelNode
    // target is skipped: it is OBSERVED-only by design (ADR-125), so an
    // OBSERVED-only CONNECTS_TO onto it is expected, not a missing-extracted
    // divergence — mirrors the CONTAINS exclusion above, keyed on target type.
    // No FrontierNode guard here, unlike missing-observed: production traffic
    // to a peer the code never declared is exactly the finding this reports. What the
    // code does declare, without an address, is not one while there is one of it, and
    // can't be told from a second one after that (§5d-1, #2670).
    out.push({
      type: 'missing-extracted',
      source: bucket.source,
      target: bucket.target,
      edgeType: bucket.type,
      observed,
      confidence: gradedConfidence(observed),
      ...(cannotTell && unaddressed
        ? { cannotTell: true as const, reason: reasonForCannotTell(bucket.source, addressOf(graph, bucket.target), unaddressed, observed.env), recommendation: RECOMMENDATION_CANNOT_TELL }
        : { reason: reasonForMissingExtracted(bucket.source, bucket.target, bucket.type), recommendation: RECOMMENDATION_MISSING_EXTRACTED }),
    })
  }

  return out
}

// Returns the declared host of the service's static DB target, when
// recoverable. ServiceNode.dbConnectionTarget is the static-extraction
// surface for "this service connects to X" — `X` is host[:port] or a
// docker-compose-style service name. Empty / undefined means we have no
// EXTRACTED host to compare against and host-mismatch can't fire.
function declaredHostFor(svc: ServiceNode): string | null {
  const raw = svc.dbConnectionTarget?.trim()
  if (!raw) return null
  // Strip a trailing port if present so it lines up with DatabaseNode.host
  // (ADR-028 §6 — DatabaseNode id excludes port).
  const colon = raw.lastIndexOf(':')
  if (colon === -1) return raw
  const port = raw.slice(colon + 1)
  if (/^\d+$/.test(port)) return raw.slice(0, colon)
  return raw
}

function hasExtractedConfiguredBy(graph: NeatGraph, svcId: string): boolean {
  for (const edgeId of graph.outboundEdges(svcId)) {
    const e = graph.getEdgeAttributes(edgeId) as GraphEdge
    if (e.type === EdgeType.CONFIGURED_BY && e.provenance === Provenance.EXTRACTED) {
      return true
    }
  }
  return false
}

function detectHostMismatch(
  graph: NeatGraph,
  svcId: string,
  svc: ServiceNode,
): Divergence[] {
  const declaredHost = declaredHostFor(svc)
  // A stand-in for an unresolved url is not an address to compare (§5d-1).
  if (!declaredHost || isStandInHost(graph, declaredHost)) return []
  if (!hasExtractedConfiguredBy(graph, svcId)) return []

  const out: Divergence[] = []
  for (const edgeId of graph.outboundEdges(svcId)) {
    const edge = graph.getEdgeAttributes(edgeId) as GraphEdge
    if (edge.type !== EdgeType.CONNECTS_TO) continue
    if (edge.provenance !== Provenance.OBSERVED) continue
    const target = graph.getNodeAttributes(edge.target) as GraphNode
    if (target.type !== NodeType.DatabaseNode) continue
    const observedHost = target.host?.trim()
    if (!observedHost) continue
    if (observedHost === declaredHost) continue

    out.push({
      type: 'host-mismatch',
      source: svcId,
      target: edge.target,
      extractedHost: declaredHost,
      observedHost,
      confidence: clampConfidence(confidenceForEdge(edge)),
      reason: `Config declares ${svcId} connects to ${declaredHost}; production connects to ${observedHost}.`,
      recommendation: RECOMMENDATION_HOST_MISMATCH,
    })
  }
  return out
}

function detectCompatDivergences(
  graph: NeatGraph,
  svcId: string,
  svc: ServiceNode,
): Divergence[] {
  const out: Divergence[] = []
  const deps = svc.dependencies ?? {}
  // One divergence per (rule, target), however many of the service's edges reach it.
  const seen = new Set<string>()
  const once = (key: string): boolean => {
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }

  // The service's own edges and its files' (§5l): a database edge is usually file-first.
  for (const edgeId of serviceConnectsToEdges(graph, svcId)) {
    const edge = graph.getEdgeAttributes(edgeId) as GraphEdge
    if (edge.provenance !== Provenance.OBSERVED) continue
    const target = graph.getNodeAttributes(edge.target) as GraphNode
    if (target.type !== NodeType.DatabaseNode) continue

    // Driver-engine compat. Definitive — when a rule fires it's a
    // version-mismatch with confidence 1.0.
    for (const pair of compatPairs()) {
      if (pair.engine !== target.engine) continue
      const declared = deps[pair.driver]
      if (!declared) continue
      const result = checkCompatibility(
        pair.driver,
        declared,
        target.engine,
        target.engineVersion,
      )
      if (!result.compatible && result.reason && once(`version-mismatch:${pair.driver}:${edge.target}`)) {
        out.push({
          type: 'version-mismatch',
          source: svcId,
          target: edge.target,
          extractedVersion: declared,
          observedVersion: target.engineVersion,
          compatibility: 'incompatible',
          confidence: 1.0,
          reason: result.reason,
          recommendation: result.minDriverVersion
            ? `Upgrade ${pair.driver} to >= ${result.minDriverVersion}.`
            : `Update the ${pair.driver} driver to a version compatible with ${target.engine} ${target.engineVersion}.`,
        })
      }
    }

    // Deprecated-api compat. Broader than version-mismatch — surfaces as
    // compat-violation. Driver-engine rules above already covered the
    // "version is too low" shape; deprecated covers "version is too high
    // / no longer supported."
    for (const rule of deprecatedApis()) {
      const declared = deps[rule.package]
      if (!declared) continue
      const result = checkDeprecatedApi(rule, declared)
      if (!result.compatible && result.reason && once(`compat-violation:${rule.package}:${edge.target}`)) {
        const ruleRef: CompatRuleRef = {
          kind: rule.kind ?? 'deprecated-api',
          reason: result.reason,
          package: rule.package,
        }
        out.push({
          type: 'compat-violation',
          source: svcId,
          target: edge.target,
          rule: ruleRef,
          observed: edge,
          confidence: 1.0,
          reason: result.reason,
          recommendation: `Replace deprecated ${rule.package}@${declared} with a supported version.`,
        })
      }
    }
  }
  return out
}

const RECOMMENDATION_COLUMN_MISSING_OBSERVED =
  'Verify the column is exercised in production; a migration that renamed or dropped it may have left a writer declaring the old name.'
const RECOMMENDATION_COLUMN_MISSING_EXTRACTED =
  'The schema or migration is likely behind the code: production writes a column the declared schema does not carry. Check for a field rename that updated the query but not the model.'

const day = (iso: string | undefined): string => (iso ?? '').slice(0, 10)

const RECOMMENDATION_COLUMN_UNNAMED =
  'Check what still uses this column before you change or drop it: an older deployment, another program on the same database, or SQL put together as it runs.'

// Column-drift (ADR-157 §4) — the same missing-observed / missing-extracted
// semantics, computed over the declared and observed column sets on one
// `sql-table` node instead of across an edge triple. A declared-only column is
// `missing-observed`, an observed-only column is `missing-extracted`, reported at
// column grain (`orders.total`). Each column carries the sides it was seen with in
// its `provenances` set, so the declared set and the observed set read straight off
// one node: a column with EXTRACTED but no OBSERVED is declared-only, OBSERVED but
// no EXTRACTED is observed-only, and a column with both is fused — not drift.
//
// A node with only one side present anywhere emits nothing — no drift claim without
// both a declared and an observed column somewhere on the table (the ADR-141 fusion
// discipline). A table that is only declared, or only observed, is the edge-grain
// detectors' business, not column drift: the observed half stands alone as the
// "which columns does production touch" view, and a schema NEAT has parsed but never
// seen driven should not read as all-columns-missing.
//
// SQL statements in the code are the other thing that can name a column (§5c-1, #2716). They settle a column
// production touched and are never themselves reported, so a table with no schema has only the observed half.
function detectColumnDrift(graph: NeatGraph, node: InfraNode): Divergence[] {
  const columns = node.columns
  if (!columns || columns.length === 0) return []

  // Both sides must be present *somewhere* on the table, or there is no fused
  // picture to diverge against.
  const anyDeclared = columns.some(columnIsDeclared)
  const anyObserved = columns.some(columnIsObserved)
  if (!anyObserved) return []
  const statements = statementColumns(graph, node.id)
  if (!anyDeclared && !statements) return []

  const out: Divergence[] = []
  for (const col of columns) {
    const declared = columnIsDeclared(col)
    const observed = columnIsObserved(col)
    if (declared && !observed) {
      out.push({
        type: 'missing-observed',
        source: node.id,
        target: node.id,
        table: node.id,
        column: col.name,
        confidence: clampConfidence(col.confidence),
        reason: `Schema declares column ${node.name}.${col.name} but no production statement has touched it.`,
        recommendation: RECOMMENDATION_COLUMN_MISSING_OBSERVED,
      })
    } else if (observed && !declared && !statements?.named.has(col.name)) {
      let unsure = statements?.perhaps.has(col.name)
        ? `and a statement in the code names it, and NEAT can't tell where the service starts, so it can't tell whether that code is what runs.`
        : statements?.words.has(col.name)
          ? `and a statement in the code has the word "${col.name}", and NEAT can't tell whether it means this column or is part of the SQL.`
          : !anyDeclared && statements?.unread
            ? `and the code uses this table in a way that doesn't say which columns it reads or writes, so NEAT can't tell whether it uses this one.`
            : undefined
      const use = unnamedColumn(graph, node.id, col)
      if (use.is === 'settled') continue
      unsure ??=
        use.is === 'undated'
          ? `and NEAT didn't keep when, so it can't tell whether production still uses it. It can once production uses it again.`
          : use.is === 'waiting'
            ? `but not since the code stopped naming it on ${day(col.unnamedSince)}. NEAT can't tell yet whether production has stopped: it needs a day of traffic on this table from every service that used it${use.on.length > 0 ? `, and is waiting for ${use.on.join(', ')}` : ''}.`
            : undefined
      const still = use.is === 'still-used' ? ` The code stopped naming it on ${day(col.unnamedSince)}, and production used it after that.` : ''
      out.push({
        type: 'missing-extracted',
        source: node.id,
        target: node.id,
        table: node.id,
        column: col.name,
        confidence: clampConfidence(col.confidence),
        ...(unsure ? { cannotTell: true as const } : {}),
        reason: unsure
          ? `Production touched column ${node.name}.${col.name}, ${unsure}`
          : anyDeclared
            ? `Production touched column ${node.name}.${col.name} but the schema does not declare it.${still}`
            : `Production touched column ${node.name}.${col.name}, and no SQL statement NEAT can follow from the running code names it.${still}`,
        recommendation: anyDeclared && !unsure ? RECOMMENDATION_COLUMN_MISSING_EXTRACTED : RECOMMENDATION_COLUMN_UNNAMED,
      })
    }
  }
  return out
}

// ── Deploy divergence (ADR-225 + successor, the k8s deployment substrate payoff) ─
//
// The declared side (a workload manifest → `declaredImage`/`declaredReplicas`,
// `extract/infra/k8s.ts`) and the observed side (live cluster → `observedImage`/
// `observedReadyReplicas`, the k8s reader's deploy-state stamp) both land on one
// `service:<name>` node. This detector compares them. The headline is the *stuck
// rollout*: the manifest declares a new image but the old ReplicaSet still serves
// the old one — the service is up, so no incident fires, yet declared ≠ running.
// That case is invisible to an outage reader and to a vendor connector (which has
// no declared twin); the fused node is what surfaces it.
//
// But declared ≠ running runs two ways, and only one is a stuck rollout. The
// reading is read from the image tags: the running image *older* than declared is
// the stuck rollout (high confidence); the running image *newer* than declared is
// the cluster running ahead of the manifest (a stale checkout or an out-of-band
// change — a real but benign drift, never an incident, so it is dampened well
// below the root-cause surfaces, the §5e convention); tags that are not comparable
// (`latest`, a digest/sha) leave the direction undetermined and keep a neutral
// mid-confidence. The detector never narrates a stuck rollout it cannot establish.
const RECOMMENDATION_DEPLOY_STUCK_ROLLOUT =
  'The running image is older than the manifest-declared image: the rollout has not taken (the old ReplicaSet is still serving). Re-apply the deployment or investigate why the new image failed to roll out.'
const RECOMMENDATION_DEPLOY_RUNNING_AHEAD =
  'The running image is newer than the manifest-declared image: the running cluster is ahead of the manifest (the manifest, or the checkout it was extracted from, is behind the deployed image). Update the manifest to the deployed image, or confirm the newer image is intended. This is not a stuck rollout and is not an incident.'
const RECOMMENDATION_DEPLOY_IMAGE_DIFFERS =
  'The running image differs from the manifest-declared image, but their tags are not directly comparable, so the direction of the drift is undetermined. Reconcile the manifest with the running image.'
const DEPLOY_STUCK_ROLLOUT_CONFIDENCE = 0.9
const DEPLOY_RUNNING_AHEAD_CONFIDENCE = 0.1
const DEPLOY_IMAGE_DIFFERS_CONFIDENCE = 0.6

// The tag of a container image ref, or undefined when it carries none.
// `ghcr.io/open-telemetry/demo:2.2.0-shipping` → `2.2.0-shipping`; a `repo@sha256:…`
// digest is stripped first; a registry `host:5000/repo` with no tag (the colon
// sits before a `/`) yields undefined.
function imageTag(ref: string): string | undefined {
  const noDigest = ref.split('@')[0] ?? ref
  const colon = noDigest.lastIndexOf(':')
  if (colon === -1) return undefined
  const tag = noDigest.slice(colon + 1)
  return tag.length > 0 && !tag.includes('/') ? tag : undefined
}

// The leading dotted-numeric version of a tag ([2,2,0] from `2.2.0-shipping`), or
// undefined when the tag is not dotted-numeric (`latest`, a sha, a word). Mirrors
// version-skew's `isLocalBehind` segment parse but refuses a non-numeric segment,
// so an unorderable tag falls to an undetermined direction, never a guessed one.
function imageNumericVersion(tag: string): number[] | undefined {
  const core = tag.split(/[-+]/)[0] ?? tag
  const segs = core.split('.')
  if (segs.length === 0 || !segs.every((s) => /^[0-9]+$/.test(s))) return undefined
  return segs.map((s) => Number.parseInt(s, 10))
}

type ImageDriftDirection = 'running-older' | 'running-newer' | 'undetermined'

// Which way a declared ≠ running image disagreement runs, read from the two tags.
// Both tags must be dotted-numeric to order them; anything else is `undetermined`.
function imageDriftDirection(declared: string, observed: string): ImageDriftDirection {
  const dTag = imageTag(declared)
  const oTag = imageTag(observed)
  if (dTag === undefined || oTag === undefined) return 'undetermined'
  const d = imageNumericVersion(dTag)
  const o = imageNumericVersion(oTag)
  if (d === undefined || o === undefined) return 'undetermined'
  const len = Math.max(d.length, o.length)
  for (let i = 0; i < len; i++) {
    const dv = d[i] ?? 0
    const ov = o[i] ?? 0
    if (ov < dv) return 'running-older'
    if (ov > dv) return 'running-newer'
  }
  return 'undetermined'
}

function detectDeployDivergence(svc: ServiceNode): Divergence[] {
  const out: Divergence[] = []
  // Image mismatch — the stuck rollout. Both sides must be present to compare: a
  // workload with no manifest (no declaredImage) or no running pods (no
  // observedImage) has no fused picture, so it is not a divergence.
  if (
    typeof svc.declaredImage === 'string' &&
    typeof svc.observedImage === 'string' &&
    svc.declaredImage !== svc.observedImage
  ) {
    const direction = imageDriftDirection(svc.declaredImage, svc.observedImage)
    let confidence: number
    let reason: string
    let recommendation: string
    if (direction === 'running-older') {
      // The stuck rollout: the manifest declares a newer image the cluster has
      // not rolled to, so the old ReplicaSet still serves — up, no incident.
      confidence = DEPLOY_STUCK_ROLLOUT_CONFIDENCE
      reason = `Service ${svc.name} declares image ${svc.declaredImage} but its running pods report the older ${svc.observedImage}: the deploy has not taken (the old version is still serving), so no incident fires.`
      recommendation = RECOMMENDATION_DEPLOY_STUCK_ROLLOUT
    } else if (direction === 'running-newer') {
      // Running ahead of the manifest: the cluster serves a newer image than the
      // checkout declares — a stale manifest or an out-of-band change, not a
      // rollout that failed. Dampened so it never anchors a root cause.
      confidence = DEPLOY_RUNNING_AHEAD_CONFIDENCE
      reason = `Service ${svc.name} declares image ${svc.declaredImage} but its running pods report the newer ${svc.observedImage}: the running cluster is ahead of the manifest (the manifest, or the checkout it was extracted from, is behind the deployed image), not a stuck rollout, so no incident fires.`
      recommendation = RECOMMENDATION_DEPLOY_RUNNING_AHEAD
    } else {
      // The tags disagree but are not comparable (a `latest`/digest tag on either
      // side): a real mismatch whose direction the detector does not assert.
      confidence = DEPLOY_IMAGE_DIFFERS_CONFIDENCE
      reason = `Service ${svc.name} declares image ${svc.declaredImage} but its running pods report ${svc.observedImage}. The two differ; their tags are not directly comparable, so the direction of the drift is undetermined.`
      recommendation = RECOMMENDATION_DEPLOY_IMAGE_DIFFERS
    }
    out.push({
      type: 'deploy-mismatch',
      kind: 'image',
      source: svc.id,
      target: svc.id,
      declaredImage: svc.declaredImage,
      observedImage: svc.observedImage,
      confidence,
      reason,
      recommendation,
    })
  }
  // A declared-vs-ready replica mismatch (`kind: 'replicas'`) is reserved in the
  // schema but not emitted yet: `declaredReplicas !== observedReadyReplicas`
  // fires transiently during any rolling update or scale, and the fully-down case
  // is already the `no-ready-replicas` incident. A stable, debounced replica
  // divergence is a documented follow-on; the `observedReadyReplicas` stamp it
  // needs is already recorded.
  return out
}

// ── Flag-grain divergence (ADR-242) ─────────────────────────────────────────
//
// A flag store's grain carries each flag's committed definition (EXTRACTED) and
// what the store is serving (OBSERVED). When they differ, the services that read
// the key are running under a flag state nobody committed. The fault shows up
// downstream only as its symptom, so the divergence lands on each reading service
// (`source`) against the store (`target`), and a service's incident card names
// the flag. A flag with no reader in the code base lands on the store alone.
//
// The store's served definition is the authority when present. Without one, a
// service's own evaluation stands in, but only an untargeted resolution
// (`static`/`default`) is compared to the committed default: a targeted variant
// is the flag working as committed.
const RECOMMENDATION_FLAG_MISMATCH =
  'The flag store is serving a definition that differs from the committed flag file. If the change is unintended, restore the committed definition in the store; if it is intended, commit it to the flag file so declared and running agree.'
const FLAG_DIVERGENCE_CONFIDENCE = 0.9
const UNTARGETED_REASONS = new Set(['static', 'default'])

function readerLocation(fileNodeId: string, line: number | undefined): string {
  const parsed = parseFileId(fileNodeId)
  const file = parsed ? parsed.relPath : fileNodeId
  return line !== undefined ? `${file}:${line}` : file
}

function quoteVariant(v: string | null | undefined): string {
  return v === null || v === undefined ? 'none' : `"${v}"`
}

function detectFlagMismatch(node: InfraNode): Divergence[] {
  const out: Divergence[] = []
  for (const flag of node.flags ?? []) {
    const declared = flag.declared
    if (!declared) continue
    let changed: string[] = []
    let observedVariant: string | null | undefined
    let via = 'the store is serving'
    if (flag.observed) {
      changed = flagFieldsChanged(declared, flag.observed)
      observedVariant = flag.observed.defaultVariant
    } else if (
      flag.observedVariant !== undefined &&
      flag.observedVariantReason !== undefined &&
      UNTARGETED_REASONS.has(flag.observedVariantReason.toLowerCase()) &&
      flag.observedVariant !== declared.defaultVariant
    ) {
      changed = ['defaultVariant']
      observedVariant = flag.observedVariant
      via = 'an evaluation resolved'
    }
    if (changed.length === 0) continue

    const what = changed.includes('defaultVariant')
      ? `committed with defaultVariant ${quoteVariant(declared.defaultVariant)} but ${via} ${quoteVariant(observedVariant)}`
      : `committed definition differs from what ${via} (${changed.join(', ')} changed)`

    const byService = new Map<string, string[]>()
    for (const r of flag.readers ?? []) {
      const list = byService.get(r.service) ?? []
      list.push(readerLocation(r.file, r.line))
      byService.set(r.service, list)
    }
    const base = {
      type: 'flag-mismatch' as const,
      target: node.id,
      flagKey: flag.key,
      changed,
      declaredVariant: declared.defaultVariant,
      ...(observedVariant !== undefined ? { observedVariant } : {}),
      confidence: FLAG_DIVERGENCE_CONFIDENCE,
      recommendation: RECOMMENDATION_FLAG_MISMATCH,
    }
    if (byService.size === 0) {
      out.push({
        ...base,
        source: node.id,
        reason: `Flag ${flag.key} is ${what}. No code in the scanned source reads the key as a literal.`,
      })
      continue
    }
    for (const [svc, readers] of byService) {
      const name = svc.startsWith('service:') ? svc.slice('service:'.length) : svc
      out.push({
        ...base,
        source: svc,
        readers,
        reason: `Flag ${flag.key} is ${what}; ${name} reads it at ${readers.join(', ')}.`,
      })
    }
  }
  return out
}

// ── Symbol/field-grain divergence (ADR-215) ────────────────────────────────
//
// The edge detectors above compare declared and observed *edges* — "does a
// declared edge have an observed twin?". A whole class of code↔runtime
// disagreement never shows up as a missing edge: the code declares access to a
// field / attribute / method / column the runtime object does not have. The call
// the member sits behind is made and observed — the edge is present — but the
// access fails at runtime, recorded as an incident localized to the declaring
// `code.filepath`/`code.lineno`. This detector fuses that OBSERVED incident with
// the EXTRACTED code location and surfaces it here, so `get_divergences` answers
// "where does declared disagree with observed" at symbol grain too, not only at
// edge grain. This is the purest fusion win — invisible to a code-only reader,
// decisive once the runtime error is joined to the declared access.
//
// The classifier keys ONLY on generic error *semantics* — the shape of the
// failure — never a language / framework / provider / field name (ADR-158 §6,
// scanned). Each entry pairs a neutral mismatch category with the phrasings
// runtimes use to report it; the capture group, when present, recovers the
// member the runtime lacked. New phrasings are added to a category, never a
// per-language branch.
const SYMBOL_MISMATCH_PATTERNS: ReadonlyArray<{
  kind: SymbolMismatchKind
  patterns: readonly RegExp[]
}> = [
  {
    // "'ListProductsResponse' object has no attribute 'products_list'" and kin.
    kind: 'missing-attribute',
    patterns: [/\bhas no attribute\b[\s:=]*['"`]?([A-Za-z_$][\w$]*)['"`]?/i],
  },
  {
    // "object has no field 'X'", "no such field X", "unknown field X".
    kind: 'missing-field',
    patterns: [
      /\b(?:has no field|no such field|unknown field)\b(?:\s+named)?[\s:=]*['"`]?([A-Za-z_$][\w$.]*)['"`]?/i,
    ],
  },
  {
    // "has no property X", "no property named X".
    kind: 'missing-property',
    patterns: [
      /\b(?:has no property|no property named)\b[\s:=]*['"`]?([A-Za-z_$][\w$]*)['"`]?/i,
    ],
  },
  {
    // "no such column: X", "unknown column 'X'", "column X does not exist".
    kind: 'missing-column',
    patterns: [
      /\bno such column\b[\s:=]*['"`]?([\w$.]+)['"`]?/i,
      /\bunknown column\b[\s:=]*['"`]?([\w$.]+)['"`]?/i,
      /\bcolumn\b[\s:=]*['"`]?([\w$.]+)['"`]?\s+does not exist/i,
    ],
  },
  {
    // "undefined method `foo' for X" — kept to the unambiguous form so a generic
    // "method not found" (an unimplemented RPC — an edge/route gap, not a symbol
    // mismatch) does not get miscategorised here.
    kind: 'undefined-method',
    patterns: [/\bundefined method\b\s*[`'"]?([\w$?!]+)/i],
  },
]

// Classify an error message by generic semantics. Returns the neutral mismatch
// category and, when the message names it, the member the runtime lacked.
function classifySymbolMismatch(
  message: string,
): { kind: SymbolMismatchKind; symbol?: string } | null {
  for (const entry of SYMBOL_MISMATCH_PATTERNS) {
    for (const re of entry.patterns) {
      const m = re.exec(message)
      if (m) {
        const captured = m[1]
        return captured ? { kind: entry.kind, symbol: captured } : { kind: entry.kind }
      }
    }
  }
  return null
}

// The finest code node an incident fused to, plus the declaring `file:line`. The
// strong path: the incident localized to a symbol or file node the graph carries
// (the EXTRACTED code location the runtime named, already joined by ingest —
// file-awareness §4 / ADR-158 §5). Falls back to the owning service when we still
// have a `file:line` to point at. Returns null when the incident names no code
// location at all — there is nothing honest to surface without one.
function symbolLocus(
  graph: NeatGraph,
  ev: ErrorEvent,
): { node: string; location?: string } | null {
  const attrs = ev.attributes ?? {}
  const filepath = codeFilepathOf(attrs)
  const lineno = codeLinenoOf(attrs)
  const location = filepath
    ? `${filepath}${lineno !== undefined ? `:${lineno}` : ''}`
    : undefined

  const affected = ev.affectedNode
  const affectedInGraph = affected.length > 0 && graph.hasNode(affected)
  const affectedIsCode =
    affectedInGraph && (parseSymbolId(affected) !== null || parseFileId(affected) !== null)

  // Strong path — the incident sits on a symbol/file node; that node is the
  // declared code location, and points at code with or without a captured line.
  if (affectedIsCode) return { node: affected, ...(location ? { location } : {}) }

  // Weaker paths must carry a `file:line`: the finding names a declaring code
  // location, so without one there is nothing to surface.
  if (!location) return null
  if (affectedInGraph) return { node: affected, location }
  const svc = serviceId(ev.service)
  if (graph.hasNode(svc)) return { node: svc, location }
  return null
}

// Confidence a symbol/field-grain finding carries: the INFERRED stitch grade
// (~0.6, the same grade a stitched edge and an incident-localized root cause
// take). It ranks below the high-confidence edge divergences — structural
// `missing-extracted`, definitive `version-mismatch`/`compat-violation` at 1.0 —
// while sitting well above a dampened dead-code probe (0.1). The classification
// itself is unambiguous, but the claim that this error corresponds to a declared
// access at this line is an inference joining two layers, so INFERRED is the
// honest grade.
const SYMBOL_MISMATCH_CONFIDENCE = 0.6

function detectSymbolMismatches(
  graph: NeatGraph,
  incidents: readonly ErrorEvent[],
): Divergence[] {
  // Collapse the same failing access reported many times into one finding that
  // carries the count — the "count this failure mode, not every incident on the
  // node" discipline the root-cause localizer uses (issue #624). Key on the
  // (locus node, mismatch kind, member) triple.
  interface Group {
    node: string
    kind: SymbolMismatchKind
    symbol?: string
    location?: string
    latest: ErrorEvent
    count: number
  }
  const groups = new Map<string, Group>()

  for (const ev of incidents) {
    const classified = classifySymbolMismatch(ev.errorMessage)
    if (!classified) continue
    const locus = symbolLocus(graph, ev)
    if (!locus) continue
    const key = `${locus.node}|${classified.kind}|${classified.symbol ?? ''}`
    const existing = groups.get(key)
    if (!existing) {
      groups.set(key, {
        node: locus.node,
        kind: classified.kind,
        ...(classified.symbol ? { symbol: classified.symbol } : {}),
        ...(locus.location ? { location: locus.location } : {}),
        latest: ev,
        count: 1,
      })
    } else {
      existing.count += 1
      // Most recent incident is the representative; ISO timestamps sort lexically.
      if (ev.timestamp.localeCompare(existing.latest.timestamp) > 0) {
        existing.latest = ev
        if (locus.location) existing.location = locus.location
      }
    }
  }

  const out: Divergence[] = []
  for (const g of groups.values()) {
    const member = g.symbol ? `\`${g.symbol}\`` : 'a member'
    const where = g.location ? ` at ${g.location}` : ''
    const times =
      g.count > 1 ? ` (${g.count} recorded incidents)` : ' (1 recorded incident)'
    out.push({
      type: 'observed-symbol-mismatch',
      source: g.node,
      target: g.node,
      mismatchKind: g.kind,
      ...(g.symbol ? { symbol: g.symbol } : {}),
      ...(g.location ? { location: g.location } : {}),
      provenance: Provenance.INFERRED,
      incidentId: g.latest.id,
      errorMessage: g.latest.errorMessage,
      incidentCount: g.count,
      confidence: SYMBOL_MISMATCH_CONFIDENCE,
      reason:
        `Code${where} declares access to ${member} the runtime object does not have: ` +
        `${g.latest.service} raised "${g.latest.errorMessage}"${times}. ` +
        `The declared access (EXTRACTED) and the runtime shape (OBSERVED) disagree at symbol grain.`,
      recommendation:
        'Reconcile the declared access with the runtime shape: a field, attribute, method, or column was ' +
        'renamed, removed, or never existed on the object this code reaches. Update the code to the current ' +
        'shape, or restore the member.',
    })
  }
  return out
}

// ── Behavioral-failure divergence (ADR-220) ─────────────────────────────────
//
// The detectors above answer "does a declared edge have an observed twin?" and
// "does the runtime shape match the declared access?". Neither surfaces a
// dependency the code declares AND production observes whose calls predominantly
// *fail*: the edge is present (not missing-observed, not missing-extracted) and
// the access is fine (not observed-symbol-mismatch), yet the declared intent
// "this dependency works" diverges from the observed reality "it fails every
// call." This is the truest declared-intent-vs-observed-reality divergence, and
// it was falling straight through.
//
// Two loci, both graded INFERRED (the cross-layer stitch between the declared
// call and the observed failure, the ADR-215 grade):
//   - Edge locus: a declared+observed dependency edge whose observed error rate
//     is over the threshold. Read straight off the edge's `signal`.
//   - Incident locus: a declared external call whose recorded incident carries a
//     transport/5xx failure semantic, fused to the declaring `file:line` through
//     the same locus machinery ADR-215 uses (and #1087 makes recoverable).
//
// Both key STRICTLY on generic failure semantics — an error rate, and the
// deadline / timeout / connection / 5xx families — never a provider, framework,
// host, or language name (ADR-158 §6, scanned).

// A declared+observed dependency edge counts as "predominantly failing" only
// when it has been exercised enough to trust the rate (MIN_SPANS) AND at least
// half of those calls errored (ERROR_RATE). Half is the defensible line between
// "degraded" (a working dependency erroring on a minority of calls — an SLO /
// alerting concern, not a declared-vs-observed divergence) and "broken" (the
// declared intent is not being realized for most calls). The floor keeps a
// one-off or low-volume blip (1/1 errors) off the surface; the evidence
// (span/error counts) rides on the finding so an operator sees the sample size.
// See docs/contracts/divergence-query.md §5g.
const OBSERVED_FAILING_ERROR_RATE = 0.5
const OBSERVED_FAILING_MIN_SPANS = 5

// The INFERRED stitch grade, the same ~0.6 an ADR-215 symbol/field finding and an
// incident-localized root cause take. The failure itself is observed for certain;
// the claim that it is *the declared dependency* diverging is a cross-layer join,
// so INFERRED is the honest grade. It sorts beneath the definitive edge
// divergences and, at equal confidence, below the symbol/field finding (type
// leadership), so a same-confidence structural or symbol divergence still leads.
const OBSERVED_FAILING_CONFIDENCE = 0.6

// Edge locus (Path A): a declared+observed dependency edge whose observed calls
// predominantly fail. Requires BOTH sides present (a declared intent to diverge
// against, and observed traffic to measure) — an observed-only failing edge is
// already a `missing-extracted` finding, and a declared-only edge has no observed
// calls to fail, so neither is re-flagged here.
function detectObservedFailingEdge(graph: NeatGraph, bucket: EdgeBucket): Divergence[] {
  if (!bucket.extracted || !bucket.observed) return []
  if (!OBSERVABLE_EDGE_TYPES.has(bucket.type)) return []
  // Only a live OBSERVED edge — a STALE twin (which rides the OBSERVED-format id
  // into `.observed`) is "went quiet", the stale-edges surface's business, not a
  // failing-call divergence.
  if (bucket.observed.provenance !== Provenance.OBSERVED) return []
  const signal = bucket.observed.signal
  if (!signal) return []
  const { spanCount, errorCount } = signal
  if (spanCount < OBSERVED_FAILING_MIN_SPANS) return []
  const errorRate = errorCount / spanCount
  if (errorRate < OBSERVED_FAILING_ERROR_RATE) return []

  const pct = Math.round(errorRate * 100)
  return [
    {
      type: 'observed-failing',
      source: bucket.source,
      target: bucket.target,
      failureKind: 'error-rate',
      provenance: Provenance.INFERRED,
      edgeType: bucket.type,
      observed: bucket.observed,
      spanCount,
      errorCount,
      errorRate: clampConfidence(errorRate),
      // The bounded last-error exemplar rides the finding as evidence (ADR-236):
      // the error rate says HOW MUCH is failing, the exemplar says WHAT failed —
      // a timeout vs a deadlock vs a connection-refused, which `errorCount`
      // alone cannot name. Present only when the observed edge carries one.
      ...(signal.lastError ? { lastError: signal.lastError } : {}),
      confidence: OBSERVED_FAILING_CONFIDENCE,
      reason:
        `Code declares ${bucket.source} → ${bucket.target} (${bucket.type}) and production observes it, ` +
        `but ${errorCount}/${spanCount} observed calls fail (${pct}% error rate), so the declared dependency ` +
        `is predominantly failing. The declared intent (EXTRACTED) and the observed behaviour (OBSERVED) diverge.`,
      recommendation:
        'Treat this as a broken declared dependency, not a coverage gap: production runs the call the code ' +
        'declares and most calls error. Check the dependency’s health, recent deploys, and the observed error ' +
        'responses on this edge.',
    },
  ]
}

// The generic failure families for the incident locus (Path B). Each pairs a
// neutral kind with the phrasings runtimes use to report it — a gRPC/status-code
// name (`DEADLINE_EXCEEDED`, `UNAVAILABLE`), a POSIX errno (`ECONNREFUSED`,
// `ETIMEDOUT`, `ECONNRESET`), and their plain-English equivalents. These are
// cross-language transport semantics, never a provider/framework/host/language
// name (ADR-158 §6). A new phrasing joins a family; a new language never gets a
// branch. 5xx is classified structurally off `httpStatusCode`, below.
const OBSERVED_FAILURE_PATTERNS: ReadonlyArray<{
  kind: ObservedFailureKind
  patterns: readonly RegExp[]
}> = [
  {
    kind: 'connection-refused',
    patterns: [/\bECONNREFUSED\b/i, /\bconnection refused\b/i],
  },
  {
    kind: 'deadline-exceeded',
    patterns: [/\bDEADLINE_EXCEEDED\b/i, /\bdeadline exceeded\b/i],
  },
  {
    kind: 'timeout',
    patterns: [/\bETIMEDOUT\b/i, /\btimed[\s-]?out\b/i, /\btimeout\b/i],
  },
  {
    kind: 'unavailable',
    patterns: [
      /\bUNAVAILABLE\b/i,
      /\bservice unavailable\b/i,
      /\bECONNRESET\b/i,
      /\bconnection reset\b/i,
      /\bno healthy upstream\b/i,
    ],
  },
]

// Classify an incident by generic failure semantics: a transport family from the
// error text (type / exception type / message), else a 5xx off the structured
// status code. Returns null when the incident is not a behavioral failure — a
// symbol/field mismatch, a 4xx, or a benign record — so Path B stays disjoint
// from the symbol detector and does not fire on client-side or non-failures.
function classifyObservedFailure(ev: ErrorEvent): ObservedFailureKind | null {
  const haystack = [ev.errorType, ev.exceptionType, ev.errorMessage]
    .filter((s): s is string => typeof s === 'string')
    .join(' \n ')
  for (const entry of OBSERVED_FAILURE_PATTERNS) {
    for (const re of entry.patterns) {
      if (re.test(haystack)) return entry.kind
    }
  }
  // 5xx keyed on the structured status code, not a message substring (so a
  // literal like "500ms" never trips it). 4xx is a client-side / caller concern,
  // not a declared-dependency failure, so it is left out.
  const code = ev.httpStatusCode
  if (typeof code === 'number' && code >= 500 && code < 600) return 'server-error'
  return null
}

function observedFailureLabel(kind: ObservedFailureKind): string {
  switch (kind) {
    case 'error-rate':
      return 'a high error rate'
    case 'connection-refused':
      return 'a refused connection'
    case 'deadline-exceeded':
      return 'a deadline exceeded'
    case 'timeout':
      return 'a timeout'
    case 'unavailable':
      return 'an unavailable or reset connection'
    case 'server-error':
      return 'a server error (5xx)'
  }
}

// Incident locus (Path B): a declared external call whose recorded incident
// shows a transport/5xx failure, fused to the declaring `file:line`. Sourced from
// the incident store like ADR-215 — the failing target is often an env-var host
// that never mints a successful observed edge (the 413/414 wrong-host /
// connection-refused and 405–410 deadline cases), so the signal lives only in the
// incident, not on any edge. Repeated incidents of one (locus, family) collapse
// to a single finding carrying the count.
function detectObservedFailingIncidents(
  graph: NeatGraph,
  incidents: readonly ErrorEvent[],
  edgeFindings: readonly Divergence[] = [],
): Divergence[] {
  // A failing call static analysis never resolved is already a `missing-extracted`
  // finding (its OBSERVED edge has no EXTRACTED twin; an env-var host is the usual
  // reason). Its incidents ride that finding instead of a second one claiming the
  // call was declared (#1976): one call, one finding, carrying both facts.
  const unresolved = new Map<string, Divergence>()
  for (const d of edgeFindings) {
    if (d.type === 'missing-extracted' && 'edgeType' in d) unresolved.set(`${d.source}|${d.target}`, d)
  }
  const riders = new Map<Divergence, { kind: ObservedFailureKind; latest: ErrorEvent; count: number }>()
  // A request whose own response failed because a call it made failed: the call
  // (stamped with its dependency) is the finding, the 5xx it caused is its symptom.
  const callFailedIn = new Set<string>()
  for (const ev of incidents) if (ev.dependencyNode) callFailedIn.add(`${ev.traceId}|${ev.service}`)

  interface Group {
    node: string
    kind: ObservedFailureKind
    location?: string
    latest: ErrorEvent
    count: number
    httpStatusCode?: number
  }
  const groups = new Map<string, Group>()

  for (const ev of incidents) {
    const kind = classifyObservedFailure(ev)
    if (!kind) continue
    const locus = symbolLocus(graph, ev)
    if (!locus) continue
    if (!ev.dependencyNode && callFailedIn.has(`${ev.traceId}|${ev.service}`)) continue
    const edgeFinding = ev.dependencyNode
      ? (unresolved.get(`${locus.node}|${ev.dependencyNode}`) ?? unresolved.get(`${ev.affectedNode}|${ev.dependencyNode}`))
      : undefined
    if (edgeFinding) {
      const r = riders.get(edgeFinding)
      if (!r) riders.set(edgeFinding, { kind, latest: ev, count: 1 })
      else {
        r.count += 1
        if (ev.timestamp.localeCompare(r.latest.timestamp) > 0) r.latest = ev
      }
      continue
    }
    const key = `${locus.node}|${kind}`
    const existing = groups.get(key)
    if (!existing) {
      groups.set(key, {
        node: locus.node,
        kind,
        ...(locus.location ? { location: locus.location } : {}),
        latest: ev,
        count: 1,
        ...(typeof ev.httpStatusCode === 'number' ? { httpStatusCode: ev.httpStatusCode } : {}),
      })
    } else {
      existing.count += 1
      if (ev.timestamp.localeCompare(existing.latest.timestamp) > 0) {
        existing.latest = ev
        if (locus.location) existing.location = locus.location
        if (typeof ev.httpStatusCode === 'number') existing.httpStatusCode = ev.httpStatusCode
      }
    }
  }

  const out: Divergence[] = []
  for (const g of groups.values()) {
    const where = g.location ? ` at ${g.location}` : ''
    const label = observedFailureLabel(g.kind)
    const times = g.count > 1 ? ` (${g.count} recorded incidents)` : ' (1 recorded incident)'
    out.push({
      type: 'observed-failing',
      source: g.node,
      target: g.node,
      failureKind: g.kind,
      provenance: Provenance.INFERRED,
      ...(g.location ? { location: g.location } : {}),
      incidentId: g.latest.id,
      errorMessage: g.latest.errorMessage,
      incidentCount: g.count,
      ...(typeof g.httpStatusCode === 'number' ? { httpStatusCode: g.httpStatusCode } : {}),
      confidence: OBSERVED_FAILING_CONFIDENCE,
      reason:
        `Code${where} declares an external call that production observes failing: ` +
        `${g.latest.service} recorded ${label}: "${g.latest.errorMessage}"${times}. ` +
        `The declared call (EXTRACTED) and the observed failure (OBSERVED) diverge: ` +
        `the dependency is reached and does not work.`,
      recommendation:
        `The declared call is running in production and failing at the transport or response level (${label}). ` +
        'Check the target host/endpoint the code reaches, connectivity, and the call’s deadline. A wrong or ' +
        'unreachable host and an exceeded deadline both land here.',
    })
  }
  for (const [d, r] of riders) {
    const times = r.count > 1 ? `${r.count} recorded incidents` : '1 recorded incident'
    d.reason +=
      ` Production observes this call failing: ${r.latest.service} recorded ${observedFailureLabel(r.kind)}: ` +
      `"${r.latest.errorMessage}" (${times}).`
  }
  return out
}

function involvesNode(d: Divergence, nodeId: string): boolean {
  return d.source === nodeId || d.target === nodeId
}

// A datastore host production has actually connected to — now, or before it went
// quiet. `discoveredVia` is the durable marker: a DatabaseNode OTel ever minted
// or merged carries `otel`/`merged` and keeps it even after its OBSERVED edge is
// culled, so a host that was observed then went dark still reads as ever-observed.
// The inbound OBSERVED/STALE edge is the live read for the same fact (a STALE
// edge kept its OBSERVED-format id, so it is the transitioned twin of a host that
// was observed). A purely-static node with no observed edge anywhere is not.
function datastoreEverObserved(graph: NeatGraph, nodeId: string): boolean {
  if (!graph.hasNode(nodeId)) return false
  const n = graph.getNodeAttributes(nodeId) as GraphNode
  if (n.type === NodeType.DatabaseNode) {
    const via = (n as DatabaseNode).discoveredVia
    if (via === 'otel' || via === 'merged') return true
  }
  for (const edgeId of graph.inboundEdges(nodeId)) {
    const e = graph.getEdgeAttributes(edgeId) as GraphEdge
    if (e.provenance === Provenance.OBSERVED || e.provenance === Provenance.STALE) return true
  }
  return false
}

// Does `serviceId` connect to a DatabaseNode of `engine`, other than
// `excludeTarget`, that production is or was observed talking to? The sibling
// side of the dead-code-probe signature (ADR-213): the service clearly drives a
// real store of this kind, so an extra never-observed literal alternate reads as
// dead code. Reuses the buckets already grouped by (service, target, type); a
// datastore CONNECTS_TO bucket's `source` is the owning service id
// (bucketSourceFor), and a STALE twin lands in `.observed` (its id stays
// OBSERVED-format), so `.observed` here means "is or was observed".
function serviceHasObservedSameEngineStore(
  graph: NeatGraph,
  buckets: Map<string, EdgeBucket>,
  serviceId: string,
  engine: string,
  excludeTarget: string,
): boolean {
  for (const bucket of buckets.values()) {
    if (bucket.type !== EdgeType.CONNECTS_TO) continue
    if (bucket.source !== serviceId) continue
    if (bucket.target === excludeTarget) continue
    if (!graph.hasNode(bucket.target)) continue
    const target = graph.getNodeAttributes(bucket.target) as GraphNode
    if (target.type !== NodeType.DatabaseNode) continue
    if ((target as DatabaseNode).engine !== engine) continue
    if (bucket.observed || datastoreEverObserved(graph, bucket.target)) return true
  }
  return false
}

// Confidence a dead-code / flag-gated datastore probe is dampened to (ADR-213).
// Low enough to fall below the default surfacing thresholds and sort to the
// bottom, but not zero: a genuinely-suspicious dead declaration can still be
// found at low confidence rather than vanishing (dampen, don't delete).
const DEAD_CODE_PROBE_CONFIDENCE = 0.1

// A hardcoded-literal datastore host that (a) production has never observed and
// (b) sits beside another datastore of the SAME engine on the SAME service that
// production IS or WAS observed talking to is a dead-code / fault-injection probe
// (ADR-213) — e.g. the otel-demo cart's hardcoded `"badhost:1234"` store next to
// its env-configured `valkey-cart`. Its `missing-observed` is a false positive
// against the divergence thesis: "declared but never driven" is by design here,
// not a declared-vs-observed gap, and on a code/config RCA it steers the agent
// wrong. Dampen it to low confidence (not deletion) so it drops off the top-line
// while a genuinely-suspicious dead declaration can still surface.
//
// The real broken-dependency divergence — the signal the divergence pitch rests
// on — never matches this signature and keeps its full confidence: a host that
// WAS observed and went dark reads as ever-observed (its DatabaseNode kept
// `discoveredVia: 'merged'`, or a STALE twin still stands), and the service's
// sole or env-configured store is `config`-sourced, not a hardcoded literal, so
// neither the never-observed test nor the literal test that gate this ever fire
// on it. The three gates are conjunctive by design — dropping any one would risk
// dampening a real never-observed dependency (see docs/contracts/divergence-query.md).
function dampenDeadCodeProbes(
  graph: NeatGraph,
  buckets: Map<string, EdgeBucket>,
  all: Divergence[],
): Divergence[] {
  return all.map((d) => {
    if (d.type !== 'missing-observed') return d
    // Edge locus only — a column-locus drift carries no `extracted` edge.
    if (!d.extracted || d.edgeType !== EdgeType.CONNECTS_TO) return d
    if (!graph.hasNode(d.target)) return d
    const target = graph.getNodeAttributes(d.target) as GraphNode
    if (target.type !== NodeType.DatabaseNode) return d
    // Gate 1 — the host was recovered from a hardcoded literal, not config/env.
    if (d.extracted.evidence?.hostSource !== 'literal') return d
    // Gate 2 — production has never observed this host (now or before).
    if (datastoreEverObserved(graph, d.target)) return d
    // Gate 3 — the service does observe a real store of the same engine.
    const engine = (target as DatabaseNode).engine
    if (!serviceHasObservedSameEngineStore(graph, buckets, d.source, engine, d.target)) return d

    const host = (target as DatabaseNode).host ?? target.name
    return {
      ...d,
      confidence: Math.min(d.confidence, DEAD_CODE_PROBE_CONFIDENCE),
      reason:
        `${d.source} declares a ${engine} connection to a hardcoded-literal host (${host}) that production has never observed, ` +
        `while it does observe another ${engine} store, so this reads as a flag-gated or dead-code declaration (e.g. a fault-injection probe), not a real declared-vs-observed gap.`,
      recommendation:
        'Confirm this is an intentional dead alternate: a fault-injection probe or a flag-gated branch. ' +
        'If it is meant to run in production, check the feature flag or conditional that gates it; if not, it can be ignored or removed.',
    }
  })
}

// A single service<->DB host drift lights up three ways: the host-mismatch
// itself, a missing-extracted on the observed DB node (the OBSERVED CONNECTS_TO
// edge went to the *wrong* host, so it has no EXTRACTED twin), and a
// missing-observed on the declared DB node (the EXTRACTED wire to the declared
// host was never driven because traffic went elsewhere). The two missing-*
// findings are just the halves of the drift the host-mismatch already names in
// full, so they collapse into it — one divergence per distinct problem, so
// blast-radius counts stay honest (issue #591). Pass 1 and Pass 2 run
// independently, so this reconciles them after both have emitted.
function suppressHostMismatchHalves(all: Divergence[]): Divergence[] {
  const observedHalf = new Set<string>() // `${source}->${target}` of the observed DB edge
  // Declared hosts. The declared DB node is keyed on (engine, host) (ADR-276) and
  // the divergence names only the host, so the declared half is any DB node at
  // that host.
  const declaredHosts = new Set<string>()
  for (const d of all) {
    if (d.type !== 'host-mismatch') continue
    observedHalf.add(`${d.source}->${d.target}`)
    declaredHosts.add(d.extractedHost)
  }
  if (observedHalf.size === 0) return all
  return all.filter((d) => {
    if (
      d.type === 'missing-extracted' &&
      observedHalf.has(`${d.source}->${d.target}`)
    ) {
      return false
    }
    if (d.type === 'missing-observed') {
      const host = parseDatabaseId(d.target)?.host
      if (host !== undefined && declaredHosts.has(host)) return false
    }
    return true
  })
}

export function computeDivergences(
  graph: NeatGraph,
  opts: DivergenceQueryOpts = {},
): DivergenceResult {
  const all: Divergence[] = []

  // Pass 1 — bucket every edge and emit missing-observed / missing-extracted,
  // plus observed-failing (ADR-220) for a declared+observed edge whose observed
  // calls predominantly fail.
  const tables = tableUse(graph)
  const use = declaredUse(graph)
  for (const bucket of bucketEdges(graph, callSourceFor).values()) {
    const half = bucket.extracted && bucket.observed ? undefined : (bucket.observed ?? bucket.extracted)
    const told = half ? tables(half) : null
    if (told !== 'explained') {
      for (const d of detectMissingDivergences(graph, bucket, use)) all.push(told === 'unsure' ? cannotTellWhoNames(d) : d)
    }
  }
  // By its own source: two functions of a file can call one thing, and only one of them fail.
  const buckets = bucketEdges(graph)
  for (const bucket of buckets.values()) {
    for (const d of detectObservedFailingEdge(graph, bucket)) all.push(d)
  }

  // Pass 2 — per-service host + compat rules, and per-table column drift.
  graph.forEachNode((nodeId, attrs) => {
    const n = attrs as GraphNode
    if (n.type === NodeType.ServiceNode) {
      const svc = n as ServiceNode
      for (const d of detectHostMismatch(graph, nodeId, svc)) all.push(d)
      for (const d of detectCompatDivergences(graph, nodeId, svc)) all.push(d)
      for (const d of detectDeployDivergence(svc)) all.push(d)
      return
    }
    // Column drift (ADR-157 §4) rides on `sql-table` InfraNodes.
    if (n.type === NodeType.InfraNode && n.kind === 'sql-table') {
      for (const d of detectColumnDrift(graph, n)) all.push(d)
    }
    // Flag grain (ADR-242) rides on flag-store InfraNodes.
    if (n.type === NodeType.InfraNode && n.kind === FLAG_STORE_KIND) {
      for (const d of detectFlagMismatch(n)) all.push(d)
    }
  })

  // Config drift (ADR-265): two configuration values that have to agree and
  // don't — a selector over the wrong pods, an address naming a port the callee
  // doesn't serve. Graph-only, so it runs with or without an incident.
  for (const d of detectConfigMismatches(graph)) all.push(d)

  // OpenAPI divergence (ADR-297, §5k): the operations of each policy-named spec
  // against the service's RouteNodes. Skipped entirely when no spec is passed.
  if (opts.specs && opts.specs.length > 0) {
    for (const d of computeSpecDivergences(graph, opts.specs)) all.push(d)
  }

  // Pass 3 — symbol/field-grain divergence (ADR-215). Fuse OBSERVED incidents
  // whose error semantics name a field/attribute/method/column mismatch with the
  // EXTRACTED code location that declares the access. Sourced from the incident
  // store the caller passed in — the mismatch never appears as a missing edge, so
  // the edge sets can't surface it. Read-only, still pure: incidents are
  // in-memory data. Skipped entirely (no cost, identical edge-grain output) when
  // no incidents are supplied.
  if (opts.incidents && opts.incidents.length > 0) {
    for (const d of detectSymbolMismatches(graph, opts.incidents)) all.push(d)
    // Behavioral-failure divergence at the incident locus (ADR-220): a declared
    // external call whose recorded incident carries a transport/5xx failure,
    // fused to the declaring file:line. Disjoint from detectSymbolMismatches —
    // that classifies member mismatches, this classifies transport failures.
    for (const d of detectObservedFailingIncidents(graph, opts.incidents, all)) all.push(d)
  }

  // Reconcile the two passes: a fired host-mismatch already tells the whole
  // service<->DB drift story, so drop the redundant missing-* halves (#591).
  const reconciled = suppressHostMismatchHalves(all)

  // Dampen dead-code / flag-gated datastore probes (ADR-213): a never-observed
  // hardcoded-literal store sitting beside an observed same-engine store on the
  // same service is a false-positive missing-observed, not a real gap. Real
  // broken dependencies never match the signature and keep full confidence.
  const dampened = dampenDeadCodeProbes(graph, buckets, reconciled)

  // Filter + sort. Higher confidence first; within the same confidence,
  // stable on (type, source, target) so callers see deterministic output.
  let filtered = dampened
  if (opts.type) {
    const allowed = opts.type
    filtered = filtered.filter((d) => allowed.has(d.type))
  }
  if (opts.minConfidence !== undefined) {
    const threshold = opts.minConfidence
    filtered = filtered.filter((d) => d.confidence >= threshold)
  }
  if (opts.node) {
    // A service scope covers the files it owns (file-awareness §2): a divergence
    // on `file:svc:index.js` is the service's divergence too (#1971).
    const scope = nodeScope(graph, opts.node)
    filtered = filtered.filter((d) => scope.some((n) => involvesNode(d, n)))
  }

  // ADR-066 §4 / §5 — confidence desc; missing-extracted leads
  // missing-observed at equal confidence (OBSERVED-led tiebreaker); then
  // stable on (type, source, target).
  const TYPE_LEADERSHIP: Record<DivergenceType, number> = {
    'missing-extracted': 0,
    'missing-observed': 1,
    'version-mismatch': 2,
    'host-mismatch': 3,
    'compat-violation': 4,
    // Symbol/field-grain (ADR-215) rides the confidence sort like every other
    // type; this only breaks a confidence tie, and it orders last so a same-
    // confidence edge finding leads. In practice it carries the INFERRED grade
    // (0.6), so it sits below the high-confidence edge divergences already.
    'observed-symbol-mismatch': 5,
    // Behavioral-failure (ADR-220) also carries the INFERRED grade (0.6); it
    // orders last so at equal confidence the structural and symbol divergences
    // lead, per the contract ("rank below the definitive structural and symbol
    // divergences").
    'observed-failing': 6,
    // Deploy mismatch (ADR-225) is a definitive structural declared-vs-observed
    // divergence carrying high confidence (0.9), so the confidence sort already
    // places it among the structural leaders; this slot only breaks an exact
    // confidence tie and sits last as a stable tiebreaker.
    'deploy-mismatch': 7,
    // Flag mismatch (ADR-242), like deploy-mismatch, is a node-local compare of
    // two exact facts at 0.9; this slot only breaks an exact tie.
    'flag-mismatch': 8,
    // Config mismatch (ADR-265) carries no verdict and sorts on its confidence;
    // this slot only breaks an exact tie.
    'config-mismatch': 9,
    // OpenAPI divergence (ADR-297) sorts on its confidence; these slots only break
    // an exact tie.
    'spec-unimplemented': 10,
    'spec-undeclared': 11,
    'spec-violated': 12,
  }
  filtered.sort((a, b) => {
    if (b.confidence !== a.confidence) return b.confidence - a.confidence
    const lead = TYPE_LEADERSHIP[a.type] - TYPE_LEADERSHIP[b.type]
    if (lead !== 0) return lead
    if (a.type !== b.type) return a.type.localeCompare(b.type)
    if (a.source !== b.source) return a.source.localeCompare(b.source)
    if (a.target !== b.target) return a.target.localeCompare(b.target)
    // Column-locus drift shares source == target (the table node), so break the
    // final tie on the column name to keep column-grain output deterministic.
    const ac = 'column' in a && a.column ? a.column : ''
    const bc = 'column' in b && b.column ? b.column : ''
    if (ac !== bc) return ac.localeCompare(bc)
    // Symbol/field-grain (ADR-215) also shares source == target (the code node);
    // break its final tie on the accessed member so two mismatches on one node
    // stay deterministically ordered.
    const asym = 'symbol' in a && a.symbol ? a.symbol : ''
    const bsym = 'symbol' in b && b.symbol ? b.symbol : ''
    if (asym !== bsym) return asym.localeCompare(bsym)
    // Behavioral-failure (ADR-220): two findings can share a node — the incident
    // locus is source == target and two families land on one node — so break on
    // the failure kind, then the declaring location, for deterministic output.
    const afk = 'failureKind' in a && a.failureKind ? a.failureKind : ''
    const bfk = 'failureKind' in b && b.failureKind ? b.failureKind : ''
    if (afk !== bfk) return afk.localeCompare(bfk)
    // Config mismatch (ADR-265): two findings on one pair differ by field.
    const afield = 'field' in a && a.field ? a.field : ''
    const bfield = 'field' in b && b.field ? b.field : ''
    if (afield !== bfield) return afield.localeCompare(bfield)
    const aloc = 'location' in a && a.location ? a.location : ''
    const bloc = 'location' in b && b.location ? b.location : ''
    if (aloc !== bloc) return aloc.localeCompare(bloc)
    // OpenAPI divergence (ADR-297): several operations share a service, several
    // codes a route, so break on the operation, then the status code.
    const aop = 'operation' in a ? `${a.operation.method} ${a.operation.template}` : ''
    const bop = 'operation' in b ? `${b.operation.method} ${b.operation.template}` : ''
    if (aop !== bop) return aop.localeCompare(bop)
    const acode = 'statusCode' in a ? a.statusCode : 0
    const bcode = 'statusCode' in b ? b.statusCode : 0
    return acode - bcode
  })

  let observedEdges = 0
  graph.forEachEdge((_id, attrs) => {
    if ((attrs as GraphEdge).provenance === Provenance.OBSERVED) observedEdges++
  })

  // Proposals touching a node a divergence names, beside them and never among them (ADR-310).
  const staged = stagedTouching(graph, filtered.flatMap((d) => [d.source, d.target]))
  return DivergenceResultSchema.parse({
    divergences: filtered,
    totalAffected: filtered.length,
    computedAt: new Date().toISOString(),
    observedEdges,
    ...(staged.length > 0 ? { staged } : {}),
  })
}

// ── base-versus-head delta (ADR-277, the no-regression gate's "no new divergence") ──

/**
 * A stable identity for a divergence, independent of where in a file it sits and of the
 * volatile evidence it carries (confidence, counts, rates, versions, hosts, images, free
 * text, and the `file:line` location). Two findings with the same identity are the same
 * divergence even if a line moved or a count changed; two with different identities are
 * different findings. Built from the discriminant `type`, the node pair, and the per-type
 * semantic locus the computeDivergences sort already tiebreaks on, with `location` left
 * out so a moved line reads as the same divergence. The `\0` join never collides: no node
 * id or discriminator carries a null byte.
 */
export function divergenceIdentity(d: Divergence): string {
  const parts: string[] = [d.type, d.source, d.target]
  switch (d.type) {
    case 'missing-observed':
    case 'missing-extracted':
      // Edge locus (edgeType) or column locus (table + column); whichever is set.
      parts.push(d.edgeType ?? '', d.table ?? '', d.column ?? '')
      break
    case 'compat-violation':
      parts.push(d.rule.kind, d.rule.package ?? '', d.rule.driver ?? '', d.rule.engine ?? '')
      break
    case 'observed-symbol-mismatch':
      parts.push(d.mismatchKind, d.symbol ?? '')
      break
    case 'observed-failing':
      parts.push(d.failureKind, d.edgeType ?? '')
      break
    case 'deploy-mismatch':
      parts.push(d.kind)
      break
    case 'flag-mismatch':
      parts.push(d.flagKey)
      break
    case 'config-mismatch':
      parts.push(d.kind, d.field)
      break
    case 'spec-unimplemented':
    case 'spec-undeclared':
      // The operation, never its line or the spec file it sits in.
      parts.push(d.operation.method, d.operation.template)
      break
    case 'spec-violated':
      parts.push(d.operation.method, d.operation.template, String(d.statusCode))
      break
    case 'version-mismatch':
    case 'host-mismatch':
      // Identified by the node pair alone: the same edge mismatching is the same
      // divergence whatever the declared and observed values are.
      break
  }
  return parts.join('\u0000')
}

/**
 * The divergences present in `head` whose identity is absent from `base`: what a change
 * introduces. Identity, not deep equality, is the test (divergenceIdentity), so a
 * divergence that only moved a line or whose evidence shifted is not reported as new.
 * Order follows `head`. Pure: no graph, no I/O.
 */
export function newDivergences(base: Divergence[], head: Divergence[]): Divergence[] {
  const seen = new Set(base.map(divergenceIdentity))
  return head.filter((d) => !seen.has(divergenceIdentity(d)))
}
