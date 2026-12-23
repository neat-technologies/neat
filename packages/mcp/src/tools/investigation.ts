// Investigation family: the tools that compose or trace an incident —
// get_root_cause, get_incident_history, get_incident_card, and investigate (the
// first call for a failing system). sessionIncidentLead (ADR-260) sits here too:
// it is not a registered tool, but it is the push side of the same incident lead
// investigate pulls, so it shares this module.

import type {
  ErrorEvent,
  IncidentCard,
  IncidentLead,
  IncidentScreenUnknownReason,
  RootCauseResult,
} from '@neat.is/types'
import { Provenance, serviceId } from '@neat.is/types'
import { HttpError, ProjectNotFoundError, type HttpClient } from '../client.js'
import {
  formatEmptyResponse,
  formatErrorResponse,
  formatToolResponse,
  type ToolResponse,
} from '../format.js'
// One shared renderer for the fused deploy/process/config context an incident
// carries (ADR-237/240) — the same one the CLI `neat incidents` output uses, so
// the two never drift (core #1373 — atomic, no feature mirrors another's fields).
import {
  deployContextsFor,
  changedSinceHealthyLines,
  deployHintLines,
  incidentDetailLines,
} from '@neat.is/core/incidents-render'
import {
  emptyWithReadiness,
  projectPath,
  stagedLines,
  withMissingNodeFallback,
  type SearchResponse,
} from './shared.js'
import { z } from 'zod'
import { defineTool, projectField } from './registry.js'

export interface RootCauseInput {
  errorNode: string
  errorId?: string
  project?: string
}

export async function getRootCause(
  client: HttpClient,
  input: RootCauseInput,
): Promise<ToolResponse> {
  const qs = input.errorId ? `?errorId=${encodeURIComponent(input.errorId)}` : ''
  const path = projectPath(
    input.project,
    `/graph/root-cause/${encodeURIComponent(input.errorNode)}${qs}`,
  )

  return withMissingNodeFallback(
    client,
    input.project,
    async () => {
      const result = await client.get<RootCauseResult>(path)
      const arrowPath = result.traversalPath.join(' ← ')
      const provenances = result.edgeProvenances.length
        ? result.edgeProvenances.join(', ')
        : '(direct, no edges traversed)'
      const summary =
        `Root cause for ${input.errorNode} is ${result.rootCauseNode}. ` +
        result.rootCauseReason +
        (result.fixRecommendation ? ` Recommended fix: ${result.fixRecommendation}.` : '')
      const blockLines = [`Traversal path: ${arrowPath}`, `Edge provenances: ${provenances}`]
      if (result.fixRecommendation) {
        blockLines.push(`Recommended fix: ${result.fixRecommendation}`)
      }
      // Navigation (ADR-189): show the ranked candidate set with per-node
      // classification so the agent can weigh alternatives, not just relay one
      // verdict. A symptom-only node is a downstream victim — not the cause.
      if (result.candidates && result.candidates.length > 0) {
        blockLines.push('', 'Candidates (ranked, most likely cause first):')
        for (const c of result.candidates) {
          blockLines.push(
            `  • ${c.node} — ${c.classification} (confidence ${c.confidence.toFixed(2)}): ${c.reason}`,
          )
        }
      }
      return formatToolResponse({
        summary,
        block: blockLines.join('\n'),
        confidence: result.confidence,
        provenance: result.edgeProvenances.length ? result.edgeProvenances : undefined,
      })
    },
    `No root cause found for ${input.errorNode}. The node may be healthy, or it may not exist in the graph.`,
  )
}

export interface IncidentHistoryInput {
  nodeId: string
  limit?: number
  project?: string
}

export async function getIncidentHistory(
  client: HttpClient,
  input: IncidentHistoryInput,
): Promise<ToolResponse> {
  return withMissingNodeFallback(
    client,
    input.project,
    async () => {
      const limit = input.limit ?? 20
      const body = await client.get<{ count: number; total: number; events: ErrorEvent[] }>(
        projectPath(
          input.project,
          `/incidents/${encodeURIComponent(input.nodeId)}?limit=${limit}`,
        ),
      )
      const events = body.events
      if (events.length === 0) {
        return formatEmptyResponse(`No incidents recorded against ${input.nodeId}.`)
      }
      // The route already answers newest first and holds the page to `limit`
      // (api.ts, incidentHistoryHandler), so the order is used as it arrives.
      const ordered = events.slice(0, limit)
      const contexts = await deployContextsFor(ordered, (nodeId) =>
        client
          .get<{
            node?: { observedDeployContext?: unknown }
          }>(projectPath(input.project, `/graph/node/${encodeURIComponent(nodeId)}`))
          .then((r) => r.node),
      )
      const blockLines: string[] = []
      for (const ev of ordered) {
        blockLines.push(`  ${ev.timestamp} — ${ev.service}: ${ev.errorMessage}`)
        for (const l of incidentDetailLines(ev.errorDetail)) blockLines.push(`    ${l}`)
        if (ev.exceptionType) blockLines.push(`    exception: ${ev.exceptionType}`)
        // The deploy/process/config context, read off the workload node (ADR-243)
        // and rendered by the one shared renderer the CLI `neat incidents` uses.
        for (const l of deployHintLines(contexts.get(ev.id))) blockLines.push(`    ${l}`)
        blockLines.push(`    trace=${ev.traceId} span=${ev.spanId}`)
      }
      return formatToolResponse({
        summary: `${input.nodeId} has ${body.total} recorded incident${body.total === 1 ? '' : 's'}; showing the ${ordered.length} most recent.`,
        block: blockLines.join('\n'),
        // ErrorEvents are observation records, not graph edges — provenance is
        // OBSERVED by definition (the OTel span happened).
        provenance: Provenance.OBSERVED,
      })
    },
    `Node ${input.nodeId} not found in the graph.`,
  )
}

// get_incident_card — one self-sufficient work order for an incident (ADR-221).
// The incident fused with its root-cause chain, blast radius, governing policies,
// and node divergence, each claim provenance-stamped, so an agent can act without
// grepping. errorId pins one incident; default is the node's most recent, and a
// node with none gets the card composed from the graph alone (ADR-244).
export interface IncidentCardInput {
  nodeId: string
  errorId?: string
  project?: string
}

// The grade (ADR-238) in words a reader can act on. The card keeps the numbers,
// gate names and prior set; the rendered line says what they mean instead of
// printing the formula and the internal prior-set version.
const BAND_WORDS: Record<string, string> = {
  full: 'ready to fix',
  'diagnose-only': 'diagnose before fixing',
  out: 'not enough evidence to act on',
}
const GATE_WORDS: Record<string, string> = {
  policyNotBlock: 'a blocking policy governs this code',
  notSymptomOnly: 'the cause reads as a downstream symptom',
  locusResolves: 'no code location resolved',
}

const SCREEN_BY_WORDS: Record<'screen-attribute' | 'stack-frame', string> = {
  'screen-attribute': 'the app reported it',
  'stack-frame': 'the stack names its file',
}
const SCREEN_UNKNOWN_WORDS: Record<IncidentScreenUnknownReason, string> = {
  'no-screen-reported': 'the app reported no screen and sent no stack',
  'stack-not-symbolicated': 'the app reported no screen, and the stack names only the bundle (no source map)',
  'stack-not-on-a-screen': "the app reported no screen, and the stack touches no screen's file",
  'screen-not-in-graph': 'no screen in the code matches',
  'screen-ambiguous': 'more than one screen matches',
}

// Fetch the composed incident card for an exact node id and render it (ADR-221,
// ADR-244). Shared by get_incident_card and investigate so the work order reads
// the same however the agent reached the node. `prefixLines` prepends a note —
// investigate records what it resolved the target to; get_incident_card passes
// none, so its output is unchanged.
async function composeCardResponse(
  client: HttpClient,
  project: string | undefined,
  nodeId: string,
  errorId: string | undefined,
  prefixLines: string[] = [],
): Promise<ToolResponse> {
  const qs = errorId ? `?errorId=${encodeURIComponent(errorId)}` : ''
  const card = await client.get<IncidentCard>(
    projectPath(project, `/graph/incident-card/${encodeURIComponent(nodeId)}${qs}`),
  )
  const lines: string[] = [...prefixLines]
  if (card.noIncident) {
    // Composed for a node with no recorded incident (ADR-244): the same card,
    // without the fields only an incident supplies. Said plainly; the card's
    // `noIncident.reason` stays on the JSON for a reader that wants it (#2271).
    lines.push(`  no failure recorded for ${card.affectedNode} yet; what follows is what the graph says about it`)
  } else {
    lines.push(`  incident ${card.id} [${card.incidentKind}] at ${card.at}`)
    lines.push(`  ${card.message}`)
    for (const l of incidentDetailLines(card.detail)) lines.push(`  ${l}`)
  }
  // What changed since healthy leads the card's body (ADR-270).
  for (const l of changedSinceHealthyLines(card.changedSinceHealthy)) lines.push(`  ${l}`)
  if (card.locus) {
    const l = card.locus
    lines.push(
      `  locus: ${l.symbol ? `${l.symbol} ` : ''}${l.file}${l.lineStart ? `:${l.lineStart}` : ''} [${l.provenance}]`,
    )
  } else if (card.noIncident) {
    lines.push('  locus: none (no failure to locate)')
  } else {
    lines.push('  locus: none recovered — service grain')
  }
  // Where a mobile error happened, or why that is unknown (neat#2337).
  if (card.screen?.status === 'placed') {
    lines.push(`  screen: ${card.screen.name ? `${card.screen.name} — ` : ''}${card.screen.node} (${SCREEN_BY_WORDS[card.screen.by]})`)
  } else if (card.screen) {
    lines.push(`  screen: unknown — ${SCREEN_UNKNOWN_WORDS[card.screen.reason]}`)
  }
  // ADR-268: when present, the ranked candidates lead — the grade judged the single
  // verdict too weak to commit to, so the card hands the failing-path candidates with
  // their mechanism and lets the agent select, rather than overshooting to one node.
  if (card.rankedCandidates && card.rankedCandidates.length > 0) {
    lines.push('  likely candidates (ranked; verdict is low-confidence — pick from these):')
    for (const c of card.rankedCandidates) {
      const bits = [c.classification, c.onset ? `onset=${c.onset}` : undefined].filter(Boolean)
      lines.push(`    • ${c.node}${bits.length ? ` [${bits.join(', ')}]` : ''}`)
      for (const e of c.evidence) lines.push(`        ${e}`)
    }
  }
  if (card.rootCause) {
    const rc = card.rootCause
    const label = card.rankedCandidates && card.rankedCandidates.length > 0 ? 'top candidate' : 'root cause'
    lines.push(
      `  ${label}: ${rc.node}${rc.classification ? ` (${rc.classification})` : ''} — ${rc.reason} [confidence ${rc.confidence.toFixed(2)}]`,
    )
    lines.push(`  chain: ${rc.chain.map((h) => `${h.node} [${h.provenance}]`).join(' → ')}`)
    if (rc.fix) lines.push(`  fix: ${rc.fix}`)
  } else {
    lines.push('  root cause: none reachable')
  }
  // A route on the card whose traffic ingest could only join by the request path
  // (#2286): say so before the agent fixes that route's handler.
  for (const route of card.unverifiedRoutes ?? []) {
    lines.push(`  route unverified: ${route} was joined by the request path, not the span's route; confirm the handler serves this path before fixing it`)
  }
  // Failing checks a QA runner outside NEAT posted (#2336). Its words are quoted and
  // its name leads, so they never read as something NEAT saw.
  for (const c of card.externalChecks?.failing ?? []) {
    const links = [c.log ? `log ${c.log}` : '', c.screenshot ? `screenshot ${c.screenshot}` : ''].filter(Boolean).join(', ')
    lines.push(
      `  outside QA: ${JSON.stringify(c.source)} reports ${JSON.stringify(c.check)} failing on ${c.node}, build ${JSON.stringify(c.build.id)}, ran ${c.ranAt} (the runner's claim, not seen by NEAT)`,
    )
    if (c.note) lines.push(`    it says: ${JSON.stringify(c.note)}`)
    if (links) lines.push(`    ${links}`)
  }
  if (card.externalChecks?.more) lines.push(`  outside QA: ${card.externalChecks.more} more failing check(s)`)
  if (card.blastRadius && card.blastRadius.nearest.length > 0) {
    lines.push(
      `  blast radius: ${card.blastRadius.totalAffected} node(s); nearest ${card.blastRadius.nearest.map((n) => n.node).join(', ')}`,
    )
  }
  if (card.blastRadius?.backendCalls) {
    const { total, nearest } = card.blastRadius.backendCalls
    const more = total > nearest.length ? `, and ${total - nearest.length} more` : ''
    lines.push(`  backend calls this screen makes: ${nearest.map((n) => `${n.node} [${n.provenance}]`).join(', ')}${more}`)
  }
  if (card.policies && card.policies.length > 0) {
    lines.push(
      `  policies: ${card.policies.map((p) => `[${p.severity}] ${p.policyName}`).join('; ')}`,
    )
  }
  if (card.divergence && card.divergence.length > 0) {
    lines.push(`  divergence: ${card.divergence.map((d) => `${d.type} (${d.summary})`).join('; ')}`)
  }
  // The faulted workload's deploy context (ADR-240/241): the wrong host, the bad
  // flag, the boot traceback. The card carries it; this renders it.
  for (const l of deployHintLines(card.deployContext)) lines.push(`  ${l}`)
  if (card.grade && card.noIncident) {
    // With no failure there is nothing to fix: the grade is `out` by construction
    // (incident-card.md, ADR-244), and its factors are mostly n/a. One plain line,
    // not the audit dump (#2271).
    lines.push('  fix-readiness: nothing to fix — no failure is recorded here')
  } else if (card.grade) {
    // The grade and every factor, so the number can be audited (ADR-238).
    const g = card.grade
    const failed = Object.entries(g.gates)
      .filter(([, gate]) => !gate.passed)
      .map(([name]) => name)
    const factors = Object.entries(g.factors)
      .map(([name, f]) => `${name} ${f.value === null ? 'n/a' : f.value.toFixed(2)}`)
      .join(', ')
    const failedText = failed.length
      ? `, held at zero because ${failed.map((name) => GATE_WORDS[name] ?? name).join(' and ')}`
      : ''
    lines.push(
      `  fix-readiness: ${g.G.toFixed(2)}, ${BAND_WORDS[g.band] ?? g.band}${failedText}. Weighted score ${g.C.toFixed(2)} from ${factors}.`,
    )
  }
  // Staged proposals come last, after everything settled (ADR-310).
  lines.push(...stagedLines(card.staged))
  // A card from an incident rests on an observed failure. One composed for a
  // node with none claims only what its root-cause chain carries.
  const chainProvenances = [...new Set((card.rootCause?.chain ?? []).map((h) => h.provenance))]
  return formatToolResponse({
    summary: card.headline,
    block: lines.join('\n'),
    provenance: card.noIncident
      ? chainProvenances.length > 0
        ? chainProvenances
        : undefined
      : Provenance.OBSERVED,
  })
}

export async function getIncidentCard(
  client: HttpClient,
  input: IncidentCardInput,
): Promise<ToolResponse> {
  return withMissingNodeFallback(
    client,
    input.project,
    () => composeCardResponse(client, input.project, input.nodeId, input.errorId),
    `No incident card available for ${input.nodeId}.`,
  )
}

// investigate — the obvious first call for a failing system (ADR-258). Takes a
// service name, a symptom, or a node id, resolves it to a graph node, and returns
// the composed incident card (ADR-244): the same work order get_incident_card
// builds from an exact node id, with resolution in front so an agent that only has
// "payments" or a symptom still reaches it in one call. Resolution stays on the MCP
// surface (no new core route): a node id is used as-is; a bare name is tried as
// service:<name>, the common operations case; on a miss, the same search
// semantic_search runs picks the best node, and the card names what it resolved to
// and the alternatives — so a wrong top match costs one re-aim, not a dead end back
// to the shell.
const NODE_ID_PREFIX = /^[a-z][a-z0-9_-]*:/

// The culprit candidates of the incident lead (ADR-264), best first; [] when the
// daemon has none or can't be read.
async function leadNodes(client: HttpClient, project: string | undefined): Promise<string[]> {
  try {
    const lead = await client.get<IncidentLead>(projectPath(project, '/incidents/lead'))
    return (lead.ranked ?? []).map((r) => r.node)
  } catch {
    return []
  }
}

// The nodes ask resolves a question to (`GET /graph/ask`, `matched`), best first.
// The resolver is ask's; this only reads its answer. [] when it resolves none or
// the daemon can't answer the route; a missing project still surfaces.
async function askMatches(
  client: HttpClient,
  project: string | undefined,
  question: string,
): Promise<{ id: string }[]> {
  try {
    const result = await client.get<{ matched?: { nodeId: string }[] }>(
      projectPath(project, `/graph/ask?q=${encodeURIComponent(question)}`),
    )
    return (result.matched ?? []).map((m) => ({ id: m.nodeId }))
  } catch (err) {
    if (err instanceof ProjectNotFoundError) throw err
    return []
  }
}

// A match counts as failing when it is the failing node, or the service a failing
// file or symbol belongs to (`file:<service>:…`, `symbol:<service>:…`).
function sameFailingNode(matchId: string, failingId: string): boolean {
  if (matchId === failingId) return true
  const m = /^(?:file|symbol):([^:]+):/.exec(failingId)
  return m !== null && matchId === serviceId(m[1]!)
}

// A symptom that names an HTTP route ("POST /api/users/login returns 500") names it
// exactly, and the route it names is where to start (#2271). Text search scores the
// whole sentence and can rank a shorter sibling first (`POST /api/users`), so the
// named route is matched by method and path before search order counts.
const ROUTE_IN_TEXT = /(?:^|[\s"'`(])(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/[^\s?#"'`,)]*)/i
const ROUTE_ID = /^route:.*?:([A-Z]+) (\/\S*)$/

/** The `METHOD /path` a symptom names, if it names one. */
export function routeNamedIn(text: string): { method: string; path: string } | undefined {
  const m = ROUTE_IN_TEXT.exec(text)
  return m ? { method: m[1]!.toUpperCase(), path: m[2]! } : undefined
}

const segments = (p: string): string[] => p.replace(/\/+$/, '').split('/').filter((x) => x.length > 0)
const isParam = (seg: string): boolean => seg.startsWith(':') || seg.startsWith('{') || seg === '*'

/**
 * How well a route node id answers a named route: 2 when method and path match
 * literally, 1 when the path fits its template (`/api/articles/:slug` for
 * `/api/articles/how-to`), 0 when it is another route.
 */
export function namedRouteScore(id: string, named: { method: string; path: string }): number {
  const m = ROUTE_ID.exec(id)
  if (!m) return 0
  const [, method, template] = m
  if (method !== named.method && method !== 'ALL') return 0
  const want = segments(named.path)
  const have = segments(template!)
  if (want.length !== have.length) return 0
  let literal = true
  for (let i = 0; i < have.length; i++) {
    if (have[i] === want[i]) continue
    if (!isParam(have[i]!)) return 0
    literal = false
  }
  return literal && method === named.method ? 2 : 1
}

/** The route node a named route resolves to: the best-scoring match, searching for the route itself when the sentence's matches hold none. */
async function resolveNamedRoute(
  client: HttpClient,
  project: string | undefined,
  named: { method: string; path: string },
  matches: { id: string }[],
): Promise<string | undefined> {
  const best = (ids: { id: string }[]): string | undefined => {
    let top: { id: string; score: number } | undefined
    for (const { id } of ids) {
      const score = namedRouteScore(id, named)
      if (score > 0 && (!top || score > top.score)) top = { id, score }
    }
    return top?.id
  }
  let found = best(matches)
  if (found && namedRouteScore(found, named) === 2) return found
  // Search for the route itself, then for its shorter prefixes: a concrete path
  // (`/api/articles/how-to-train`) shares no text with its template's parameter
  // (`/api/articles/:slug`), but its prefix finds the template.
  const parts = segments(named.path)
  const pool = [...matches]
  for (let drop = 0; drop <= Math.min(2, parts.length - 1); drop++) {
    const q = `${named.method} /${parts.slice(0, parts.length - drop).join('/')}`
    try {
      const result = await client.get<SearchResponse>(projectPath(project, `/search?q=${encodeURIComponent(q)}`))
      pool.push(...result.matches)
    } catch {
      break
    }
    found = best(pool)
    if (found && namedRouteScore(found, named) === 2) return found
    if (found) return found
  }
  return found
}

export interface InvestigateInput {
  target: string
  errorId?: string
  project?: string
}

export async function investigate(
  client: HttpClient,
  input: InvestigateInput,
): Promise<ToolResponse> {
  const target = input.target.trim()
  if (target.length === 0) {
    return formatErrorResponse('investigate needs a service name, a symptom, or a node id.')
  }

  // Already a node id — compose its card directly.
  if (NODE_ID_PREFIX.test(target)) {
    return withMissingNodeFallback(
      client,
      input.project,
      () => composeCardResponse(client, input.project, target, input.errorId),
      `No incident card available for ${target}.`,
    )
  }

  // A bare name: the common case is a service. Try its service node first (built
  // through the identity helper, ADR-028). A service with no recorded incident
  // still returns its composed card (ADR-244), so only a genuinely absent service
  // node 404s and falls through to resolution.
  const serviceNode = serviceId(target)
  try {
    return await composeCardResponse(client, input.project, serviceNode, input.errorId, [
      `  resolved "${target}" → ${serviceNode}`,
    ])
  } catch (err) {
    if (err instanceof ProjectNotFoundError) return formatErrorResponse(err.message)
    if (!(err instanceof HttpError) || err.status !== 404) {
      return formatErrorResponse(`Error talking to neat-core: ${(err as Error).message}`)
    }
    // 404 → no such service node; resolve by description below.
  }

  // No direct service match: resolve the best-matching node by description — the
  // same search semantic_search runs — then compose that node's card.
  let matches: { id: string }[]
  try {
    const result = await client.get<SearchResponse>(
      projectPath(input.project, `/search?q=${encodeURIComponent(target)}`),
    )
    matches = result.matches
    // A symptom is a sentence ("why is /data returning 500s"), and the search
    // index can match it as one phrase and find nothing. ask resolves the same
    // words to nodes token by token (ask.ts, resolveEntities), so its match
    // list is the second try before giving up.
    if (matches.length === 0) matches = await askMatches(client, input.project, target)
  } catch (err) {
    if (err instanceof ProjectNotFoundError) return formatErrorResponse(err.message)
    return formatErrorResponse(`Error talking to neat-core: ${(err as Error).message}`)
  }

  // A symptom that names a route starts from that route, whatever the text search
  // ranked first (#2271). Failing nodes elsewhere are named, not jumped to: the
  // agent asked about this route.
  const named = routeNamedIn(target)
  const namedRoute = named ? await resolveNamedRoute(client, input.project, named, matches) : undefined
  if (namedRoute) {
    const failingNow = await leadNodes(client, input.project)
    const elsewhere = failingNow.filter((f) => !sameFailingNode(namedRoute, f)).slice(0, 3)
    const prefix = [`  resolved "${target}" → ${namedRoute} (the route it names)`]
    if (elsewhere.length > 0) prefix.push(`  failing elsewhere: ${elsewhere.join(', ')} — investigate one of those ids to start from its failure`)
    return withMissingNodeFallback(
      client,
      input.project,
      () => composeCardResponse(client, input.project, namedRoute, input.errorId, prefix),
      `No incident card available for ${namedRoute}.`,
    )
  }

  // A description resolves by text, and a text match can be any node: a generated
  // proto file, a React component, an idle deployment (#1481). When the project
  // has failing nodes and none of the top matches is one of them, the target
  // named no failure NEAT can see, so start from NEAT's lead culprit instead
  // (ADR-264) and say so. A top match that is failing still wins. The same holds
  // when nothing matched at all: a symptom on a failing system still has a place
  // to start.
  const failing = await leadNodes(client, input.project)

  if (matches.length === 0 && failing.length === 0) {
    return emptyWithReadiness(
      client,
      input.project,
      `Couldn't resolve "${target}" to a node. Try ask("${target}") for a plain-language answer, or pass a node id such as service:<name>.`,
    )
  }

  if (failing.length > 0) {
    const hit = matches.slice(0, 4).find((m) => failing.some((f) => sameFailingNode(m.id, f)))
    if (!hit) {
      const lead = failing[0]!
      const closest = matches[0] ? `closest text match: ${matches[0].id}, no incidents` : 'no text match'
      return withMissingNodeFallback(
        client,
        input.project,
        () =>
          composeCardResponse(client, input.project, lead, input.errorId, [
            `  "${target}" names no failing node (${closest}); starting from NEAT's lead culprit ${lead}`,
            `  other failing nodes: ${failing.slice(1, 4).join(', ') || 'none'} — or ask("${target}") for the ranked list`,
          ]),
        `No incident card available for ${lead}.`,
      )
    }
    if (hit !== matches[0]) matches = [hit, ...matches.filter((m) => m !== hit)]
  }

  const best = matches[0]!
  const others = matches.slice(1, 4).map((m) => m.id)
  const prefix = [
    `  resolved "${target}" → ${best.id}${others.length ? ` (other matches: ${others.join(', ')})` : ''}`,
  ]
  if (others.length > 0) {
    prefix.push(
      `  if that is the wrong node, re-run investigate with one of those ids, or ask("${target}")`,
    )
  }
  return withMissingNodeFallback(
    client,
    input.project,
    () => composeCardResponse(client, input.project, best.id, input.errorId, prefix),
    `No incident card available for ${best.id}.`,
  )
}

// The session-start lead (ADR-260, the push side). A one-line headline naming the
// node to start from, so the MCP server can open its instructions with it at
// connect and the agent reads the culprit before its first tool call, then reaches
// for investigate. The ranking is core's incident lead (ADR-264, `GET
// /incidents/lead`): onset before volume, traffic sources never the culprit, the
// same ranking `ask` answers with. Returns undefined when nothing is failing or the
// daemon can't be read — the caller falls back to the static protocol. The caller
// bounds the call; this swallows errors so an unreachable daemon costs the session
// nothing (direction.md rule 8).
export async function sessionIncidentLead(
  client: HttpClient,
  project: string | undefined,
): Promise<string | undefined> {
  let lead: IncidentLead
  try {
    lead = await client.get<IncidentLead>(projectPath(project, '/incidents/lead'))
  } catch {
    return undefined
  }
  const top = lead.ranked?.[0]
  if (!top) return undefined
  const kindBit = top.kind ? ` (${top.kind})` : ''
  const others =
    lead.ranked.length > 1 ? ` ${lead.ranked.length} nodes have open incidents; this is where to start.` : ''
  return `NEAT has a live incident on ${top.node}${kindBit} — call investigate("${top.node}") for the composed card (cause, blast radius, fix locus).${others}`
}

export const investigationTools = [
  defineTool({
    name: 'get_root_cause',
    description:
      'Why is a node failing? Trace the failing node up its dependency graph toward likely root-cause candidates, ranked with per-candidate classification (primary-failure vs downstream symptom). Returns a provenance-scored cause chain and recorded error context that file search cannot establish from runtime evidence. When the last hop is a dependency NEAT does not observe itself (a database), the answer says so: weigh that failing call as evidence, not as the verdict. A cause that has since recovered is marked so; do not chase it as live. For the whole work order on a failure, call investigate or get_incident_card first.',
    schema: {
      errorNode: z
        .string()
        .describe(
          'Graph node id where the error surfaced, e.g. "service:checkout" or "database:postgresql:localhost" (a database id is engine:host, the host the app connects to)',
        ),
      errorId: z
        .string()
        .optional()
        .describe(
          'Specific error event id from incident history; if set, the result is coloured with that error message',
        ),
      project: projectField,
    },
    build: (ctx) => async (input) => getRootCause(ctx.client, { ...input, project: ctx.projectFor(input) }),
  }),
  defineTool({
    name: 'get_incident_history',
    description:
      "What failed here, and when? Read a node's recorded error events (incidents, crashes, exceptions), newest first, with their deploy/env context; limit caps the page. On a dependency such as a database it also lists the failing calls that were reaching it, which stay recorded on the calling file. The incident ledger preserves failure evidence and timestamps a source search cannot reveal.",
    schema: {
      nodeId: z.string().describe('Graph node id to query'),
      limit: z
        .number()
        .int()
        .positive()
        .max(100)
        .optional()
        .describe('Max events to return (default 20)'),
      project: projectField,
    },
    build: (ctx) => async (input) => getIncidentHistory(ctx.client, { ...input, project: ctx.projectFor(input) }),
  }),
  defineTool({
    name: 'get_incident_card',
    description:
      'Compose the incident work order for an exact node id (a service, file, or symbol): the recorded incident, likely cause chain, blast radius, governing policies, and divergences, each claim provenance-tagged: the same card NEAT pushes when it detects a failure. Its fix-readiness line says how ready the card is to act on, and why. Have a symptom or a bare service name instead of a node id? Call investigate; it resolves the name and composes this card. Omit errorId for the latest incident or pin a specific one, then use expand/relate to verify the path.',
    schema: {
      nodeId: z.string().describe('Graph node id the incident is on (service/file/symbol)'),
      errorId: z
        .string()
        .optional()
        .describe('Pin a specific incident by its id; omit for the most recent'),
      project: projectField,
    },
    build: (ctx) => async (input) => getIncidentCard(ctx.client, { ...input, project: ctx.projectFor(input) }),
  }),
  defineTool({
    name: 'investigate',
    description:
      'First call for a failing, slow, or crashing system. Give it a service name, a node id, or a symptom sentence as written ("why is /data returning 500s"); there is no need to find a node id first. It returns the composed incident for the node it resolves: the recorded failure with its deploy/env context, the likely root cause and its provenance, the blast radius, the governing policies, and where declared and observed behavior diverge, one work order instead of several queries. A symptom resolves through the matcher ask uses; if nothing matches but something is failing, it starts from NEAT\'s lead culprit and says so. Then use expand/relate to verify the chain. Same card get_incident_card composes from an exact node id, and the card NEAT pushes when it detects a failure.',
    schema: {
      target: z
        .string()
        .optional()
        .describe(
          'A service name ("payments"), a symptom ("why is checkout failing"), or a node id ("service:payments")',
        ),
      // What agents reach for instead of `target` (#2271): each one is read as `target`.
      symptom: z.string().optional().describe('Same as target'),
      service: z.string().optional().describe('Same as target'),
      nodeId: z.string().optional().describe('Same as target'),
      errorId: z
        .string()
        .optional()
        .describe('Pin a specific incident by its id; omit for the most recent'),
      project: projectField,
    },
    build: (ctx) => async (input) => {
      // investigate() answers an empty target with what to pass.
      const target = investigateTarget(input) ?? ''
      return investigate(ctx.client, { target, errorId: input.errorId, project: ctx.projectFor(input) })
    },
  }),
]

// The first non-empty of target and the names agents use for it (#2271).
export function investigateTarget(input: { target?: string; symptom?: string; service?: string; nodeId?: string }): string | undefined {
  for (const v of [input.target, input.symptom, input.service, input.nodeId]) {
    if (typeof v === 'string' && v.trim().length > 0) return v
  }
  return undefined
}
