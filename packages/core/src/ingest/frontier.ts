import {
  GATE_UNKNOWN_REASON_SIDE,
  Provenance,
  extractedEdgeId,
  frontierEdgeId,
  type EdgeTypeValue,
  type FrontierProposal,
  type GateStatus,
  type GateUnknownReason,
  type GraphEdge,
} from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { hasObservedEdge } from './edges.js'

// FRONTIER surface edges (ADR-226): the one writer of a FRONTIER edge and its
// promotion when the OBSERVED twin arrives. Moved out of ingest.ts so other
// producers can stage through ingest without importing the ingest.ts barrel.
// ADR-226 — a staged FRONTIER surface graduates to OBSERVED by PROMOTION when its
// real twin arrives. An OBSERVED edge with the same (source, target, type) means
// NEAT can now see the hop it had only reached toward — a hung service came back,
// a proposed edge became real — so the placeholder is dropped and the settled
// OBSERVED edge stands in its place. This is the edge-level twin of
// promoteFrontierNodes (ADR-044): a placeholder replaced once the real thing
// resolves. Never gated — a settled fact is not blockable (the gate is the future
// face, ADR-093). Returns the number of surfaces graduated; runs in the same
// reconciliation sweep as promoteFrontierNodes.
// ADR-226 — stage a FRONTIER surface edge. The hang sensor (hang-sensor.ts) does
// the detection and resolves the hop; the graph write belongs here per the
// lifecycle authority (ADR-030). Returns false when the hop is already OBSERVED
// (production can see it — not a hang), already staged, or an endpoint is missing;
// true when a new surface was added.
export function stageFrontierEdge(
  graph: NeatGraph,
  source: string,
  target: string,
  type: EdgeTypeValue,
  proposal?: FrontierProposal,
): boolean {
  if (!graph.hasNode(source) || !graph.hasNode(target)) return false
  if (hasObservedEdge(graph, source, target, type)) return false
  const key = frontierEdgeId(source, target, type)
  if (graph.hasEdge(key)) return false
  graph.addEdgeWithKey(key, source, target, {
    id: key,
    source,
    target,
    type,
    provenance: Provenance.FRONTIER,
    ...(proposal ? { proposal } : {}),
  } as GraphEdge)
  return true
}

// ── Sniper and Recon proposals (ADR-309, provenance.md) ──────────────────────
// A proposal is a FRONTIER edge carrying `proposal`. It enters through
// stageFrontierEdge, like every FRONTIER edge, and leaves by exactly one exit:
// graduation to EXTRACTED (graduateProposalsToExtracted), graduation to OBSERVED
// (promoteFrontierEdges, unchanged), refusal (refuseCandidate) or the cull
// (cullProposals). A hang-sensor FRONTIER edge carries no proposal, and nothing
// here touches it.

/** How long a proposal stays staged without a decision (ADR-309 decision 2). */
export const PROPOSAL_TTL_MS = 14 * 24 * 60 * 60 * 1000

export type ProposalOrigin = Omit<FrontierProposal, 'stagedAt' | 'expiresAt'>

export interface ProposedEdge {
  source: string
  target: string
  type: EdgeTypeValue
}

/** Why a proposed edge wasn't staged. */
export type NotStagedReason = 'unknown-node' | 'already-staged' | 'already-observed'

/**
 * Stage a candidate's proposed edges in the project graph, each with its proposal
 * context. An edge to a node the graph doesn't hold isn't staged (a proposal never
 * adds a plain node to the settled graph) and comes back in `notStaged` for the
 * run's evidence. An edge already OBSERVED, or already staged, is left as it is.
 */
export function stageProposal(
  graph: NeatGraph,
  edges: readonly ProposedEdge[],
  origin: ProposalOrigin,
  now = Date.now(),
): { staged: string[]; notStaged: (ProposedEdge & { reason: NotStagedReason })[] } {
  const proposal: FrontierProposal = {
    ...origin,
    stagedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + PROPOSAL_TTL_MS).toISOString(),
  }
  const staged: string[] = []
  const notStaged: (ProposedEdge & { reason: NotStagedReason })[] = []
  for (const e of edges) {
    if (!graph.hasNode(e.source) || !graph.hasNode(e.target)) {
      notStaged.push({ ...e, reason: 'unknown-node' })
      continue
    }
    // One FRONTIER edge per (type, source, target). One that's already there (the hang
    // sensor's, or another candidate's) keeps its own context; this proposal is reported,
    // never silently merged into it.
    if (hasObservedEdge(graph, e.source, e.target, e.type)) {
      notStaged.push({ ...e, reason: 'already-observed' })
      continue
    }
    const id = frontierEdgeId(e.source, e.target, e.type)
    if (graph.hasEdge(id)) {
      // A retry of the same candidate is idempotent: its own edge comes back as staged.
      const mine = (graph.getEdgeAttributes(id) as GraphEdge).proposal?.candidateId === origin.candidateId
      if (mine) staged.push(id)
      else notStaged.push({ ...e, reason: 'already-staged' })
      continue
    }
    if (stageFrontierEdge(graph, e.source, e.target, e.type, proposal)) staged.push(id)
  }
  return { staged, notStaged }
}

function dropProposals(graph: NeatGraph, match: (p: FrontierProposal, e: GraphEdge) => boolean): number {
  const drop: string[] = []
  graph.forEachEdge((id, attrs) => {
    const e = attrs as GraphEdge
    if (e.provenance === Provenance.FRONTIER && e.proposal && match(e.proposal, e)) drop.push(id)
  })
  for (const id of drop) graph.dropEdge(id)
  return drop.length
}

/**
 * Graduation to EXTRACTED: a proposal whose EXTRACTED twin (same type, source and
 * target) now exists in the graph is dropped, the EXTRACTED mirror of
 * promoteFrontierEdges. Called after an extraction pass writes the merged code.
 */
export function graduateProposalsToExtracted(graph: NeatGraph): number {
  return dropProposals(graph, (_p, e) => graph.hasEdge(extractedEdgeId(e.source, e.target, e.type)))
}

/** A Recon or gate outcome for a candidate, as refusal reads it. */
export interface CandidateOutcome {
  status: GateStatus
  /** On an `unknown`, why (GateUnknownReason); absent on pass and fail. */
  reason?: GateUnknownReason
  /** A policy `block` (ADR-093). */
  blocked?: boolean
}

/**
 * Whether an outcome refuses the candidate (ADR-309 decision 5). A fail, a policy
 * block, or an `unknown` with a repo-side reason refuses. A NEAT-side `unknown`
 * (allowance, superseded, worker-lost and the rest) says nothing about the change, and
 * an `unknown` with no reason can't be laid on it either: neither refuses. A proposal
 * that isn't refused and never graduates stays staged until it expires, so nothing
 * unproven lands and the fail-closed rule still holds.
 */
export function refusesCandidate(outcome: CandidateOutcome): boolean {
  if (outcome.blocked) return true
  if (outcome.status === 'fail') return true
  if (outcome.status === 'unknown') return outcome.reason !== undefined && GATE_UNKNOWN_REASON_SIDE[outcome.reason] === 'repo'
  return false
}

/** Refusal: a candidate whose run failed or was blocked drops every edge it staged. */
export function refuseCandidate(graph: NeatGraph, candidateId: string): number {
  return dropProposals(graph, (p) => p.candidateId === candidateId)
}

/**
 * The cull: a proposal past its expiry, or one whose PR closed unmerged, is dropped.
 * Called with `now` from the reconcile sweep, and with `pr` on the control plane's
 * PR-closed event.
 */
export function cullProposals(graph: NeatGraph, opts: { now?: number; pr?: { repo: string; number: number } }): number {
  const now = opts.now
  const pr = opts.pr
  return dropProposals(graph, (p) =>
    (now !== undefined && Date.parse(p.expiresAt) <= now) ||
    (pr !== undefined && p.pr !== undefined && p.pr.repo === pr.repo && p.pr.number === pr.number),
  )
}

export function promoteFrontierEdges(graph: NeatGraph): number {
  const graduated: string[] = []
  graph.forEachEdge((edgeId, attrs) => {
    const e = attrs as GraphEdge
    if (e.provenance !== Provenance.FRONTIER) return
    if (hasObservedEdge(graph, e.source, e.target, e.type)) {
      graduated.push(edgeId)
    }
  })
  for (const edgeId of graduated) graph.dropEdge(edgeId)
  return graduated.length
}
