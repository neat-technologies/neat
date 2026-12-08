import { splitAgentSessionLayer } from '../persist.js'

// The agent-session layer is local only (ADR-287, agent-sessions.md §6): its
// nodes and their session→file TOUCHED edges never travel in a snapshot pushed to
// another daemon. This strips them from a serialized graph just before it is
// pushed, so a hosted (or any remote) snapshot carries no session the recorder
// wrote. The same split keeps the layer out of graph.json on disk (persist.ts):
// it lives in its own local file beside the snapshot instead.
//
// A node is matched by its id (isAgentSessionNodeId), with its type as a second
// guard; an edge is dropped whenever either endpoint is a session node or it is a
// TOUCHED edge. Returns a new top-level object with filtered node and edge arrays;
// everything else (the graph attributes, the options) is carried through.
export function withoutAgentSessions<T>(exported: T): T {
  return splitAgentSessionLayer(exported).rest
}
