---
name: env-dimension
description: Environment is a dimension of runtime evidence, not part of a code node's identity (ADR-280). A service static extraction knows is one node whatever environments run it; OBSERVED, INFERRED and STALE edges and incidents carry the environment, and a runtime edge id includes it. `deployment.environment(.name)` is read span-attr → resource-attr → `unknown` and normalised once at ingest (trim, lower-case). `unknown` is written as absence, so an unlabelled graph is byte-identical to before. Snapshot v10 → v11 folds env-tagged service twins. Built: the evidence, the default environment, policies per environment, and `?env=` on the graph reads. Per-environment divergence and baseline are not built yet.
governs:
  - "packages/types/src/identity.ts"
  - "packages/core/src/ingest.ts"
  - "packages/core/src/ingest"
  - "packages/core/src/otel.ts"
  - "packages/core/src/extract"
  - "packages/core/src/persist.ts"
  - "packages/core/src/env-view.ts"
  - "packages/core/src/project-environments.ts"
adr: [ADR-280, ADR-074, ADR-028, ADR-031, ADR-066]
enforcement: [lint, review]
---

# Env-dimension contract

OTel spans carry `deployment.environment.name`, which tells production traffic from staging traffic on the same `service.name`. ADR-280 rules where that value lives: on the evidence, never on the code. A service, file, symbol or route extracted from source is one node, whatever environments run it. What production and staging did with that code is held apart on the runtime edges and the incidents, so a failure in staging lands on staging's evidence and production's answers stay production's.

ADR-280 amends ADR-074 §1, which made a service a distinct node per environment. That rule held only for a service static extraction never found, and #880 / #988 had already stopped ingest applying it to an extracted one. This contract now says what the code does.

ADR-280 is built in slices. **Slice one, built:** the evidence carries its environment (§1 to §6). **Not built yet:** every read that should take an environment (§7). Until §7 lands, no query reads `env`, and for a project whose telemetry is in one environment every answer is the one it was before slice one.

On main, the §7 accessor and default environment are built and read by `getObservedDependencies`, the REST policy check and the PR verdict (`packages/core/src/runtime-env.ts:72`, `packages/core/src/api.ts:668`, `packages/core/src/api.ts:1680`, `packages/core/src/pr-verdict.ts:276`).

## 1. Code nodes have no environment

A node minted from source has no environment in its id or its attributes. File, symbol, route, GraphQL operation, WebSocket channel, server action, database, config and infra ids are env-less, and so is a ServiceNode static extraction found.

Ingest never mints `service:<name>:<env>` for a service static extraction knows. `resolveFusedServiceId` (`ingest/service.ts`) attaches a span to the extracted ServiceNode whatever environment the span names: the env-less `service:<name>` first, then the exact `service:<name>:<env>` if it exists, then any non-OTel ServiceNode whose name matches case-insensitively. A twin an older daemon left beside an extracted node of the same name is skipped, never reused, and the migration (§5) folds every twin on load. One gap stays until the next load: an OTel-only `service:orders:staging` minted in this run, before extraction found a differently-cased `Orders`, keeps receiving staging's spans, because checking for that case on every span would scan the graph per span.

A service NEAT has only seen at runtime (no extracted node to fuse onto) keeps the ADR-074 form: `serviceId(name, env)` gives `service:<name>:<env>` for a named environment and `service:<name>` for `unknown`. That node carries `discoveredVia: 'otel'` and its `env`. Static extraction does not know it, so there is no code node for it to share.

## 2. The environment value is read once and normalised once

At ingest (`otel.ts`, `pickEnv`) the environment is the first non-empty of:

1. span attribute `deployment.environment.name`
2. span attribute `deployment.environment`
3. resource attribute `deployment.environment.name`
4. resource attribute `deployment.environment`

and `unknown` when none is present.

The value is then normalised by `normalizeEnv` (`@neat.is/types`), once, at that point: trimmed and lower-cased, with nothing else rewritten (ADR-280 §9). `Prod` and `prod` are one environment; `prod` and `production` are two. A value that is empty after trimming, or is not 1 to 64 characters of `[a-z0-9._-]` starting with a letter or digit, is `unknown`, since an edge id has to carry it. Every consumer reads `span.env` as already normalised; nothing downstream normalises again.

`unknown` is an environment like any other and is never merged into another (ADR-280 §5). Every connector signal is `unknown` until that connector says otherwise.

## 3. Runtime edges carry the environment

An OBSERVED or INFERRED edge is one per `(type, source, target, env)`. The same call site seen in production and in staging is two edges on the same two nodes, and their `callCount`, `signal` counters, latency and last-error exemplar never merge.

- The edge carries `env` as an attribute.
- Its id carries it in the provenance segment: `CALLS:OBSERVED@staging:file:orders:src/pay.ts->service:billing`, built only by `observedEdgeId` / `inferredEdgeId` and read back by `parseEdgeId` ([provenance.md](./provenance.md)).
- A STALE edge is an OBSERVED edge after the staleness transition and keeps its id, so it keeps its environment.
- **`unknown` is written as absence:** no `env` attribute and the env-less id (`CALLS:OBSERVED:...`). Every graph built from unlabelled telemetry, which is every local project that has not set an environment, is byte-identical to one built before ADR-280.

The ingest sites that mint runtime edges (`ingest/peer.ts`, `serving.ts`, `database.ts`, `messaging.ts`, `route.ts`, `flag-evaluations.ts`) pass `span.env` to `upsertObservedEdge`. The trace stitcher mints its INFERRED edges in the failing span's environment, and suppresses one only when an OBSERVED edge in that same environment already covers the hop. FRONTIER edges carry no environment: a frontier proposal is not runtime evidence.

The structural `CONTAINS` edges ingest mints to hang an observed-only file or symbol under its service carry no environment either: they record ownership, not something that ran.

## 4. Incidents carry the environment

An `ErrorEvent` has an optional top-level `env`, set from the span's environment on every incident `handleSpan` and the receiver write. `unknown` is absence, as on edges, so a past incident with no `env` reads as `unknown` (ADR-280 §10).

A 4xx burst is per `(service, environment, peer)`: staging's run of 404s and production's are two bursts, never one coalesced incident.

## 5. Snapshot migration v10 → v11

`migrateV10ToV11` (`persist.ts`) brings a snapshot an older daemon wrote onto this shape:

- An env-tagged ServiceNode twin (`discoveredVia: 'otel'`, an `env`) beside an extracted ServiceNode of the same name (matched case-insensitively) is folded into the extracted node. When two extracted services share that name the fold cannot choose, and the twin is left as it is. Each of its OBSERVED, INFERRED and STALE edges is re-pointed at the extracted node and re-keyed with the twin's normalised environment. Where the re-keyed id already exists, the two edges merge: counters add, the later `lastObserved` wins.
- An OTel-only ServiceNode whose `env` is not normalised moves to its normalised id (`service:search:Prod` → `service:search:prod`), its edges with it.
- Every other edge keeps its id. An existing OBSERVED edge with no environment is already the `unknown` edge.

The step is idempotent. `SCHEMA_VERSION` is 11 ([persistence.md](./persistence.md)). Incidents in `errors.ndjson` are not rewritten: one whose `affectedNode` names a folded twin keeps that id.

On main, `SCHEMA_VERSION` is 13; the v11 → v12 and v12 → v13 steps follow this one (`packages/core/src/persist.ts:20`, `packages/core/src/persist.ts:525`).

## 6. ServiceNodes carry a `framework:` field

Unchanged from ADR-074. Static extraction records

```
framework: 'next' | 'remix' | 'sveltekit' | 'nuxt' | 'astro' | 'node' | 'python' | undefined
```

On main, `framework` is `z.string().optional()`; JS services get `next`, `remix`, `sveltekit`, `nuxt`, `astro` or `nestjs`, Go and PHP services their own values, and nothing sets `node` or `python` (`packages/types/src/nodes.ts:67`, `packages/core/src/extract/services.ts:204`).

on the ServiceNode, aligned with the JS installer's detection ([framework-installers.md](./framework-installers.md)). It is enrichment, never identity, and `undefined` when the extractor cannot tell.

## 7. Reading runtime evidence for one environment

- **The accessor** (ADR-280 decision 3): `packages/core/src/runtime-env.ts`. `runtimeEdgesIn(graph, edgeIds, env)` returns only that environment's OBSERVED, INFERRED and STALE edges; it has no form that returns every environment's together. `isRuntimeEdgeIn`, `edgeEnv`, `hasObservedIn` and `runtimeEnvironments(graph)` sit beside it. `getObservedDependencies` and the stitcher's OBSERVED-twin check read through it. Staleness needs no environment: it ages each runtime edge on its own, and each environment's evidence is its own edge.
- **The default environment** (decision 4, ruling (c)): `resolveEnvironment(graph, { env?, productionEnv? })`. The named environment; else the project's production environment if the graph has evidence in it; else the only environment present (`unknown` for a project with no environment labels); else a refusal that lists them (`EnvironmentRequiredError`, code `environment_required`). The project's production environment is `productionEnv` in `<project>/.neat/environments.json`, starting as `production` when the file or the field is absent (`project-environments.ts`). An answer that reads runtime evidence carries `env` for the environment it is for, absent for `unknown`.
- **A host may set the production environment** (neat-infra#526). `NEAT_PRODUCTION_ENV` on the daemon names the project's production environment, for a host that keeps the setting outside the repo, as the hosted control plane does. It's read inside `readProductionEnv`, so every read that takes the production environment (the default above, the PR verdict, `GET /graph/evidence`, observed dependencies, Recon coverage) gets it with no change of its own. Precedence: `NEAT_PRODUCTION_ENV` when it names a usable environment, else `productionEnv` in `.neat/environments.json`, else `production`. The host's setting wins because it is the operator's explicit per-project choice and a hosted clone may not carry the file. The value is normalised by `normalizeEnv`, as at ingest (§2); empty, unset, or a value that normalises to `unknown` is ignored, never read as the `unknown` environment. It is process-wide: a daemon serving several projects applies it to each, so a host sets it only on a daemon that serves one project.
- **Policies per environment** (decision 7): see [`policy-evaluation.md`](./policy-evaluation.md).
- **`?env=` on the graph reads** (ruling (d), neat-infra#529, ruled by the orchestrator 2026-12-13). Every read that takes `?ref=` ([`ref-views.md`](./ref-views.md) §6) also takes `?env=<environment>`, and the evidence read takes it too ([`evidence-line.md`](./evidence-line.md)). It's handled once, where a read resolves the graph it answers from, the way `?ref=` is, never route by route:
  - **What it selects.** The graph a read answers from keeps only the named environment's runtime edges (OBSERVED, INFERRED and STALE, through `isRuntimeEdgeIn`). Every static, EXTRACTED and FRONTIER edge is kept, and so is every node. It's a view, never a write.
  - **What a part belongs to isn't traffic (#2744).** When ingest finds a file or a function, it links it to its owner with an OBSERVED `CONTAINS` edge that names no environment and has no `lastObserved` (`isObservedStructure`). It's kept in an environment's graph when that part, or a part it contains, has runtime evidence there, and when it has none anywhere. It's left out when the only evidence is another environment's, so an answer for production takes in no part only staging has. It is never an environment of its own: `runtimeEnvironments` and `otherEnvEdges` don't count it. A `CONTAINS` edge that traffic renews, such as a served route's, has a `lastObserved` and is evidence like any other.
  - **Which reads default.** The derived reads (blast radius, dependencies, root cause, divergences, the incident card, and `ask`, `expand` and `relate`, #2759), the policy check and the evidence read answer for one environment, and use the default when no `env` is named. The raw reads (`/graph`, `/graph/node/:id` and `/source-baselines`) stay the full snapshot, every environment's runtime edges, and narrow only when `env` is named. So do the agent-session reads (`/graph/file-sessions/:nodeId`, `/graph/session-files/:nodeId`), which hand back stored records, and the security reads (`/graph/security/reachable-cves`, `is-reachable`, `fix-plan`), whose observed step has no default yet (§8). The narrowing is `envView` (`packages/core/src/env-view.ts`), applied in `resolveRead` (`api.ts`).
  - **The default.** With no `env`, `resolveEnvironment(graph, { productionEnv })`: the project's production environment, else the only one present. Several and none production is the refusal (`environment_required`, 409), with the environments listed.
  - **Unlabelled evidence beside production.** When the graph holds production evidence, the default is production, so runtime edges in `unknown` (spans with no environment label) are left out of a defaulted answer, with no 409. A project where some services set `deployment.environment=production` and others set nothing loses the unlabelled ones from those answers until they are labelled or the caller names `env=unknown`.
  - **Nothing is dropped silently.** Every answer narrowed to one environment, whether by default or by name, carries `otherEnvEdges`: how many runtime edges of other environments its graph left out. When leaving out the ones that name no environment changed this answer, it also carries `notCounted` (#2755): one sentence saying how many workflows or other parts aren't counted, why, and how to label them (`packages/core/src/not-counted.ts`). Blast radius, dependencies, root cause and the incident card find them by asking the same question with those links in and taking the difference, so a part the answer already counts, or one elsewhere in the graph, is never mentioned. Divergences count the parts only such links reach. A part is never said to belong to the environment, only that NEAT can't tell. The evidence line carries it too ([`evidence-line.md`](./evidence-line.md) §1).
  - **`ask`, `expand` and `relate` take no new argument (#2759).** They answer for the default environment. `ask` also takes the environment from the question when one of its words is exactly an environment the graph has evidence in ("why is shop failing in staging?"); anything less certain uses the default. Where the default is the refusal (several environments, none production), these three don't refuse: they answer from the code alone, with no runtime evidence, and say so and which environments there are to ask about.
  - **Recorded failures follow the answer's environment (#2759).** A read that uses recorded failures (root cause, the incident card, `ask`, `expand`) takes those of its environment, and keeps every failure that names no environment, or one the graph has no evidence in: hiding a real production failure is worse than showing another environment's. When the project names environments, the answer says how many of the failures it used name none. A project that labels nothing answers exactly as before. The incident card for one incident (`errorId`) is for that incident's environment unless `env` is named, so a staging incident's card shows staging's cause.
  - **What only another environment has is said (#2759).** When an answer left out parts only another environment has seen, or recorded failures of another environment that concern what it's about, `notCounted` says so beside the sentence for unlabelled links: how many, which environment, that the answer is for this one, and how to ask about the other (name it in `ask`). When the answer's own environment recorded no failure and another did, it says that, never silence and never "nothing is wrong". A part or failure the answer already counts is never mentioned.
  - **The value.** Normalised by `normalizeEnv`, as at ingest (§2). A named environment the graph holds no evidence in answers with no runtime edges. That's a real selection, never a fallback to another environment.
  - **With `?ref=`.** The ref view is composed first (ref-views.md §5). The environment then narrows its runtime edges. `hiddenRuntimeEdges` stays the ref's count: an edge of another environment is not hidden by the ref.
  - **The answer says which.** Every answer carries `env` (`envField`, absent for `unknown`), as policy checks already do.
  - **Not on `/graph/edges/:id`.** It takes neither `?ref=` nor `?env=`, and answers the edge by id whatever its environment. The edge's id names its environment (§3).

## 8. Not built yet

ADR-280 decides these; no code does them yet, and nothing above should be read as if it did.

- **The incident lists and the security card's observed step taking a default environment.** The graph reads take one through `?env=` (§7). The incident ledger reads (`/incidents`, `/incidents/:nodeId`) take none, and the security reads narrow only when `env` is named, so without it, in a project with several environments, they can mix them.
- **Divergence per environment** (§6), with the environment in a divergence's identity and in the ADR-279 finding id.
- **The healthy baseline per environment** (§8).
- **Runtime attributes on a static node held per environment** (§2): a service's observed image, replicas and similar still have one value.
- **A Kubernetes namespace as an environment only when configured** (ruling (a)).
- **MCP tools taking an optional environment** (ruling (d)). The REST graph reads take `?env=` (§7).

  Superseded by ADR-289 for the web UI: there is no local dashboard.

## Authority

- `packages/types/src/identity.ts`: `normalizeEnv`, `ENV_UNKNOWN`, `serviceId(name, env?)`, the environment segment in `observedEdgeId` / `inferredEdgeId`, and `parseEdgeId`.
- `packages/types/src/edges.ts`, `events.ts`: the optional `env` on an edge and on an `ErrorEvent`.
- `packages/core/src/otel.ts`: reading and normalising the environment.
- `packages/core/src/ingest/`: `resolveFusedServiceId`, the edge minting sites, the stitcher call, incident stamping and the burst key.
- `packages/core/src/persist.ts`: `migrateV10ToV11`, `SCHEMA_VERSION = 11`.

  On main, `SCHEMA_VERSION = 12` (`packages/core/src/persist.ts:20`).
- `packages/core/src/runtime-env.ts`: the runtime-edge accessor, `resolveEnvironment`, `EnvironmentRequiredError`. `runtime-view.ts`: the per-environment and static views policy evaluation reads. `project-environments.ts`: `readProductionEnv`.

## Enforcement

`packages/core/test/env-evidence.test.ts` covers normalisation, the id grammar, ingest splitting one hop into an edge per environment, incidents, the stitcher, the no-twin rule, the per-environment burst, and the migration. `packages/core/test/env-evidence-answers.test.ts` holds the proof that no query answer changed for a single-environment project: answers recorded on `main` before slice one (`fixtures/env-evidence-answers.json`), compared byte for byte, and the two-environment proof: asked for one environment (or by default, for production), observed dependencies and policy violations equal that environment's answer alone, no answer lists a fact twice, and the ledger form names each environment with no id shared. `contracts.test.ts` pins the id round-trip and `SCHEMA_VERSION`.

Full rationale: [ADR-280](../decisions.md#adr-280--environment-is-a-dimension-of-runtime-evidence-not-part-of-a-code-nodes-identity), amending [ADR-074](../decisions.md#adr-074--neat-sync-env-dimension-at-ingest-framework-installer-paths).
