---
name: lifecycle
description: When nodes and edges are created, transition, get rewritten, or retire. Authority over each transition is locked to one module.
governs:
  - "packages/core/src/ingest.ts"
  - "packages/core/src/extract/index.ts"
  - "packages/core/src/watch.ts"
  - "packages/core/src/persist.ts"
  - "packages/core/src/traverse.ts"
  - "packages/core/src/api.ts"
  - "packages/mcp/src/**"
adr: [ADR-030, ADR-024, ADR-023, ADR-093, ADR-094, ADR-158, ADR-233, ADR-310]
enforcement: [lint, review]
---

# Lifecycle contract

When does a node enter the graph. When does it transition. When does it leave. Same for edges. The graph is mutated by exactly two modules: every other module is read-only.

## Mutation authority

```
ingest.ts          — OBSERVED, INFERRED, FRONTIER edges; FRONTIER nodes;
                     OBSERVED ↔ STALE transitions; FrontierNode promotion;
                     edge rewrite during promotion; the OBSERVED symbol landing
                     (auto-created discoveredVia:'otel' SymbolNodes + their
                     OBSERVED file ──CONTAINS──▶ symbol edge, ADR-158).
extract/*          — Static (EXTRACTED) nodes and edges only, including
                     discoveredVia:'static' SymbolNodes and their file
                     ──CONTAINS──▶ symbol edges (extract/symbols.ts, ADR-158).
extract/index.ts   — triggers promoteFrontierNodes after extract pass.
watch.ts           — triggers promoteFrontierNodes + staleness loop on tick.
```

**Every other module is read-only.** `traverse.ts`, `compat.ts`, `persist.ts` (except snapshot load/save), `api.ts`, and all of `packages/mcp/` must not call `addNode`, `addEdge*`, `dropNode`, `dropEdge`, `replaceEdgeAttributes`, or `replaceNodeAttributes`.

On main, the contract test also forbids `addEdgeWithKey`, `addDirectedEdge*`, `mergeEdgeAttributes` and `mergeNodeAttributes`, and allows the `packages/core/src/ingest/` modules beside `ingest.ts` (`packages/core/test/audits/contracts.test.ts:384-418`). Several ingest functions live in `ingest/` (`upsertObservedEdge`, `upsertInferredEdge` in `ingest/edges.ts`; `stageFrontierEdge`, `promoteFrontierEdges` in `ingest/frontier.ts`).

## Node lifecycle

| Stage | Owner | Trigger |
|-------|-------|---------|
| **Created (typed)** | `extract/{services,databases,configs,infra}` | static analysis on `init` or on a `watch` re-extract pass |
| **Created (symbol, static)** | `extract/symbols.ts` | static analysis: one `SymbolNode` per definition, `discoveredVia:'static'`, owned by its file via `CONTAINS` (ADR-158) |
| **Created (auto)** | `ingest.ts` `handleSpan` | OTel span for unseen `service.name` (queued under #134) |
| **Created (symbol, auto)** | `ingest.ts` `handleSpan` | an OBSERVED call site lands where static produced no symbol: mints a `discoveredVia:'otel'` `SymbolNode` (missing-extracted at symbol grain, ADR-158) |
| **Created (frontier)** | `ingest.ts` `handleSpan` | OTel resolves a peer host that doesn't match any known service or database |
| **Promoted** | `ingest.ts` `promoteFrontierNodes` | a FrontierNode's `host` matches a known service alias |
| **Retired (frontier-on-promote)** | `ingest.ts` `promoteFrontierNodes` | atomic with promotion |
| **Retired (ghost cleanup)** | `watch.ts` (queued under #140) | source file disappears between extract passes: within the retiring pass's own source only (ADR-233) |

On main, auto-creation (#134) ships (`ensureServiceNode`, `packages/core/src/ingest/service.ts:231`). Ghost cleanup (#140) lives in `packages/core/src/extract/retire.ts` (`retireExtractedEdgesByMissingFile` on an extract pass, `retireEdgesByFile` called from `watch.ts`). There is no `upsertFrontierEdge`: FRONTIER edges are written by `stageFrontierEdge` (`packages/core/src/ingest/frontier.ts:27`), and an unresolved peer gets an OBSERVED edge to its FrontierNode (ADR-068).

Auto-created and static-extracted nodes **merge by id**. Static fields (language, version, dependencies) override auto-created fields. OTel-derived fields (lastObserved on associated edges) survive untouched. This holds one grain finer for symbols (ADR-158): an ingest-minted `discoveredVia:'otel'` `SymbolNode` is a static-first inventory node the extractor missed, so when a later extract pass produces the same symbol its `discoveredVia:'static'` fields override, the observed placeholder is the missing-extracted signal, not a competing source of truth.

FrontierNode promotion is **atomic per node**: a FrontierNode never persists in a partial state. Its incident edges are rewritten and the node itself is dropped in one synchronous pass.

## Edge lifecycle

| Stage | Owner | Trigger |
|-------|-------|---------|
| **Created (EXTRACTED)** | `extract/*` | static analysis |
| **Created (OBSERVED)** | `ingest.ts` `upsertObservedEdge` | OTel cross-service span; both endpoints must exist (returns null otherwise: see #134) |
| **Created (INFERRED)** | `ingest.ts` `upsertInferredEdge` | trace stitcher, depth ≤ 2 from an error span |
| **Created (FRONTIER)** | `ingest.ts` `upsertFrontierEdge` | OTel peer host doesn't match any known node |
| **Updated (OBSERVED)** | `ingest.ts` `upsertObservedEdge` | repeat span on existing edge id; refreshes `lastObserved`, increments `callCount` |
| **OBSERVED → STALE** | `ingest.ts` `markStaleEdges` | background `setInterval` (default 60s); per-edge-type thresholds (ADR-024); transition is in place: id stays the same |
| **STALE → OBSERVED (resurrection)** | `ingest.ts` `upsertObservedEdge` | implicit on next span arrival; same edge id, attributes overwritten |
| **FRONTIER → OBSERVED** | `ingest.ts` `rebuildEdge` (during promotion) | only via FrontierNode promotion; never standalone |
| **Retired (rewrite-on-promote)** | `ingest.ts` `rewireFrontierEdges` | edges incident to a promoted FrontierNode are dropped and rebuilt under the typed-node id |
| **Retired (ghost cleanup)** | `watch.ts` (queued under #140) | source file edited or removed; EXTRACTED edges keyed to the file are dropped, within the retiring pass's own source (ADR-233) |

## Transition rules (binding)

- **A pass that found no source retires nothing (#1291).** Ghost cleanup reads a file's absence under the pass's scan root as the file being gone. That inference holds only when the root is where the graph's source lives, so a full extraction pass that discovers no service under its root runs no ghost sweep at all: every EXTRACTED edge and FileNode already in the graph stays. The case it exists for is a graph loaded from a snapshot and then booted against a root whose source hasn't arrived: a hosted tenant before its bound repos are synced, a checkout not yet mounted. The next pass over a root that does hold source sweeps as usual and retires what is really gone, including files deleted while nothing was watching. The cost is accepted: emptying a project's source directory entirely no longer clears its EXTRACTED layer on the next pass. A scan root that owns n8n workflow exports itself (no manifest anywhere, ADR-293 decision 3) counts as source: the pass sweeps as usual.

- **STALE → OBSERVED is implicit.** No explicit "resurrect" function exists. A new span hitting a STALE edge re-runs `upsertObservedEdge`, which overwrites `provenance` to `OBSERVED` and `confidence` to `1.0` because the OBSERVED id and the post-STALE id are the same string.

  On main, the resurrected edge's `confidence` is re-graded from its signal block (ADR-066), not set to `1.0`; the contract test asserts it lands above STALE's 0.3 floor (`packages/core/src/ingest/edges.ts:137`, `packages/core/test/audits/contracts.test.ts:576-580`).

- **FRONTIER → OBSERVED only via promotion.** A FRONTIER edge cannot become OBSERVED in isolation. It transitions only when its FrontierNode endpoint resolves to a typed node and the edge is rebuilt under the typed-node id. The provenance is upgraded during the rebuild because the call certainty was always there, only the target identity was unknown.

  On main, FrontierNode promotion carries each edge's provenance forward (an OBSERVED edge to a FrontierNode is rebuilt as OBSERVED, ADR-068; `packages/core/src/ingest.ts:536-560`). A FRONTIER-provenance edge graduates when `promoteFrontierEdges` drops it once an OBSERVED edge with the same source, target and type exists (`packages/core/src/ingest/frontier.ts:47-57`).

- **EXTRACTED never decays.** EXTRACTED edges either exist (the static analyzer found them) or they don't. They have no `lastObserved` and don't participate in the staleness loop.

- **A pass retires only its own source (ADR-233).** Ghost cleanup's reach is the whole graph while its evidence is one directory. That is sound for a graph with one source being scanned by a pass over that source, and wrong otherwise: a project with two bound repos had each pass retire the other's files, and a boot pass over a path holding no source retired the whole restored EXTRACTED layer. So a pass may name the source it is extracting from: a token that outlives the directory being read (`owner/name` for a bound repo, the project name locally), recorded on every `FileNode` it mints. The sweep then considers only files carrying that source. A pass that names no source sweeps exactly as it always has, which is every local daemon. A file carrying no source is retired by nobody until some pass reads it and claims it: a snapshot written before the field existed has no sources at all, and judging those by existence would have the first repo to sync after an upgrade retire every other repo's restored files. The cost is that a file deleted while the daemon was down and never read again lingers rather than being retired, which is the right way round.
- **A pass withdraws only its own declaration (#1729).**
  - **In scope.** When an EXTRACTED edge records its declarers (`declaredBy`, static-extraction.md), the sweep judges it only when the pass's source is among them.
  - **Shared edges.** A missing file then removes only that source from the edge. The edge is dropped when no declarer is left, and kept, without that source, when another repository still declares it.
  - **Edges with no record.** An edge with no recorded declarers falls back to the inference above: its FileNode's source, its symbol's file, or its service's files (#1723, #1724).

- **INFERRED never transitions.** INFERRED edges live until either (a) ghost cleanup retires them when their underlying static evidence is gone, or (b) an OBSERVED edge for the same node pair lands and traversal preference makes them invisible. They don't decay on a clock.

- **No backward transitions for FrontierNode.** A typed node never reverts to FrontierNode. If OTel later observes a peer that matches no known node, a *new* FrontierNode is created: the old typed node is unaffected.

## The mutation path branches on provenance — the kernel gate (ADR-093 / ADR-094)

On top of the authority table above, the kernel routes a mutation by its incoming provenance:

- **Settled provenance (OBSERVED / EXTRACTED / INFERRED / STALE) → record-and-flag.** The write lands unconditionally through its owner (`ingest.ts` / `extract/*`); policies evaluate *after* (the flag path). No blocking check enters the high-volume ingest path: a settled fact is real on arrival (ADR-093).
- **FRONTIER provenance → gate.** A FRONTIER edge (ADR-094, written only by the kernel's proposal path) does **not** graduate until the policy gate evaluates the proposed state `real ∪ delta` and passes ([`policy-evaluation.md`](./policy-evaluation.md) gate path, ADR-105). On pass, the existing **FRONTIER → OBSERVED** promotion path graduates it; on a `block` it is **refused** (never lands); on an expired observation window it is **culled** (retired). Graduation, refusal, and culling are the three FRONTIER exits.

**Sniper and Recon proposals (ADR-310).** A FRONTIER edge carrying `proposal` ([`provenance.md`](./provenance.md)) has these exits, owned by producers:

| Exit | Owner | Trigger |
|---|---|---|
| FRONTIER → EXTRACTED (dropped for its twin) | `extract/*` | extraction of a default-branch commit writes the EXTRACTED twin |
| FRONTIER → OBSERVED (dropped for its twin) | `ingest/frontier.ts` `promoteFrontierEdges` | production's OBSERVED twin arrives |
| Refused | `ingest/frontier.ts` | the candidate's Recon run doesn't pass, or the policy gate blocks |
| Culled | `ingest/frontier.ts`, in the existing sweep | the PR closes unmerged, or `expiresAt` passes |

Staging is only through `stageFrontierEdge`, and the staging writers are Sniper and Recon, through `ingest/`. The PR or Recon verdict before merge is the gate for a proposal.

**Both of a proposal's graduations are ungated.** The EXTRACTED exit follows the merged commit's extraction, and the OBSERVED exit follows production traffic from deployed code. Both are settled facts, and a settled fact is not blockable (ADR-226). The paragraph above, "does not graduate until the policy gate evaluates the proposed state", governs FRONTIER edges that carry no `proposal`. A refusal is decided before merge (the Recon verdict, or a policy `block`), never at graduation. An `unknown` on NEAT's side refuses nothing ([`provenance.md`](./provenance.md)), and neither does an `unknown` with no reason: a proposal that isn't graduated stays staged until it expires, so the fail-closed rule still holds (`refusesCandidate`). Graduation to EXTRACTED runs only in a pass over the default branch, the hosted bound-repo sync (`defaultBranch` on the extraction); today a PR branch, a ref view or a local working tree never graduates a proposal. If proposals ever reach a local graph, graduation there requires a clean working tree at the tip of the remote default branch, so an uncommitted or unpushed change never graduates a proposal ([`provenance.md`](./provenance.md), ADR-310 decision 4).

This adds a gate *before* the `FRONTIER → OBSERVED` transition already in the edge table; it does not change any settled transition. Mutation authority stays locked to `ingest.ts` and `extract/*`: the proposal channel writes FRONTIER through `ingest.ts` (`upsertFrontierEdge`), and the gate is a read-only evaluation over the proposed graph before promotion.

On main, no policy gate runs before a FRONTIER edge graduates: `promoteFrontierEdges` drops a staged FRONTIER edge as soon as its OBSERVED twin exists, with no evaluation, no refusal path and no observation-window cull (`packages/core/src/ingest/frontier.ts:47-57`, called from `packages/core/src/hang-sensor.ts:59`). The hang sensor writes FRONTIER edges to the live graph through `stageFrontierEdge` (`hang-sensor.ts:44`); the sandbox candidate assessment stages them on in-memory copies only (`extract/candidate-stage.ts`).

## Idempotency

Every creation path is idempotent. Re-running the same producer with the same input produces the same graph state. `graph.hasNode(id)` and `graph.hasEdge(id)` guards make this hold under watch-driven re-extraction.

## Atomicity

Each lifecycle operation is synchronous within a single call to its owner function. Node's single-threaded event loop guarantees no partial transition is observable to a concurrent reader. Multi-process ingest is not a concern at MVP scale; if it becomes one (post-v1.0 / post-eBPF), atomicity gets its own ADR.

## Enforcement

`packages/core/test/audits/contracts.test.ts` includes:

- A scan asserting no graph-mutation method (`addNode`, `addEdge*`, `dropNode`, `dropEdge`, `replaceEdgeAttributes`, `replaceNodeAttributes`) is called from outside `packages/core/src/ingest.ts` and `packages/core/src/extract/`.
- A round-trip test for STALE → OBSERVED resurrection on a single edge id.
- A round-trip test for FRONTIER → OBSERVED on FrontierNode promotion.

  On main, that test asserts FrontierNode promotion preserves provenance (ADR-030 + ADR-068) (`packages/core/test/audits/contracts.test.ts:585`).

## Rationale

Lifecycle was correct but invisible: each transition lived inside `ingest.ts` or `extract/` with no document specifying who owned what. Contract #4 (schema growth vs shape) and every producer / consumer rebuild from v0.2.1 onward depends on the lifecycle being explicit. Without it, v0.2.2's OTel rebuild can't define what "auto-create" means without re-litigating the merge rule.

Full rationale and historical context: [ADR-030](../decisions.md#adr-030--node-and-edge-lifecycle).
