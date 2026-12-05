---
name: agent-sessions
description: Agent coding sessions are a graph source. A recorded session is one AgentSessionNode (session:<agent>:<sessionId>) linked to the files it touched by session→file TOUCHED edges carrying read/edited/wrote counts. The layer is opt-in (read-time gate), credential-scrubbed, local only, retention-limited, and excluded from every first-party query exactly like the dependency layer, so adding it moves no existing answer.
governs:
  - "packages/core/src/sessions/**"
  - "packages/types/src/nodes.ts"
  - "packages/types/src/identity.ts"
  - "packages/types/src/constants.ts"
  - "packages/types/src/edges.ts"
adr: [ADR-287, ADR-274, ADR-089]
enforcement: [lint, review]
---

# Agent sessions contract

NEAT does the investigation for a coding agent. This contract adds the agent's own work as a source: which agent sessions touched which files, and what they did. It implements Deniz's rulings of 2026-11-29 (ADR-287).

## 1. The rulings (Deniz, 2026-11-29)

- Sources: Claude Code, Codex, and any agent over MCP.
- Store the full transcript.
- Always run the credential scrub.
- Recording is opt-in: off until the user turns it on.
- Transcripts stay local only.
- Transcripts expire after a retention period. The working default is 30 days, configurable. That number is a default, not a ruling.

**What is built, and what follows.** Built: the graph model (the session nodes and their TOUCHED edges, below), the Claude Code reader and ingest (`recordAgentSessions`), and the read queries. Nothing calls `recordAgentSessions` from the daemon or the CLI yet. Still to come, each marked below: storing the full scrubbed transcript locally under retention, the read and submit surface (REST and MCP), and the Codex reader.

## 2. The node and its edges

A recorded session is one `AgentSessionNode`, `session:<agent>:<sessionId>`, built via `agentSessionId(agent, sessionId)`. `agent` is `claude-code`, `codex` or `mcp` (`AgentKindSchema`). The node carries the session's `gitBranch` and `title` (both credential-scrubbed), `startedAt` / `endedAt`, `messageCount`, and `touchesOutsideGraph`. No absolute path is stored: the working directory the session ran in is used only to resolve touches and is not kept on the node. Ids are constructed only through the `@neat.is/types/identity` helpers, never literals (identity.md).

A file the session touched is a `session ──TOUCHED──▶ file` edge, EXTRACTED (the edge is read deterministically from a local transcript), keyed by `extractedEdgeId`. The per-file breakdown rides in `evidence.agentActions`: which of `read` / `edited` / `wrote`, each with its tool-call count. `evidence.file` is the touched file's service-relative path; `callCount` is the total. Re-ingesting a session drops its existing edges first, so a touch no longer in the transcript leaves no edge behind.

A touch links only to a FileNode already in the graph. A touch to a file extraction never saw is counted in `touchesOutsideGraph` and creates no edge: the layer never fabricates a FileNode (file-awareness.md, evidence is never fabricated).

The layer records file grain. Symbol-grain touches (an edit's line range resolved to a SymbolNode) are a later addition.

## 3. A skipped layer

The agent-session layer sits outside every first-party query, exactly as the dependency layer does (ADR-274). `isAgentSessionNodeId` guards the same skip points as `isDependencyNodeId` (traversal, policy evaluation, incident reachability, the retire sweep, and the healthy-baseline hop distance), so divergences, root cause, blast radius, policies and incidents answer exactly as they did before the layer existed. Adding the layer moves no existing answer. The ingest adds only session nodes and TOUCHED edges and mutates nothing first-party.

## 4. Opt-in is enforced at read time

Recording is off unless the user enables it. `sessionRecordingEnabled` (`sessions/config.ts`) is true only when `NEAT_RECORD_SESSIONS` is `1`, `true` or `on`, and is fail-closed for any other value. The ingest reads that flag before it opens `~/.claude` or `~/.codex`: with recording off, no session file is read. A test proves no filesystem read happens when recording is off.

## 5. Scrub and `.env`

Every stored string (the session id, the git branch and the title) passes `redactSecretValues` (`credential-scrub.ts`) before it is written, and no absolute path is stored. The title also passes `relativizeHomePaths`, which rewrites an absolute home path to `~` so a title that quotes one carries no username. NEAT never stores `.env` contents (CLAUDE.md): the session model carries file paths and action counts, never file contents, so an `.env` read is recorded as a path-only touch. Known limit: the scrub matches credential-shaped values and known credential names. It misses a positional secret that carries no credential name and no recognisable shape.

## 6. Retention and local-only

The retention window is `DEFAULT_SESSION_RETENTION_DAYS` (30), overridden by a positive integer in `NEAT_SESSION_RETENTION_DAYS`. A session whose last activity is older than the window is not ingested, and an existing session node past the window is expired: its node and edges are dropped (`expireOldSessions`). NEAT expires its own session nodes only. It never deletes a transcript under `~/.claude` or `~/.codex`, which belong to the agent. Session nodes and edges are local only. Excluding them from any hosted snapshot push is a precondition the daemon-wiring and hosted-sync work must meet before that path carries them; nothing here touches a push path.

## 7. Sources

- Claude Code: one JSONL per session under `~/.claude/projects/<slug>/<sessionId>.jsonl` (`sessions/claude.ts`). File touches come from `tool_use` entries named Read, Edit and Write (`input.file_path`), resolved against the session's `cwd`. A relative path with no `cwd` is dropped rather than resolved against the daemon's own directory.
- Codex: current versions keep a SQLite store (`~/.codex/thread_history_*.sqlite`, `thread_items`, `item_type` including `fileChange`); older and archived sessions are `rollout-*.jsonl`. The reader for both is still to come; only Claude Code is read today.
- MCP: an agent submits its own session through the submit tool (lands in PR 2, §8).

Fixtures are synthetic, hand-written in the real shapes. A real session is never copied, trimmed or anonymised into the repo.

## 8. The read and submit surface (lands in PR 2)

- Read: "which agent sessions touched this file, and what did they do", as a REST GET and a read-only MCP tool, served from `sessionsTouchingFile` / `filesTouchedBySession` (`sessions/query.ts`). The queries are built; the surface over them is not.
- Submit: an MCP tool through which any agent submits its session. It POSTs the session to the daemon over REST; the daemon scrubs and ingests it. The MCP server calls no graph mutation method, so the no-graph-mutation invariant (mcp-tools.md) holds. The write is a session-layer write in core, the documented sibling of the connector tools' control-plane writes.
