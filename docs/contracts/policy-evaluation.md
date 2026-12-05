---
name: policy-evaluation
description: evaluateAllPolicies is pure. Triggers post-ingest, post-extract, post-stale-transition. Per-type evaluator dispatch. Violations append to policy-violations.ndjson; ids are deterministic.
governs:
  - "packages/core/src/policy.ts"
  - "packages/core/src/ingest.ts"
  - "packages/core/src/extract/index.ts"
  - "packages/core/src/persist.ts"
adr: [ADR-043, ADR-042, ADR-030, ADR-093, ADR-095, ADR-105]
enforcement: [lint, review]
---

# Policy evaluation contract

The second of four policy contracts. Sibling contracts: [`policy-schema.md`](./policy-schema.md), [`policy-actions.md`](./policy-actions.md), [`policy-tools.md`](./policy-tools.md).

## Entry point

```ts
evaluateAllPolicies(
  graph: NeatGraph,
  policies: Policy[],
  ctx: EvaluationContext,                // { now: () => number }
  scope: PolicyEnvironmentScope = 'all'  // 'all' | { env: string }
): PolicyViolation[]
```

Pure function. Walks the policy list, dispatches each by `policy.rule.type` to a per-type evaluator, accumulates violations.

**Per environment (ADR-280 decision 7).** One set of policies, checked against each environment separately. On a graph with runtime evidence in a named environment, each policy is evaluated on the graph with no runtime edges and on the graph with only one environment's runtime edges (in-memory copies; the live graph is not written). A violation the static evaluation and every evaluated environment produce identically is static structure: it is reported once, with no `env`. Any other violation carries `env`. `scope: 'all'` evaluates every environment present (the violations ledger, watch, the graduation gate); `{ env }` answers for one (REST `POST /policies/check`, which resolves the project's default environment, see [`env-dimension.md`](./env-dimension.md) §7). A graph whose runtime evidence is all `unknown`, or that has none, is evaluated exactly as before.

## Triggers

- **Post-ingest**: after `handleSpan` completes.
- **Post-extract**: after `extractFromDirectory` completes.
- **Post-stale-transition**: after `markStaleEdges` ticks.

Each trigger is an `onPolicyTrigger(graph)` callback: on the ingest context `handleSpan` reads, on the `extractFromDirectory` options, and on the `startStalenessLoop` options. `startWatch` (`watch.ts`) wires one callback into all three; it runs `evaluateAllPolicies` and appends each violation to the log.

Other call sites are not separate triggers. REST `POST /policies/check` calls the same function, and MCP `check_policies` reaches it through that route (or reads the ledger through `GET /policies/violations`). `canPromoteFrontier` and the candidate assessment (`assess.ts`) call it too.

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

Same graph + same policies → same violation ids. A violation from one environment's evidence keeps its id when the graph holds one environment (an edge subject already names a named environment through the edge id, `OBSERVED@<env>`). When the graph holds more than one, the id is qualified with the environment, `${policy.id}:${context}@${env}`, unless it already names the environment (an edge id carrying `@<env>:`), so two environments never share an id. Append-only `policy-violations.ndjson` keys on `id`. `PolicyViolationsLog.append` skips an id it has already written (an in-memory set, hydrated from the file on first append) and emits a `policy-violation` event for each new one.

## Per-type dispatch

```ts
const policyEvaluators: { [K in PolicyRule['type']]: RuleEvaluator<...> } = {
  structural: evaluateStructural,
  ownership: evaluateOwnership,
  provenance: evaluateProvenance,
  'blast-radius': evaluateBlastRadius,
  compatibility: evaluateCompatibility,
  'field-guard': evaluateFieldGuard,
}
```

The table is keyed by every `PolicyRule['type']`, so a missing evaluator fails to compile. Adding a rule type means one new entry plus the schema entry from `policy-schema.md`.

`field-guard` (ADR-169) is the sixth evaluator. For every node of the rule's `nodeType` (optionally narrowed to an InfraNode `nodeKind`), it asserts set A ⊆ set B on that one node: set A is the rule's `subjectSet` (a named selector; `client-written-columns` reads `ColumnAttr` whose `sdkWrites` includes `'client'`, read defensively so an untagged column contributes nothing), set B is the node's `guardSet` string[] attribute. A member of A absent from B is one violation, id `${policyId}:${nodeId}:${field}`. A node whose `guardSet` attribute is absent is **indeterminate**: skipped, never a false positive. A new instance of the generic rule is a new `subjectSet` value plus a branch in the evaluator's set-A resolver; the `RuleEvaluator` interface is unchanged.

## Idempotency

Stateless. Same inputs → same violations.

## Synchronous gate path (ADR-093) and the built-in divergence bundle (ADR-095)

The triggers above are the **flag path**: settled provenance lands, then policies evaluate, then a violation surfaces. The kernel (ADR-093) adds a second, **synchronous gate path** for proposals:

- **Settled provenance (OBSERVED / EXTRACTED / INFERRED / STALE) → flag (async, retrospective).** Unchanged. A fact is already real; blocking it is meaningless (ADR-093). The post-ingest / post-extract / post-stale triggers stay the flag path, and no blocking check enters the high-volume ingest path.
- **FRONTIER provenance → gate (sync, prospective).** `evaluateAllPolicies` runs **first**, against the proposed state `real ∪ delta`, before a FRONTIER edge graduates (ADR-094). The evaluation surface is the policy overlay's gate (ADR-105): the same per-type dispatch, evaluated over the proposed graph. A `block` refuses graduation ([`policy-actions.md`](./policy-actions.md), as widened); a pass graduates FRONTIER→OBSERVED.

Hypothetical evaluation stays **pure and read-only** over the proposed graph: `evaluateAllPolicies` already takes its `graph` argument, so the gate evaluates a `graph.copy()` with the delta applied (ADR-093 rung 1), so nothing leaks to observers. The evaluator set is unchanged; only the graph it reads is the proposed one.

**The built-in divergence bundle (ADR-095).** The divergence types are a standard policy bundle shipped by default: `missing-observed` is "an EXTRACTED edge with no OBSERVED twin," a `provenance` policy; the version/host/compat cases map to `compatibility` rules; structural cases to `structural` rules. The divergence engine is a built-in bundle over this evaluator, not a separate primitive (see [`divergence-query.md`](./divergence-query.md)); `get_divergences` stays a convenience view over the bundle's violations on settled provenance (the flag path).

**Status.** Neither half is built yet. `promoteFrontierEdges` (`ingest/frontier.ts`) graduates FRONTIER edges without evaluating policies, and `divergences.ts` computes divergences without the policy evaluator.

## Authority

Lives in `packages/core/src/policy.ts`. Reads the graph it is given; calls `compat.ts`; never mutates the graph. The gate path reads a proposed-state copy; it is still read-only over the graph it evaluates.

Full rationale: [ADR-043](../decisions.md#adr-043--policy-evaluation-contract).
