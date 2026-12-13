// Fix or directive: who acts on a failure a Recon run finds (incident-card.md section 7,
// Recon D9, ADR-311). Sniper fixes it; the user is handed a directive for what only they can
// change; or it is a reason the run is unknown (a booted service that went down, which is the
// repo's, or NEAT's own sandbox gap). Pure: it reads the card's own fields, the node types of the
// graph the card was composed on, and inside a Recon run the run's facts. It computes nothing new.

import {
  NodeType,
  Provenance,
  type ErrorEvent,
  type GateFinding,
  type GateUnknownReason,
  type GraphNode,
  type IncidentCard,
  type ReconDirective,
  type ReconDirectiveCode,
  type ReconRunFacts,
} from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { nodeLocus } from './findings-ledger.js'
import { observedBreakFinding } from './pr-verdict.js'
import { peerAddressFromAttrs, pickAttrFrom } from './ingest/span.js'

export type FailureRoute =
  | { kind: 'fix'; finding: GateFinding }
  | { kind: 'directive'; directive: ReconDirective }
  | { kind: 'unknown'; reason: GateUnknownReason }

// A dependency outside the repo: the user's own database or infrastructure, or a vendor they call.
const OUTSIDE_THE_REPO: ReadonlySet<string> = new Set([
  NodeType.DatabaseNode,
  NodeType.InfraNode,
  NodeType.ConfigNode,
  NodeType.FrontierNode,
])
// Step 4 reads the response of a vendor or a store, never a config file.
const ANSWERS_A_STATUS: ReadonlySet<string> = new Set([NodeType.DatabaseNode, NodeType.InfraNode, NodeType.FrontierNode])
const CODE: ReadonlySet<string> = new Set([NodeType.FileNode, NodeType.SymbolNode, NodeType.ServiceNode])
// The divergences that say the code the repo holds disagrees with what runs (step 6).
const IMPLICATES_THE_CALLER: ReadonlySet<string> = new Set(['version-mismatch', 'compat-violation', 'observed-symbol-mismatch'])

const UNRESOLVED_HOST = /\b(?:ENOTFOUND|EAI_AGAIN)\b/
const NOT_REACHED = /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED)\b|\bconnection to \S+ failed\b/

/** The failing call an incident is about, from its span attributes: the peer host and HTTP method. */
export function failingCallOf(event: Pick<ErrorEvent, 'attributes'>): NonNullable<ReconRunFacts['call']> {
  const attrs = event.attributes ?? {}
  const host = peerAddressFromAttrs(attrs)
  const method = pickAttrFrom(attrs, 'http.request.method', 'http.method')
  return { ...(host ? { host } : {}), ...(method ? { method: method.toUpperCase() } : {}) }
}

function typeOf(graph: NeatGraph, id: string | undefined): string | undefined {
  return id && graph.hasNode(id) ? (graph.getNodeAttributes(id) as GraphNode).type : undefined
}

function directive(code: ReconDirectiveCode, nodes: string[], card: IncidentCard): FailureRoute {
  return { kind: 'directive', directive: { code, nodes, locus: card.locus } }
}

// The fix for Sniper: a broken-node finding at the card's own file or symbol, with the card's line
// when it has one. Null locus when neither the affected node nor the cause is a file or symbol the
// graph holds: a finding's locus is never guessed.
function fix(card: IncidentCard, graph: NeatGraph): FailureRoute {
  const at = [card.affectedNode, card.rootCause?.node].find((id) => id && graph.hasNode(id) && nodeLocus(id))
  const base = at ? nodeLocus(at) : null
  const locus = base && card.locus?.lineStart !== undefined ? { ...base, line: card.locus.lineStart } : base
  return { kind: 'fix', finding: observedBreakFinding({ id: at ?? card.affectedNode }, locus) }
}

/** Step 7's "a locus in the repo": the card has a locus, and it belongs to a file or symbol the graph holds. */
function locusInRepo(card: IncidentCard, graph: NeatGraph): boolean {
  if (!card.locus) return false
  return [card.affectedNode, card.rootCause?.node].some((id) => id && graph.hasNode(id) && nodeLocus(id) !== null)
}

/** Decide who acts on the failure a card describes (incident-card.md section 7). */
export function classifyFailure(card: IncidentCard, graph: NeatGraph, run?: ReconRunFacts): FailureRoute {
  const message = card.message ?? ''
  const rc = card.rootCause?.node
  const rcType = typeOf(graph, rc)

  // Step 0, inside a Recon run only.
  const host = run?.call?.host
  if (run && host) {
    const method = run.call?.method
    // 0a. Answered by a fault the case injected: the app's handling is under test.
    const injected = run.servedFaults.some((f) => f.host === host && (!f.method || !method || f.method.toUpperCase() === method))
    if (injected) return fix(card, graph)
    // 0b. A booted service that isn't up: the repo's, under that service's own reason.
    const booted = run.booted.find((b) => b.aliases.includes(host))
    if (booted?.down) return { kind: 'unknown', reason: booted.down }
    // 0c. Neither stubbed nor booted: NEAT's sandbox gap, never the user's DNS.
    if (!booted && !run.stubHosts.includes(host) && NOT_REACHED.test(message)) {
      return { kind: 'unknown', reason: 'stub-missed-host' }
    }
  }

  // 1. A deploy fault on the workload.
  if (card.deployContext?.fault) return directive('deploy-fault', [card.affectedNode], card)
  // 2. A connector's incident.
  if (card.incidentKind === 'connector') return directive('connector-failing', [card.affectedNode], card)
  // 3. A host that didn't resolve.
  if (UNRESOLVED_HOST.test(message)) return directive('dns', [rc ?? card.affectedNode], card)
  // 4. Refused, or unpaid, by a dependency the repo doesn't own.
  if (rc && rcType && ANSWERS_A_STATUS.has(rcType)) {
    if (card.httpStatusCode === 401 || card.httpStatusCode === 403) return directive('auth', [rc], card)
    if (card.httpStatusCode === 402) return directive('billing', [rc], card)
  }
  // 5. Config the user holds disagrees with what runs.
  if (card.divergence?.some((d) => d.type === 'config-mismatch')) return directive('config-mismatch', [card.affectedNode], card)
  // 6. The cause is a dependency outside the repo, unless a divergence implicates the caller's code.
  const implicated = card.divergence?.some((d) => IMPLICATES_THE_CALLER.has(d.type)) ?? false
  if (rc && rcType && OUTSIDE_THE_REPO.has(rcType) && !implicated) {
    return directive('dependency-unreachable', [rc], card)
  }
  // 7. A locus in the repo and a code cause: a fix. A divergence that implicates the caller
  // makes the caller's code the cause, which is why step 6 sends that case here.
  const codeCause =
    implicated || (rc ? rcType !== undefined && CODE.has(rcType) : card.locus?.provenance === Provenance.OBSERVED)
  if (codeCause && locusInRepo(card, graph)) return fix(card, graph)
  // 8. Anything else.
  return directive('no-locus', [card.affectedNode], card)
}
