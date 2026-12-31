---
name: get-blast-radius
description: getBlastRadius BFS-walks inbound edges (the origin's dependents), stepping through the interface a node serves (CONTAINS to methods/routes) to reach its callers, to default depth 10, returns affectedNodes with positive distance, edgeProvenance, path, and per-path cascaded confidence. Schema-validated before return.
governs:
  - "packages/core/src/traverse.ts"
  - "packages/types/src/results.ts"
adr: [ADR-110, ADR-038, ADR-029, ADR-031, ADR-158, ADR-263, ADR-310]
enforcement: [lint, review]
---

# `getBlastRadius` contract

`getBlastRadius` answers "what breaks if this node changes, fails, or is removed?" That is the set of nodes that **depend on** the origin — its dependents — so the walk follows **inbound** edges. An edge `A ──depends-on──▶ B` means A breaks when B changes; the blast radius of B therefore reaches back along inbound edges to A and everything that transitively depends on A. `getBlastRadius` returns every such dependent with the shortest distance, the path, and the cascaded confidence of that path. Sibling contracts: [`traversal.md`](./traversal.md) (shared mechanics), [`get-root-cause.md`](./get-root-cause.md).

A database, a shared library, or a leaf utility is a pure sink — it has no outbound edges of its own, but plenty of things point at it. Walking inbound is what makes those nodes — exactly the ones you ask "what depends on this?" about — return their real dependents instead of an empty list.

## Direction (ADR-110)

Blast radius is the **inbound-dependents** traversal ([ADR-110](../decisions.md#adr-110--blast-radius-is-the-inbound-dependents-traversal-supersedes-adr-038s-direction)). "What breaks if X changes?" is a question about the nodes that depend on X, so the walk runs inbound — a sink (a database, a shared lib, a config) has dependents pointing at it even when it has no outbound edges of its own, and those are exactly the nodes an agent asks "what depends on this?" about. Outbound-dependency enumeration — "what does X rely on?" — has its own home in `getTransitiveDependencies` / `get_dependencies`; blast radius is its mirror image. ADR-110 sets the direction; ADR-038's depth (10), positive-distance, per-path + cascaded-confidence, and schema validation all carry forward.

## Walk

BFS from origin via `bestEdgeBySource` over each node's **inbound** edges per ADR-036 — for an inbound edge the neighbour is the edge's `source` (the dependent). Visits each reachable dependent once, recording the shortest distance from the origin. FRONTIER edges excluded. This is the same edge-selection and FRONTIER-termination machinery `getRootCause` already walks inbound with; blast radius differs only in that it enumerates every dependent rather than stopping at the first incompatibility.

## Symbol dependents (ADR-158)

The BFS is generic over ids, so `SymbolNode` dependents ride it with no traversal-code change — the same way file dependents already do (`file-awareness.md §3`). Walking inbound from a symbol enumerates its dependents across the symbol edges: `symbol ◀─CALLS─ caller` (a function that calls it), `symbol ◀─INHERITS─ subclass` / `symbol ◀─IMPLEMENTS─ implementor` (heritage), and `symbol ◀─CONTAINS─ file` — the file that owns an affected symbol is genuinely a dependent, so `CONTAINS` is kept inbound exactly as `file ◀─CONTAINS─ service` keeps the owning service in the radius. The runtime-reachable blast surface of a change falls out of this: among a symbol's dependents, the ones carrying an OBSERVED edge to an external-effect node (a database, an infra node, a frontier) are the symbols the change actually reaches at runtime. Every hop is provenance-tagged and confidence-cascaded; a symbol dependent reached across an OBSERVED edge reports `edgeProvenance: OBSERVED`, and `path` is a chain of `symbol:` ids. No symbol edge is rolled up into its owning file's — the dependent is reported at the grain it lives at.

## Table foreign-key dependents (ADR-161)

The same genericity puts the data axis in the radius. Walking inbound from a `infra:sql-table:<parent>` node crosses `parent ◀─REFERENCES─ child` (ADR-161) to enumerate the child tables whose foreign keys point at it — so "what breaks if I change the `users` table" now includes the tables that reference it, alongside the files that query it (`file ◀─CALLS─` at file grain). The FK edge is EXTRACTED, so a child reached that way reports `edgeProvenance: EXTRACTED`; nothing about admitting it changed the BFS, exactly as symbol dependents needed no change.

## Served interface (ADR-263)

A caller's edge often lands on the interface a service serves rather than on the service. A gRPC client mints `caller ──CALLS──▶ grpc:<svc>/<method>`, and the owner holds that method through `owner ──CONTAINS──▶ method` ([`otel-ingest.md`](./otel-ingest.md) §gRPC). So from every node it visits, the walk also steps along that node's outbound `CONTAINS` to `GrpcMethodNode`, `RouteNode`, `GraphQLOperationNode`, `WebSocketChannelNode` and `ServerActionNode` targets. It picks the best edge per target, as the inbound step does, and goes on inbound from there. This is the one outbound step the walk takes. It reaches files and symbols no more than before.

The origin's own interface nodes are listed, since they break with it. A dependent's interface node is listed only when it lies on the path to a further dependent. The rest of a dependent's interface is not shown as breaking: geo failing does not list frontend's `/cinema`.

## Depth

`BLAST_RADIUS_DEFAULT_DEPTH = 10` is the default; callers pass `maxDepth` explicitly to override. Practical limit: depth past ~10 produces results dominated by graph branching that aren't useful.

## What a screen calls (neat#2337)

A screen has few dependents, so the walk above says little about a crash on one. What matters is which backend calls that screen makes. `getScreenBackendCalls(graph, fileId)` answers that as a separate query, and the direction above doesn't change: blast radius is still inbound (ADR-110).

It walks outbound from the screen's file over `IMPORTS`, `CALLS` and `CONTAINS`, staying on files and symbols of the same service. Where an edge leaves that service for a service, route, GraphQL operation, gRPC method, WebSocket channel, infra or database node, it records that node with its distance and that edge's provenance, and stops there: what the backend does next is not the screen's call. A service is left out when one of its routes or operations is already listed. FRONTIER edges are skipped. The walk is at file grain, so a screen that imports an API client reaches every call that file makes.

## `affectedNodes` payload

Each entry of `affectedNodes` carries:

```ts
{
  nodeId:          string
  distance:        number          // positive integer (>= 1)
  edgeProvenance:  Provenance      // provenance of the edge that brought traversal to this node
  path:            string[]        // origin → ... → nodeId; length = distance + 1
  confidence:      number          // confidenceFromMix(...edgesAlongPath) without cleanliness (ADR-307); in [0, 1]
}
```

Today only the first three fields exist. `path` and `confidence` are schema growth (issue #137); the BFS already tracks parents internally, so surfacing the path is wiring not new computation.

On main, `path` and `confidence` are in the schema, and the result also carries an optional `ref` (`packages/types/src/results.ts:169`, `packages/types/src/results.ts:181`).

**Blast-radius confidence leaves cleanliness out (ADR-307).** A dependent reached over a failing edge is no less a dependent: the errors are evidence the call happens. So each hop's confidence is provenance x volume x recency, read from the shared `confidenceForEdge` with its cleanliness factor switched off, and the path multiplies them as before. A stopped database's callers keep the confidence of the OBSERVED chain that reaches them, rather than 0.3 per failing hop.

## Staged proposals (ADR-310)

The result carries an optional `staged` list next to `affectedNodes`: the Sniper and Recon proposals (FRONTIER edges with a `proposal`, [`provenance.md`](./provenance.md)) that touch the origin or an affected node. Each item gives the edge id, type, source, target, `proposer`, `runId`, `candidateId` and `pr`. The walk itself still skips FRONTIER, so `affectedNodes`, `totalAffected` and each path and confidence are exactly what they are without proposals. The list is read off the same graph after the walk. Absent when nothing is staged.

## Distance is positive (issue #138)

`BlastRadiusAffectedNodeSchema.distance` is `z.number().int().positive()` — minimum 1. The origin itself is never in `affectedNodes`. Distance 0 has no meaning.

This is technically a schema **shape** change (previously `nonnegative` allowed 0), but no production data emits `distance: 0` (the BFS at `traverse.ts:266` explicitly skips frame-0). So the migration is no-op. Persist.ts may not need a migration function; the v2→v3 bump shows up in the schema-snapshot diff.

On main, the frame-0 skip is in `getBlastRadius` (`packages/core/src/traverse.ts:985`).

## `totalAffected`

Identity: `result.totalAffected === result.affectedNodes.length`. The origin is never in `affectedNodes`, so `totalAffected` doesn't include the origin.

## Empty origin handling

When the origin doesn't exist or has no inbound edges (nothing depends on it):

```ts
{ origin, affectedNodes: [], totalAffected: 0 }
```

Never throws.

## Path ordering

`path[0] === origin` and `path[path.length - 1] === affectedNode.nodeId`. Reverse-path or skip-the-origin variations are contract violations.

## Schema validation

`BlastRadiusResultSchema.parse(result)` before return. Issue #139.

## What's not in scope

- **Outbound (dependency) expansion.** Blast radius is dependent impact by definition. If you want the origin's own dependencies — what it relies on — that's `getTransitiveDependencies` / `get_dependencies`.
- **Confidence-weighted shortest path.** Shortest by edge count is the v0.2.3 contract. Weighted-shortest is a v1.0 NeatScript concern.
- **Pagination.** Today's MVP graphs are small enough to return the full list. Revisit if real codebase queries return >100 affected nodes.

## Schema-snapshot impact

Adding `path` and `confidence` to `BlastRadiusAffectedNodeSchema` is growth. The schema-snapshot test fails until the developer regenerates with `UPDATE_SNAPSHOT=1` and commits the diff. Tightening `distance` from `nonnegative` to `positive` is technically a shape change but practically a no-op (no real producer emits `distance: 0`). The snapshot diff is the audit trail for both.

## Enforcement

`contracts.test.ts` adds:

- The existing `it.todo` for `BlastRadiusAffectedNode carries path and confidence` (#137) flips to a live assertion.

  On main, these three assertions are live.
- The existing `it.todo` for `BlastRadius distance schema rejects 0` (#138) flips to a live assertion.
- The existing `it.todo` for schema validation (#139) flips to a live assertion.
- A new live test asserting `path[0] === origin` and `path[path.length - 1] === affectedNode.nodeId` for every entry.
- A live test that `totalAffected === affectedNodes.length`.
- A live test that the origin itself is not in `affectedNodes`.
- A live test that the blast radius of a sink (a database / shared leaf with inbound edges only) returns its dependents, not an empty list.
- A live test (`blast-radius-served-surface.test.ts`) that a service's blast radius reaches a caller whose OBSERVED CALLS lands on the service's gRPC method, through that method, and leaves a dependent's unrelated routes out (ADR-263).
- A live test that a SymbolNode blast radius returns its symbol dependents across CALLS / INHERITS edges (paths of `symbol:` ids), and that a blast radius from an external node crosses an OBSERVED edge onto the symbol that reaches it — the runtime-reachable blast surface, `edgeProvenance: OBSERVED` (ADR-158 §7).

## Rationale

Blast radius is the most-asked traversal query at the agent layer — "what breaks if I redeploy / refactor / drop this?" That question is about the origin's dependents, so the walk has to run inbound; an outbound walk answers a different question (what the origin depends on) and returns nothing for the sinks agents care about most. Surfacing `path` and `confidence` per affected node turns a list-of-nodes into a real explainability surface.

Full rationale: [ADR-038](../decisions.md#adr-038--getblastradius-contract); the inbound-dependents direction is [ADR-110](../decisions.md#adr-110--blast-radius-is-the-inbound-dependents-traversal-supersedes-adr-038s-direction).
