---
name: policy-evaluation
description: evaluateAllPolicies is pure. Triggers post-ingest, post-extract, post-stale-transition, and on a policy-source change, in neatd and on hosted as well as under watch (ADR-297). Per-type evaluator dispatch. Violations append to policy-violations.ndjson as history; the current set is computed on read. Ids are deterministic.
governs:
  - "packages/core/src/policy.ts"
  - "packages/core/src/ingest.ts"
  - "packages/core/src/extract/index.ts"
  - "packages/core/src/persist.ts"
adr: [ADR-043, ADR-042, ADR-030, ADR-093, ADR-095, ADR-105, ADR-297]
enforcement: [lint, review]
---

# Policy evaluation contract

The second of four policy contracts. Sibling contracts: [`policy-schema.md`](./policy-schema.md), [`policy-actions.md`](./policy-actions.md), [`policy-tools.md`](./policy-tools.md).

## Entry point

```ts
evaluateAllPolicies(
  graph: NeatGraph,
  policies: Policy[],
  context: EvaluationContext,
  scope?: 'all' | { env: string }   // default 'all'
): PolicyViolation[]
```

Pure function. Walks the policy list, dispatches each by `policy.rule.type` to a per-type evaluator, accumulates violations.

On main, the third parameter is named `ctx` and `scope` is typed `PolicyEnvironmentScope`, default `'all'` (packages/core/src/policy.ts:521).

**Per environment (ADR-280 decision 7).** One set of policies, checked against each environment separately. On a graph with runtime evidence in a named environment, each policy is evaluated on the graph with no runtime edges and on the graph with only one environment's runtime edges (in-memory copies; the live graph is not written). A violation the static evaluation and every evaluated environment produce identically is static structure: it is reported once, with no `env`. Any other violation carries `env`. `scope: 'all'` evaluates every environment present (the violations ledger, watch, the graduation gate); `{ env }` answers for one (REST `POST /policies/check`, which resolves the project's default environment, see [`env-dimension.md`](./env-dimension.md) §7). A graph whose runtime evidence is all `unknown`, or that has none, is evaluated exactly as before.

## Triggers

- **Post-ingest**: after `handleSpan` completes.
- **Post-extract**: after `extractFromDirectory` completes.
- **Post-stale-transition**: after `markStaleEdges` ticks.

On main, `neat watch` and each `neatd` slot run the same policy loop, `startPolicyTriggers` (packages/core/src/policy-triggers.ts:126). Its first evaluation follows the boot extraction; after that the staleness loop and both span paths call it (packages/core/src/daemon.ts:755, packages/core/src/daemon.ts:1510, packages/core/src/daemon.ts:1546), and so does each repo-sync pass (packages/core/src/daemon.ts:850).

- **Policy-source change (ADR-297)**: after `policy.json` or a discovered OpenAPI file changes and is reloaded.

**Coalesced on the span path.** A long-running process does not evaluate once per span. A span asks for an evaluation within a short window, and every span in that window shares it; the window is not pushed back by later spans, so steady traffic still evaluates once per window. Extraction, the stale tick and a reload evaluate at once. One evaluation runs at a time, and a trigger that lands during one runs a single trailing evaluation. An evaluation whose graph and policies have not changed since the last one that completed is skipped: the evaluators read only the graph, and the clock only stamps `observedAt`, so the result would be the same.

On main, the window is 1s (packages/core/src/policy-triggers.ts:35).

On main, the policy loop reads the specs the `openapi` rules name with `policy.json`, on start and whenever either file changes, and passes them to every evaluation; the current-violations read does the same and hashes the parsed specs with the file (packages/core/src/policy-triggers.ts, packages/core/src/policy-status.ts).

**Where the triggers run (ADR-297).** Every process that holds a project graph wires them: `neat watch`, and `neatd` (its extraction, its staleness loop, both span paths, and the hosted repo sync). Each watches `policy.json` and the discovered spec files, and on a change reloads, re-evaluates and appends any new violation. On hosted, the repo sync reads `policy.json` and the specs from each clone before the clone is removed and keeps them in the slot's state, so a hosted project evaluates its repo's policies like a local one. When a hosted project binds several repos, the project holds the union of their policies, and two repos declaring the same policy id are one policy with the stricter `onViolation` (`block` over `alert` over `log`), each repo's rule evaluated under it (Deniz, ADR-297, 2026-12-07: "union, strictest wins"). Hosted pull requests are held to the same policies through `POST /pr-verdict` (ADR-297 decision 6). This lands with the #1920 code PRs.

**A hosted project's policy set (#2230).** The cases decision 6 leaves open are settled here.

- **Where the set comes from.** Each repo-sync pass reads `policy.json` and the specs its `openapi` rules name from the clone after extracting it and before removing it, and the slot keeps what it read per bound repo. Nothing keeps the clone directory, and nothing read from it names that directory: paths are repo-relative. A hosted slot's policies are its bound repos' and nothing else; it does not read a `policy.json` from its own project directory, which on a tenant holds no code.
- **One policy per id.** The set lists each policy id once. Its `onViolation` is the strictest any declaring repo resolves to (`block` over `alert` over `log`, each repo's missing `onViolation` derived from its own severity first). Its `severity` is the most severe any repo declares (`critical` over `error` over `warning` over `info`), so the stricter answer wins there too. Its `name`, `description` and `rule` as listed come from the declaration whose action is the strictest, a tie going to the first repo in `owner/name` order.
- **Each repo's rule is evaluated.** The rules declared under one id are grouped into variants: two repos' rules are one variant when they are equal as JSON, key order aside, and neither is an `openapi` rule (an `openapi` rule names a file in its own repo, so equal text is still a different spec). Every variant is evaluated, with the merged name, severity and action. When the id has one variant, its violation ids are `${policy.id}:${context}`, as for a local project. When it has several, each variant's violation ids end `#${owner}/${name}`, naming the first repo in `owner/name` order that declares it, and the message names that repo. The ids stay unique, since each repo declares one rule per id, and stable: they change only when the set of variants under the id changes, which is a policy edit, as editing a rule already changes its violations.
- **A spec is its own repo's.** A spec path is resolved in the clone of the repo whose rule names it and is held in that repo's sources only, so two repos naming the same path are two specs. An `openapi` rule is evaluated with its own repo's specs, and the other `openapi` rules that decide whether a route is declared are its own repo's. Ownership still reads `ServiceNode.repoPath` over the whole graph, which is not namespaced by repo yet ([`connectors.md`](./connectors.md) §3a), so an `openapi` rule in a project whose repos share a service path names its `service`.
- **A `policy.json` that fails to read or parse** in any bound repo, or that is a link leading outside it (connectors.md §3a), puts the whole set in error: every policy read reports it, naming the repo, and the policy loop evaluates nothing until it parses again ([`policy-schema.md`](./policy-schema.md), Validation). The other repos' policies are not evaluated meanwhile, because a partial set can hold a merged id at a weaker action than the full one, and the ledger, which dedups by id, would keep that weaker record once the file parses again.
- **A spec that fails to load** in one repo is what it is for a local project: every policy read reports it, naming the repo and the file, and the policy loop logs it and keeps every other policy in force, the rule raising nothing until its spec loads.
- **A repo whose clone or extraction fails** keeps the sources its last good pass read. Dropping them would make that repo's policies vanish, and the reads would then report fewer violations, or none, for a reason that has nothing to do with the code; the failed pass is already reported to the control plane as `failed`. A repo the control plane no longer lists drops its sources with it. A bound repo whose sources have not been read since the daemon started is pending: every policy read reports that, and the policy loop evaluates nothing, until its first pass reads them. A fresh instance therefore answers with an error, not "no policies", while its boot pass runs.
- **Which reads take it (#2291).** A policy is evaluated wherever an agent reads it (ADR-297 decision 6), so every read that answers from a project's policies takes a hosted project's set and none reads the slot's own `policy.json`: `GET /policies`, `GET /policies/violations`, `GET /policies/status`, `POST /policies/check`, `GET /policies/applicable`, the spec divergences of `GET /graph/divergences` ([`divergence-query.md`](./divergence-query.md) §5k), and the governing policies of `GET /graph/incident-card/:nodeId` ([`incident-card.md`](./incident-card.md)). The MCP tools read through these routes (`check_policies`, `get_divergences`, `get_incident_card`), so they take it too. Each read matches what `GET /policies/violations` evaluates:
  - **Applicable policies.** A policy id is applicable to a node when any of its variants' rules matches it, and it is listed once, with the merged name, severity and action. A local `policy.json` declares each id once, so there each policy is its own only variant and nothing changes.
  - **Spec divergences.** Each repo's `openapi` rules are checked against that repo's specs only, and whether a route is declared is judged against the specs of the same repo, as the evaluator judges it. Two repos naming the same spec path, or covering the same service, are two checks: a route one repo's spec declares is still `spec-undeclared` against the other's. A divergence's `specFile` stays repo-relative.
  - **When the set is in error** (the repo list not read yet, a repo pending, a repo whose `policy.json` fails to read or parse), `GET /policies/applicable` answers 400 with the error naming the repo, as the four routes above do. It reads no spec, so a spec that fails to load does not fail it, as it does not for a local project. The divergence read and the card degrade instead, as they do for a local project whose `policy.json` fails: divergence is not a policy read, and its other types answer whatever state the policy sources are in, so while the set is in error it carries no spec divergence; and the card is the agent's work order, composed whatever state the policy sources are in (a card without its policies is still a card, one that fails is none), so while the set is in error it lists no policies. A spec that fails to load in one repo leaves only the divergences of the rules naming it out, as for a local project; the policy routes report the error.

On main, `neat watch` and a local `neatd` slot watch `policy.json` by its mtime, every 2s (packages/core/src/policy-triggers.ts:36, packages/core/src/policy-triggers.ts:317), with the named specs and every spec extraction discovered under the project root (packages/core/src/policy-triggers.ts:285). A discovered spec under a hosted clone's root is held but not watched, since the clone is removed, and a hosted slot, which reads its policies from the repo sync, watches no file.

On main, a hosted slot (the hosted repo-sync env set, `repoSyncConfigured`) holds a `HostedPolicySources` (packages/core/src/policy-union.ts:246) in place of a `policy.json` path (packages/core/src/daemon.ts:717). Each repo-sync pass reads the clone with `readDirectoryPolicySources` (packages/core/src/policy-sources.ts:57) after extracting it and before removing it, and hands the result to `onPolicySources` (packages/core/src/connectors/hosted-repos.ts:297); `onBoundRepos` gives it the listed repos (packages/core/src/connectors/hosted-repos.ts:378). `mergeRepoPolicies` is the merge (packages/core/src/policy-union.ts:97) and `evaluatePolicySet` evaluates it unit by unit (packages/core/src/policy-union.ts:192). The slot's policy loop takes the merged set through its `sources` input (packages/core/src/policy-triggers.ts:70, packages/core/src/policy-triggers.ts:168), adapted by `suppliedFromMerged` (packages/core/src/policy-triggers.ts:56), and reloads when the set moves; the REST policy routes read it through `policySourcesFor` (packages/core/src/api.ts:2792, `mergedPolicySources`, packages/core/src/policy-status.ts:44). The set is in error until the control plane's repo list is first read, as well as while a listed repo is pending. `GET /policies/applicable` and the incident card read through `applicablePoliciesFor` (packages/core/src/api.ts:2796; the reads at packages/core/src/api.ts:2325 and packages/core/src/api.ts:1501), which takes every variant of the merged set with `policyVariants` (packages/core/src/policy-union.ts:221), and `selectApplicablePolicies` lists an id once (packages/core/src/policy.ts:687). `GET /graph/divergences` reads through `specCoverageFor` (packages/core/src/api.ts:2810, read at packages/core/src/api.ts:1067), whose coverage `policySetSpecCoverage` names each unit's repo (packages/core/src/policy-union.ts:235), and `specFindings` judges each repo's coverage apart (packages/core/src/spec-divergences.ts:214).

Other call sites (REST `POST /policies/check`, MCP `check_policies`) call the same function; not separate triggers.

**Current violations on read (ADR-297).** `GET /policies/violations`, and so `check_policies` with no argument, returns `evaluateAllPolicies(liveGraph, policies, ctx, 'all')` with the loaded policy sources, cached on the graph's version and a hash of the policy sources. `policy-violations.ndjson` is the history of what was ever raised, served at `?history=1`; it is never read as the current state. Daemon reads use this TypeScript evaluator; Lean runs at the gate ([`formal-proofs.md`](./formal-proofs.md)), and every answer that carries a status says whether it was evaluated or proven.

On main, `GET /policies/violations` evaluates the live graph through `currentPolicyViolations` (packages/core/src/policy-status.ts), through `evaluatePolicySet`,, cached on the graph's mutation count (`mutationCount`, [`ref-views.md`](./ref-views.md) §5.2) and a sha256 of `policy.json` and the parsed specs its `openapi` rules name (#2175, #2187). A spec that can't be read is a 400 on this read. `canPromoteFrontier` and `assess.ts` also call `evaluateAllPolicies` (packages/core/src/policy.ts:473, packages/core/src/assess.ts:150).

## `PolicyViolation` shape

```ts
{
  id: string,                  // ${policy.id}:${violation-context}
  policyId: string,
  policyName: string,
  severity: Policy['severity'],
  onViolation: Policy['onViolation'],
  ruleType: PolicyRule['type'],
  subject: { nodeId?: string; edgeId?: string; path?: string[] },
  message: string,
  observedAt: ISO8601,
  env?: string                 // the environment whose runtime evidence produced it (ADR-280)
}
```

## Deterministic ids

Same graph + same policies → same violation ids. A violation from one environment's evidence keeps its id when the graph holds one environment (an edge subject already names a named environment through the edge id, `OBSERVED@<env>`). When the graph holds more than one, a node or path subject's id is qualified with the environment, `${policy.id}:${context}@${env}`, so two environments never share an id; an edge subject is already distinct through its edge id. Append-only `policy-violations.ndjson` keys on `id`; duplicates skipped at write time. An environment's violation is a duplicate under either of its ids, with `@${env}` and without, so a project that gains or loses an environment doesn't record or announce a known one again (#2744). The record keeps the id it was written with. The same violation in another environment is a new one.

On main, an id is qualified with `@<env>` unless it already contains `@<env>:` (packages/core/src/policy.ts:559). Dedup is an in-memory id set in `PolicyViolationsLog.append`, hydrated from the file on first append (packages/core/src/policy.ts:864).

## Per-type dispatch

A rule or condition that names `RouteNode` means a route a client calls. A declared page (`RouteNode.page`, neat#2452) is not a `RouteNode` to it, as a subject or as a target, in the evaluators and in the proofs alike (`policyNodeType` in `@neat.is/types`), so a policy written for API routes holds the same nodes it held before pages were read.

```ts
const policyEvaluators: Record<RuleType, Evaluator> = {
  structural,
  compatibility,
  provenance,
  ownership,
  'blast-radius': blastRadius,
  'field-guard': fieldGuard,
}
```

Adding a rule type means one new entry plus the schema entry from `policy-schema.md`. ADR-297 adds `openapi` and `condition`.

**`openapi` (ADR-297).** For each service the rule covers, it reads the parsed operations of the rule's specs and the graph's RouteNodes, and reports each divergence of a type the rule's `checks` name (`spec-unimplemented`, `spec-undeclared`, `spec-violated`, computed as [`divergence-query.md`](./divergence-query.md) §5k says) as one violation, id `${policyId}:${check}:${service}:${METHOD} ${normalised template}`. The subject is the route when there is one, else the service, and the message names the spec's file and line. `spec-violated` divergences on one route share the id, so they are one violation naming every undeclared code.

**`condition` (ADR-297).** A state condition (`no-path`, `no-path-avoiding`, `keeps-edge`) is evaluated on the graph it is given: a path that exists, or an edge that is missing, is one violation whose subject is that path or edge. `no-new-edge` and `no-new-node-of-type` mean something only over a base and a head, so on a single graph they raise nothing and report `gate-only` in `GET /policies/status`; the gate holds them ([`formal-proofs.md`](./formal-proofs.md) section 7).

On main, `evaluateCondition` (packages/core/src/policy.ts:431) decides with `previewCondition` (packages/core/src/formal/conditions-check.ts:119), the decider `check_conditions` previews with. The id is `${policyId}:${kind}:${from} -> ${to}`, and for `keeps-edge` `${policyId}:keeps-edge:${from} -${edgeType}-> ${to}`; the subject is `path`, the path's nodes or the missing edge's two ends. `GET /policies/status` does not report `gate-only` yet.

On main, the table is `policyEvaluators`, keyed by `PolicyRule['type']`, with `evaluateStructural`, `evaluateOwnership`, `evaluateProvenance`, `evaluateBlastRadius`, `evaluateCompatibility`, `evaluateFieldGuard`, `evaluateOpenApi` and `evaluateCondition` (packages/core/src/policy.ts). `evaluateOpenApi` reads the parsed specs from `EvaluationContext.specs`, so a caller that passes none (the gate, `canPromoteFrontier`, `assess.ts`) gets no `openapi` violation; `POST /policies/check`, the policy loop and the current-violations read pass them.

`compatibility`'s driver-engine check walks every `CONNECTS_TO` out of the ServiceNode and out of each FileNode it `CONTAINS` (Deniz, 2026-12-07, #1935; `divergence-query.md` §5l), whatever the edge's provenance, so a file-first database edge is checked like a service-level one. A violation's subject is still the service, with the edge that reached the database, one per (driver, engine) pair.

`field-guard` (ADR-169) is the sixth evaluator. For every node of the rule's `nodeType` (optionally narrowed to an InfraNode `nodeKind`), it asserts set A ⊆ set B on that one node: set A is the rule's `subjectSet` (a named selector; `client-written-columns` reads `ColumnAttr` whose `sdkWrites` includes `'client'`, read defensively so an untagged column contributes nothing), set B is the node's `guardSet` string[] attribute. A member of A absent from B is one violation, id `${policyId}:${nodeId}:${field}`. A node whose `guardSet` attribute is absent is **indeterminate**: skipped, never a false positive. A new instance of the generic rule is a new `subjectSet` value plus a branch in the evaluator's set-A resolver; the `RuleEvaluator` interface is unchanged.

## Idempotency

Stateless. Same inputs → same violations.

## Synchronous gate path (ADR-093) and the built-in divergence bundle (ADR-095)

The triggers above are the **flag path**: settled provenance lands, then policies evaluate, then a violation surfaces. The kernel (ADR-093) adds a second, **synchronous gate path** for proposals:

- **Settled provenance (OBSERVED / EXTRACTED / INFERRED / STALE) → flag (async, retrospective).** Unchanged. A fact is already real; blocking it is meaningless (ADR-093). The post-ingest / post-extract / post-stale triggers stay the flag path, and no blocking check enters the high-volume ingest path.
- **FRONTIER provenance → gate (sync, prospective).** `evaluateAllPolicies` runs **first**, against the proposed state `real ∪ delta`, before a FRONTIER edge graduates (ADR-094). The evaluation surface is the policy overlay's gate (ADR-105): the same per-type dispatch, evaluated over the proposed graph. A `block` refuses graduation ([`policy-actions.md`](./policy-actions.md), as widened); a pass graduates FRONTIER→OBSERVED.

  On main, the gate path is not built: `promoteFrontierEdges` graduates FRONTIER edges without evaluating policies (packages/core/src/ingest/frontier.ts:47).

Hypothetical evaluation stays **pure and read-only** over the proposed graph: `evaluateAllPolicies` already takes its `graph` argument, so the gate evaluates a `graph.copy()` with the delta applied (ADR-093 rung 1): no observer leak. The evaluator set is unchanged; only the graph it reads is the proposed one.

**The built-in divergence bundle (ADR-095).** The five divergence types are a standard policy bundle shipped by default: `missing-observed` is "an EXTRACTED edge with no OBSERVED twin," a `provenance` policy; the version/host/compat cases map to `compatibility` rules; structural cases to `structural` rules. The divergence engine is a built-in bundle over this evaluator, not a separate primitive (see [`divergence-query.md`](./divergence-query.md)); `get_divergences` stays a convenience view over the bundle's violations on settled provenance (the flag path).

On main, `divergences.ts` computes divergences without the policy evaluator, and `DivergenceTypeSchema` has thirteen values (packages/types/src/divergence.ts:412).

## Authority

Lives in `packages/core/src/policy.ts`. Reads the live graph; calls `compat.ts`; never mutates the graph. The gate path reads a proposed-state copy; it is still read-only over the graph it evaluates.

Full rationale: [ADR-043](../decisions.md#adr-043--policy-evaluation-contract). Daemon and hosted triggers, current violations and the two new evaluators: [ADR-297](../decisions.md#adr-297-policies-read-openapi-specs-and-standing-lean-conditions-and-are-evaluated-wherever-an-agent-reads-them).
