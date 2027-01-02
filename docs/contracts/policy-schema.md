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

**`neat.json` (ADR-333).** When a valid `neat.json` sits beside `policy.json` and has a `policies` key, its policies are the project's, in the same `Policy` shape with strict keys, and `policy.json` is ignored; an explicit `policies: []` means none. A `neat.json` with no `policies` key leaves `policy.json` read, so adding `neat.json` for another setting never switches a project's rules off. A broken `neat.json`, one that is a symbolic link, or one over 4 MB leaves `policy.json` read by a running daemon and the policy reads, with the notice below. **The gate never falls back:** a broken `neat.json` makes `proven-policies` `unknown`, whether or not there's a `policy.json`, and it says the file can't be read and that this isn't a pass. The `policy.json` beside it can hold older rules, so a change could otherwise drop its rules by breaking the file (#2656). The sandbox `openapi` check takes no rules from it either. When `neat.json` is broken and there is no `policy.json`, the policies are unreadable everywhere, never an empty set or a pass: the policy reads answer that error, and a running daemon keeps the policies it last read, saying so in its log, until the file is fixed. Whenever both files are in play, NEAT says which was read: in `GET /policies` and `GET /policies/status` (`notice`), on the gate's `proven-policies` result, and in the daemon's log when the policy loop loads. Every reader goes through `readPolicySource` (`packages/core/src/policy-text.ts`): the daemon's policy loop, which also watches `neat.json`; the policy routes; the hosted repo sync; and the gate, where `proven-policies` is registered when `neat.json` holds policies, and when it is broken. That `unknown` is required, so it blocks, when base had policies to hold head to, or when what base had isn't known. When base had none, or its own `neat.json` is as unreadable, it is reported and doesn't block, since a broken first `neat.json` alone doesn't (ADR-333 decision 5). **A pull request is held to base's policies as well as its own** ([`formal-proofs.md`](./formal-proofs.md) section 1, neat#2715), so removing or loosening one takes effect once it merges. **An unknown top-level key doesn't break the file.** It's left out, the rest is read, and the notice names it, so a setting from a newer NEAT doesn't switch an older one's rules off. A key inside a policy or a rule is still an error. An unknown key that seems to hold the policies does break the file, since leaving it out would drop the rules: one whose name is `policies` or `policy` misspelled (it starts with "poli", or is within two letters of either), or one that holds a policy or a bare rule, whatever it is called (an entry with a `rule`, or with a policy rule's `type`, in a list, in a map or under a nested `policies`). **A top-level key written twice breaks the file.** JSON keeps the last one without a word, so a merge that kept both sides' lines could leave an empty `policies` in force. A key is repeated only when it is a plain name of up to 40 characters. A link counts as broken here: one inside the repository isn't followed for policies, and one leading outside is never read.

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

**Discovery, the cases ADR-297 leaves open (#2228).**

- **Where it looks.** One walk of the scan root by the source walker, so `.gitignore` and `IGNORED_DIRS` (`node_modules`, `vendor`, `dist` and the rest) apply, over files ending `.yaml`, `.yml` or `.json`. Test material is skipped the way route and `.proto` discovery skip it (`isTestOrFixturePath`, read relative to the nearest discovered service, or to the scan root when none contains the file). Manifests, lockfiles and tool configs are skipped by name: `package.json`, `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `composer.json`, `tsconfig*.json`, `jsconfig*.json`, `ormconfig.*` and compose files.
- **How cheaply.** A file named `openapi.yaml`, `openapi.yml` or `openapi.json` (any letter case) is a spec by its name. Any other candidate is decided from its first 16 KiB: a top-level `openapi` key (a YAML key at column 0, a JSON key at depth 1) whose value starts `3.0` or `3.1` makes it a spec, and a top-level `swagger` key whose value is a version (`2.0`) makes it a swagger file; a `swagger:` block of settings, such as springfox's in a Spring `application.yml`, does not. When the prefix ends before either key turns up and every top-level key it did see is one an OpenAPI document has (`info`, `servers`, `paths`, `webhooks`, `components`, `security`, `tags`, `externalDocs`, `jsonSchemaDialect`, or an `x-` extension), the whole file is read once to decide, so a spec written with sorted keys is still found. No other file is read past its first 16 KiB. A file over 32 MiB is not read; when its name or its prefix makes it a spec, that is an extraction error naming the limit.
- **What is an error.** Each goes through the extractor's error sink (ADR-065), into `errors.ndjson`, naming the file: a swagger file ("only OpenAPI 3.0 and 3.1 are read"); a file named `openapi.*` that fails to parse or whose `openapi` is not 3.0 or 3.1; and each remote or root-escaping `$ref`, whose part is skipped while the rest of the spec is read. A file of any other name whose `openapi` is another version (`3.2`, `2.0`) is not a spec and is not reported.
- **Where the set lives.** In memory, per project graph and per extraction source (the pass's `source`, or none): each entry is the file (relative to the scan root), its owner (the nearest discovered service, ADR-200), and its parsed operations or the error that stopped the read. Every full extraction pass replaces its own source's set whole; a pass scoped to `security` does not touch it. Whatever holds the graph reads it: the daemon slot and `neat watch` through their policy loop, and the REST routes. It is not graph data: it is never in the snapshot, and after a restart it is empty until the boot pass rebuilds it.
- **Watching.** The policy loop watches every discovered spec under its own project root (the directory holding `policy.json`), beside the named specs, by mtime. A change re-parses that entry, and a file that is gone drops out of the set. A spec created between passes joins the set on the next extraction pass; under `neat watch` that is the pass the new file triggers. Specs discovered under another root, such as a hosted clone that is removed after its pass, are held but not watched.
- **Only named specs count, enforced at the evaluator.** The discovered set is never handed to an evaluator. Evaluation reads the specs the `openapi` rules name, as before, and a named spec is read whether discovery found it or not (one under a `fixtures` directory, say). A discovered spec no rule names changes no violation, divergence or gate condition, and an edit to one re-parses its entry without re-evaluating anything.
- **`neat watch`.** `classifyChange` gains two cases. `policy.json` at the scan root maps to a `policies` phase alone: no extractor runs and the policy loop reloads at once. A file the discovered set holds, or one named `openapi.*`, keeps the phases it had and adds `openapi`: discovery runs again and the policy loop reloads, and the phases that already read the file (the configs phase records a YAML file's existence) still see it change or go. Any other `.yaml`, `.yml` or `.json` that discovery reads does the same, since an edit can make it a spec; a file discovery skips by name (a compose file, a manifest, a lockfile) keeps exactly the phases it had.

On main, `loadPolicySources` reads the specs the `openapi` rules name, each once, when a caller asks for the policy sources (packages/core/src/policy.ts:953), through `loadOpenApiSpec` (packages/core/src/openapi.ts:379); ownership is read off the graph's ServiceNode `repoPath` at evaluation (`specOwner`, packages/core/src/spec-divergences.ts). Evaluation still re-reads the named specs on each policy read, as it re-reads `policy.json`, rather than taking them from the discovered set. For the sandbox `openapi` check, `loadOpenApiSpec` with `shapes` also says where each operation's parameters, request body and responses sit, refs followed and every ref beneath them resolved by the same rules, and carries the files it read as plain data (packages/core/src/openapi.ts:71, :499); the policy reads don't ask for them.

On main, a full extraction pass runs `discoverOpenApiSpecs` (packages/core/src/extract/openapi.ts:57, called at packages/core/src/extract/index.ts:291), which decides each candidate with `readDiscoveredSpec` and `sniffSpecText` (packages/core/src/openapi.ts:558, packages/core/src/openapi.ts:536; the bounds are `SPEC_PREFIX_BYTES` and `MAX_SPEC_BYTES`, packages/core/src/openapi.ts:392). The set is kept by `setDiscoveredSpecs` in `spec-sources.ts`, a per-graph WeakMap keyed by source (packages/core/src/spec-sources.ts:46), and read through `discoveredSpecSets` and `discoveredSpecsUnder` (packages/core/src/spec-sources.ts:58, packages/core/src/spec-sources.ts:63); `refreshDiscoveredSpec` re-reads one entry (packages/core/src/spec-sources.ts:80). Of the REST routes, `GET /policies` reads the set, to list each discovered spec beside the named ones, a hosted repo's included (`readAuthoredPolicies` and `hostedAuthoredPolicies`, packages/core/src/policy-status.ts:118, packages/core/src/policy-status.ts:167, #2290); the routes that evaluate do not, since only named specs count.

## Loading

Loaded at startup; reloaded on file change. The watch loop treats `policy.json` as a phase trigger. Under ADR-297 the same holds in `neatd` and for every discovered spec file, and the hosted repo sync reads `policy.json` and the specs from each clone before it removes the clone (see [`policy-evaluation.md`](./policy-evaluation.md)).

On a hosted project there is one `policy.json` per bound repo, each read from its clone on every repo-sync pass, and the project's policies are their union, one policy per id, as [`policy-evaluation.md`](./policy-evaluation.md) ("A hosted project's policy set") says. A policy `id` is unique within one file; the same id in two repos' files is not a duplicate but the same policy, declared twice.

On main, the repo sync reads each clone with `readDirectoryPolicySources` (packages/core/src/policy-sources.ts:57), which shares `readNamedSpecs` (packages/core/src/policy-sources.ts:25) with `loadPolicySpecs`, and the slot keeps the result per repo in `HostedPolicySources` (packages/core/src/policy-union.ts:246). Messages from that read name files relative to the clone, never the clone directory.

On main, `startWatch` and each `neatd` slot watch `policy.json` and each spec file its `openapi` rules name by mtime, checked every 2s. On a change to any of them they reload both and re-evaluate when either moved: a spec that was missing comes in once it appears, and an edited spec takes effect without touching `policy.json` (packages/core/src/policy-triggers.ts). A file a spec reaches through a `$ref` is re-read on each reload but not watched itself. The policy loop also watches every spec discovered under its root, re-reading the entry on a change (`syncSpecWatches`, packages/core/src/policy-triggers.ts:285). `classifyChange` maps the root `policy.json` to the `policies` phase alone and adds the `openapi` phase to a spec's other phases (packages/core/src/watch.ts:157, packages/core/src/watch.ts:167, packages/core/src/watch.ts:235); a `policies`-only change reloads the loop without running any extractor (packages/core/src/watch.ts:756), and the `openapi` phase reruns discovery (packages/core/src/watch.ts:353). The REST routes re-read the file and the named specs on every request.

## Validation

`PolicyFileSchema.parse(json)` on load. Failure throws with the Zod error. Every policy read then reports that error, never an empty set of violations (ADR-297). The same goes for a spec that fails to parse. A ref that fails to resolve is not a parse failure: its part is skipped and the rest of the spec is read.

A file that fails to parse on a reload holds no policy in force. The triggers log the error and evaluate nothing until the file parses again; they do not keep evaluating the last set that parsed, which would record violations under policies the file no longer states.

On a hosted project the same holds for the set: one bound repo's `policy.json` that fails to read or parse holds the whole project's set out of force, and every policy read reports it naming the repo, until it parses again. A spec that fails to load is reported naming its repo too.

On main, that is `startPolicyTriggers` (packages/core/src/policy-triggers.ts).

On main, a missing `policy.json` is not an error: `loadPolicyFile` returns no policies. A named spec that can't be read makes `POST /policies/check`, `GET /policies/violations` and `GET /policies/status` answer 400 naming it, and `GET /policies` lists it as not loaded with its error in `sources.errors` ([`policy-tools.md`](./policy-tools.md)); the policy loop logs it and keeps every other policy in force, the `openapi` rule raising nothing until its spec can be read.

Full rationale: [ADR-042](../decisions.md#adr-042--policy-schema-contract). OpenAPI sources and the two new rule types: [ADR-297](../decisions.md#adr-297-policies-read-openapi-specs-and-standing-lean-conditions-and-are-evaluated-wherever-an-agent-reads-them).
