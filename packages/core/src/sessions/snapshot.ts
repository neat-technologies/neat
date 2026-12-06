import { isAgentSessionNodeId, NodeType, EdgeType, type GraphEdge, type GraphNode } from '@neat.is/types'

// The agent-session layer is local only (ADR-287, agent-sessions.md §6): its
// nodes and their session→file TOUCHED edges never travel in a snapshot pushed to
// another daemon. This strips them from a serialized graph just before it is
// pushed, so a hosted (or any remote) snapshot carries no session the recorder
// wrote. The local on-disk snapshot is written separately and keeps its sessions;
// only the push payload is filtered here.
//
// Meeting this exclusion is the precondition §6 names for the daemon-wiring and
// hosted-sync work: the recorder may only run once a session cannot reach a hosted
// push. A node is matched by its id (isAgentSessionNodeId), with its type as a
// second guard; an edge is dropped whenever either endpoint is a session node,
// which is every TOUCHED edge, since a TOUCHED edge runs session→file. Returns a
// new top-level object with filtered node and edge arrays; everything else (the
// graph attributes, the options) is carried through unchanged.

interface SerializedNode {
  key: string
  attributes?: GraphNode
}

interface SerializedEdge {
  source: string
  target: string
  attributes?: GraphEdge
}

function isSessionNode(id: string, attributes?: { type?: unknown }): boolean {
  return isAgentSessionNodeId(id) || attributes?.type === NodeType.AgentSessionNode
}

export function withoutAgentSessions<
  T extends { nodes?: SerializedNode[]; edges?: SerializedEdge[] },
>(exported: T): T {
  const nodes = Array.isArray(exported.nodes)
    ? exported.nodes.filter((n) => !isSessionNode(n.key, n.attributes))
    : exported.nodes
  const edges = Array.isArray(exported.edges)
    ? exported.edges.filter(
        (e) =>
          !isSessionNode(e.source) &&
          !isSessionNode(e.target) &&
          e.attributes?.type !== EdgeType.TOUCHED,
      )
    : exported.edges
  return { ...exported, nodes, edges }
}
