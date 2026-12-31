// The incident-card assembler (ADR-221, docs/contracts/incident-card.md). One
// self-sufficient work order per incident, composed so an agent reads its
// context instead of grepping for it: the incident fused with its root-cause
// chain, blast radius, governing policies, and node divergence — each claim
// carrying its own provenance.
//
// `buildIncidentCard` is a PURE function over the graph and the incident set:
// no I/O, no mutation, fully synchronous. It composes surface that already ships and
// computes nothing new (§1). The read of the append-only incident sidecar and
// the policy file stays at the REST call site; this function never touches disk.
// It is zero-fabrication (§2): a missing locus is null, a missing cause is null,
// and each chain hop carries its own provenance rather than a single flattened
// confidence.

import {
  EdgeType,
  IncidentCardSchema,
  NodeType,
  Provenance,
  incidentKindOf,
  serviceId,
  type ErrorEvent,
  type GraphEdge,
  type IncidentCard,
  type IncidentChainHop,
  type IncidentDeployContext,
  type IncidentGrade,
  type IncidentGradeFactor,
  type IncidentLocus,
  type Policy,
  type ProvenanceValue,
  ObservedDeployContextSchema,
} from '@neat.is/types'
import type { ChangesSinceHealthy, Divergence, ExternalQaRunRow } from '@neat.is/types'
import {
  configMismatchPhrase,
  deployHintLines,
  flagMismatchPhrase,
  healthyChangePhrase,
  specDivergencePhrase,
} from './incidents-render.js'
import type { NeatGraph } from './graph.js'
import { stagedTouching } from './staged.js'
import { failingExternalChecks } from './recon-external.js'
import { getBlastRadius, getRootCause, getScreenBackendCalls } from './traverse.js'
import { incidentLead } from './incident-lead.js'
import { selectApplicablePolicies } from './policy.js'
import { computeDivergences } from './divergences.js'

const CODE_FILEPATH_ATTR = 'code.filepath'
const CODE_LINENO_ATTR = 'code.lineno'
const BLAST_NEAREST_LIMIT = 5
const BACKEND_CALLS_LIMIT = 10

// The faulted workload's deploy/process/config context (ADR-237/239), read off the
// workload node where ingest fused it (ADR-243). Shown on the card of the incident it
// was observed with; any other incident, and every non-k8s one, grows nothing. A
// card composed for a node with no incident (ADR-244) has no incident to match, so
// it shows the node's context as it stands (`incidentId` null).
function deployContextOf(
  graph: NeatGraph,
  nodeId: string,
  incidentId: string | null,
): IncidentDeployContext | undefined {
  if (!graph.hasNode(nodeId)) return undefined
  const observed = (graph.getNodeAttributes(nodeId) as { observedDeployContext?: unknown })
    .observedDeployContext
  const parsed = ObservedDeployContextSchema.safeParse(observed)
  if (!parsed.success) return undefined
  if (incidentId !== null && parsed.data.incidentId !== incidentId) return undefined
  const { incidentId: _incidentId, observedAt: _observedAt, ...context } = parsed.data
  return Object.keys(context).length > 0 ? context : undefined
}

// The node's own grain — read from its `type` attribute, falling back to the id
// prefix (`service:foo` → `service`) when the node isn't in the graph.
// Normalized to the grain vocabulary (`SymbolNode` → `symbol`, `FileNode` →
// `file`) so grain reads the same whichever source it came from.
function grainOf(graph: NeatGraph, nodeId: string): string {
  if (graph.hasNode(nodeId)) {
    const t = (graph.getNodeAttributes(nodeId) as { type?: string }).type
    if (typeof t === 'string' && t.length > 0) {
      return (t.endsWith('Node') ? t.slice(0, -4) : t).toLowerCase()
    }
  }
  const colon = nodeId.indexOf(':')
  return colon > 0 ? nodeId.slice(0, colon) : 'unknown'
}

// The declaring file:line, recovered from the incident's own code.* attributes
// (ADR-215/216). Null — never fabricated — when the span carried no locus.
function locusOf(graph: NeatGraph, ev: ErrorEvent): IncidentLocus | null {
  const file = ev.attributes?.[CODE_FILEPATH_ATTR]
  if (typeof file !== 'string' || file.length === 0) return null
  const rawLine = ev.attributes?.[CODE_LINENO_ATTR]
  const line = typeof rawLine === 'number' ? rawLine : Number(rawLine)
  const node = graph.hasNode(ev.affectedNode)
    ? (graph.getNodeAttributes(ev.affectedNode) as { type?: string; qualname?: string; service?: string })
    : undefined
  // Only a SymbolNode names a symbol, by its `qualname`. An incident whose call
  // site didn't land on a file falls back to the ServiceNode while keeping its
  // code.* attributes; that node's `name` is the service, not a symbol, and
  // reading it would mislabel a file-grain locus as symbol grain.
  const symbol = node?.type === 'SymbolNode' ? node.qualname : undefined
  return {
    file,
    ...(Number.isFinite(line) ? { lineStart: line, lineEnd: line } : {}),
    ...(symbol ? { symbol } : {}),
    service: node?.service ?? ev.service,
    provenance: Provenance.OBSERVED,
  }
}

// The declared file:line a node itself carries — a SymbolNode's `relPath` +
// definition `span`, or a FileNode's `path`. Used to promote a root-cause locus
// onto a victim-surfaced card (#1111). Null when the node carries no file — never
// synthesized.
function locusFromNode(graph: NeatGraph, nodeId: string): IncidentLocus | null {
  if (!graph.hasNode(nodeId)) return null
  const n = graph.getNodeAttributes(nodeId) as {
    relPath?: string
    path?: string
    service?: string
    qualname?: string
    span?: { startLine?: number; endLine?: number }
    step?: string
  }
  const file = n.relPath ?? n.path
  if (typeof file !== 'string' || file.length === 0) return null
  // A symbol in a workflow step's code counts its lines within that code; the line in
  // the file is its step's (static-extraction.md, "Code nodes").
  const at = n.step === undefined ? n.span : graph.hasNode(n.step) ? (graph.getNodeAttributes(n.step) as typeof n).span : undefined
  const start = at?.startLine
  const end = at?.endLine
  return {
    file,
    ...(typeof start === 'number' ? { lineStart: start } : {}),
    ...(typeof end === 'number' ? { lineEnd: end } : {}),
    ...(n.qualname ? { symbol: shortLabel(graph, nodeId) } : {}),
    ...(n.service ? { service: n.service } : {}),
    provenance: Provenance.INFERRED,
  }
}

// #1111: a victim-surfaced incident (a frontend 5xx / gRPC error) carries no code
// locus of its own, but the resolved root cause does. Surface the cause's locus
// so the card still points the agent at the code instead of `null`. Prefer the
// exact failing line from a native incident recorded AT the cause node; else the
// cause node's own declared definition. Always INFERRED — it names the cause, not
// the observed surface. Zero-fabrication: only a locus that actually exists.
function promoteCauseLocus(
  graph: NeatGraph,
  causeNode: string,
  incidents: readonly ErrorEvent[],
): IncidentLocus | null {
  const native = incidents.find(
    (e) => e.affectedNode === causeNode && typeof e.attributes?.[CODE_FILEPATH_ATTR] === 'string',
  )
  if (native) {
    const l = locusOf(graph, native)
    if (l) return { ...l, symbol: shortLabel(graph, causeNode), provenance: Provenance.INFERRED }
  }
  return locusFromNode(graph, causeNode)
}

// A short, union-safe summary for a divergence at the node — `source/target`
// (and `table.column` when present) are on every variant, so this never trips
// on a variant-specific field. The `type` carries the semantic. A symbol-grain
// mismatch (ADR-215) carries the code node as both endpoints, so it names the
// member and where it's read instead of `X → X` (#1113).
export function divergenceSummary(d: Divergence): string {
  if (d.type === 'flag-mismatch') return flagMismatchPhrase(d)
  if (d.type === 'config-mismatch') return configMismatchPhrase(d)
  if (d.type === 'spec-unimplemented' || d.type === 'spec-undeclared' || d.type === 'spec-violated') return specDivergencePhrase(d)
  if (d.type === 'observed-symbol-mismatch' || d.source === d.target) {
    const symbol = 'symbol' in d && d.symbol ? d.symbol : d.source
    const at = 'location' in d && d.location ? ` at ${d.location}` : ''
    return `${symbol}${at}`
  }
  const column = 'column' in d && d.column ? `.${d.column}` : ''
  const label = 'table' in d && d.table ? `${d.table}${column}` : `${d.source} → ${d.target}`
  return label
}

// The file's base name — the headline stays readable while the structured
// `locus.file` keeps the absolute path the agent opens. A pure string split, so
// the assembler's no-I/O purity holds (no `node:path` import).
function baseName(p: string): string {
  const parts = p.split(/[\\/]/)
  return parts[parts.length - 1] || p
}

// A short human label for a node id — the graph node's `name`, else the id's
// terminal segment (after `#`, then after the last `:`). Never the raw id.
function shortLabel(graph: NeatGraph, nodeId: string): string {
  if (graph.hasNode(nodeId)) {
    const name = (graph.getNodeAttributes(nodeId) as { name?: string }).name
    if (typeof name === 'string' && name.length > 0) return name
  }
  const afterHash = nodeId.includes('#') ? nodeId.slice(nodeId.lastIndexOf('#') + 1) : nodeId
  return afterHash.includes(':') ? afterHash.slice(afterHash.lastIndexOf(':') + 1) : afterHash
}

// The one-line sentence (ADR-221) — a human/loose-LLM read over the structured
// body. Deterministic and total: it renders whatever the card actually carries,
// using the file's base name and human labels — never an absolute path or a raw
// node id (the structured fields keep those).
function renderHeadline(
  graph: NeatGraph,
  ev: ErrorEvent,
  locus: IncidentLocus | null,
  causeNode: string | null,
): string {
  const onScreen = ev.screen?.status === 'placed' ? ` on screen ${ev.screen.name ?? shortLabel(graph, ev.screen.node)}` : ''
  const what = `${ev.exceptionType ? `raised ${ev.exceptionType}` : ev.errorMessage || 'failed'}${onScreen}`
  const causeLabel = causeNode && causeNode !== ev.affectedNode ? shortLabel(graph, causeNode) : ''
  if (locus) {
    const base = baseName(locus.file)
    const lines =
      locus.lineStart != null
        ? locus.lineEnd && locus.lineEnd !== locus.lineStart
          ? `LINES ${locus.lineStart}-${locus.lineEnd}`
          : `LINE ${locus.lineStart}`
        : ''
    // Prefer the recovered symbol; else, when the incident lands on a
    // symbol-grain node, name it from the node id — so a symbol incident reads
    // as SYMBOL, not FILE.
    const symbol =
      locus.symbol ??
      (grainOf(graph, ev.affectedNode) === 'symbol'
        ? shortLabel(graph, ev.affectedNode)
        : undefined)
    const subject = symbol ? `SYMBOL ${symbol}` : `FILE ${base}`
    const at = symbol ? `${lines ? `${lines} in ` : ''}${base}` : lines
    const where = at ? ` at ${at}` : ''
    // Attribute the file to the service that owns it (the promoted cause may live
    // in a different service than where the incident surfaced), and drop the
    // "→ root cause X" tail when the subject already names that cause (#1111).
    const svc = locus.service ?? ev.service
    const cause = causeLabel && causeLabel !== symbol ? ` → root cause ${causeLabel}` : ''
    return `${subject}${where} (SERVICE ${svc}) ${what} at ${ev.timestamp}${cause}`
  }
  const cause = causeLabel ? ` → root cause ${causeLabel}` : ''
  return `SERVICE ${ev.service} ${what} at ${ev.timestamp}${cause}`
}

// The headline of a card composed for a node with no recorded incident
// (ADR-244). It says so plainly and names the root cause when one resolved;
// it never states a failure the graph didn't record.
function renderNodeHeadline(
  graph: NeatGraph,
  nodeId: string,
  service: string | null,
  causeNode: string | null,
): string {
  const subject = `${grainOf(graph, nodeId).toUpperCase()} ${shortLabel(graph, nodeId)}`
  const owner = service && grainOf(graph, nodeId) !== 'service' ? ` (SERVICE ${service})` : ''
  const cause = causeNode && causeNode !== nodeId ? ` → root cause ${shortLabel(graph, causeNode)}` : ''
  return `${subject}${owner} has no recorded incident${cause}`
}

// The service that owns a node: a ServiceNode's own name, else the node's
// `service`. Null when the graph records none — never guessed from the id.
function serviceOfNode(graph: NeatGraph, nodeId: string): string | null {
  if (!graph.hasNode(nodeId)) return null
  const n = graph.getNodeAttributes(nodeId) as { type?: string; name?: string; service?: string }
  if (n.type === 'ServiceNode' && typeof n.name === 'string' && n.name.length > 0) return n.name
  return typeof n.service === 'string' && n.service.length > 0 ? n.service : null
}

// The ServiceNode that owns a file or symbol node, or null for any other node, or when
// the graph holds no node for the owning service.
function owningServiceOf(graph: NeatGraph, nodeId: string): string | null {
  const n = graph.getNodeAttributes(nodeId) as { type?: string }
  if (n.type !== NodeType.FileNode && n.type !== NodeType.SymbolNode) return null
  const name = serviceOfNode(graph, nodeId)
  if (!name) return null
  const id = serviceId(name)
  return id !== nodeId && graph.hasNode(id) ? id : null
}

function nodeKindWord(graph: NeatGraph, nodeId: string): string {
  return (graph.getNodeAttributes(nodeId) as { type?: string }).type === NodeType.SymbolNode ? 'symbol' : 'file'
}

export const NO_INCIDENT_REASON =
  'composed from the graph; no recorded incident for this node, so the fields only an incident supplies (id, at, incidentKind, message) are null'

export function buildIncidentCard(
  graph: NeatGraph,
  errorEvent: ErrorEvent,
  incidents: readonly ErrorEvent[],
  policies: Policy[],
  changes?: ChangesSinceHealthy,
  externalRuns: readonly ExternalQaRunRow[] = [],
): IncidentCard {
  return composeCard(graph, errorEvent.affectedNode, errorEvent, incidents, policies, changes, externalRuns)
}

/**
 * The same card, composed for a node with no recorded incident (ADR-244): the
 * pull a caller makes to ask "compose the incident for this node". Root cause,
 * blast radius, policies and divergence compose as for any card; `id`, `at`,
 * `incidentKind` and `message` are null and `noIncident.reason` says why.
 */
export function composeNodeCard(
  graph: NeatGraph,
  nodeId: string,
  incidents: readonly ErrorEvent[],
  policies: Policy[],
  changes?: ChangesSinceHealthy,
  externalRuns: readonly ExternalQaRunRow[] = [],
): IncidentCard {
  return composeCard(graph, nodeId, null, incidents, policies, changes, externalRuns)
}

const RANKED_CANDIDATES_LIMIT = 5

// The failing-path candidates the card offers the model to select from (ADR-268). The
// single verdict is right on a minority of real faults; the true node is usually on
// the path, just not selected. So the card ranks the candidates — the onset-ranked
// incident nodes (incident-lead, ADR-264, traffic sources already excluded), then the
// root-cause chain hops and the nearest blast neighbours that carry a mechanism of
// their own but no incident (a service whose missing-env deploy fault surfaces only
// through its proxy) — each with its MECHANISM evidence: the deploy-context fault
// (ADR-243/247), config/version divergence (ADR-265), the fused process log (#1477),
// and its own incidents. A candidate with no mechanism is dropped — a bare name fails
// the judge. Pure over the graph, bounded to the top few; the ADR-238 band decides
// whether the card leads with this (composeCard only calls it when the band is weak).
function buildRankedCandidates(
  graph: NeatGraph,
  affected: string,
  rootCauseNode: string | null,
  chain: IncidentChainHop[],
  nearest: { node: string }[],
  incidents: readonly ErrorEvent[],
): IncidentCard['rankedCandidates'] {
  if (!graph.hasNode(affected)) return undefined
  const lead = incidentLead(graph, [...incidents])
  const onsetByNode = new Map(lead.ranked.map((r) => [r.node, r.onset] as const))

  // Candidate order: onset-ranked incident nodes, then chain hops, then blast
  // neighbours; deduped, first occurrence wins.
  const ordered: string[] = []
  const seen = new Set<string>()
  const add = (n: string): void => {
    if (n && !seen.has(n)) {
      seen.add(n)
      ordered.push(n)
    }
  }
  for (const r of lead.ranked) add(r.node)
  for (const h of chain) add(h.node)
  for (const n of nearest) add(n.node)

  const out: NonNullable<IncidentCard['rankedCandidates']> = []
  for (const node of ordered) {
    const evidence: string[] = []
    const dc = deployContextOf(graph, node, null)
    if (dc) for (const l of deployHintLines(dc)) evidence.push(l)
    if (graph.hasNode(node)) {
      const divs = computeDivergences(graph, { node, incidents: [...incidents] }).divergences
      for (const d of divs.slice(0, 2)) evidence.push(`divergence: ${divergenceSummary(d)}`)
    }
    const own = incidents.filter((e) => e.affectedNode === node || serviceId(e.service) === node)
    if (own.length > 0) {
      const latest = [...own].sort((a, b) => a.timestamp.localeCompare(b.timestamp)).at(-1)!
      evidence.push(
        `${own.length} incident${own.length === 1 ? '' : 's'}, latest: ${latest.errorMessage}`,
      )
    }
    if (evidence.length === 0) continue // no mechanism — dropped, never a bare name
    const onset = onsetByNode.get(node)
    out.push({
      node,
      classification: node === rootCauseNode ? 'cause' : onsetByNode.has(node) ? 'failing' : 'on-path',
      ...(onset ? { onset } : {}),
      evidence: evidence as [string, ...string[]],
    })
    if (out.length >= RANKED_CANDIDATES_LIMIT) break
  }
  return out.length > 0 ? out : undefined
}

function composeCard(
  graph: NeatGraph,
  affected: string,
  errorEvent: ErrorEvent | null,
  incidents: readonly ErrorEvent[],
  policies: Policy[],
  changes?: ChangesSinceHealthy,
  externalRuns: readonly ExternalQaRunRow[] = [],
): IncidentCard {
  let locus = errorEvent ? locusOf(graph, errorEvent) : null
  // The incident may be attributed to a node the live graph no longer carries
  // (a retired node, or service:unidentified). The graph-walking queries need
  // the node to exist; when it doesn't, the card degrades to locus + headline
  // rather than throwing — the same honest degradation as a missing locus.
  const inGraph = graph.hasNode(affected)

  // Root cause + its chain, each hop stamped with the provenance of the edge
  // into it. Null when no cause is reachable — the incident still ships.
  const rc = inGraph ? getRootCause(graph, affected, errorEvent ?? undefined, [...incidents]) : null
  let rootCause: IncidentCard['rootCause'] = null
  if (rc) {
    const provs = rc.edgeProvenances ?? []
    const chain: IncidentChainHop[] = (rc.traversalPath ?? []).map((node, i) => ({
      node,
      grain: grainOf(graph, node),
      provenance: (provs[i] ??
        provs[provs.length - 1] ??
        Provenance.INFERRED) as ProvenanceValue,
    }))
    rootCause = {
      node: rc.rootCauseNode,
      ...(rc.candidates?.[0]?.classification
        ? { classification: rc.candidates[0].classification }
        : {}),
      reason: rc.rootCauseReason,
      confidence: rc.confidence,
      fix: rc.fixRecommendation ?? null,
      chain,
    }
  }

  // A mobile error on a screen whose stack named no source line still points at the
  // screen's file (neat#2337).
  const screen = errorEvent?.screen
  if (locus === null && screen?.status === 'placed') locus = locusFromNode(graph, screen.node)

  // #1111: the incident surfaced on a node with no code locus of its own (a
  // frontend/proxy victim), but the root cause resolved to a node that carries a
  // file:line. Promote the cause's locus (INFERRED) so the card — and its
  // headline — still point the agent at the code instead of `null`.
  if (locus === null && rootCause) {
    locus = promoteCauseLocus(graph, rootCause.node, incidents)
  }

  // What a fix at the locus would reach — the total plus the nearest nodes.
  const blast = inGraph
    ? getBlastRadius(graph, affected)
    : { origin: affected, affectedNodes: [], totalAffected: 0 }
  const nearest = [...blast.affectedNodes]
    .sort((a, b) => a.distance - b.distance)
    .slice(0, BLAST_NEAREST_LIMIT)
    .map((n) => ({ node: n.nodeId, distance: n.distance, provenance: n.edgeProvenance }))
  // What the screen calls, apart from what depends on it (get-blast-radius.md).
  const calls = screen?.status === 'placed' ? getScreenBackendCalls(graph, screen.node) : []
  const backendCalls = {
    total: calls.length,
    nearest: calls
      .slice(0, BACKEND_CALLS_LIMIT)
      .map((c) => ({ node: c.nodeId, distance: c.distance, provenance: c.provenance })),
  }

  // The rules that govern the node (soft guardrail, ADR-108). An incident on a file or a
  // symbol also carries the policies of the service that owns it (Deniz, 2026-12-07,
  // #1936): a compatibility rule governs the service's manifest, and a fix at the file
  // has to keep it.
  const applicable = inGraph ? selectApplicablePolicies(graph, policies, affected) : []
  const owner = inGraph ? owningServiceOf(graph, affected) : null
  if (owner) {
    const have = new Set(applicable.map((p) => p.policyId))
    for (const p of selectApplicablePolicies(graph, policies, owner)) {
      if (have.has(p.policyId)) continue
      applicable.push({ ...p, match: 'region', reason: `governs ${owner}, which owns this ${nodeKindWord(graph, affected)}: ${p.reason}` })
    }
  }
  const policyCards = applicable.map((p) => ({
    policyName: p.policyName,
    severity: p.severity,
    message: p.reason,
    onViolation: p.onViolation,
  }))

  // Any code↔runtime divergence already standing at the node.
  const divergences = inGraph
    ? computeDivergences(graph, { node: affected, incidents }).divergences.map((d) => ({
        type: d.type,
        summary: divergenceSummary(d),
      }))
    : []

  const service = errorEvent ? errorEvent.service : serviceOfNode(graph, affected)
  const card: IncidentCard = {
    kind: 'incident',
    id: errorEvent ? errorEvent.id : null,
    at: errorEvent ? errorEvent.timestamp : null,
    incidentKind: errorEvent ? incidentKindOf(errorEvent) : null,
    service,
    affectedNode: affected,
    message: errorEvent ? errorEvent.errorMessage : null,
    ...(errorEvent?.errorDetail ? { detail: errorEvent.errorDetail } : {}),
    ...(errorEvent ? {} : { noIncident: { reason: NO_INCIDENT_REASON } }),
    ...(errorEvent?.exceptionType ? { exceptionType: errorEvent.exceptionType } : {}),
    ...(errorEvent?.httpStatusCode !== undefined
      ? { httpStatusCode: errorEvent.httpStatusCode }
      : {}),
    ...(errorEvent?.incidentCount !== undefined ? { count: errorEvent.incidentCount } : {}),
    ...(errorEvent?.firstTimestamp && errorEvent.lastTimestamp
      ? { window: { first: errorEvent.firstTimestamp, last: errorEvent.lastTimestamp } }
      : {}),
    ...(errorEvent?.traceId ? { traceId: errorEvent.traceId } : {}),
    ...(errorEvent?.spanId ? { spanId: errorEvent.spanId } : {}),
    locus,
    rootCause,
    ...(screen ? { screen } : {}),
    ...(nearest.length > 0 || calls.length > 0
      ? {
          blastRadius: {
            totalAffected: blast.totalAffected,
            nearest,
            ...(calls.length > 0 ? { backendCalls } : {}),
          },
        }
      : {}),
    ...(policyCards.length > 0 ? { policies: policyCards } : {}),
    ...(divergences.length > 0 ? { divergence: divergences } : {}),
    ...((): { deployContext?: IncidentDeployContext } => {
      const dc = deployContextOf(graph, affected, errorEvent?.id ?? null)
      return dc ? { deployContext: dc } : {}
    })(),
    // The card leads with what changed since healthy, when a baseline precedes
    // the failure and something changed (ADR-270).
    ...(changes && changes.base && changes.changes.length > 0 ? { changedSinceHealthy: changes } : {}),
    headline:
      (errorEvent
        ? renderHeadline(graph, errorEvent, locus, rootCause?.node ?? null)
        : renderNodeHeadline(graph, affected, service, rootCause?.node ?? null)) +
      (changes && changes.base && changes.changes.length > 0
        ? ` — changed since healthy: ${healthyChangePhrase(changes.changes[0]!)}`
        : ''),
  }
  card.grade = gradeIncidentCard(card)

  // ADR-268: when the grade says the single verdict is weak (band is not `full`), the
  // card carries the ranked failing-path candidates with their mechanism, for the model
  // to select from — the headroom the pass-0 numbers measured (true node reachable 10/20
  // but the verdict named it 5/20). A `full`-band verdict stands alone. The band is the
  // only gate (no second scale); computed after the grade so it reads the real band.
  if (card.grade.band !== 'full') {
    const candidates = buildRankedCandidates(
      graph,
      affected,
      rootCause?.node ?? null,
      rootCause?.chain ?? [],
      nearest,
      incidents,
    )
    if (candidates) card.rankedCandidates = candidates
  }

  // Proposals touching the card's subject or a node on its chain, read from the same
  // graph, listed apart from the chain (ADR-310, incident-card.md §5).
  const staged = stagedTouching(graph, [affected, ...(rootCause?.chain ?? []).map((h) => h.node)])
  if (staged.length > 0) card.staged = staged

  // Routes on the card whose traffic ingest could only join by the request path
  // (incident-card.md §5, #2286): read from the same graph, computing nothing new.
  const unverified = unverifiedRoutesOn(graph, [affected, ...(rootCause?.chain ?? []).map((h) => h.node)])
  if (unverified.length > 0) card.unverifiedRoutes = unverified

  // Failing checks a QA runner outside NEAT posted, on the card's nodes (#2336,
  // incident-card.md §5): the runner's claims, added last so nothing above reads them.
  const external = failingExternalChecks(graph, affected, (rootCause?.chain ?? []).map((h) => h.node), externalRuns)
  if (external) card.externalChecks = external

  // Validate the composed shape before it leaves the assembler (§Enforcement).
  return IncidentCardSchema.parse(card)
}

// ──────────────────────────────────────────────────────────────────────────
// The incident grade (ADR-238): G = Γ·C, from the card's own fields only.
// ──────────────────────────────────────────────────────────────────────────

// The priors from neat-sniper's architecture ("The incident grade"). They ship
// as priors; calibration against labelled incidents comes later and bumps this.
export const GRADE_PRIORS_VERSION = 'sniper-architecture-priors-2026-10-08'
const GRADE_WEIGHTS = {
  evidence: 3,
  locus: 2,
  tests: 2,
  reach: 1.5,
  kind: 1.5,
  chain: 1,
  recur: 1,
  div: 1,
} as const
const PROVENANCE_WEIGHT: Record<string, number> = {
  OBSERVED: 1,
  EXTRACTED: 0.8,
  INFERRED: 0.4,
  FRONTIER: 0.3,
  STALE: 0.2,
}
// The blast radius at which a fix stops counting as contained. The architecture
// states F_max in files at Sniper's admission bound; the card carries the
// blast radius's total node count, so this prior is in nodes.
const REACH_NODES_MAX = 50
const TIMEOUT = /timeout|timed out|deadline/i

const round = (n: number): number => Math.round(n * 10_000) / 10_000

function factor(
  name: keyof typeof GRADE_WEIGHTS,
  value: number | null,
  evidence: string[],
  reason?: string,
): IncidentGradeFactor {
  return {
    value: value === null ? null : round(value),
    weight: GRADE_WEIGHTS[name],
    evidence,
    ...(reason ? { reason } : {}),
  }
}

/**
 * The incident grade, computed from the card alone — pure, synchronous, total.
 * Every factor names the card fields it read. A factor the card can't support is
 * null with a reason and leaves the weighted mean; the grade never guesses.
 */
export function gradeIncidentCard(card: Omit<IncidentCard, 'grade'>): IncidentGrade {
  const rc = card.rootCause
  const chain = rc?.chain ?? []

  const gates: IncidentGrade['gates'] = {
    policyNotBlock: {
      passed: !(card.policies ?? []).some((p) => p.onViolation === 'block'),
      evidence: ['policies[].onViolation'],
    },
    notSymptomOnly: {
      passed: rc?.classification !== 'symptom-only',
      evidence: ['rootCause.classification'],
    },
    locusResolves: { passed: card.locus !== null, evidence: ['locus'] },
  }
  const gamma = Object.values(gates).every((g) => g.passed) ? 1 : 0

  // A chain is as strong as its least-trusted hop. Hops that say they carry the
  // signal are the carrying hops; with no such marks, every hop carries it.
  const carrying = chain.some((h) => h.carriesSignal === true)
    ? chain.filter((h) => h.carriesSignal === true)
    : chain
  const hopWeights = carrying.map((h) => PROVENANCE_WEIGHT[h.provenance])
  const evidence =
    hopWeights.length === 0
      ? factor('evidence', null, ['rootCause.chain[].provenance'], 'no root-cause chain on the card')
      : hopWeights.some((w) => w === undefined)
        ? factor('evidence', null, ['rootCause.chain[].provenance'], 'a chain hop has a provenance with no weight')
        : factor('evidence', Math.min(...(hopWeights as number[])), ['rootCause.chain[].provenance'])

  const locus = card.locus
    ? factor('locus', card.locus.symbol ? 1 : 0.6, ['locus.symbol', 'locus.file'])
    : factor('locus', null, ['locus'], 'no locus on the card (the locus gate fails)')

  const tests = factor(
    'tests',
    null,
    [],
    'the card carries no test-file classification or test-to-symbol edges',
  )

  const reach = card.blastRadius && card.blastRadius.nearest.length > 0
    ? factor(
        'reach',
        Math.max(0, 1 - card.blastRadius.totalAffected / REACH_NODES_MAX),
        ['blastRadius.totalAffected'],
        `nodes in the blast radius against a prior bound of ${REACH_NODES_MAX}`,
      )
    : factor('reach', null, ['blastRadius'], 'no blast radius on the card')

  const timeout = TIMEOUT.test(`${card.exceptionType ?? ''} ${card.message ?? ''}`)
  const kindValue = card.incidentKind === null
    ? null
    : timeout
    ? 0.3
    : card.incidentKind === 'exception'
      ? 1
      : card.incidentKind === '5xx' || card.incidentKind === 'status-error'
        ? 0.7
        : card.incidentKind === 'connector'
          ? 0.6
          : 0.4
  const kind = factor(
    'kind',
    kindValue,
    ['incidentKind', 'exceptionType', 'message'],
    kindValue === null ? 'no incident on the card' : undefined,
  )

  const chainFactor = rc
    ? factor(
        'chain',
        1 / (1 + 0.25 * (Math.max(1, chain.length - 1) - 1)),
        ['rootCause.chain'],
      )
    : factor('chain', null, ['rootCause'], 'no root cause on the card')

  const occurrences = card.count ?? 1
  const recur = card.noIncident
    ? factor('recur', null, ['count'], 'no incident on the card')
    : factor(
        'recur',
        Math.min(1, Math.log(1 + occurrences) / Math.log(11)),
        ['count'],
        card.count === undefined ? 'no coalesced count; one recorded occurrence' : undefined,
      )

  const div = factor('div', (card.divergence ?? []).length > 0 ? 1 : 0.7, ['divergence'])

  const factors = { evidence, locus, tests, reach, kind, chain: chainFactor, recur, div }
  let weighted = 0
  let total = 0
  for (const f of Object.values(factors)) {
    if (f.value === null) continue
    weighted += f.weight * f.value
    total += f.weight
  }
  // div is always computable, so total is never zero.
  const C = round(weighted / total)
  const G = round(gamma * C)
  const band = gamma === 0 || G < 0.5 ? 'out' : G >= 0.75 ? 'full' : 'diagnose-only'

  return {
    G,
    gamma,
    gates,
    C,
    factors,
    band,
    urgency: {
      value: null,
      reason: 'f_fresh needs the time of the last OBSERVED signal at the node, which the card does not carry',
    },
    priorsVersion: GRADE_PRIORS_VERSION,
  }
}

// The route nodes among `ids` whose service CONTAINS edge carries routeUnverified,
// in first-seen order, each once.
function unverifiedRoutesOn(graph: NeatGraph, ids: string[]): string[] {
  const out: string[] = []
  for (const id of ids) {
    if (out.includes(id) || !graph.hasNode(id)) continue
    if ((graph.getNodeAttributes(id) as { type?: string }).type !== NodeType.RouteNode) continue
    const flagged = graph.inboundEdges(id).some((edgeId) => {
      const e = graph.getEdgeAttributes(edgeId) as GraphEdge
      return e.type === EdgeType.CONTAINS && e.routeUnverified === true
    })
    if (flagged) out.push(id)
  }
  return out
}
