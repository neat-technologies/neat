---
name: agent-sessions
description: Agent coding sessions are a graph source. A recorded session is one AgentSessionNode (session:<agent>:<sessionId>) linked to the files it touched by session→file TOUCHED edges carrying read/edited/wrote counts. The layer is opt-in (read-time gate), credential-scrubbed, local only, retention-limited, and excluded from every first-party query exactly like the dependency layer, so adding it moves no existing answer.
governs:
  - "packages/core/src/sessions/**"
  - "packages/types/src/nodes.ts"
  - "packages/types/src/identity.ts"
  - "packages/types/src/constants.ts"
  - "packages/types/src/edges.ts"
  - "packages/types/src/sessions.ts"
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

On main, the graph model, the Claude Code and Codex readers, the ingest and the read queries are built; the daemon recorder (`packages/core/src/sessions/recorder-loop.ts`) calls `recordAgentSessions`, and the REST routes and MCP tools are built. The transcript store is not built.

## 2. The node and its edges

A recorded session is one `AgentSessionNode`, `session:<agent>:<sessionId>`, built via `agentSessionId(agent, sessionId)`. `agent` is `claude-code`, `codex`, or `mcp`. The node carries the session's `gitBranch` and `title` (both credential-scrubbed), `startedAt` / `endedAt`, `messageCount`, and `touchesOutsideGraph`. No absolute path is stored: the working directory the session ran in is used only to resolve touches and is not kept on the node. Ids are constructed only through the `@neat.is/types/identity` helpers, never literals (identity.md).

A file the session touched is a `session ──TOUCHED──▶ file` edge, EXTRACTED (the edge is read deterministically from a local transcript), keyed by `extractedEdgeId`. The per-file breakdown rides in `evidence.agentActions`: which of `read` / `edited` / `wrote`, each with its tool-call count. `evidence.file` is the touched file's service-relative path; `callCount` is the total.

A touch links only to a FileNode already in the graph. A touch to a file extraction never saw is counted in `touchesOutsideGraph` and creates no edge: the layer never fabricates a FileNode (file-awareness.md, evidence is never fabricated).

This release records file grain. Symbol-grain touches (an edit's line range resolved to a SymbolNode) are a later addition.

## 3. A skipped layer

The agent-session layer sits outside every first-party query, exactly as the dependency layer does (ADR-274). `isAgentSessionNodeId` guards the same skip points as `isDependencyNodeId` (traversal, policy evaluation, incident reachability, the retire sweep, and the healthy-baseline hop distance), so divergences, root cause, blast radius, policies and incidents answer exactly as they did before the layer existed. Adding the layer moves no existing answer; the ingest adds only session nodes and TOUCHED edges and mutates nothing first-party.

## 4. Opt-in is enforced at read time

Recording is off unless the user enables it (`sessionRecordingEnabled`, fail-closed). The ingest reads that flag before it opens `~/.claude` or `~/.codex`: with recording off, no session file is read. A test proves no filesystem read happens when recording is off.

On main, the flag is `NEAT_RECORD_SESSIONS`, on only for `1`, `true` or `on` (packages/core/src/sessions/config.ts:12).

## 5. Scrub and `.env`

Every stored string (the session id, the git branch and the title) passes the full session scrub (`scrubSessionString`, scrub.ts) before it is written, and no absolute path is stored. The full scrub is the credential value redaction (`redactSecretValues`, credential-scrub.ts), then `redactEmails`, which replaces an email address with `[email]`, then `relativizeHomePaths`, which rewrites an absolute home path to `~` so a string that quotes one carries no username. All three run on every stored string, not only the title: a branch or an id can carry a username or an address as easily as a title can. The home-path helper is boundary-anchored and case-insensitive: it catches the Unix `/Users/<user>` and `/home/<user>` forms, `/root`, and the Windows `<drive>:\Users\<user>` form, bare or with a path tail, and the same homes inside a URL (`vscode://file/Users/<user>/...`, `file:///C:/Users/<user>/...`, or percent-encoded into a query), while a home-like segment inside a longer non-home path (`/var/Users/shared`) is left alone. The scrub runs at the one place a session node is written (`ingestSession` calls `scrubParsedSession`), so it runs identically whether a session is read from a transcript or submitted over MCP, and a source that forgets to scrub still stores nothing raw. The email redaction is session-only: an email is not a credential, so the ledgers and edge snippets the value scrub serves are unchanged. NEAT never stores `.env` contents (CLAUDE.md): the session model carries file paths and action counts, never file contents, so an `.env` read is recorded as a path-only touch. Known limit: the scrub matches credential-shaped values and known credential names; it misses a positional secret that carries no credential name and no recognisable shape.

**Timestamps.** `startedAt` and `endedAt` are stored as canonical UTC ISO strings, so the retention cutoff compares like with like. A submission must send ISO 8601 with a time and a zone or it is refused (400). A timestamp in the future is clamped to the moment NEAT recorded the session, so a session cannot push its own expiry out of the window, and a session with no usable timestamp is stamped as ending at that moment, so retention still applies to it.

## 6. Retention and local-only

A session whose last activity is older than the retention window is not ingested, and an existing session node past the window is expired (its node and edges are dropped; `expireOldSessions`). NEAT expires its own session nodes only; it never deletes a transcript under `~/.claude` or `~/.codex`, which belong to the agent. Session nodes and edges are local only, and they never travel with a snapshot:

- **Not in graph.json.** `saveGraphToDisk` splits the layer off (`splitAgentSessionLayer`, persist.ts) and writes it to its own file beside the snapshot, `<snapshot>.agent-sessions.json` (`graph.agent-sessions.json` for the default project), with owner-only permissions. graph.json sits in `neat-out/`, where it can be pushed, copied or mounted into a hosted volume; the session file is read by nothing but `loadGraphFromDisk`, and only when the daemon asks for the layer, which it does only with recording on. A graph.json written before the split has any session nodes dropped on load and is saved back clean.
- **Not in a push.** `snapshotForGraph` (the push payload builder, cli-verbs.ts) drops the layer through `withoutAgentSessions` (sessions/snapshot.ts) before the push, so a recorded session reaches no remote or hosted graph.
- **Never on public read.** A public-read daemon (`NEAT_PUBLIC_READ`) never records: `sessionRecordingEnabled` is false there whatever `NEAT_RECORD_SESSIONS` says, so the layer is never built and no anonymous GET can serve it. As a second guard, a daemon built with public read on serves no session data from any route: the two session reads answer empty, `GET /graph` and `GET /graph/edges/:id` leave the layer out, and `GET /graph/node/:id` answers 404 for a session node.

Meeting these exclusions is the precondition the daemon recorder waits on: the recorder runs only now that a session cannot leave the machine. Known limit: with recording off, the session file is neither read nor rewritten, so sessions recorded earlier stay in it until recording is turned back on (when expiry runs on the next pass) or the user deletes the file.

On main, the window is 30 days unless `NEAT_SESSION_RETENTION_DAYS` holds a positive integer (packages/core/src/sessions/config.ts:21).

## 7. Sources

- Claude Code: one JSONL per session under `~/.claude/projects/<slug>/<sessionId>.jsonl`. File touches come from `tool_use` entries named Read, Edit and Write (`input.file_path`), resolved against the session's `cwd`; a relative path with no `cwd` is dropped rather than resolved against the daemon's own directory.
- Codex: current versions keep a SQLite store (`~/.codex/thread_history_*.sqlite`, `thread_items`, `item_type` including `fileChange`); older and archived sessions are `~/.codex/archived_sessions/rollout-*.jsonl`. The adapter reads both (PR 3): a session is one thread, its title from `session_index.jsonl`, its touches the `fileChange` items in the SQLite store and, best-effort, the `apply_patch` edits in the archived rollouts (the older format, whose touch shape varies by version). From the SQLite store it reads only per-thread summaries (first and last item time, message count, computed in SQL) and the `fileChange` rows, never a message body. The store is read through `node:sqlite`, a built-in loaded by a guarded import, not a third-party dependency; on a runtime without it (Node 20, the current engine floor) the reader degrades to the rollout archives rather than failing, so a Node-20 daemon records Codex's archived sessions but not its live SQLite ones.
- MCP: an agent submits its own session through the submit tool (lands in PR 2).

Fixtures are synthetic, hand-written in the real shapes. A real session is never copied, trimmed or anonymised into the repo.

## 8. The read and submit surface (PR 2)

- Read: "which agent sessions touched this file, and what did they do", and the inverse. `GET /graph/file-sessions/:nodeId` serves `sessionsTouchingFile`, `GET /graph/session-files/:nodeId` serves `filesTouchedBySession`, and the read-only `get_file_sessions` MCP tool calls the first. Both are skip-layer reads, so they move no first-party answer; a file in the graph that no session touched answers with an empty list, not a 404.
- Submit: `submit_session`, an MCP tool through which any agent submits its own session. It POSTs the session to the daemon (`POST /graph/sessions`); the daemon validates and bounds it, scrubs it, and ingests it as the `mcp` agent (`session:mcp:<id>`, kept distinct from the daemon's own `claude-code` reader so a submission cannot impersonate a read session). The MCP server calls no graph mutation method, so the no-graph-mutation invariant (mcp-tools.md) holds; the write is a session-layer write in core, the documented sibling of the connector tools' control-plane writes.
- Both honour the opt-in: the submit route and the recorder are gated on `NEAT_RECORD_SESSIONS`, so with recording off no session is stored by any path, and every session read answers the empty list (`{ count: 0, sessions: [] }` or `{ count: 0, files: [] }`) without looking the node up. The wire shapes (`SubmittedSessionSchema`, the two read answers) live in `@neat.is/types` (sessions.ts), so the route validates the body against the same schema the MCP tool advertises. The two tools form the opt-in `sessions` MCP family, hidden from the default surface until `NEAT_MCP_TOOLS` names it (or `all`), so the per-turn tool schema stays flat for sessions that do not record.
