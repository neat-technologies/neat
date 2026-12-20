---
name: policy-schema
description: policy.json at project root, version 1, discriminated union of rule types (structural, compatibility, provenance, ownership, blast-radius, field-guard, and from ADR-297 openapi and condition), Zod-validated at load and on file change. OpenAPI 3.0 and 3.1 files are policy sources the extractor reads, never graph nodes (ADR-297).
governs:
  - "packages/types/src/policy.ts"
  - "packages/core/src/policy.ts"
  - "packages/core/src/watch.ts"
adr: [ADR-042, ADR-110, ADR-297]
enforcement: [lint, review]
---

# Policy schema contract

The first of four policy contracts. Sibling contracts: [`policy-evaluation.md`](./policy-evaluation.md), [`policy-actions.md`](./policy-actions.md), [`policy-tools.md`](./policy-tools.md).

## File location

`policy.json` at the **project root**: not under `neat-out/`. Version-controlled in the user's repo. Declares the policies the project asserts about its own architecture.

## Top-level shape

```ts
{
  version: 1,
  policies: Policy[]
}
```

`version: z.literal(1)`. Bumping requires an ADR.

## `Policy` shape

```ts
{
  id: string,                  // unique within the file
  name: string,
  description?: string,
  severity: 'info' | 'warning' | 'error' | 'critical',
  onViolation: 'alert' | 'log' | 'block',
  rule: PolicyRule
}
```

`id` uniqueness is checked at load. Duplicates fail loudly.

On main, `onViolation` is optional; when it is omitted the engine derives it from severity (packages/types/src/policy.ts:140, packages/core/src/policy.ts:73).

## Six rule types

Discriminated by `rule.type`:

| Type | Asserts |
|------|---------|
| `structural` | "every ServiceNode must have a CONNECTS_TO edge to a DatabaseNode." |
| `compatibility` | re-runs `compat.ts` against current graph state. Catches OBSERVED-vs-EXTRACTED divergence. |
| `provenance` | "every CALLS edge to `service:payments` must have OBSERVED provenance." |
| `ownership` | "every ServiceNode must declare an `owner` field." |
| `blast-radius` | "no ServiceNode may have more than N transitively-affected dependents." Computed via `getBlastRadius`, which walks inbound to the nodes that break if the subject changes (see [`get-blast-radius.md`](./get-blast-radius.md), [ADR-110](../decisions.md#adr-110--blast-radius-is-the-inbound-dependents-traversal-supersedes-adr-038s-direction)). |
| `field-guard` | "on one node, every member of declared set A must appear in declared set B" ([ADR-169](../decisions.md#adr-169--the-field-guard-policy-a-generic-declared-set-subset-rule-firestorerules-its-first-instance)). Generic and data-configured: `nodeType` (+ optional `nodeKind`), `subjectSet` (the named selector for set A), `guardSet` (the string[] node attribute holding set B). First instance: a Firestore collection: A = client-written columns (`ColumnAttr` whose `sdkWrites` includes `'client'`), B = `guardedFields` folded from `firestore.rules`. A node whose `guardSet` attribute is absent is indeterminate: the check stays silent. |

ADR-297 adds two types. They land with the #1920 code PRs; on main the union has the six above, `condition` and `openapi`.

| Type | Asserts |
|------|---------|
| `openapi` | "this service implements its OpenAPI spec, and serves nothing the spec doesn't declare." Shape `{ type: 'openapi', spec: string, service?: string, checks?: ('unimplemented' \| 'undeclared' \| 'violated')[] }`. `spec` is a repo-relative path and is required: a spec counts only once a policy names it; `service` defaults to the spec's owner; `checks` defaults to all three. Each check is the matching divergence type in [`divergence-query.md`](./divergence-query.md) §5k, turned into a violation. |
| `condition` | a standing condition in the `check_conditions` language: `{ type: 'condition', condition: StatedCondition }`, the same schema as a `.neat/conditions.json` element (`no-path`, `no-new-edge`, `keeps-edge`, `no-new-node-of-type`, and `no-path-avoiding`), with nodes named by id. The condition means what [`formal-proofs.md`](./formal-proofs.md) section 7 says it means. |

Each type has its own `PolicyRule<type>` Zod sub-schema. Adding a new type requires an ADR amendment. `ApplicablePolicySchema.ruleType` follows the union rather than repeating the list.

On main, the sub-schemas are `StructuralRuleSchema`, `CompatibilityRuleSchema`, `ProvenanceRuleSchema`, `OwnershipRuleSchema`, `BlastRadiusRuleSchema`, `FieldGuardRuleSchema`, `OpenApiRuleSchema` and `ConditionRuleSchema`, joined in `PolicyRuleSchema` (packages/types/src/policy.ts). `ApplicablePolicySchema.ruleType` and `PolicyViolationSchema.ruleType` read the types off the union through `PolicyRuleTypeSchema`.

## Policy sources: OpenAPI files (ADR-297)

An OpenAPI spec is a policy format, not a graph node. Deniz (ADR-297, Q2): "itll be a policy format not a node".

- **Read by the extractor.** Files named `openapi.yaml`, `openapi.yml` or `openapi.json`, and any `.yaml`, `.yml` or `.json` file whose top-level `openapi` key starts `3.0` or `3.1`, are parsed as data during extraction. A file with `swagger: "2.0"` is an extraction error naming the file. Local and relative-file `$ref`s inside the scan root resolve; a remote ref, or one that leaves the scan root, is an extraction error and its part is skipped. Nothing is fetched.
- **Owned by a service.** The nearest discovered service containing the file (ADR-200), unless an `openapi` rule names one.
- **Kept beside `policy.json`.** The parsed operations are held in the project slot's state with the loaded policies, and rebuilt on each extraction pass and on change. No ApiOperationNode, no spec attribute on any node, nothing in the snapshot.
- **An operation** is `(service, METHOD, template)` for each path item and HTTP method. The template is the path of the `servers[].url` in force (operation over path item over top level, variables at their `default`) joined to the path key. It keeps its `operationId`, file and line, declared response codes (exact codes, `1XX` to `5XX`, `default`) and references to its parameter and schema objects.
- **Only policy-named specs count.** Deniz (ADR-297, 2026-12-07): "Only policy-named specs feed `get_divergences`, not every discovered spec. A spec counts once a policy names it, and then its violations can be gated." A spec no `openapi` rule names by its path is read but produces nothing: no divergence, no violation, no gate condition. The rule that names it opts it in: its divergences, violations, status and the gate.

On main, `loadPolicySources` reads the specs the `openapi` rules name, each once, when a caller asks for the policy sources (packages/core/src/policy.ts:902), through `loadOpenApiSpec` (packages/core/src/openapi.ts:272); ownership is read off the graph's ServiceNode `repoPath` at evaluation (`specOwner`, packages/core/src/spec-divergences.ts). Not on main yet: extraction discovering specs no rule names, the parsed operations held in the slot's state (each policy read re-reads them, as it re-reads `policy.json`), and an operation's references to its parameter and schema objects, which the sandbox check will need.

## Loading

Loaded at startup; reloaded on file change. The watch loop treats `policy.json` as a phase trigger. Under ADR-297 the same holds in `neatd` and for every discovered spec file, and the hosted repo sync reads `policy.json` and the specs from each clone before it removes the clone (see [`policy-evaluation.md`](./policy-evaluation.md)).

On a hosted project there is one `policy.json` per bound repo, each read from its clone on every repo-sync pass, and the project's policies are their union, one policy per id, as [`policy-evaluation.md`](./policy-evaluation.md) ("A hosted project's policy set") says. A policy `id` is unique within one file; the same id in two repos' files is not a duplicate but the same policy, declared twice.

On main, the repo sync reads each clone with `readDirectoryPolicySources` (packages/core/src/policy-sources.ts:57), which shares `readNamedSpecs` (packages/core/src/policy-sources.ts:25) with `loadPolicySpecs`, and the slot keeps the result per repo in `HostedPolicySources` (packages/core/src/policy-union.ts:199). Messages from that read name files relative to the clone, never the clone directory.

On main, `startWatch` and each `neatd` slot watch `policy.json` and each spec file its `openapi` rules name by mtime, checked every 2s. On a change to any of them they reload both and re-evaluate when either moved: a spec that was missing comes in once it appears, and an edited spec takes effect without touching `policy.json` (packages/core/src/policy-triggers.ts). A file a spec reaches through a `$ref` is re-read on each reload but not watched itself. The policy loop watches the file itself, so `classifyChange` has no `policy.json` case. The REST routes re-read the file and the named specs on every request.

## Validation

`PolicyFileSchema.parse(json)` on load. Failure throws with the Zod error. Every policy read then reports that error, never an empty set of violations (ADR-297). The same goes for a spec that fails to parse. A ref that fails to resolve is not a parse failure: its part is skipped and the rest of the spec is read.

A file that fails to parse on a reload holds no policy in force. The triggers log the error and evaluate nothing until the file parses again; they do not keep evaluating the last set that parsed, which would record violations under policies the file no longer states.

On a hosted project the same holds for the set: one bound repo's `policy.json` that fails to read or parse holds the whole project's set out of force, and every policy read reports it naming the repo, until it parses again. A spec that fails to load is reported naming its repo too.

On main, that is `startPolicyTriggers` (packages/core/src/policy-triggers.ts).

On main, a missing `policy.json` is not an error: `loadPolicyFile` returns no policies. A named spec that can't be read makes `POST /policies/check`, `GET /policies/violations` and `GET /policies/status` answer 400 naming it, and `GET /policies` lists it as not loaded with its error in `sources.errors` ([`policy-tools.md`](./policy-tools.md)); the policy loop logs it and keeps every other policy in force, the `openapi` rule raising nothing until its spec can be read.

Full rationale: [ADR-042](../decisions.md#adr-042--policy-schema-contract). OpenAPI sources and the two new rule types: [ADR-297](../decisions.md#adr-297-policies-read-openapi-specs-and-standing-lean-conditions-and-are-evaluated-wherever-an-agent-reads-them).
