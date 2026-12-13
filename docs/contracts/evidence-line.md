---
name: evidence-line
description: The counts behind a project, branch, environment or PR view (neat-infra#529, D2), from one pure function: the production edges in scope, the runtime edges a ref view hides, an incomplete static layer's counts, and static-only when no production traffic is in scope. Served on a read and as `evidence` on the gate verdict, so the dashboard and the PR comment (neat-infra#527, K4) print the same numbers and never recount. Owns main's definition of a production edge.
governs:
  - "packages/core/src/production-edges.ts"
  - "packages/core/src/evidence-line.ts"
  - "packages/core/test/evidence-line*.test.ts"
adr: [ADR-278, ADR-280, ADR-282]
enforcement: [lint, review]
---

# Evidence line contract

Scoped on neat-infra#529 (D2 of the project, branch and environment selectors epic) and ruled by the orchestrator, 2026-12-13: the production set moves to main unchanged, and the gate verdict carries `evidence`.

## 1. What it answers

One pure function in core's queries layer, `evidenceLine` (`packages/core/src/evidence-line.ts`). It reads the graph it's given and writes nothing. The same graph, environment and scope always give the same answer:

- `env`: the environment counted;
- `production`: `true` when `env` is the project's production environment (its `productionEnv`, else `production`), decided here so a reader never needs the project's settings. Only then are the counted edges production evidence (action-hosted-seam.md, "The comment's tier"). Optional in the schema so a line from an older host parses; a reader treats it absent as not production;
- `productionEdges`: how many production edges are in scope (section 2);
- `otherEnvEdges`: the runtime edges of other environments the count left out (env-dimension.md §7), so narrowing to one environment is never silent;
- `hiddenRuntimeEdges`: the runtime edges the ref view left out ([`ref-views.md`](./ref-views.md) §5, rule 3), and `0` off a view;
- `building`: `{ extractionErrors, skippedFiles }` when the view's static layer is incomplete (ref-views.md §4, ADR-278 decision 4a), else `null`;
- `staticOnly`: `true` when `productionEdges` is `0`. Nothing in scope was checked against production traffic.

The shape is `EvidenceLine` (`@neat.is/types`). It holds counts and the environment's name only, never an edge, a node id, a path or a value.

## 2. A production edge

- **The definition.** A production edge is a live OBSERVED edge in the environment counted (`isRuntimeEdgeIn`) that is behaviour: a traffic edge (`isTrafficEdge`), or a CONTAINS edge to a served operation (a route, a GraphQL operation, a gRPC method or a websocket channel). STALE, INFERRED, FRONTIER and EXTRACTED edges never count. A call-site CONTAINS edge to a file or a symbol attributes a call that is already counted, so it doesn't count.
- **One owner.** `isBehaviourEdge` and `productionSet(graph, env, scope?)` in `packages/core/src/production-edges.ts`. They moved there unchanged from `recon-coverage.ts`, which now imports them and keeps no copy, so [`recon-coverage.md`](./recon-coverage.md) §1's production set is this one. `recon-oracles.ts` reads it from here too.
- **In a scope.** With a node set, an edge counts when its source or its target is in the set.

## 3. What is in scope, by view

- **Project:** the project graph, with no node set.
- **Branch:** the composed view at the ref (ref-views.md §5), counted on the view's graph. Its `hiddenRuntimeEdges` and `building` come from the view itself, never from a recount.
- **Environment:** the environment the view names, by `?env=` on the read (env-dimension.md §7: the same parameter, handled once, on every view-capable read). With none, production through `environmentFor(graph, { productionEnv })`, with `productionEnv` from the project's `.neat/environments.json` (ADR-280). Several environments and none production is the refusal every environment-scoped read gives (`EnvironmentRequiredError`).
- **PR:** the verdict's touched set, the changed files and the services they reach. That's the node set `pr-verdict` already gathers for its observed evidence, counted on the project's live graph in the project's production environment: `environmentFor(graph, { productionEnv })`, and the hosted project's production setting once K3 (neat-infra#526) lands. A verdict can't answer 409, so when no environment resolves, the verdict has no `evidence` and says why (§4). It never comes out as `productionEdges: 0, staticOnly: true`. `pr-verdict`'s `observedEdgesAt` is not this count: it lists inbound OBSERVED edges at touched nodes for evidence findings, without an environment.

## 4. Where it is served

- **A read.** A `GET` to `/graph/evidence`, with an optional `env` and the `ref` every view-capable read takes. It answers an `EvidenceLine`, plus the usual `ref` block on a view. The status codes are the other reads' ([`rest-api.md`](./rest-api.md)): 401 without the bearer, and 409 with the environment refusal.
- **The gate verdict.** `NoRegressionGateVerdict` gains an optional `evidence: EvidenceLine` for the PR scope ([`no-regression-gate.md`](./no-regression-gate.md)). It's optional, so a verdict without it still parses. When it's absent, `evidenceAbsent` says why: `no-live-graph` (the verdict was built without one, as in CI) or `environment-required` (several environments and none production). A renderer that finds no `evidence` says so, and never reads its absence as "no production traffic" or as static-only.
- **One set of numbers.** The PR comment's renderers (the action's and the hosted one, K4) and the dashboard's evidence line (D1's shell) print these fields and never count edges themselves. "Static only" on either surface is `staticOnly`.

## 5. Not in this contract

- How the line is drawn, its words and its placement: D1's shell (the infra seat) and K4's renderers.
- What the PR comment's tier is when `staticOnly` is true, or when the line is absent: [`action-hosted-seam.md`](./action-hosted-seam.md), "The comment's tier" (K4, neat-infra#527: never all clear without production evidence).
- Coverage of a Recon run (`recon-coverage.md`), which reads the same production set.

## Evidence

`packages/core/test/evidence-line.test.ts`:
- the production set (OBSERVED traffic and served operations, never INFERRED, FRONTIER or EXTRACTED);
- the project graph in the default environment, and an explicit one;
- unlabelled edges beside production, counted in `otherEnvEdges`;
- a PR scope, and a named environment with no evidence (static-only);
- a branch view composed by `composeView` with hidden runtime edges and an incomplete layer, taken from the view;
- `production` only for the project's production environment;
- `prEvidence`: the production environment, the project's `productionEnv`, and `environment-required` when none resolves;
- narrowing keeps every node and every static, EXTRACTED and FRONTIER edge;
- the reads: `/graph` whole unless `env` is named, a derived read defaulting and saying what it left out, `/graph/evidence`, the 409, `productionEnv`, `/graph/edges/:id` ignoring `env`, and a repeated `env`.
