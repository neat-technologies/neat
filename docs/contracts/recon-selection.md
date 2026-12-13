---
name: recon-selection
description: How a Recon run on a pull request picks the flows in the change's blast radius (neat#1985). The radius is transitive over the settled graph, OBSERVED edges included, walked inbound from the changed nodes with the existing getBlastRadius. A flow runs when one of its steps' routes is handled by a node in that radius. The run falls back to the full suite on any uncovered changed path, unlinked workspace import or non-code change. A flow with no footprint always runs, skipped flows are reported and never count as passes, and merge, publish and deploy always run the full suite.
governs:
  - "packages/core/src/recon-selection.ts"
  - "packages/core/test/recon-selection*.test.ts"
adr: [ADR-291, ADR-277, ADR-263, ADR-140]
enforcement: [review]
---

# Recon selection contract

On a pull request a Recon run walks only the flows the change can affect. On a merge to the production branch, a publish or a deploy it walks them all (the epic's principle). This contract is how "can affect" is decided, and how the run shows it didn't skip something it shouldn't have.

**Ruled by Deniz on 2026-12-13.** Every recommended option on the D4 scope was accepted ([neat-infra#509](https://github.com/NEAT-Technologies/neat-infra/issues/509#issuecomment-7663103159); scope: [neat#1985](https://github.com/NEAT-Technologies/neat/issues/1985#issuecomment-7663052980)):
- the reach is transitive over the settled graph, OBSERVED edges included;
- the run falls back to the full suite on an uncovered path, an unlinked import or a non-code change;
- soundness is shown empirically first;
- a flow with no footprint always runs.

The code is `packages/core/src/recon-selection.ts`, in the queries layer, a pure function. It doesn't exist yet; this contract comes first.

## What already exists

Reused, with no new traversal:

- **The changed nodes.** `changedFileNodeIds` (`@neat.is/action/src/graph.mjs`) maps the PR's changed paths to file nodes, as `pr-verdict.ts` does.
- **The radius.** `getBlastRadius` (`traverse.ts`, [`get-blast-radius.md`](./get-blast-radius.md)) walks inbound dependents over every settled provenance to depth 10, stepping through served interfaces to their callers (ADR-263) and skipping FRONTIER.
- **What NEAT couldn't map.** `uncoveredSourcePaths` and `unlinkedWorkspaceImports` (`pr-verdict.ts`) list the changed paths NEAT couldn't map and the workspace imports it couldn't link ([`no-regression-gate.md`](./no-regression-gate.md) §3a).
- **The flow list.** The resolved flows of `.neat/recon.yml` (`resolveReconSuite`, neat#1989): mined flows ([`recon-flows.md`](./recon-flows.md)) and QA steps, as `FlowRef`s.
- **Which route a step hits.** A route node names its handler file (`path`), and `fileId(service, path)` gives its node.

**The gate's own radius is unchanged.** The `blast-radius` condition stays changed files plus one hop of EXTRACTED dependents (ADR-291, [`no-regression-gate.md`](./no-regression-gate.md) §3a). Selection uses a wider radius, because a skipped flow that should have run costs more than an extra flow, and flows are few compared with files.

## 1. The radius

The **radius** of a PR is the changed nodes plus every node `getBlastRadius` reaches from any of them over the project graph: the head's extracted graph merged with the live graph's OBSERVED edges.

**Why inbound, not forward.** It is walked inbound from the changed nodes, never forward from a flow. The forward walk (`getTransitiveDependencies`) deliberately never reports a service's own files (ADR-140), so a flow's forward footprint can't contain the file the PR changed. Measured on the #1961 shop (§6).

## 2. Selecting a flow

**When a flow is selected.** On a PR, a flow is selected when any of its steps hits a route whose handler file is in the radius. A route with no handler `path` counts through its service: the route is in the radius when its owning service is.

**When the run falls back to the full suite**, with the reason recorded, on any of these:
- **an uncovered path:** any `uncoveredSourcePaths` entry;
- **an unlinked import:** any `unlinkedWorkspaceImports` entry;
- **a changed path that isn't source NEAT maps:** configuration, a lockfile, a Dockerfile or compose file, a database migration, `policy.json`, anything under `.neat/` (`recon.yml` included), or a CI workflow file.

**A flow with no footprint always runs.** That's a flow none of whose steps hits a route in the graph. Not knowing what a flow touches is never a reason to skip it.

**Merge, publish and deploy run every flow.** Selection is not consulted.

## 3. What the run reports

- **The lists.** The selected flows; the skipped flows, each with the reason "no step's route is in the change's radius"; and whether the run fell back to the full suite and why.
- **A skipped flow is not a pass.** It is listed as skipped, and [`recon-coverage.md`](./recon-coverage.md) §4 restricts a PR's coverage to the same slice.
- **The radius size.** It is given as counts, so a reviewer can see when it covers most of the graph.

## 4. Soundness

**Empirical first** (ruling 3a). A replay over real pull request history:
- compute the selection for each merged PR at its base;
- run the full suite at its head;
- count any failure that falls in a skipped flow as a miss.

The replay and its miss count are published as evidence and re-run on a schedule. A miss is a bug in selection or in the graph, filed as one.

**A Lean property comes later**, on top of the replay: every skipped flow's handler files are outside the radius, with a counterexample on failure ([`formal-proofs.md`](./formal-proofs.md) §3). It is not part of this contract yet.

## 5. What may appear in a verdict

Flow ids, route templates, node ids and counts. Nothing else.

## 6. Evidence

**Done, light and local, on real `@neat.is/otel-node` spans.** The #1961 shop was extracted and given its captured healthy production traffic (neat#2008's fixture). The PR changes `file:service-b:index.js`, and the question is whether service-a's `GET /data` (handled by `file:service-a:index.js`) is selected:

| Rule | Selects `/data` | Why |
|---|---|---|
| ADR-291's one hop (`blastReach`), on the extracted graph and on the graph with production traffic | no | no file has an EXTRACTED import or call into the changed file; service-a reaches service-b only at runtime, through an env-var URL |
| `getBlastRadius` from the changed file (this contract) | yes | the radius is `service:service-b`, `file:service-a:index.js` and `service:service-a`: ownership, then the OBSERVED call |
| forward footprint from `/data`'s handler (`getTransitiveDependencies`) | no | it reports `service:service-b` and the database, never `file:service-b:index.js`, by ADR-140's design |

So one hop would have skipped the flow the change breaks, and the forward footprint can't be used.

**Pending (on `neat-is-stg`, asked for before it runs):** the §4 replay over a public repo's merged PRs, with skip rate and misses counted, using the `routes` check (one flow per route) until mined flows exist.

## 7. Not built

- The selection function.
- The replay.
- The Lean property.
