import type { AgentKind, TouchAction } from '@neat.is/types'

// The agent-session graph source (ADR-287, docs/contracts/agent-sessions.md).
// A recorded agent coding session becomes an AgentSessionNode linked to the
// files it touched. These are the in-core shapes the parser produces and the
// ingest consumes; they carry no transcript text beyond a scrubbed title.

// What an agent did to a file within a session. `read` is a Read tool call,
// `edited` an Edit (or a Codex fileChange that modified an existing file), and
// `wrote` a Write (a create or overwrite, or a Codex fileChange that added a
// file). Defined once in @neat.is/types (sessions.ts), next to the wire schemas.
export type { TouchAction }

// One file an agent session touched, as an absolute path on the machine the
// session ran on, with a per-action tool-call count. The absolute path is used
// only to resolve the FileNode at ingest: only the service-relative path reaches
// the edge, and no absolute path is stored on a node or an edge.
export interface FileTouch {
  absPath: string
  counts: Partial<Record<TouchAction, number>>
}

// A parsed, credential-scrubbed agent session: the metadata the AgentSessionNode
// carries plus the files it touched. The parser builds this from a transcript;
// the ingest turns it into graph nodes and edges. No transcript prose rides here
// beyond the scrubbed `title`.
export interface ParsedSession {
  agent: AgentKind
  sessionId: string
  gitBranch?: string
  title?: string
  startedAt?: string
  endedAt?: string
  messageCount?: number
  touches: FileTouch[]
}

// A discovered service's manifest name and absolute root directory, the two
// things a touched absolute path is resolved against to find its FileNode. The
// ingest takes a list of these; the daemon fills it from service discovery.
export interface ServiceDir {
  name: string
  dir: string
}
