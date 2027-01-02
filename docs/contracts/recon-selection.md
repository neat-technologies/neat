---
name: recon-selection
description: How a Recon run on a pull request picks the flows in the change's blast radius (neat#1985). The radius is transitive over the settled graph, OBSERVED edges included, walked inbound from the changed nodes with the existing getBlastRadius. A flow runs when one of its steps' routes is handled by a node in that radius. The run falls back to the full suite on any uncovered changed path, unlinked workspace import or non-code change. A flow with no footprint always runs, skipped flows are reported and never count as passes, and merge, publish and deploy always run the full suite.
governs:
  - "packages/core/src/recon-selection.ts"
  - "packages/core/test/recon-selection*.test.ts"
adr: [ADR-291, ADR-277, ADR-263, ADR-140, ADR-348]
enforcement: [review]
---

# Recon selection contract

On a pull request a Recon run walks only the flows the change can affect. On a merge to the production branch, a publish or a deploy it walks them all (the epic's principle). This contract is how "can affect" is decided, and how the run shows it didn't skip something it shouldn't have.

**Ruled by Deniz on 2026-12-13.** Every recommended option on the D4 scope was accepted ([neat-infra#509](https://github.com/NEAT-Technologies/neat-infra/issues/509#issuecomment-7663103159); scope: [neat#1985](https://github.com/NEAT-Technologies/neat/issues/1985#issuecomment-7663052980)):
- the reach is transitive over the settled graph, OBSERVED edges included;
- the run falls back to the full suite on an uncovered path, an unlinked import or a non-code change;
- soundness is shown empirically first;
- a flow with no footprint always runs.

The code is `packages/core/src/recon-selection.ts`, in the queries layer, a pure function. It is built and tested, and **no run calls it yet**: section 8 is what wires it in.

## What already exists

Reused, with no new traversal:

- **The changed nodes.** `changedFileNodeIds` (`@neat.is/action/src/graph.mjs`) maps the PR's changed paths to file nodes, as `pr-verdict.ts` does.
- **The radius.** `getBlastRadius` (`traverse.ts`, [`get-blast-radius.md`](./get-blast-radius.md)) walks inbound dependents over every settled provenance to depth 10, stepping through served interfaces to their callers (ADR-263) and skipping FRONTIER.
- **What NEAT couldn't map.** `uncoveredSourcePaths` and `unlinkedWorkspaceImports` (`pr-verdict.ts`) list the changed paths NEAT couldn't map and the workspace imports it couldn't link ([`no-regression-gate.md`](./no-regression-gate.md) §3a).
- **The flow list.** The resolved flows of `.neat/recon.yml` (`resolveReconSuite`, neat#1989): mined flows ([`recon-flows.md`](./recon-flows.md)) and QA steps, as `FlowRef`s.
- **Which route a step hits.** A route node names its handler file (`path`), and `fileId(service, path)` gives its node.

**The gate's own radius is unchanged.** The `blast-radius` condition stays changed files plus one hop of EXTRACTED dependents (ADR-291, [`no-regression-gate.md`](./no-regression-gate.md) §3a). Selection uses a wider radius, because a skipped flow that should have run costs more than an extra flow, and flows are few compared with files.

## 1. The radius

The **radius** of a PR is the changed nodes plus every node `getBlastRadius` reaches from any of them over the project graph:
- the head's extracted graph;
- merged with the live graph's OBSERVED edges in the **production environment** only, `environmentFor(graph)` (`runtime-env.ts`): `productionEnv` from `.neat/environments.json`, else `production`, else the only environment present. This is the same environment [`recon-flows.md`](./recon-flows.md) mines and [`recon-coverage.md`](./recon-coverage.md) measures.
  - A staging-only edge never widens or narrows a selection.
  - With runtime evidence in several environments and none of them production, the radius uses the extracted graph alone, and the selection says so.

**To a fixed point, not to depth 10.** `getBlastRadius` stops at `maxDepth` (default 10), and its result doesn't say it stopped. A dependent past the cap would drop out of the radius silently, and its flow would be skipped. Selection therefore passes an unbounded depth (`Number.POSITIVE_INFINITY`). The walk's own `enqueued` set already stops cycles, so it ends once every reachable dependent is in. This is the existing traversal with a different argument, not a second walker, and needs no truncation flag.

**Why inbound, not forward.** It is walked inbound from the changed nodes, never forward from a flow. The forward walk (`getTransitiveDependencies`) deliberately never reports a service's own files (ADR-140), so a flow's forward footprint can't contain the file the PR changed. Measured on the #1961 shop (§6).

## 2. Selecting a flow

**When a flow is selected.** On a PR, a flow is selected when any of its steps hits a route whose handler file is in the radius. A route with no handler `path` counts through its service: the route is in the radius when its owning service is.

**A changed file nothing points at selects its whole service.** Some changed files have no inbound edge other than their service's `CONTAINS`. That's the code NEAT doesn't link: modules loaded by convention or by config, such as framework file routing, DI registration, plugins named in config, or Django `INSTALLED_APPS`. Such code can run on every request, yet no handler file reaches it, so the rule above would select nothing for it. So for each such file, every flow with a step on a route of that service is selected, with the reason "changed file has no inbound edge in the graph". It is the same over-approximation a route with no handler gets. `uncoveredSourcePaths` doesn't catch these files, because they are mapped, just not linked.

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

- Section 8: no run uses the selection.
- The replay.
- The Lean property.

## 8. The change steers the run (ADR-348)

Not built yet. It comes as its own pull request, after the removal of the tests check.

On a pull request the reach of the change decides what the real-app checks do first, on base and on head. Nothing here adds a walker: the radius and the fallbacks are sections 1 and 2.

- **What can be reached.** `selectFlows` already answers for anything with a method and a path. The run gives it every route and page `routes` and `ui` would open, one flow each, beside the recorded journeys (`uiSelectionFlows`) and the accepted flows.
- **The order.**
  1. Every route, page and journey the change can reach.
  2. A safety net for what the graph can't see: the home page, every journey the repository wrote or accepted itself (cases, steps, recordings), and up to five more routes, the ones production calls most when NEAT has its traces, else the first by path.
  3. Nothing else. What was left out is counted and named in the detail, as not opened for this change. It is never counted as passing.
- **The reach is unknown.** On any fallback of section 2 (a config, a dependency, a shared file NEAT couldn't link) the run opens everything, as it does today, and the detail says why in plain words.
- **A change that can't reach the app.** When every changed path is documentation, the run is the safety net alone. Documentation is a README, a CHANGELOG, a LICENSE, or a Markdown or text file in a top-level `docs` folder, when no extracted file refers to it and the folder isn't itself a service. Any other Markdown may be a page the app serves, and falls back to everything. This narrows section 2, where documentation ran everything.
- **A regression** is what worked on base and doesn't on head. What base already got wrong is counted and never blamed on the change (sandbox-qa.md section 5).
- **It names the changed code that leads there.** The detail of a failing route or page names the changed file and the path from it in the graph: `web/lib/price.ts, used by web/app/cart/page.tsx`. When the radius holds no path, it says that NEAT doesn't know which changed file did it.
- **Merge, publish and deploy** open everything, as before.

**Before it may leave anything out**, the practice apps show it: a broken change whose break is on a page far from the edited file is still caught, and the time is given with and without the steering. Until then the order may change and nothing is left out.
