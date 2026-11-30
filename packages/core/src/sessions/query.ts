import { EdgeType, NodeType, type AgentSessionNode, type GraphEdge } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import type { TouchAction } from './model.js'

// The read surface over the agent-session layer (ADR-287,
// docs/contracts/agent-sessions.md): which agent sessions touched a file and what
// they did, and the inverse. Pure graph reads; PR 2 exposes them as a REST route
// and a read-only MCP tool.

export interface SessionTouchSummary {
  sessionNodeId: string
  agent: string
  sessionId: string
  title?: string
  cwd?: string
  gitBranch?: string
  startedAt?: string
  endedAt?: string
  actions: Array<{ action: TouchAction; count: number }>
}

// Which agent sessions touched a file, and what they did, most recent first.
// Reads the TOUCHED edges landing on the FileNode and the session nodes behind
// them.
export function sessionsTouchingFile(graph: NeatGraph, fileNodeId: string): SessionTouchSummary[] {
  if (!graph.hasNode(fileNodeId)) return []
  const out: SessionTouchSummary[] = []
  graph.forEachInEdge(fileNodeId, (_key, attrs, source) => {
    const edge = attrs as GraphEdge
    if (edge.type !== EdgeType.TOUCHED || !graph.hasNode(source)) return
    const node = graph.getNodeAttributes(source) as AgentSessionNode
    if (node.type !== NodeType.AgentSessionNode) return
    out.push({
      sessionNodeId: source,
      agent: node.agent,
      sessionId: node.sessionId,
      ...(node.title ? { title: node.title } : {}),
      ...(node.cwd ? { cwd: node.cwd } : {}),
      ...(node.gitBranch ? { gitBranch: node.gitBranch } : {}),
      ...(node.startedAt ? { startedAt: node.startedAt } : {}),
      ...(node.endedAt ? { endedAt: node.endedAt } : {}),
      actions: edge.evidence?.agentActions ?? [],
    })
  })
  out.sort((a, b) => (b.endedAt ?? '').localeCompare(a.endedAt ?? ''))
  return out
}

export interface SessionFileTouch {
  fileNodeId: string
  path: string
  actions: Array<{ action: TouchAction; count: number }>
}

// The files one agent session touched, and what it did to each.
export function filesTouchedBySession(graph: NeatGraph, sessionNodeId: string): SessionFileTouch[] {
  if (!graph.hasNode(sessionNodeId)) return []
  const out: SessionFileTouch[] = []
  graph.forEachOutEdge(sessionNodeId, (_key, attrs, _source, target) => {
    const edge = attrs as GraphEdge
    if (edge.type !== EdgeType.TOUCHED) return
    out.push({
      fileNodeId: target,
      path: edge.evidence?.file ?? '',
      actions: edge.evidence?.agentActions ?? [],
    })
  })
  return out
}
