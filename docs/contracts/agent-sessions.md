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

**What the PRs build.** PR 1 built the graph model (the session nodes and their TOUCHED edges, below), the Claude Code ingest, and the read query. PR 2 adds the read and submit surface (REST and MCP), the daemon recorder that runs the ingest when recording is on and keeps the session layer in the local graph under retention, and the hosted-snapshot exclusion §6 requires. PR 3 adds the Codex reader (§7). Each is marked below.

## 2. The node and its edges

A recorded session is one `AgentSessionNode`, `session:<agent>:<sessionId>`, built via `agentSessionId(agent, sessionId)`. `agent` is `claude-code`, `codex`, or `mcp`. The node carries the session's `gitBranch` and `title` (both credential-scrubbed), `startedAt` / `endedAt`, `messageCount`, and `touchesOutsideGraph`. No absolute path is stored: the working directory the session ran in is used only to resolve touches and is not kept on the node. Ids are constructed only through the `@neat.is/types/identity` helpers, never literals (identity.md).

A file the session touched is a `session ──TOUCHED──▶ file` edge, EXTRACTED (the edge is read deterministically from a local transcript), keyed by `extractedEdgeId`. The per-file breakdown rides in `evidence.agentActions`: which of `read` / `edited` / `wrote`, each with its tool-call count. `evidence.file` is the touched file's service-relative path; `callCount` is the total.

A touch links only to a FileNode already in the graph. A touch to a file extraction never saw is counted in `touchesOutsideGraph` and creates no edge: the layer never fabricates a FileNode (file-awareness.md, evidence is never fabricated).

This release records file grain. Symbol-grain touches (an edit's line range resolved to a SymbolNode) are a later addition.

## 3. A skipped layer

The agent-session layer sits outside every first-party query, exactly as the dependency layer does (ADR-274). `isAgentSessionNodeId` guards the same skip points as `isDependencyNodeId` (traversal, policy evaluation, incident reachability, the retire sweep, and the healthy-baseline hop distance), so divergences, root cause, blast radius, policies and incidents answer exactly as they did before the layer existed. Adding the layer moves no existing answer; the ingest adds only session nodes and TOUCHED edges and mutates nothing first-party.

## 4. Opt-in is enforced at read time

Recording is off unless the user enables it (`sessionRecordingEnabled`, fail-closed). The ingest reads that flag before it opens `~/.claude` or `~/.codex`: with recording off, no session file is read. A test proves no filesystem read happens when recording is off.

## 5. Scrub and `.env`

Every stored string (the session id, the git branch and the title) passes `redactSecretValues` (credential-scrub.ts) before it is written, and no absolute path is stored. The title additionally passes `relativizeHomePaths`, which rewrites an absolute home path to `~` so a title that quotes one carries no username. That helper is boundary-anchored and case-insensitive: it catches the Unix `/Users/<user>` and `/home/<user>` forms, `/root`, and the Windows `<drive>:\Users\<user>` form, bare or with a path tail, while a home-like segment inside a longer non-home path (`/var/Users/shared`) is left alone. Both parts of the scrub run identically whether a session is read from a transcript or submitted over MCP, through one shared helper (`scrubParsedSession`, scrub.ts). NEAT never stores `.env` contents (CLAUDE.md): the session model carries file paths and action counts, never file contents, so an `.env` read is recorded as a path-only touch. Known limit: the scrub matches credential-shaped values and known credential names; it misses a positional secret that carries no credential name and no recognisable shape.

## 6. Retention and local-only

A session whose last activity is older than the retention window is not ingested, and an existing session node past the window is expired (its node and edges are dropped; `expireOldSessions`). NEAT expires its own session nodes only; it never deletes a transcript under `~/.claude` or `~/.codex`, which belong to the agent. Session nodes and edges are local only, and they are excluded from every snapshot pushed to another daemon: `snapshotForGraph` (the push payload builder, cli-verbs.ts) drops the layer through `withoutAgentSessions` (sessions/snapshot.ts) before the push, so a recorded session reaches no remote or hosted graph. The local on-disk snapshot is written separately and keeps them. Meeting this exclusion is the precondition the daemon recorder waits on: the recorder runs only now that a session cannot leave the machine.

## 7. Sources

- Claude Code: one JSONL per session under `~/.claude/projects/<slug>/<sessionId>.jsonl`. File touches come from `tool_use` entries named Read, Edit and Write (`input.file_path`), resolved against the session's `cwd`; a relative path with no `cwd` is dropped rather than resolved against the daemon's own directory.
- Codex: current versions keep a SQLite store (`~/.codex/thread_history_*.sqlite`, `thread_items`, `item_type` including `fileChange`); older and archived sessions are `~/.codex/archived_sessions/rollout-*.jsonl`. The adapter reads both (PR 3): a session is one thread, its title from `session_index.jsonl`, its touches the `fileChange` items in the SQLite store and, best-effort, the `apply_patch` edits in the archived rollouts (the older format, whose touch shape varies by version). The SQLite store is read through `node:sqlite`, a built-in loaded by a guarded import, not a third-party dependency; on a runtime without it (Node 20, the current engine floor) the reader degrades to the rollout archives rather than failing, so a Node-20 daemon records Codex's archived sessions but not its live SQLite ones.
- MCP: an agent submits its own session through the submit tool (lands in PR 2).

Fixtures are synthetic, hand-written in the real shapes. A real session is never copied, trimmed or anonymised into the repo.

## 8. The read and submit surface (PR 2)

- Read: "which agent sessions touched this file, and what did they do", and the inverse. `GET /graph/file-sessions/:nodeId` serves `sessionsTouchingFile`, `GET /graph/session-files/:nodeId` serves `filesTouchedBySession`, and the read-only `get_file_sessions` MCP tool calls the first. Both are skip-layer reads, so they move no first-party answer; a file in the graph that no session touched answers with an empty list, not a 404.
- Submit: `submit_session`, an MCP tool through which any agent submits its own session. It POSTs the session to the daemon (`POST /graph/sessions`); the daemon validates and bounds it, scrubs it, and ingests it as the `mcp` agent (`session:mcp:<id>`, kept distinct from the daemon's own `claude-code` reader so a submission cannot impersonate a read session). The MCP server calls no graph mutation method, so the no-graph-mutation invariant (mcp-tools.md) holds; the write is a session-layer write in core, the documented sibling of the connector tools' control-plane writes.
- Both honour the opt-in: the submit route and the recorder are gated on `NEAT_RECORD_SESSIONS`, so with recording off no session is stored by any path and a read answers empty. The two tools form the opt-in `sessions` MCP family, hidden from the default surface until `NEAT_MCP_TOOLS` names it (or `all`), so the per-turn tool schema stays flat for sessions that do not record.
