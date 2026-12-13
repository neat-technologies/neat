import { Provenance, type GraphEdge, type StagedItem } from '@neat.is/types'
import type { NeatGraph } from './graph.js'

// The staged list a read gives beside its settled answer (ADR-309, provenance.md): the
// Sniper and Recon proposals (FRONTIER edges carrying `proposal`) that touch any of the
// answer's nodes. Read off the same graph the answer came from; it computes nothing and
// is never part of the answer. Settled traversal still skips FRONTIER.
export function stagedTouching(graph: NeatGraph, nodeIds: Iterable<string>): StagedItem[] {
  const out: StagedItem[] = []
  const seen = new Set<string>()
  for (const node of nodeIds) {
    if (!graph.hasNode(node)) continue
    for (const id of graph.edges(node)) {
      if (seen.has(id)) continue
      seen.add(id)
      const e = graph.getEdgeAttributes(id) as GraphEdge
      if (e.provenance !== Provenance.FRONTIER || !e.proposal) continue
      out.push({
        edge: id,
        type: e.type,
        source: e.source,
        target: e.target,
        proposer: e.proposal.proposer,
        runId: e.proposal.runId,
        candidateId: e.proposal.candidateId,
        ...(e.proposal.pr ? { pr: e.proposal.pr } : {}),
      })
    }
  }
  return out.sort((a, b) => a.edge.localeCompare(b.edge))
}

/** How many edges the candidate built from `commit` has staged (the gate verdict's stagedCount). */
export function stagedCountForCommit(graph: NeatGraph, commit: string): number {
  let n = 0
  graph.forEachEdge((_id, attrs) => {
    const e = attrs as GraphEdge
    if (e.provenance === Provenance.FRONTIER && e.proposal?.commit === commit) n++
  })
  return n
}
