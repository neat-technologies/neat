---
name: recon-coverage
description: Recon coverage, the share of production behaviour a run exercised (neat#1983). Production is the live OBSERVED traffic and served-operation edges in the project's production environment; a run covers an edge when its own spans produced the same (type, source, target). Each edge counts once, the uncovered list is ranked by production callCount, a stubbed peer matches only exactly, a flow is covered when its steps were seen in order within one journey, and a PR measures its blast-radius slice. Shown only, never affects a verdict's passed. Unknown is never 0.
governs:
  - "packages/core/src/recon-coverage.ts"
  - "packages/core/test/recon-coverage*.test.ts"
  - "packages/types/src/recon-coverage.ts"
adr: [ADR-297, ADR-280, ADR-291, ADR-277]
enforcement: [review]
---

# Recon coverage contract

A Recon run (neat#1932: Recon is the one sandbox system) reports how much of what production actually does the run exercised. Coverage is a measure, not an oracle: it is shown on the run and the PR check, and it never affects whether a verdict passes. Ruled by Deniz on 2026-12-13, every D2 recommendation accepted as written ([neat-infra#509 ruling](https://github.com/NEAT-Technologies/neat-infra/issues/509#issuecomment-7663103159); options on [neat#1983](https://github.com/NEAT-Technologies/neat/issues/1983#issuecomment-7663012722)).

The code is `packages/core/src/recon-coverage.ts` in the queries layer, a pure function over a graph and a run's edge keys. The result's schema is `packages/types/src/recon-coverage.ts`. Neither exists yet; this contract comes first.

## 1. Definitions

- **Edge key.** `(type, source, target)`, read from an edge id with `parseEdgeId` ([provenance.md](./provenance.md)). The environment segment is dropped from the key, because the run's edges and production's are the same call site in two environments ([env-dimension.md](./env-dimension.md) §3). Ids are never built or split by hand.
- **The production environment.** `environmentFor(graph)` (`runtime-env.ts`): `productionEnv` from `.neat/environments.json`, else `production`, else the only environment present. When the graph holds runtime evidence in several environments and none is the production one, coverage is unknown (§5), never measured against an arbitrary one.
- **The production set.** Every edge in the production environment that is:
  - provenance `OBSERVED`. STALE, INFERRED, FRONTIER and EXTRACTED edges are not production behaviour, and are never counted;
  - and one of:
    - a **traffic edge**: `isTrafficEdge` (`traffic-source.ts`), which leaves out CONTAINS, RUNS_ON and CONFIGURED_BY;
    - a **served operation**: a `CONTAINS` edge whose target is a `RouteNode`, `GraphQLOperationNode`, `GrpcMethodNode` or `WebSocketChannelNode`. This is how ingest records a request a service served (`ingest/route.ts`, `ingest/serving.ts`). Without it, coverage would leave out every endpoint the run hit.
  - A `CONTAINS` edge to a `FileNode` or `SymbolNode` is call-site attribution of a call already counted, and is not counted again. Any other `CONTAINS` edge is placement, and is not counted either.
- **The run set.** The head scratch graph ([recon-oracles.md](./recon-oracles.md) §1) and its runtime edges in the run environment (`recon`). Its node ids are production's (fused service ids, [env-dimension.md](./env-dimension.md) §1). Only its OBSERVED edges can cover: an INFERRED edge is the stitcher bridging a hop, not something the run exercised. Any OBSERVED or INFERRED edge still shows the run produced spans (§5).

## 2. The edge measure

- **Covered.** A production edge `(type, source, target)` is covered when any node in `nodeScope(scratch, owningService(graph, source))` has an OBSERVED edge of that `type` to that `target` in the run set. `owningService` (`traffic-source.ts`) resolves the source on the project graph, and `nodeScope` (`graph.ts`: the service and the files it owns) is read on the head scratch graph. This is the same judgement [recon-oracles.md](./recon-oracles.md) §3 makes for `recon-observed-breaks`, through the same two calls, so a production edge is exercised or not in one sense across Recon:
  - **Service grain on the source.** A caller file that was moved or renamed within its service still covers the edge. A source with no owning service in the project graph is matched as itself.
  - **The target stays exact** (ruling 4). A run edge to any other peer covers nothing. A declared page and the production route with the same service, method and template are one target, however the parameter is written (`/orders/[id]` a span minted, `/orders/:id` a page declares), so a graph stored before pages were declared (neat#2452) still reads as the same route.
- **One edge, one count** (ruling 2). `covered` and `total` count edges. The figure is `covered / total`, shown as a whole percent, with both counts beside it.
- **Live at run start** (ruling 3). The production set is read once, when the run starts. An edge that goes STALE during the run still counts. An edge first observed during the run does not.
- **Exact match on the peer** (ruling 4). A run edge to a stub, a FrontierNode or any other peer that isn't production's peer covers nothing. A production edge whose target the run reached only through a stub is listed with `reason: 'stubbed'`; every other uncovered edge has `reason: 'not-exercised'`. Once D6 (neat#1987) records which production peer each stub stands in for, the stub case is still listed, never counted.
- **The uncovered list.** It is ranked by the production edge's `callCount` (highest first; ties by edge id), so the heaviest gaps come first. It is capped at 50 entries, with the full count always given.

## 3. The flow measure

Waits for D3's contract (neat#1984). What is settled now:

- **A flow is covered when its steps were seen in order within one journey of the run** (ruling 5). A step is a served operation (§1). D3 ties a journey together by the OTel `session.id` attribute, and no session id means no flow (Deniz, 2026-12-13). So "one journey" means one run `session.id`, not one trace.
- Flows report `{ covered, total }` and an uncovered list, the same way edges do. Only flows D3 has accepted into the suite count.
- Until D3's contract lands, the result carries no `flows` field. An absent `flows` means "not measured", never 0.

## 4. Scope

Ruling 7:

- **On a pull request,** the production set is restricted to the change's blast-radius slice: edges with either end on a node in the slice D4 (neat#1985) selects. With no slice given, the run is not a PR run.
- **On a merge to the production branch, a publish or a deploy,** the production set is the whole production environment.

The result says which scope it measured: `scope: 'pr' | 'full'`.

## 5. Unknown, never 0

Coverage is `null` with an `unknownBecause` reason when it can't be measured:

| Reason | When |
|---|---|
| `no-production-evidence` | the graph holds no OBSERVED edge in the production environment, or several environments and none is production, or the PR slice holds no production edge |
| `no-run-spans` | the run produced no runtime edge at all |
| `run-incomplete` | the run did not finish (timed out, cancelled or failed to boot) |
| `sink-truncated` | the run finished, but the sink recorded that it stopped storing spans at its cap ([recon-oracles.md](./recon-oracles.md) §2), so the run set is missing spans and coverage would read low. It is the same word as the gate's `sink-truncated` reason (`GateUnknownReasonSchema`) |

A run that produced edges and matched none of production's is a measured 0, not unknown.

## 6. What coverage does to a verdict

- **Shown only** (ruling 1). Coverage never fails a run, a PR check or a gate verdict, at any value, and `recon.yml` cannot make it gate.
- It reaches the gate verdict as a non-required condition provider, `recon-coverage`, which always passes. Its `evidence` is filed under the `sandbox` section ([no-regression-gate.md](./no-regression-gate.md) §5).
- Its figures ride the optional `coverage` field on `GateCondition` (ruling 6), which is shown and never affects `passed`. That field's name and shape belong to the shared types change ([no-regression-gate.md](./no-regression-gate.md) §5, the same PR as D5's `quarantined` reason). This contract uses them as that PR defines them and adds no field of its own.

## 7. What may appear on a public PR

A verdict is posted on public pull requests ([sandbox-qa.md](./sandbox-qa.md) §2). Coverage may carry:

- counts and the percentage;
- the scope;
- the uncovered edges' ids, types, `callCount` and reason. Edge ids already appear in `observed-edge` findings ([no-regression-gate.md](./no-regression-gate.md) §3a).

It never carries span attributes, request or response bodies, headers, concrete request paths or session ids.

## 8. Not built

- The code, the schema and the provider (#1983 code PRs, after D1's contract).
- Flow coverage (after D3's contract).
- Stub-to-peer attribution for the `stubbed` reason (after D6).

## Experiments

Light checks on main (neat `132bea36`):

- **Served routes are `CONTAINS`.** Verified by reading `ingest/route.ts:186` and `ingest/serving.ts`. This is why §1 names served operations explicitly instead of reusing `isTrafficEdge` alone.
- **The membership primitives exist.** `runtime-env.ts` (`environmentFor`, `isRuntimeEdgeIn`, `hasObservedIn`) and `parseEdgeId` in `identity.ts`.

Still to run on GCP staging (`neat-is-stg`), on a tenant holding real OTel spans, before the code PR merges:

- **E1:** the number on a real run, reproduced by hand.
- **E2:** how many production edges the sandbox's stubs make unmatchable.
- **E3:** the same run twice gives the same figure.
- **E4:** counting STALE would inflate the gap.

## Authority

- `packages/core/src/recon-coverage.ts`: the edge measure and, after D3, the flow measure. The production set it measures against is `productionSet` in `packages/core/src/production-edges.ts`, the one owner ([`evidence-line.md`](./evidence-line.md) §2).
- `packages/types/src/recon-coverage.ts`: the result schema.
- `packages/core/src/runtime-env.ts`, `traffic-source.ts` and `packages/types/src/identity.ts`: reused, never re-implemented.

## Enforcement

`packages/core/test/recon-coverage.test.ts`, with the code PR, pins each rule:

- STALE, INFERRED and FRONTIER are excluded;
- served operations are counted, and call-site `CONTAINS` edges are not;
- the environment is dropped from the key;
- stub edges are `stubbed` and never counted;
- the list is ranked by `callCount`, and capped;
- PR scope;
- the three unknown reasons, and a measured 0;
- the `recon-coverage` condition never affects `passed`.

The e2e runs on real captured spans, not synthetic ones.
