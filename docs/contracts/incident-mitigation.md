---
name: incident-mitigation
description: When an incident is over, from evidence. Ledger rows group into episodes (shared trace, or the same failure key within 60 minutes). An episode is mitigated when every OBSERVED edge it failed on has carried 10 healthy spans since its last failure and nothing has failed for 10 minutes, or when the k8s poll observes its faulted workload Ready. Otherwise it is open, or unconfirmed with a reason and a side. A merge or deploy never sets it. GET /incidents/episodes serves it, computed from the ledger and the graph.
governs:
  - "packages/core/src/incident-episodes.ts"
  - "packages/core/src/episodes-push.ts"
  - "packages/types/src/incident-episodes.ts"
adr: [ADR-319, ADR-317, ADR-236, ADR-264, ADR-306, ADR-315]
enforcement: [lint, review]
---

# Incident mitigation contract

ADR-317. An incident is mitigated when the system shows it works again, never because a fix merged, deployed or an issue closed.

## 1. Episodes

The incident ledger (`errors.ndjson`) is one row per failing span or coalesced burst, not one row per incident: a single outage writes a row for each request's cascade. An **episode** groups them. Two rows belong to one episode when they share a `traceId`, or when they share a failure key (`affectedNode` plus `dependencyNode`, or `affectedNode` alone when there is none) and the later is within **60 minutes** (`EPISODE_REOPEN_MS`) of the earlier. Joining is transitive. The episode's `id` is its earliest row's `id` (ledger order breaks a tie), and `firstAt` and `lastAt` are its earliest and latest row times.

A failure that returns within the hour reopens its episode: the episode is `open` again, not a new one.

A **connector row** is one the connector path wrote, with `traceId`, `spanId` and `id` all equal (`ingest/error-events.ts`). An episode is a connector episode when every row in it is one.

## 2. Evidence on the edge

`EdgeSignal` carries two fields for this, written in `upsertObservedEdge`:

- `lastErrorAt`: the span time of the edge's latest failing observation. A failure with an earlier span time than the one held leaves it alone.
- `okSinceError`: healthy observations whose span time is after `lastErrorAt`. A failure that moves `lastErrorAt` resets it to 0. Absent until the edge first fails.

An episode's **evidence edges** are the OBSERVED edges that touch one of its nodes (each row's `affectedNode`, its `dependencyNode`, and its service's node, `serviceId(service)`, plus the env-keyed one when the row carries an env), and whose `lastErrorAt` is within `[firstAt, lastAt]`.

## 3. States

The defaults are `MITIGATION_MIN_HEALTHY_SPANS` = 10 (K) and `MITIGATION_QUIET_MS` = 10 minutes (H). For a span episode:

- `open`: the last row is less than H old.
- `mitigated`: the last row is at least H old, there is at least one evidence edge, and every evidence edge has `okSinceError` ≥ K.
- `unconfirmed`, reason `quiet`, side `repo`: the last row is at least H old, but some evidence edge has fewer than K healthy spans since it failed. The failure stopped, but too little traffic has passed to show the path works.
- `unconfirmed`, reason `no-runtime-evidence`, side `neat`: the last row is at least H old, and no edge carries the failure.

For a connector episode:

- A k8s deploy fault (`errorType` `k8s-deploy-failure`) is `mitigated` while the poll observes its workload Ready (`observedReadyReplicas` ≥ 1, the read #1488 makes), and `open` otherwise.
- Any other connector fault is `open` while its last row is under H old, then `unconfirmed`, reason `connector-cannot-confirm`, side `neat`. The connector records the fault but can't observe it clearing.

An unconfirmed episode always carries its reason and side (ADR-315's rule). An `open` or `mitigated` one carries neither.

## 4. The read

`GET /incidents/episodes` (`rest-api.md`) serves `IncidentEpisodes` (`@neat.is/types`): `{ thresholds, total, episodes }`.
- `thresholds` is `{ minHealthySpans, quietMs, reopenMs }`.
- `episodes` is newest first by `lastAt`, capped by `?limit=` (default 100, at most 500).
- `total` is the number of episodes before the cap.

Each episode carries:
- `id`, `firstAt`, `lastAt`, `rows`, `source` (`spans` or `connector`);
- `rowIds`, its first 20 ledger row ids, oldest first (ADR-319);
- `nodes` and `services`, sorted;
- `state`, plus `reason` and `side` when it is unconfirmed;
- `evidence`: `quietMs`, the time since `lastAt`, and `edges`, each `{ id, okSinceError, lastErrorAt, lastObserved }`, plus `ready` on a k8s connector episode.

The read is pure: computed from the ledger and the live graph, with nothing written. It carries no time of mitigation, because core can't know when the K-th healthy span arrived. A reader that keeps one records when it first saw `mitigated`, and keeps the state it saw, because a later failure on the same edge resets the evidence.

## 5. What never decides

A PR merging, a deploy, a closed issue or Sniper's hand-back never sets `mitigated`. A reader that joins those to an episode shows them beside the evidence.

## 6. The hosted push (ADR-319)

A hosted daemon (`NEAT_CP_URL`, `NEAT_CP_PROJECT_ID` and `NEAT_AUTH_TOKEN` set, one project) posts its project's episodes to `POST <NEAT_CP_URL>/internal/projects/<NEAT_CP_PROJECT_ID>/incidents/episodes` after each span meter flush and once at shutdown, under the daemon token.
- It sends the newest 200 that are new or whose `state`, `reason`, `side`, `lastAt` or `rows` changed since they were last accepted. The first push of a boot sends all of them.
- They go in batches whose encoded body is under 200 KB, each counted as accepted when it lands. The first batch that doesn't land stops the push, and the rest go on a later tick.
- Each carries `id`, `firstAt`, `lastAt`, `rows`, `source`, `state`, `reason` and `side` when unconfirmed, `services` (at most 20), `nodes` (at most 50) and `rowIds` (at most 20). Never evidence edges, messages or attributes.
- A failure, a 404 or a 401 backs off as the meter push does, on its own clock. The shutdown push ignores the backoff and keeps all its batches within one 3-second deadline.
