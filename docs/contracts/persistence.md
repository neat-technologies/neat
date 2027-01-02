---
name: persistence
description: Snapshot at <projectDir>/neat-out/graph.json. SCHEMA_VERSION bumps on shape change only. Forward-only migrations. Append-only ndjson sidecars (errors, stale-events, policy-violations, baselines). Healthy baselines keyed on the healthy event, content-addressed object specs.
governs:
  - "packages/core/src/persist.ts"
  - "packages/core/src/healthy-baseline.ts"
  - "packages/core/src/extraction-ledger.ts"
  - "packages/core/src/gate-runs.ts"
adr: [ADR-041, ADR-017, ADR-019, ADR-026, ADR-031, ADR-068, ADR-074, ADR-270, ADR-280, ADR-302]
enforcement: [lint, review]
---

# Persistence contract

Governs `packages/core/src/persist.ts`.

## Snapshot location

Default project: `<scanPath>/neat-out/graph.json` per ADR-017.

Named projects: `~/.neat/projects/<name>/graph.json` per ADR-026.

On main, a named project's snapshot is `<name>.json` in the same `neat-out/` directory, with sidecars named `errors.<name>.ndjson`, `stale-events.<name>.ndjson` and so on (`pathsForProject`, `packages/core/src/projects.ts:34-56`).

## Schema versioning

`SCHEMA_VERSION = 11` today. Migration chain:

On main, `SCHEMA_VERSION` is 12 (`packages/core/src/persist.ts:20`): v11 → v12 adds `AgentSessionNode` and the optional `agentActions` on a session→file `TOUCHED` edge (ADR-287), a version-only bump (`migrateV11ToV12`, `persist.ts:520-540`). It is now 13: v12 → v13 adds `WorkflowNode` and the `workflow-step` symbol kind (ADR-293), also a version-only bump (`migrateV12ToV13`). It is now 14: v13 → v14 moves the runs of a shared workspace file onto that file (below).

- **v1 → v2** removed `pgDriverVersion` from ServiceNode (ADR-019); compat traversal reads `dependencies[driver]` instead.
- **v2 → v3** narrowed the provenance enum to four settled values (ADR-068); any edge still carrying the pre-v0.3.5 `FRONTIER` provenance literal is rewritten to OBSERVED on load and re-keyed to the OBSERVED edge-id wire format.
- **v3 → v4** added the ServiceNode env discriminator (ADR-074); the v4 wire format is a superset of v3, so the env-less `service:<name>` form reads as `env='unknown'` and the migration is a version-only bump.
- **v4 → v5** added `SymbolNode` to the node union (ADR-158); the v5 wire format is a superset of v4, so `migrateV4ToV5` is a version-only bump: an older snapshot carries no symbols and re-extraction mints them on the next pass.
- **v5 → v6** added column grain to a table InfraNode (ADR-157); `migrateV5ToV6` backfills `columns: []` on every table node so a loaded snapshot reads present-and-empty rather than absent.
- **v6 → v7** added `ServerActionNode` to the node union (ADR-168); the v7 wire format is a superset of v6, so `migrateV6ToV7` is a version-only bump: an older snapshot carries no Server Actions and re-extraction mints them on the next pass.
- **v7 → v8** added `DependencyNode` to the node union and the optional `dependency` facts on an edge (ADR-274); the v8 wire format is a superset of v7, so `migrateV7ToV8` is a version-only bump. An older snapshot carries no dependencies, and the next extract pass mints them from the lockfile.
- **v8 → v9** keyed a networked DatabaseNode on engine and host (ADR-276). `migrateV8ToV9` re-keys every `database:<host>` node to `database:<engine>:<host>` and re-points its edges.
- **v9 → v10** added `declaredBy` to every static node and EXTRACTED edge (#1729, #1698 slice zero). `migrateV9ToV10` seeds each FileNode's `declaredBy` from its ADR-233 `source`, the one owner a v9 snapshot records. Every other element's declarers stay absent, which reads as unknown, until the next pass that names a source stamps them.
- **v10 → v11** put the environment on runtime evidence instead of on a service's identity (ADR-280). `migrateV10ToV11` folds each env-tagged OTel ServiceNode twin into the extracted ServiceNode of the same name (case-insensitive), re-pointing its OBSERVED, INFERRED and STALE edges and re-keying them with the twin's normalised environment (`OBSERVED@<env>`), merging into an edge already at that id (counters add, the later `lastObserved` wins). An OTel-only ServiceNode whose `env` is not normalised moves to its normalised id. Every other edge keeps its id: an OBSERVED edge with no environment is already the `unknown` edge. Idempotent. Incidents are not rewritten; one with no `env` reads as `unknown` ([env-dimension.md](./env-dimension.md) §5).
- **v13 → v14** moved the runs of another workspace package's file onto that file (#2647). `migrateV13ToV14` (`workspace-file-migration.ts`) takes each observed-only FileNode that an app kept under the machine's path (`file:a:repo/packages/b/src/x.ts`) and, where ingest's own rule (`identity/workspace-file.ts`) names another package's static file, does what ingest now does:
  - its runtime edges move to that file, with the app as `ranBy`, and its `CONTAINS` becomes the `ran` link;
  - edges that turn out to be one are merged: counts, errors and latency buckets add up, the earliest `firstObserved` and the latest `lastObserved` are kept (an unknown start stays unknown), a live edge wins over a quiet one, and the latest failure is the one shown;
  - the file records the app in `runtimeServices` and its former ids in `movedFrom`, and the old node goes.

  The edges stay on the file even when they name a line: one edge can hold calls from several functions. A file that two service nodes own, and a one-segment package folder (`utils`), are left as they are, since v13 didn't record where the repository sat in the app's paths. Idempotent.
  - **Incidents** stay as written in `errors.ndjson`. Wherever a snapshot is loaded, `followMovedFiles` gives the ledger's two readers (`readErrorEvents`, `readErrorEventById`) the former ids, and they return such an incident on the file it belongs to now. Stale-event and policy records keep the ids they were written with.
  - **Why this is a version, not growth:** the id grammar changed. A v13 NEAT reads `OBSERVED~<service>` as a declared edge, which would hide true warnings and invent declarations. So it must refuse the file.
  - **Going back to a v13 NEAT needs a fresh scan,** and the runtime history in the snapshot is lost to it. Keep a copy of the snapshot from before the upgrade to be able to return to it.

**Schema growth (ADR-031) does not bump the version.** Adding optional fields → snapshot regenerates, version stays. Only **shape changes** bump the version. Each shape change adds a `migrate_vN_to_vN+1` function and bumps the constant.

## Forward-only migrations

Old snapshots load cleanly into the new schema. New snapshots cannot be loaded by old code: intentional.

That holds at both entry points, through one function: `migrateSnapshot` runs the chain for a snapshot read off disk (`loadGraphFromDisk`) and for one pushed over `POST /snapshot` by `neat sync --to`. A push from an older CLI is brought forward and applied; a push newer than the daemon is refused with its version named, since there is nothing to migrate down to. The push route used to compare versions for exact equality, so every bump made every already-published CLI's `sync --to` answer 400 until the user upgraded (#1307).

## Credential scrub on load

The free text an edge carries, `evidence.snippet` (a source line) and `signal.lastError.message` (a span's failure message), is scrubbed by its producer as it is written (`snippet()`, `buildEdgeErrorExemplar`). `migrateSnapshot` applies the same value redaction (`scrubEdgeText` in `credential-scrub.ts`, no second pattern set) to every edge of every snapshot it reads, so an edge written before the producers scrubbed is clean in memory after a disk load or a `POST /snapshot` push (#1759). When a disk load scrubs anything, `loadGraphFromDisk` saves the snapshot back at once so the file at rest is clean too; a clean snapshot is not rewritten. The scrub is not a shape change and does not bump `SCHEMA_VERSION`. Because every pattern is idempotent and a load re-scrubs, a pattern added to `credential-scrub.ts` later (#1769) cleans snapshots already at rest on their next load, with no migration.

## Lifecycle

- **Loaded once at startup.** `loadGraphFromDisk` runs in `server.ts` / `watch.ts` boot.

  On main, `daemon.ts` also loads each project slot's snapshot (`packages/core/src/daemon.ts:637`).
- **Persisted on interval + shutdown.** `startPersistLoop` ticks every 60s (configurable) and saves on `SIGTERM` / `SIGINT`.
- **A tick writes only what changed (#2011).** It saves when the graph has changed since the last save to that path, or when the file that save left is no longer the one on disk (removed, or rewritten by another process such as `neat init`). Otherwise it writes nothing. "Changed" is the graph's mutation count (`mutationCount`, [ref-views.md](./ref-views.md) §5.2), read in the same synchronous step as the export, so a change made while a save is being written is saved on the next tick. Any save to the path counts, including a durable graph write. The first tick after a start always saves, a failed save is tried again on the next tick, and the signal handler and the daemon's shutdown flush save unconditionally. One tick runs at a time: a tick that fires while the last is still saving does nothing, and a tick waits for a save already under way to the path before it decides.

- **The daemon's shutdown save comes first (neat-infra#686).** `stop()` in `daemon.ts` closes its listeners and applies the spans the OTLP receiver already accepted, then saves each active project's graph, then writes the final-save marker below, then does everything that can be slow and adds nothing to the graph (the span meter flush, the control-plane pushes). Closing the listeners and applying the accepted spans share one deadline, `STOP_CLOSE_TIMEOUT_MS` (2 s) from the start of `stop()`: a response still open past it is ended, and spans still pending when it passes are dropped with one log line, so neither a slow read nor a stuck span handler can hold the save back, and the save starts about 2 s after SIGTERM at worst.
- **The control-plane pushes come after the marker and can be cut off.** Each of the two pushes is bounded at `SHUTDOWN_PUSH_TIMEOUT_MS` (3 s), so close, flush, save and both pushes together can run past Cloud Run's 10 s SIGTERM grace, and SIGKILL can end a push part way. That loses at most the last span-meter and episode deltas, never the graph: the save and its marker have already landed.
- **A failed shutdown save is logged.** When a project's shutdown save, or the marker write after it, fails, `stop()` logs one line naming the graph file and which step failed (no graph contents), and writes no marker. The sidecar's "did not mark" line alone cannot tell a failed save from a slow daemon.
- **Beside a sidecar, the save is marked final.** A hosted daemon (one handed `NEAT_INCIDENT_DURABLE_TOKEN`, which the tenant template sets only with a snapshot sidecar) writes `<outPath>.final-save` after each project's shutdown save has landed, and removes it when it loads that project. So the file existing means the graph file is final and no daemon has started on it since. The sidecar's last backup waits for it (neat-infra `snapshot-backup` contract, rule 11). The marker is written to a temporary name and renamed, holds `{ at, pid }` for a person reading it, and is never read by NEAT itself. A save that failed leaves no marker. A daemon with no sidecar writes none.

Nothing else reads `graph.json` per Rule 6.

## Durable hosted tenants (ADR-302)

On a durable hosted tenant (`NEAT_GRAPH_DURABLE=1`, set by the tenant template only where the snapshot sidecar serves `/graph-commit`), a graph write is committed before it is acknowledged:
- `POST /snapshot` and `POST /graph/scan` save `graph.json` and ask the sidecar to commit it (`durable-graph.ts`), and they answer only on its 204.
- A refused commit, an unreachable sidecar, a failed save or a missing sidecar token answers 503 with `Retry-After`, never an acknowledgement. After a new revision has claimed the archive, that is every graph write the old instance takes.
- Saves to one path run one at a time, so the periodic save and a graph write never interleave in `<outPath>.tmp`.
- State the daemon derives on its own stays on the periodic cycle and can lose up to one cycle.

Without the flag nothing changes.

## The agent-session file (ADR-287)

The agent-session layer never enters `graph.json` ([`agent-sessions.md`](./agent-sessions.md) §6). `saveGraphToDisk` splits it off (`splitAgentSessionLayer`) and writes it to its own file beside the snapshot, `<snapshot>.agent-sessions.json` (`graph.agent-sessions.json` for the default project), atomically and with owner-only permissions. A graph that never held the layer leaves an existing file alone, so a fresh extract or a CLI run does not wipe it. `loadGraphFromDisk` reads it back only when the caller passes `agentSessions: true`, which the daemon does only with recording on; it takes back only AgentSessionNodes and their TOUCHED edges, and an edge whose file is no longer in the graph is dropped. Like `env-hash.key`, it is not a sidecar and nothing syncs it. A `graph.json` written before the split has its session nodes dropped on load and is saved back without them. Not a shape change; `SCHEMA_VERSION` is unchanged.

## Append-only ndjson sidecars

- `errors.ndjson`: ErrorEvents.
- `stale-events.ndjson`: STALE transitions per ADR-024.
- `policy-violations.ndjson`: policy violations (v0.2.4).
- `findings.ndjson`: the first time a qualifying finding is present at a commit, and when it clears (ADR-279, [`finding-triggers.md`](./finding-triggers.md)). Bounded: at 16 MiB or 10,000 rows the rows of the oldest commits are dropped.
- `extractions.ndjson`: one row per extraction pass, `{ at, project, fileCount, nodesAdded, edgesAdded, nodesRemoved, edgesRemoved }`, written by the daemon slot from its project's `extraction-complete` events (`extraction-ledger.ts`), so the project feed (`GET /feed`) has pass history on a cold load. Counts only. Bounded: past 1,000 rows the oldest are dropped, through a temp file and a rename. A reader refuses a ledger over 1 MiB or with a row the schema rejects.
- `gate-runs.ndjson`: one `GateRunRecord` per `neat gate` run posted to the daemon (`POST /gate/runs`, ADR-282 decision 8), so `GET /gate/verdict` can serve the latest (`gate-runs.ts`). A row holds the verdict, the base and head shas, when it ran, and the gate providers' evidence. Bounded: a row past 256 KiB is refused. Appends to one ledger are serialized in the daemon, and an append never re-reads the ledger. Once the ledger is past 1,000 rows plus 100 rows of slack, or past 32 MiB, it is trimmed to the newest rows within both bounds. The latest row is read from the ledger's tail.
- `sessions.ndjson`: the Recon sequence ledger ([`recon-flows.md`](./recon-flows.md) §2), one row per served request carrying an OTel `session.id` whose path matched a route: `{ session, method, route, statusClass, time, env }`, the session as a salted hash (`ingest/session-sequence.ts`). Bounded by that contract's caps (7 days, 200 rows a session, 10,000 sessions an environment, the ones held longest kept): the reconciliation sweep rewrites the file within them, never the ingest path. Its salt is not beside it: it lives in NEAT home at `salts/sessions.<project>.salt` (§1), 32 random bytes as hex, mode 0600, made once, so a copy of `neat-out/` never carries the salt with the hashes. Nothing syncs it.
- `external-qa-runs.ndjson`: one row per QA run made outside NEAT and posted to `POST /recon/external-runs` ([`recon-external-runs.md`](./recon-external-runs.md)): the scrubbed run and when it arrived. A run past 256 KiB is refused. Past 500 rows or 4 MiB the oldest are dropped. On a durable hosted tenant the snapshot sidecar archives it beside the graph, and a post is acknowledged only once that is committed.

Every sidecar is written append-only: a writer adds rows and never edits one in place. Most are never trimmed: `errors.ndjson`, `stale-events.ndjson` and `policy-violations.ndjson` have no deletion or rotation, and only the credential scrub at rest rewrites one of them (below). Five are bounded, and drop their oldest rows when past the bound, always through a temp file and a rename so a crash leaves the previous ledger whole: `findings.ndjson`, `gate-runs.ndjson`, `extractions.ndjson`, `sessions.ndjson` and `external-qa-runs.ndjson`, each as its entry above describes. External archival is fine.

**The scrub at rest replaces `errors.ndjson` without losing or changing a record.** The daemon rewrites it once per `LEDGER_SCRUB_VERSION` when a slot starts (`ledger-scrub.ts`), before that slot takes spans.
- A line ends at `\n` and nothing else, and a line with nothing to scrub is copied as its own bytes.
- An append never waits for the rewrite. `neat init` and `neat watch` append from processes of their own, so one can land in the file being replaced: the rewrite takes in what was appended while it read, renames, and then looks at the replaced file for another second, beside the daemon's start, and copies what still arrived onto the new one. Such a record can stand after a later one.
- One process rewrites a ledger at a time. Each makes its copy, `errors.ndjson.scrub-<pid>-<random>.tmp`, before it looks for another's, so of two at least one sees the other. It gives up when that process runs. Otherwise it removes the copy, and if its owner runs after all (another container on the same volume), that rename fails. Whichever loses leaves the ledger alone, and the next start tries again.
- A rewrite that fails for any reason leaves the ledger as it was, removes its own copy, and never stops the daemon from starting; the next start tries again. A copy left by a rewrite that was killed is removed at the next start, by exact name, once its process is gone or nothing has written to it for an hour.

## The span meter file (ADR-316)

`span-meter.json` (`span-meter.<project>.json` for a named project) in `neat-out/` holds the span meter's counts: `{ boots: [{ bootId, days: [{ day, spans }] }] }`, the current boot first. Counts only. The daemon writes it whole every 60 seconds and at shutdown, through a temp file and a rename, and reads it back when the project's slot starts. A file it can't parse reads as no earlier boots. A file it can't read for any reason but its absence is logged and left alone: no flush writes it until a later read succeeds. Flushes run one at a time, each through its own temp file, so an earlier flush never lands after a later one. Bounded: 35 days per boot and 16 boots. It isn't an append-only sidecar, and nothing syncs it: a hosted reader collects the counts over `GET /usage/spans`.

## Healthy baselines (ADR-270)

What the system's declared objects looked like the last time it was healthy, so a card can say what changed since. Written by `healthy-baseline.ts` after each Kubernetes poll, beside the incident ledger:

- `baselines.ndjson`: one manifest per baseline, append-only like the other sidecars, `{ takenAt, objects: { <id>: { node, hash } }, flags: { <id>: hash }, erroringEdges: [edgeId] }`. Object ids are `k8s:<kind>/<namespace>/<name>`, the identity a fingerprinting watch keys on too. A few KB each.
- `baselines/objects/<hash>.json`: one file per distinct object spec or flag state, content-addressed by its `specHash`, written once. An unchanged object costs nothing on the next baseline.

- `env-hash.key`: the project's env-hash salt (ADR-266 amendment), 32 random bytes as hex, mode 0600. It keys the `valueHash` on literal env entries, so the snapshot and the baselines carry hashes that only tell same from different. It also keys ConfigMap data hashes (`hmac:<16 hex>` per key, ADR-270 amendment). It is not a sidecar: nothing reads it but the k8s leg and the baseline reader, it is never in `graph.json` or a baseline, and nothing syncs it. A baseline written before the file is never a base for `/graph/changes`, since it hashed values another way; deleting the file therefore drops every earlier baseline as a base.

**When one is written.** The system is healthy when every workload the poll read is Ready (the poll carries no deploy-fault incident) and no node has begun failing since the last baseline and is still failing (its latest incident within five minutes). Healthy must hold over at least two consecutive polls of the same state and `NEAT_BASELINE_HOLD_MS` (default 30 s); a poll whose objects differ from the last starts the hold again, so a changed spec becomes the baseline only after it has itself been healthy that long. A new manifest is appended only when its objects, flags or erroring edges differ from the last. The baseline rolls: a legitimate deploy becomes the new healthy state. Production can raise the hold to minutes to ride out a slow rollout; the default is short because a SREGym attempt goes from Ready to an injected fault in about a minute.

**The invariant.** A reader picks the latest baseline written before the failure's onset (`GET /graph/changes?at=`). A baseline written after the onset is never the base, whatever was healthy by Kubernetes then.

**What is kept.** Each object's `observedSpec` exactly as the connector stamps it, so the baseline never holds anything the node may not (no env values, #1503; redaction per ADR-237); ConfigMap data as key → hash, never a value; Secrets not at all; flag definitions as the store serves them. No ledger of every poll and no rotation: the manifest only grows when the healthy state changes. This is the first step of time as an axis (#1475): snapshots keyed on the healthy event.

Graph snapshots and baselines are separate. `graph.json` is still read only by the persist path (Rule 6); a baseline is read only by `healthy-baseline.ts`.

## Multi-project isolation

`Map<string, NeatGraph>` keyed by project name. Each project has its own `graph.json` and ndjson sidecars.

Full rationale: [ADR-041](../decisions.md#adr-041--persistence-contract).
