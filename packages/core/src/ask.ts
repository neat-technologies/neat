// ask (ADR-198) — the plain-language door over the fused graph.
//
// NEAT's tools are structured: get_root_cause(nodeId), get_dependencies(nodeId),
// get_blast_radius(nodeId). To use them an agent has to already know WHICH tool
// and the exact NODE ID — higher friction than `grep`, so in practice the agent
// grep-scans source instead of reaching for the graph even when the graph would
// answer better. `ask` closes that gap: one natural-language question in, one
// compact provenance-tagged answer out.
//
// It is a ROUTER/COMPOSER over the traversals in traverse.ts + the divergence
// query, not a new engine. Two deterministic steps and then existing walks:
//
//   1. Resolve the question's entities to graph nodes — token/label overlap
//      against node ids + names, plus the semantic_search embedder against node
//      labels (the graphify vocab-expansion move). NO LLM in the engine
//      (docs/contracts/llm-policy.md): the calling agent is the only model.
//   2. Read the question's intent off a fixed English keyword vocabulary — never
//      a provider / framework / language name, so `ask` stays as agnostic as the
//      traversal core it composes (docs/contracts/traversal.md).
//   3. Compose the intent-relevant traversal (leading with get_root_cause's
//      navigation when the question is root-cause-shaped) plus a compact fused
//      local context, every fact provenance-tagged + confidence-scored
//      (docs/contracts/provenance.md).

import { formatGraphSize, graphSize } from './graph-size.js'
import { EnvironmentRequiredError } from './runtime-env.js'
import type {
  AskFact,
  AskIntent,
  AskMatch,
  AskResult,
  AskSection,
  Divergence,
  DivergenceType,
  ErrorEvent,
  GraphEdge,
  GraphNode,
  NodeTypeValue,
  ProvenanceValue,
  RootCauseCandidate,
} from '@neat.is/types'
import { AskResultSchema, NodeType, Provenance, serviceId } from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import type { SearchIndex } from './search.js'
import { computeDivergences } from './divergences.js'
import { incidentLead } from './incident-lead.js'
import {
  confidenceForEdge,
  getBlastRadius,
  getObservedDependencies,
  getRootCause,
  getTransitiveDependencies,
  incidentConcernsNode,
} from './traverse.js'

export interface AskOptions {
  // The embedder-backed node index (semantic_search). When present it widens
  // entity resolution beyond literal token overlap, the same way graphify's
  // vocab expansion rescues a wording mismatch. Absent → token/label match only.
  searchIndex?: SearchIndex
  // The recorded incident store, so a root-cause / incidents question answers
  // from OBSERVED failures the graph can't carry on an edge.
  incidents?: ErrorEvent[]
  // Clock seam for deterministic tests.
  now?: number
  // Cap on how many entities the question resolves to (default 3).
  maxNodes?: number
  // The project the graph is, so the size line can say whether its dependency
  // code is still being read (#2327).
  project?: string
}

const DEFAULT_MAX_NODES = 3
const MAX_FACTS_PER_SECTION = 6

// A section that shows fewer than it has says so in its last fact, with the call that returns all of them, so a short
// list never reads as the whole answer (#2679).
function moreFact(total: number, shown: number, fullList: string): AskFact[] {
  return total > shown ? [{ text: `...and ${total - shown} more (${shown} of ${total} shown). ${fullList}` }] : []
}

// ─────────────────────────────────────────────────────────────────────────────
// Intent — a fixed English keyword vocabulary, checked in priority order. The
// words are question shapes ("why", "depends", "weird"), never provider /
// framework / language names, so the router never smuggles adapter knowledge in.
// ─────────────────────────────────────────────────────────────────────────────

interface IntentRule {
  intent: AskIntent
  test: RegExp
}

// Order matters: the first rule that fires wins. Root-cause (a failure question)
// is the most specific and leads; overview is the catch-all fallback below.
const INTENT_RULES: IntentRule[] = [
  {
    intent: 'root-cause',
    test: /\b(why|root[\s-]?cause|failing|fail(?:s|ed)?|breaking|broke(?:n)?|crash(?:ing|ed)?|throw(?:ing|s)?|culprit|5\d\d)\b/,
  },
  {
    intent: 'blast-radius',
    test: /\b(blast|break[\s-]?if|breaks[\s-]?if|impact|downstream|dependents?|redeploy|who\s+(?:uses|calls|depends(?:\s+on)?)|what\s+depends\s+on|consumers?\s+of|callers?\s+of|affect(?:s|ed)?)\b/,
  },
  {
    // The second branch catches a flag question phrased as a divergence — a flag
    // the store serves differently from what the flag file committed (ADR-242).
    // "flag" alone is not enough (it would swallow "what does the flag store call"
    // into divergence); it must sit beside a serving/committed/different signal.
    intent: 'divergence',
    test: /\b(diverg\w*|weird|mismatch|drift|out\s+of\s+sync|inconsistent|disagree\w*|declared\s+vs|anything\s+wrong)\b|(?=[\s\S]*\bflags?\b)(?=[\s\S]*\b(?:serv\w*|commit\w*|different)\b)/,
  },
  {
    intent: 'incidents',
    test: /\b(incidents?|recent\s+(?:errors?|failures?)|error\s+history|failure\s+history)\b/,
  },
  {
    intent: 'observed',
    test: /\b(at\s+runtime|in\s+prod(?:uction)?|actually|really\s+call\w*|observed|runtime\s+traffic|slow|latency|p95|timing)\b/,
  },
  {
    intent: 'dependencies',
    test: /\b(depend\w*|calls?|uses?|imports?|relies\s+on|needs?|talks?\s+to|connects?\s+to|hits?|reads?\s+from|writes?\s+to)\b/,
  },
]

export function classifyIntent(question: string): AskIntent {
  const q = question.toLowerCase()
  for (const rule of INTENT_RULES) {
    if (rule.test.test(q)) return rule.intent
  }
  return 'overview'
}

// ─────────────────────────────────────────────────────────────────────────────
// Entity resolution — deterministic. Token/label overlap over node ids + names,
// widened by the embedder when one is available.
// ─────────────────────────────────────────────────────────────────────────────

// Words that carry no entity signal — dropped from the query so they never match
// a node. Intent keywords are dropped too (they steer routing, not resolution).
const STOPWORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'of',
  'to', 'in', 'on', 'at', 'by', 'for', 'with', 'and', 'or', 'but', 'if', 'as',
  'this', 'that', 'these', 'those', 'it', 'its', 'do', 'does', 'did', 'has',
  'have', 'had', 'what', 'which', 'who', 'whom', 'how', 'when', 'where', 'my',
  'me', 'i', 'we', 'you', 'they', 'them', 'from', 'into', 'about', 'would',
  'will', 'can', 'could', 'should', 'anything', 'everything', 'something', 'all',
  'any', 'some', 'no', 'not', 'so', 'up', 'out', 'over', 'get', 'got', 'show',
  'tell', 'explain', 'find', 'give', 'happen', 'happens', 'happening', 'here',
  'there', 'system', 'code', 'service', 'node', 'graph',
])

// Words that mean the whole project ("what does this app depend on?"). They name
// no node: a file under `src/app/` must not answer for "the app" (#2271). When the
// question names nothing else and the project has one service, that service is
// the subject; with several, the question is graph-wide.
const SYSTEM_WORDS = new Set(['app', 'apps', 'application', 'project', 'codebase', 'repo', 'repository', 'whole'])

// The routing words also carry no entity signal — strip them so "why is checkout
// failing" resolves on "checkout", not "why"/"failing".
const INTENT_WORDS = new Set([
  'why', 'root', 'cause', 'failing', 'fail', 'fails', 'failed', 'breaking',
  'broke', 'broken', 'crash', 'crashing', 'crashed', 'throw', 'throwing',
  'throws', 'culprit', 'blast', 'radius', 'break', 'breaks', 'impact',
  'downstream', 'dependent', 'dependents', 'redeploy', 'affect', 'affects',
  'affected', 'diverge', 'divergence', 'divergences', 'weird', 'mismatch',
  'drift', 'inconsistent', 'disagree', 'declared', 'observed', 'incident',
  'incidents', 'recent', 'errors', 'error', 'failures', 'failure', 'history',
  'runtime', 'production', 'prod', 'traffic', 'actually', 'really', 'depend',
  'depends', 'dependency', 'dependencies', 'call', 'calls', 'use', 'uses',
  'using', 'import', 'imports', 'relies', 'rely', 'needs', 'need', 'sync',
  'talk', 'talks', 'connect', 'connects', 'hit', 'hits', 'read', 'reads',
  'write', 'writes', 'consumer', 'consumers', 'caller', 'callers', 'slow',
  'latency', 'p95', 'timing', 'flag', 'flags', 'committed', 'serving',
])

// camelCase / kebab / snake / path splitter → lowercase alphanumeric tokens.
function tokens(input: string): string[] {
  const spaced = input.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  return (spaced.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((t) => t.length >= 2)
}

function queryTokens(question: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const t of tokens(question)) {
    if (STOPWORDS.has(t) || INTENT_WORDS.has(t) || SYSTEM_WORDS.has(t)) continue
    if (seen.has(t)) continue
    seen.add(t)
    out.push(t)
  }
  return out
}

// A node inside a third-party package's code, as the dependency-code loop mints it.
function isDependencyInternal(id: string): boolean {
  return id.startsWith('symbol:dep:') || id.startsWith('file:dep:')
}

function nodeName(node: GraphNode): string {
  return (node as { name?: string }).name ?? node.id
}

// The distinctive part of a node id — everything after its `type:` prefix
// (`service:checkout` → `checkout`, `database:postgresql:payments-db` → `postgresql:payments-db`).
function idBody(id: string): string {
  const colon = id.indexOf(':')
  return colon >= 0 ? id.slice(colon + 1) : id
}

interface Scored {
  nodeId: string
  label: string
  via: AskMatch['via']
  score: number
}

const TYPE_NOUNS: ReadonlyArray<{ nouns: readonly string[]; type: NodeTypeValue }> = [
  { nouns: ['database', 'db', 'table'], type: NodeType.DatabaseNode },
  { nouns: ['service', 'api', 'backend'], type: NodeType.ServiceNode },
  { nouns: ['route', 'endpoint'], type: NodeType.RouteNode },
  { nouns: ['file'], type: NodeType.FileNode },
  { nouns: ['config'], type: NodeType.ConfigNode },
]

interface EntityResolution {
  matched: AskMatch[]
  ambiguousType?: { noun: string; ids: string[] }
  /** The kind noun the question asked about when the graph holds none of that kind ("what database…" with no database). */
  absentType?: string
}

// Only an embedder match this similar (or better) is trusted on its own; below
// it, an embedding-only hit is noise and dropped. Token matches are kept
// regardless — they are exact overlaps, not similarity guesses.
const EMBED_MIN_SCORE = 0.35

// Resolve the question to nodes. Token/label overlap first, then fold in the
// embedder's matches (semantic_search against node labels) so a wording mismatch
// still lands. Returns best match first, capped at `maxNodes`.
async function resolveEntities(
  graph: NeatGraph,
  question: string,
  searchIndex: SearchIndex | undefined,
  maxNodes: number,
): Promise<EntityResolution> {
  // A word that is a node id verbatim (`database:orders-db`) is an explicit
  // reference: it resolves to that node and nothing else, before any fuzzy pass
  // can land on a same-named node of another type (#1051).
  const verbatim: AskMatch[] = []
  for (const word of question.split(/\s+/)) {
    const id = word.replace(/^["'`(<]+|["'`)>?!.,;]+$/g, '')
    if (!id || !graph.hasNode(id) || verbatim.some((m) => m.nodeId === id)) continue
    const node = graph.getNodeAttributes(id) as GraphNode
    if (node.type === NodeType.FrontierNode) continue
    verbatim.push({ nodeId: id, label: nodeName(node), via: 'id', score: 1 })
  }
  if (verbatim.length > 0) return { matched: verbatim.slice(0, maxNodes) }

  const qTokens = queryTokens(question)
  const normalized = question.toLowerCase()
  const best = new Map<string, Scored>()

  const consider = (cand: Scored): void => {
    const cur = best.get(cand.nodeId)
    if (cur?.via === 'id' && cand.via === 'embedding') return
    if (!cur || cand.score > cur.score) best.set(cand.nodeId, cand)
  }

  // Pass 1 — token/label overlap over every node.
  graph.forEachNode((id, attrs) => {
    const node = attrs as GraphNode
    if (node.type === NodeType.FrontierNode) return
    // A symbol inside a third-party package (the dependency-code loop's `symbol:dep:…`)
    // is never the subject of a question about the app unless named by id (handled
    // above): "what database does the app use" must not land on a driver's internals (#2271).
    if (isDependencyInternal(id)) return
    const name = nodeName(node)
    const body = idBody(id)
    const labelTokens = new Set([...tokens(body), ...tokens(name)])
    if (labelTokens.size === 0) return

    let matched = 0
    for (const t of qTokens) if (labelTokens.has(t)) matched += 1
    // The node's own distinctive id/name appearing verbatim in the question is
    // the strongest signal — an explicit reference, not a token coincidence.
    const named =
      (body.length >= 2 && normalized.includes(body.toLowerCase())) ||
      (name.length >= 2 && normalized.includes(name.toLowerCase()))
    if (matched === 0 && !named) return

    const coverage = qTokens.length > 0 ? matched / qTokens.length : 0
    const via: AskMatch['via'] = named ? 'id' : matched > 0 && tokens(name).some((t) => qTokens.includes(t)) ? 'label' : 'token'
    const score = named ? Math.max(0.9, coverage) : Math.min(0.85, 0.3 + 0.7 * coverage)
    consider({ nodeId: id, label: name, via, score: Math.min(1, score) })
  })

  // Pass 2 — the embedder. Its cosine score is a genuine semantic match against
  // the node label; fold it in so a question phrased unlike the code still lands.
  if (searchIndex) {
    try {
      const res = await searchIndex.search(question, 10)
      // The substring fallback returns a placeholder score of 1 that would swamp
      // real token overlap — pass 1 already covers substring, so skip that tier.
      if (res.provider !== 'substring') {
        for (const m of res.matches) {
          if (m.node.type === NodeType.FrontierNode) continue
          if (isDependencyInternal(m.node.id)) continue
          if (!graph.hasNode(m.node.id)) continue
          const already = best.get(m.node.id)
          if (!already && m.score < EMBED_MIN_SCORE) continue
          consider({
            nodeId: m.node.id,
            label: nodeName(m.node),
            via: 'embedding',
            score: Math.max(0, Math.min(1, m.score)),
          })
        }
      }
    } catch {
      // A flaky embedder must never sink a query that token matching answered.
    }
  }

  // A kind noun is a fallback only after both exact wording and semantic search
  // have had a chance to find a specific subject. Otherwise "the API order
  // processor" would become an ambiguity even when the index knows the node.
  if (best.size === 0) {
    const words = new Set(tokens(question))
    const kind = TYPE_NOUNS.find((entry) => entry.nouns.some((noun) => words.has(noun)))
    if (kind) {
      const ids = graph.filterNodes((_id, attrs) => (attrs as GraphNode).type === kind.type).sort()
      if (ids.length > 1) {
        return { matched: [], ambiguousType: { noun: kind.nouns.find((noun) => words.has(noun))!, ids } }
      }
      if (ids.length === 1) {
        const id = ids[0]!
        return { matched: [{ nodeId: id, label: nodeName(graph.getNodeAttributes(id) as GraphNode), via: 'type' as const, score: 0.6 }].slice(0, maxNodes) }
      }
      return { matched: [], absentType: kind.nouns.find((noun) => words.has(noun))! }
    }
    // "this app", "the project": the whole system. A project with one service
    // means that service; with several, the question is graph-wide (no subject).
    if ([...words].some((w) => SYSTEM_WORDS.has(w))) {
      const services = graph.filterNodes((_id, attrs) => (attrs as GraphNode).type === NodeType.ServiceNode)
      if (services.length === 1) {
        const id = services[0]!
        return { matched: [{ nodeId: id, label: nodeName(graph.getNodeAttributes(id) as GraphNode), via: 'type' as const, score: 0.6 }].slice(0, maxNodes) }
      }
    }
  }

  const viaRank: Record<AskMatch['via'], number> = { id: 4, label: 3, token: 2, type: 1, embedding: 0 }
  const ranked = [...best.values()].sort(
    (a, b) =>
      Number(b.via === 'id') - Number(a.via === 'id') ||
      b.score - a.score || viaRank[b.via] - viaRank[a.via] || a.nodeId.localeCompare(b.nodeId),
  )
  // With a clear primary (an id match at 0.85 or better), secondaries ride along only when they are
  // close in score or of the same node type — a "db" token overlapping "db-config" must not sit
  // beside a 0.90 id hit as if it were a second subject.
  const primary = ranked[0]
  const primaryType = primary && graph.getNodeAttributes(primary.nodeId).type
  const matched = ranked
    .filter(
      (candidate) =>
        !primary || primary.via !== 'id' || primary.score < 0.85 || candidate === primary ||
        graph.getNodeAttributes(candidate.nodeId).type === primaryType ||
        (candidate.via !== 'embedding' && candidate.score >= primary.score - 0.2),
    )
    .slice(0, maxNodes)
    .map((s) => ({ nodeId: s.nodeId, label: s.label, via: s.via, score: Number(s.score.toFixed(3)) }))
  return { matched }
}

// ─────────────────────────────────────────────────────────────────────────────
// Composition — each builder wraps one existing traversal into a section of
// provenance-tagged facts. Every fact carries the provenance + confidence the
// traversal already computed; nothing is synthesized.
// ─────────────────────────────────────────────────────────────────────────────

function incidentsForNode(nodeId: string, incidents: ErrorEvent[] | undefined): ErrorEvent[] {
  if (!incidents || incidents.length === 0) return []
  return incidents.filter((e) => incidentConcernsNode(e, nodeId))
}

function edgeSignalNote(e: GraphEdge): string {
  const bits: string[] = []
  if (e.signal) {
    bits.push(`${e.signal.spanCount} spans`)
    if (e.signal.errorCount > 0) bits.push(`${e.signal.errorCount} errors`)
    if (e.signal.latencyMs?.p95 !== undefined) bits.push(`p95 ${Math.round(e.signal.latencyMs.p95)}ms`)
  } else if (e.callCount !== undefined) {
    bits.push(`${e.callCount} calls`)
  }
  return bits.length ? ` (${bits.join(', ')})` : ''
}

// Flag-mismatch (ADR-242) and deploy-mismatch (ADR-225) are node-local divergences
// that stand on their own as a cause, not a downstream symptom: a flag running in a
// state nobody committed, or a rollout that never took. Both surface with no
// incident recorded — the service is up, it just behaves wrong — so get_root_cause,
// which reads the incident store and the failing edges, never sees them. Lift just
// these two self-standing types off the node's divergence set (the same scoped read
// buildDivergenceSection does) so a root-cause question doesn't miss NEAT's sharpest
// finding. Composition only — computeDivergences does the work.
const CAUSAL_DIVERGENCE_TYPES: ReadonlySet<DivergenceType> = new Set<DivergenceType>([
  'flag-mismatch',
  'deploy-mismatch',
])

function causalDivergences(
  graph: NeatGraph,
  node: string,
  incidents: ErrorEvent[] | undefined,
): Divergence[] {
  const result = computeDivergences(graph, {
    node,
    type: CAUSAL_DIVERGENCE_TYPES,
    ...(incidents ? { incidents } : {}),
  })
  return result.divergences
}

function buildRootCauseSection(
  graph: NeatGraph,
  node: string,
  incidents: ErrorEvent[] | undefined,
  now: number,
): AskSection | null {
  const result = getRootCause(graph, node, undefined, incidents, { now })
  // A committed-vs-serving flag or a stuck rollout is a cause the incident-driven
  // traversal cannot reach, so pull it in alongside whatever get_root_cause found.
  const causal = causalDivergences(graph, node, incidents)
  if (!result && causal.length === 0) return null

  const facts: AskFact[] = []
  if (result) {
    const lastProv = result.edgeProvenances[result.edgeProvenances.length - 1] ?? Provenance.OBSERVED
    facts.push({
      text: `Root cause: ${result.rootCauseNode} — ${result.rootCauseReason}`,
      provenance: lastProv,
      confidence: result.confidence,
    })
  }
  // The flag/deploy divergence rides right behind the verdict (or leads when there
  // is none): when get_root_cause recorded nothing, this IS the cause; when it did,
  // it is a candidate the agent must still weigh. Rendered with divergenceLine like
  // every other divergence; the composite EXTRACTED-vs-OBSERVED claim carries no
  // single provenance, so the fact leaves it unset.
  for (const d of causal) {
    facts.push({ text: divergenceLine(d), confidence: d.confidence })
  }
  if (result) {
    // Lead with the ADR-189 navigation: the ranked candidate set, so the agent
    // weighs alternatives instead of relaying one verdict. A symptom-only node is
    // a downstream victim, not the cause.
    const candidates: RootCauseCandidate[] = result.candidates ?? []
    for (const c of candidates.slice(0, 3)) {
      facts.push({
        text: `Candidate ${c.node} — ${c.classification}: ${c.reason}`,
        ...(c.provenance ? { provenance: c.provenance } : {}),
        confidence: c.confidence,
      })
    }
    if (result.traversalPath.length > 1) {
      facts.push({ text: `Traversal: ${result.traversalPath.join(' ← ')}` })
    }
  }
  // The fix is what the agent acts on, so it is never the fact that gets cut: the rest give way to it, and a note
  // after it says how many did and which call has them all.
  const fix: AskFact[] = result?.fixRecommendation ? [{ text: `Recommended fix: ${result.fixRecommendation}` }] : []
  const room = MAX_FACTS_PER_SECTION - fix.length
  return {
    heading: 'Root cause (navigation)',
    facts: [...facts.slice(0, room), ...fix, ...moreFact(facts.length, Math.min(facts.length, room), `For the whole chain, call get_root_cause with errorNode "${node}".`)],
  }
}

function buildDependenciesSection(graph: NeatGraph, node: string): AskSection | null {
  const result = getTransitiveDependencies(graph, node, 2)
  if (result.total === 0) return null
  const facts: AskFact[] = result.dependencies
    .slice(0, MAX_FACTS_PER_SECTION)
    .map((d) => ({
      text: `${d.nodeId} — ${d.edgeType} (distance ${d.distance})`,
      // Per-fact provenance: the transitive walk mixes EXTRACTED and OBSERVED
      // edges, so the tag is on the fact, not asserted for the whole section.
      provenance: d.provenance,
    }))
  facts.push(...moreFact(result.dependencies.length, facts.length, `For the full list, call \`query\` with op "dependencies", nodeId "${node}" and depth 2.`))
  return { heading: 'Dependencies', facts }
}

function buildObservedSection(graph: NeatGraph, node: string): AskSection | null {
  let result: ReturnType<typeof getObservedDependencies>
  try {
    result = getObservedDependencies(graph, node)
  } catch (err) {
    // Several environments, none of them production (ADR-280): say so instead of
    // answering for all of them at once.
    if (!(err instanceof EnvironmentRequiredError)) throw err
    return { heading: 'Runtime dependencies', facts: [{ text: `runtime evidence is in several environments (${err.environments.join(', ')}); name one to see its dependencies` }] }
  }
  const facts: AskFact[] = []
  for (const e of result.dependencies.slice(0, MAX_FACTS_PER_SECTION)) {
    const via = e.source !== node ? ` via ${e.source}` : ''
    facts.push({
      text: `calls ${e.target}${via}${edgeSignalNote(e)}`,
      provenance: e.provenance,
      confidence: confidenceForEdge(e),
    })
  }
  facts.push(...moreFact(result.dependencies.length, Math.min(result.dependencies.length, MAX_FACTS_PER_SECTION), `For the full list, call \`query\` with op "observed" and nodeId "${node}".`))
  if (facts.length === 0) {
    if (result.observed && result.inboundObservedCount > 0) {
      // Pure receiver: seen by OTel, but calls nothing downstream.
      facts.push({
        text: `no outbound runtime calls, but OTel observed ${result.inboundObservedCount} inbound call path${result.inboundObservedCount === 1 ? '' : 's'} — a pure receiver`,
        provenance: Provenance.OBSERVED,
      })
    } else {
      return null
    }
  }
  return { heading: 'Runtime dependencies (OBSERVED)', facts }
}

function buildBlastSection(graph: NeatGraph, node: string): AskSection | null {
  const result = getBlastRadius(graph, node)
  if (result.totalAffected === 0) return null
  const facts: AskFact[] = result.affectedNodes
    .slice(0, MAX_FACTS_PER_SECTION)
    .map((n) => ({
      text: `${n.nodeId} (distance ${n.distance})`,
      provenance: n.edgeProvenance,
      confidence: n.confidence,
    }))
  facts.push(...moreFact(result.affectedNodes.length, facts.length, `For the full list, call \`query\` with op "dependents" and nodeId "${node}".`))
  return {
    heading: `Blast radius — ${result.totalAffected} dependent${result.totalAffected === 1 ? '' : 's'}`,
    facts,
  }
}

// A question asking which services call a database needs the incoming side of
// that relationship. Reuse the blast walk, but keep only services connected
// directly or through their own file/symbol call sites. A service reached via
// another service is a dependent, not itself a caller of this database.
function buildDatabaseCallersSection(graph: NeatGraph, node: string): AskSection {
  const callers = getBlastRadius(graph, node).affectedNodes.filter((item) => {
    if ((graph.getNodeAttributes(item.nodeId) as GraphNode).type !== NodeType.ServiceNode) return false
    return item.path.slice(1, -1).every((id) => {
      const type = (graph.getNodeAttributes(id) as GraphNode).type
      return type === NodeType.FileNode || type === NodeType.SymbolNode
    })
  })
  return {
    heading: `Services calling ${node} — ${callers.length}`,
    facts: callers.length > 0
      ? [
          ...callers.slice(0, MAX_FACTS_PER_SECTION).map((item) => ({
            text: `${item.nodeId} (distance ${item.distance})`,
            provenance: item.edgeProvenance,
            confidence: item.confidence,
          })),
          ...moreFact(callers.length, Math.min(callers.length, MAX_FACTS_PER_SECTION), `For every dependent, call \`query\` with op "dependents" and nodeId "${node}".`),
        ]
      : [{ text: `No inbound service callers found for ${node}.` }],
  }
}

function buildIncidentsSection(node: string, incidents: ErrorEvent[] | undefined): AskSection | null {
  const relevant = incidentsForNode(node, incidents)
  if (relevant.length === 0) return null
  const ordered = [...relevant].sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 4)
  const facts: AskFact[] = ordered.map((ev) => ({
    text: `${ev.timestamp} — ${ev.service}: ${ev.errorMessage}`,
    // ErrorEvents are observation records — OBSERVED by definition.
    provenance: Provenance.OBSERVED,
  }))
  facts.push(...moreFact(relevant.length, ordered.length, `For all of them, call get_incident_history with nodeId "${node}".`))
  return { heading: `Recent incidents (OBSERVED) — ${relevant.length} recorded`, facts }
}

function divergenceLine(d: Divergence): string {
  if ((d.type === 'missing-observed' || d.type === 'missing-extracted') && d.column) {
    return `[${d.type}] ${d.table ?? d.source} column ${d.column} — ${d.reason}`
  }
  // Symbol/field-grain (ADR-215) shares source == target (the code node); name
  // the member and the declaring location instead of a `a → a` edge.
  if (d.type === 'observed-symbol-mismatch') {
    const at = d.location ? ` at ${d.location}` : ''
    const member = d.symbol ? ` ${d.symbol}` : ''
    return `[${d.type}] ${d.source}${member}${at} — ${d.reason}`
  }
  // Behavioral-failure (ADR-220) at the incident locus also shares source ==
  // target; name the declaring file:line. The edge locus keeps the a → b form.
  if (d.type === 'observed-failing' && !d.edgeType) {
    const at = d.location ? ` at ${d.location}` : ''
    return `[${d.type}] ${d.source}${at} — ${d.reason}`
  }
  return `[${d.type}] ${d.source} → ${d.target} — ${d.reason}`
}

// Missing-observed edges are waiting for a first runtime signal when the graph
// has no OBSERVED edges at all. Do not present that state as disagreement.
function runtimeEdgeState(graph: NeatGraph): { observed: boolean; stale: boolean } {
  let observed = false
  let stale = false
  graph.forEachEdge((_id, attrs) => {
    if ((attrs as GraphEdge).provenance === Provenance.OBSERVED) observed = true
    if ((attrs as GraphEdge).provenance === Provenance.STALE) stale = true
  })
  return { observed, stale }
}

function pendingRuntimeMessage(graph: NeatGraph, divergences: Divergence[]): string | undefined {
  const count = divergences.filter((d) => d.type === 'missing-observed').length
  if (count === 0) return undefined
  const { observed, stale } = runtimeEdgeState(graph)
  if (observed) return undefined
  const prefix = stale ? 'No current runtime observations — earlier runtime evidence is stale' : 'No runtime observed yet'
  return `${prefix} — ${count} declared dependenc${count === 1 ? 'y is' : 'ies are'} waiting to be confirmed. Send traces (or connect a provider) and ask again.`
}

function noDivergenceMessage(graph: NeatGraph): string {
  if (graph.order === 0) return 'Graph is empty — no declared or observed dependencies to compare.'
  const { observed, stale } = runtimeEdgeState(graph)
  if (!observed) return stale
    ? 'No current runtime dependency observations to compare — earlier runtime evidence is stale.'
    : 'No runtime dependency observations to compare with declared code.'
  return 'None — declared code and observed runtime agree across the graph.'
}

function buildDivergenceSection(
  graph: NeatGraph,
  node: string,
  incidents: ErrorEvent[] | undefined,
): AskSection | null {
  const result = computeDivergences(graph, { node, ...(incidents ? { incidents } : {}) })
  if (result.totalAffected === 0) return null
  const facts: AskFact[] = result.divergences.slice(0, MAX_FACTS_PER_SECTION).map((d) => ({
    text: divergenceLine(d),
    confidence: d.confidence,
    // A divergence is composite by construction (EXTRACTED vs OBSERVED), so it
    // carries no single provenance — the fact leaves it unset.
  }))
  facts.push(...moreFact(result.divergences.length, facts.length, `For the full list, call \`query\` with op "divergences" and node "${node}".`))
  return {
    heading: `Divergences (EXTRACTED vs OBSERVED) — ${result.totalAffected}`,
    facts,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Global (entity-less) answers. Three intents are inherently graph-wide — an
// agent's opening orient ("give me an overview", "any divergences", "recent
// incidents"). When the question named no entity, these answer across the whole
// graph instead of dead-ending, so a broad first question doesn't push the agent
// back to grep (ADR-198). The other four intents genuinely need a subject and
// keep their naming guidance.
// ─────────────────────────────────────────────────────────────────────────────

function buildGlobalDivergenceSection(
  graph: NeatGraph,
  incidents: ErrorEvent[] | undefined,
): AskSection {
  // computeDivergences already runs graph-wide with no `node` filter.
  const result = computeDivergences(graph, incidents ? { incidents } : {})
  const pending = pendingRuntimeMessage(graph, result.divergences)
  const visible = pending
    ? result.divergences.filter((d) => d.type !== 'missing-observed')
    : result.divergences
  if (visible.length === 0 && pending) {
    return {
      heading: 'Divergences (EXTRACTED vs OBSERVED)',
      facts: [{ text: pending }],
    }
  }
  if (result.totalAffected === 0) {
    return {
      heading: 'Divergences (EXTRACTED vs OBSERVED)',
      facts: [{ text: noDivergenceMessage(graph) }],
    }
  }
  const facts: AskFact[] = visible.slice(0, MAX_FACTS_PER_SECTION).map((d) => ({
    text: divergenceLine(d),
    confidence: d.confidence,
    // Composite by construction (EXTRACTED vs OBSERVED), so no single provenance.
  }))
  facts.push(...moreFact(visible.length, facts.length, 'For the full list, call `query` with op "divergences".'))
  if (pending && facts.length < MAX_FACTS_PER_SECTION) facts.push({ text: pending })
  return {
    heading: `Divergences (EXTRACTED vs OBSERVED) — ${visible.length}`,
    facts,
  }
}

// The incident store, ranked by the incident lead (ADR-264): nodes whose incidents
// started or rose in the recent window first, steady-state noise below them, and
// traffic sources (a load generator, a synthetic client) listed apart with the
// callees whose calls failed, never as a culprit. The same ranking the MCP session
// lead, the search hook and investigate read.
function buildGlobalIncidentsSection(graph: NeatGraph, incidents: ErrorEvent[] | undefined): AskSection {
  if (!incidents || incidents.length === 0) {
    return {
      heading: 'Incidents across the system',
      facts: [{ text: 'None recorded — the OBSERVED incident store is empty.' }],
    }
  }
  const lead = incidentLead(graph, incidents)
  const mins = Math.round(lead.window.ms / 60_000)
  const facts: AskFact[] = lead.ranked.slice(0, MAX_FACTS_PER_SECTION).map((r) => ({
    text: `${r.node} — ${r.count} incident${r.count === 1 ? '' : 's'} (${r.windowCount} in the last ${mins} min, ${r.onset}), latest ${r.latest}: ${r.message}`,
    provenance: Provenance.OBSERVED,
  }))
  const shown = facts.length
  if (facts.length === 0) {
    facts.push({
      text: `None of the recorded incidents is on a node failing in its own right: every one is an error a traffic source received.`,
    })
  }
  // A traffic source is named before any note: it keeps an agent from blaming the load generator, which a count
  // of the rest never does. The note rides after, outside the limit.
  for (const t of lead.trafficSources) {
    if (facts.length >= MAX_FACTS_PER_SECTION + 1) break
    facts.push({
      text: `${t.node} — traffic source, not a culprit: ${t.count} error${t.count === 1 ? '' : 's'} on its own calls to ${t.callees.join(', ')}; those callees carry them.`,
      provenance: Provenance.OBSERVED,
    })
  }
  facts.push(...moreFact(lead.ranked.length, shown, "For another node's incidents, call get_incident_history with its id."))
  return {
    heading: `Incidents across the system — ${incidents.length} recorded`,
    facts,
  }
}

// A real system summary: what the graph is made of (nodes by kind, edges by
// provenance), which services are busiest and which are failing, and how many
// divergences stand. The orient an agent needs before it asks anything specific.
function buildOverviewSections(
  graph: NeatGraph,
  incidents: ErrorEvent[] | undefined,
  project?: string,
): AskSection[] {
  const nodeByType = new Map<string, number>()
  const services: string[] = []
  graph.forEachNode((_id, attrs) => {
    const node = attrs as GraphNode
    nodeByType.set(node.type, (nodeByType.get(node.type) ?? 0) + 1)
    if (node.type === NodeType.ServiceNode) services.push(node.id)
  })

  const edgeByProv = new Map<ProvenanceValue, number>()
  graph.forEachEdge((_id, attrs) => {
    const p = (attrs as GraphEdge).provenance
    edgeByProv.set(p, (edgeByProv.get(p) ?? 0) + 1)
  })

  const sections: AskSection[] = []
  const count = (t: NodeTypeValue): number => nodeByType.get(t) ?? 0

  // System shape: node + edge counts, each provenance tally tagged with its own
  // provenance so the footer reflects how much of the graph is OBSERVED.
  const shapeFacts: AskFact[] = [
    { text: `${formatGraphSize(graphSize(graph, { project }))}; ${graph.size} edges` },
    {
      text: `${count(NodeType.ServiceNode)} services, ${count(NodeType.FileNode)} files, ${count(NodeType.SymbolNode)} symbols, ${count(NodeType.DatabaseNode)} databases`,
    },
  ]
  for (const p of [Provenance.EXTRACTED, Provenance.OBSERVED, Provenance.INFERRED, Provenance.STALE]) {
    const n = edgeByProv.get(p) ?? 0
    if (n > 0) shapeFacts.push({ text: `${n} ${p} edge${n === 1 ? '' : 's'}`, provenance: p })
  }
  sections.push({ heading: 'System shape', facts: shapeFacts })

  // Busiest services by direct dependency count (getTransitiveDependencies at
  // depth 1 — the same walk the per-node `dependencies` answer uses).
  const depCounts = services
    .map((s) => ({ s, n: getTransitiveDependencies(graph, s, 1).total }))
    .filter((r) => r.n > 0)
    .sort((a, b) => b.n - a.n || a.s.localeCompare(b.s))
    .slice(0, MAX_FACTS_PER_SECTION)
  if (depCounts.length > 0) {
    sections.push({
      heading: `Busiest services (by direct dependencies), top ${depCounts.length}`,
      facts: depCounts.map((r) => ({
        text: `${r.s} — ${r.n} direct dependenc${r.n === 1 ? 'y' : 'ies'}`,
      })),
    })
  }

  // Services/nodes with the most incidents.
  if (incidents && incidents.length > 0) {
    const incCount = new Map<string, number>()
    for (const ev of incidents) {
      const key = ev.affectedNode || serviceId(ev.service)
      incCount.set(key, (incCount.get(key) ?? 0) + 1)
    }
    const top = [...incCount.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, MAX_FACTS_PER_SECTION)
    sections.push({
      heading: `Nodes with incidents — ${incidents.length} recorded`,
      facts: [
        ...top.map(([k, n]) => ({
          text: `${k} — ${n} incident${n === 1 ? '' : 's'}`,
          provenance: Provenance.OBSERVED,
        })),
        ...moreFact(incCount.size, top.length, "For a node's incidents, call get_incident_history with its id."),
      ],
    })
  }

  // Total divergences — the headline number for "is anything wrong?".
  const div = computeDivergences(graph, incidents ? { incidents } : {})
  const pending = pendingRuntimeMessage(graph, div.divergences)
  const visibleCount = pending
    ? div.divergences.filter((d) => d.type !== 'missing-observed').length
    : div.totalAffected
  const divergenceText = visibleCount > 0
    ? `${visibleCount} divergence${visibleCount === 1 ? '' : 's'} between declared code and observed runtime — ask "are there any divergences?" for the list.${pending ? ` ${pending}` : ''}`
    : pending ?? noDivergenceMessage(graph)
  sections.push({
    heading: 'Divergences',
    facts: [{ text: divergenceText }],
  })

  return sections
}

// Route an entity-less question to a graph-wide answer, or null when the intent
// needs a subject (dependencies / blast-radius / root-cause / observed).
function buildGlobalSections(
  intent: AskIntent,
  graph: NeatGraph,
  incidents: ErrorEvent[] | undefined,
  project?: string,
): AskSection[] | null {
  switch (intent) {
    case 'divergence':
      return [buildGlobalDivergenceSection(graph, incidents)]
    case 'incidents':
      return [buildGlobalIncidentsSection(graph, incidents)]
    // A failure question with no subject — "what is failing right now and why?",
    // the most natural on-call opener and the one the `## neat` directive sends
    // through `ask` — is inherently graph-wide: it means "what's failing across
    // the system," not a dead-end for a node it never named. Answer it with the
    // ranked incident store (culprit first), the same read `incidents` gives, so
    // the agent lands on the failing node instead of naming guidance (ADR-198).
    case 'root-cause':
      return [buildGlobalIncidentsSection(graph, incidents)]
    case 'overview':
      return buildOverviewSections(graph, incidents, project)
    default:
      return null
  }
}

type SectionKind = 'root-cause' | 'dependencies' | 'observed' | 'blast' | 'incidents' | 'divergence'

// The section order for each intent: the intent's own traversal leads, the rest
// follow as compact fused local context so one answer carries the whole picture.
const SECTION_ORDER: Record<AskIntent, SectionKind[]> = {
  'root-cause': ['root-cause', 'incidents', 'blast', 'observed', 'divergence'],
  'blast-radius': ['blast', 'dependencies', 'observed', 'incidents'],
  dependencies: ['dependencies', 'observed', 'blast'],
  observed: ['observed', 'dependencies', 'incidents'],
  incidents: ['incidents', 'root-cause', 'observed'],
  divergence: ['divergence', 'observed', 'dependencies', 'incidents'],
  overview: ['dependencies', 'observed', 'blast', 'incidents', 'divergence'],
}

function buildSection(
  kind: SectionKind,
  graph: NeatGraph,
  node: string,
  incidents: ErrorEvent[] | undefined,
  now: number,
): AskSection | null {
  switch (kind) {
    case 'root-cause':
      return buildRootCauseSection(graph, node, incidents, now)
    case 'dependencies':
      return buildDependenciesSection(graph, node)
    case 'observed':
      return buildObservedSection(graph, node)
    case 'blast':
      return buildBlastSection(graph, node)
    case 'incidents':
      return buildIncidentsSection(node, incidents)
    case 'divergence':
      return buildDivergenceSection(graph, node, incidents)
  }
}

// The answer for a graph-wide (entity-less) question. Reads the leading global
// section's headline so the summary names the finding without re-deriving it.
function summarizeGlobal(intent: AskIntent, sections: AskSection[]): string {
  const lead = sections[0]
  switch (intent) {
    case 'divergence': {
      const pending = lead?.facts[0]?.text
      if (pending?.startsWith('No runtime') || pending?.startsWith('No current runtime') || pending?.startsWith('Graph is empty')) return pending
      const none = lead?.facts[0]?.text.startsWith('None') ?? true
      return none
        ? 'No divergences across the graph — declared code and observed runtime agree.'
        : `${lead!.heading} across the graph, highest-confidence first below.`
    }
    case 'incidents': {
      const none = lead?.facts[0]?.text.startsWith('None recorded') ?? true
      return none
        ? 'No incidents recorded across the system — the OBSERVED incident store is empty.'
        : `${lead!.heading}, aggregated by node below.`
    }
    case 'root-cause': {
      // Subject-less "what is failing?" — lead with the top culprit and route the
      // agent to its composed card, so the natural first question lands on the
      // failing node + a next step, not a bare list (ADR-198, ADR-258).
      const none = lead?.facts[0]?.text.startsWith('None recorded') ?? true
      if (none) return 'Nothing is failing right now — the OBSERVED incident store is empty.'
      // Only a traffic source's received errors: no node fails in its own right,
      // so there is no culprit to start from (ADR-264).
      if (lead!.facts[0]!.text.startsWith('None of the recorded')) return lead!.facts[0]!.text
      const top = lead!.facts[0]!.text.split(' — ')[0]
      return `What's failing across the system, most-affected first below. Start with ${top} — call investigate("${top}") for the composed card (cause, blast radius, fix locus).`
    }
    case 'overview':
    default:
      return `System overview across the whole graph: ${sections.length} view${sections.length === 1 ? '' : 's'} below — shape (nodes/edges by provenance), busiest services, incidents, and divergences.`
  }
}

// The compact, answer-shaped summary the agent reads first. Derived from the
// leading section so it names the finding, not a raw graph dump.
function summarize(
  question: string,
  intent: AskIntent,
  matched: AskMatch[],
  primary: string | undefined,
  sections: AskSection[],
  scope: 'global' | 'node' | undefined,
  ambiguousType?: EntityResolution['ambiguousType'],
  ownLed = true,
  absentType?: string,
): string {
  // Entity-less GLOBAL answer — the graph-wide orient (overview / divergences /
  // incidents). The lead section already carries a headline; name the scope.
  if (scope === 'global') {
    return summarizeGlobal(intent, sections)
  }
  if (!primary) {
    if (ambiguousType) {
      const shown = ambiguousType.ids.slice(0, 10)
      const more = ambiguousType.ids.length - shown.length
      return `"${ambiguousType.noun}" matches ${ambiguousType.ids.length} nodes. Name one by ID: ${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}.`
    }
    if (absentType) {
      return `NEAT found no ${absentType} in this project's graph: none is declared in the code it read, and none has been seen in runtime traffic. If the app uses one, start the app with NEAT attached so its calls are observed.`
    }
    // An entity-required intent (dependencies / blast-radius / root-cause /
    // observed) with nothing named — keep the naming guidance, and point at the
    // graph-wide questions that need no subject.
    return `Nothing in "${question}" resolved to a node in the graph. Name a service, file, route, or table — e.g. \`ask "what does <service> depend on?"\`. For a graph-wide look, ask for an overview, divergences, or incidents.`
  }
  const lead = sections[0]
  const others = matched.slice(1)
  const alsoNote = others.length
    ? ` Also matched: ${others.map((m) => m.nodeId).join(', ')}.`
    : ''

  let core: string
  switch (intent) {
    case 'root-cause': {
      // Lead with the finding the root-cause section surfaced. When get_root_cause
      // produced a verdict its "Root cause:" line is first; when it didn't but a
      // node-local divergence (flag-mismatch / deploy-mismatch) stands as the
      // cause, that divergence leads — name it as the cause rather than calling the
      // node healthy. A genuine divergence is not the "fallback context" the honest
      // path below refuses to dress up as a cause.
      const rc = sections.find((s) => s.heading === 'Root cause (navigation)')
      const first = rc?.facts[0]?.text
      if (first?.startsWith('Root cause:')) {
        core = first
      } else if (first) {
        core = `No incident is recorded for ${primary}, but a divergence on it is the likely cause: ${first}`
      } else if (lead) {
        core = `No root cause surfaced for ${primary} — it may be healthy, or the failure isn't recorded. Nearest context: ${lead.heading.toLowerCase()}.`
      } else {
        core = `No root cause surfaced for ${primary} — it may be healthy.`
      }
      break
    }
    case 'blast-radius':
      core = lead && ownLed ? `${lead.heading} of ${primary}.` : `${primary} has no dependents — nothing else would break if it failed.${lead ? ' Other context about it below.' : ''}`
      break
    case 'dependencies':
      core = lead?.heading.startsWith('Services calling')
        ? `${lead.heading}.`
        : lead && ownLed
          ? `${primary}: ${lead.heading.toLowerCase()} listed below.`
          : `${primary} has no dependencies in the graph.${lead ? ' Other context about it below.' : ''}`
      break
    case 'observed':
      {
        const observed = sections.find((s) => s.heading === 'Runtime dependencies (OBSERVED)')
        core = observed
          ? `${primary} at runtime: ${observed.facts.length} OBSERVED fact${observed.facts.length === 1 ? '' : 's'}.`
          : `No runtime traffic OBSERVED for ${primary}.`
      }
      break
    case 'incidents':
      core = lead && ownLed ? `${primary}: ${lead.heading.toLowerCase()}.` : `No incidents recorded against ${primary}.${lead ? ' Other context about it below.' : ''}`
      break
    case 'divergence':
      core = lead && ownLed ? `${lead.heading} involving ${primary}.` : `No divergences involve ${primary} — declared and observed agree here.${lead ? ' Other context about it below.' : ''}`
      break
    default:
      core = `${primary}: ${sections.length} view${sections.length === 1 ? '' : 's'} of its fused local context below.`
  }
  return `${core}${alsoNote}`
}

// ─────────────────────────────────────────────────────────────────────────────
// The public entry — resolve, route, compose, validate.
// ─────────────────────────────────────────────────────────────────────────────

export async function askGraph(
  graph: NeatGraph,
  question: string,
  opts: AskOptions = {},
): Promise<AskResult> {
  const now = opts.now ?? Date.now()
  const maxNodes = opts.maxNodes ?? DEFAULT_MAX_NODES
  const intent = classifyIntent(question)
  const resolution = await resolveEntities(graph, question, opts.searchIndex, maxNodes)
  const matched = resolution.matched
  const primary = matched[0]?.nodeId

  const sections: AskSection[] = []
  let scope: 'global' | 'node' | undefined
  // Whether the first section is the intent's own answer. When it isn't, the
  // summary says the intent's answer is empty and the rest is context, never
  // passes another section off as the answer (#2271).
  let ownLed = false
  if (primary) {
    scope = 'node'
    const callersQuestion =
      intent === 'dependencies' &&
      (graph.getNodeAttributes(primary) as GraphNode).type === NodeType.DatabaseNode &&
      /\b(?:which|what)\s+services?\s+(?:talks?\s+to|connects?\s+to|uses?|hits?|calls?|reads?\s+from|writes?\s+to)\b/i.test(question)
    if (callersQuestion) sections.push(buildDatabaseCallersSection(graph, primary))
    for (const kind of SECTION_ORDER[intent]) {
      if (callersQuestion && kind === 'blast') continue
      const s = buildSection(kind, graph, primary, opts.incidents, now)
      if (s && s.facts.length > 0) {
        if (sections.length === 0 && kind === SECTION_ORDER[intent][0]) ownLed = true
        sections.push(s)
      }
    }
    if (callersQuestion) ownLed = true
  } else {
    // No entity named. The graph-wide intents (overview / divergences /
    // incidents) answer across the whole graph instead of dead-ending; the
    // entity-required intents fall through to naming guidance (scope stays unset).
    const global = resolution.ambiguousType ? null : buildGlobalSections(intent, graph, opts.incidents, opts.project)
    if (global) {
      scope = 'global'
      for (const s of global) if (s.facts.length > 0) sections.push(s)
    }
  }

  const answer = summarize(question, intent, matched, primary, sections, scope, resolution.ambiguousType, ownLed, resolution.absentType)
  const provSet = new Set<ProvenanceValue>()
  for (const s of sections) for (const f of s.facts) if (f.provenance) provSet.add(f.provenance)
  const confidence = sections[0]?.facts[0]?.confidence

  return AskResultSchema.parse({
    question,
    intent,
    matched,
    ...(primary ? { primaryNode: primary } : {}),
    ...(scope ? { scope } : {}),
    sections,
    answer,
    ...(confidence !== undefined ? { confidence } : {}),
    provenance: [...provSet],
  })
}
