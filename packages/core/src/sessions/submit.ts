import { z } from 'zod'
import { agentSessionId, type AgentKind } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import type { ParsedSession, ServiceDir, TouchAction } from './model.js'
import { ingestSession } from './ingest.js'
import { filesTouchedBySession } from './query.js'
import { scrubParsedSession } from './scrub.js'

// The MCP submit path (ADR-287, agent-sessions.md §8): an agent hands the daemon
// its own session, the daemon scrubs and ingests it. The MCP server never calls a
// graph mutation itself (it POSTs here over REST), so the no-graph-mutation
// invariant (mcp-tools.md) holds; the write is a session-layer write in core, the
// documented sibling of the connector tools' control-plane writes.
//
// Every MCP-submitted session is recorded under the `mcp` agent kind
// (session:mcp:<id>), kept distinct from the daemon's own claude-code reader so a
// submission can never collide with, or impersonate, a session NEAT read itself.
const SUBMIT_AGENT: AgentKind = 'mcp'

// A submission is bounded: a session touches a bounded set of files, and the
// strings it carries are short identifiers and a title. The caps keep a single
// POST from standing up an unbounded graph; the daemon route also sets a body
// limit. A count is a tool-call tally, never negative.
const MAX_TOUCHES = 20_000
const COUNT = z.number().int().min(0).max(1_000_000)

export const SubmittedSessionSchema = z.object({
  sessionId: z.string().min(1).max(512),
  gitBranch: z.string().max(512).optional(),
  title: z.string().max(2048).optional(),
  startedAt: z.string().max(64).optional(),
  endedAt: z.string().max(64).optional(),
  messageCount: z.number().int().min(0).max(10_000_000).optional(),
  touches: z
    .array(
      z.object({
        absPath: z.string().min(1).max(4096),
        counts: z
          .object({
            read: COUNT.optional(),
            edited: COUNT.optional(),
            wrote: COUNT.optional(),
          })
          .strict(),
      }),
    )
    .max(MAX_TOUCHES)
    .default([]),
})

export type SubmittedSession = z.infer<typeof SubmittedSessionSchema>

export interface SubmitResult {
  sessionNodeId: string
  agent: AgentKind
  sessionId: string
  filesLinked: number
  touchesOutsideGraph: number
}

/**
 * Scrub an agent-submitted session and ingest it as the `mcp` agent. The scrub is
 * the one the Claude Code parser runs (scrub.ts), so a submitted session is stored
 * exactly as scrubbed as one NEAT read itself. Ingest links only touches to files
 * already in the graph; the rest are counted (touchesOutsideGraph) and create no
 * edge, so a submission can never mint a FileNode.
 */
export function ingestSubmittedSession(
  graph: NeatGraph,
  submitted: SubmittedSession,
  services: ServiceDir[],
): SubmitResult {
  const parsed: ParsedSession = scrubParsedSession({
    agent: SUBMIT_AGENT,
    sessionId: submitted.sessionId,
    ...(submitted.gitBranch ? { gitBranch: submitted.gitBranch } : {}),
    ...(submitted.title ? { title: submitted.title } : {}),
    ...(submitted.startedAt ? { startedAt: submitted.startedAt } : {}),
    ...(submitted.endedAt ? { endedAt: submitted.endedAt } : {}),
    ...(submitted.messageCount !== undefined ? { messageCount: submitted.messageCount } : {}),
    touches: submitted.touches.map((t) => ({
      absPath: t.absPath,
      counts: t.counts as Partial<Record<TouchAction, number>>,
    })),
  })
  ingestSession(graph, parsed, services)
  const nodeId = agentSessionId(parsed.agent, parsed.sessionId)
  const filesLinked = filesTouchedBySession(graph, nodeId).length
  const node = graph.getNodeAttributes(nodeId) as { touchesOutsideGraph?: number }
  return {
    sessionNodeId: nodeId,
    agent: parsed.agent,
    sessionId: parsed.sessionId,
    filesLinked,
    touchesOutsideGraph: node?.touchesOutsideGraph ?? 0,
  }
}
