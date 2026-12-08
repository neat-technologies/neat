import { type AgentKind, type SubmittedSession } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import type { ParsedSession, ServiceDir } from './model.js'
import { ingestSession } from './ingest.js'
import { filesTouchedBySession } from './query.js'

// The MCP submit path (ADR-287, agent-sessions.md §8): an agent hands the daemon
// its own session, the daemon scrubs and ingests it. The MCP server never calls a
// graph mutation itself (it POSTs here over REST), so the no-graph-mutation
// invariant (mcp-tools.md) holds; the write is a session-layer write in core, the
// documented sibling of the connector tools' control-plane writes.
//
// The body is validated against SubmittedSessionSchema (@neat.is/types), the
// same schema the MCP tool advertises, before it gets here.
//
// Every MCP-submitted session is recorded under the `mcp` agent kind
// (session:mcp:<id>), kept distinct from the daemon's own claude-code reader so a
// submission can never collide with, or impersonate, a session NEAT read itself.
const SUBMIT_AGENT: AgentKind = 'mcp'

export interface SubmitResult {
  sessionNodeId: string
  agent: AgentKind
  sessionId: string
  filesLinked: number
  touchesOutsideGraph: number
}

/**
 * Ingest an agent-submitted session as the `mcp` agent. The ingest runs the same
 * full scrub on it that a session NEAT read itself gets (scrub.ts), and clamps a
 * timestamp in the future to `now`. Ingest links only touches to files already
 * in the graph; the rest are counted (touchesOutsideGraph) and create no edge, so
 * a submission can never mint a FileNode.
 */
export function ingestSubmittedSession(
  graph: NeatGraph,
  submitted: SubmittedSession,
  services: ServiceDir[],
  now: Date = new Date(),
): SubmitResult {
  const parsed: ParsedSession = {
    agent: SUBMIT_AGENT,
    sessionId: submitted.sessionId,
    ...(submitted.gitBranch ? { gitBranch: submitted.gitBranch } : {}),
    ...(submitted.title ? { title: submitted.title } : {}),
    ...(submitted.startedAt ? { startedAt: submitted.startedAt } : {}),
    ...(submitted.endedAt ? { endedAt: submitted.endedAt } : {}),
    ...(submitted.messageCount !== undefined ? { messageCount: submitted.messageCount } : {}),
    touches: submitted.touches.map((t) => ({ absPath: t.absPath, counts: t.counts })),
  }
  const nodeId = ingestSession(graph, parsed, services, now)
  const node = graph.getNodeAttributes(nodeId) as { sessionId: string; touchesOutsideGraph?: number }
  return {
    sessionNodeId: nodeId,
    agent: SUBMIT_AGENT,
    sessionId: node.sessionId,
    filesLinked: filesTouchedBySession(graph, nodeId).length,
    touchesOutsideGraph: node.touchesOutsideGraph ?? 0,
  }
}
