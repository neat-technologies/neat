---
name: policy-tools
description: Single MCP tool check_policies (covers state-read, dry-run, the rules governing a node and, with authored, the authored set and its sources). With no argument it returns the current violations and a status line per policy, never the ledger (ADR-297). REST under /policies, including GET /policies/status. MCP resource at neat://policies/violations.
governs:
  - "packages/mcp/src/index.ts"
  - "packages/mcp/src/tools.ts"
  - "packages/mcp/src/resources.ts"
  - "packages/core/src/api.ts"
adr: [ADR-045, ADR-039, ADR-040, ADR-026, ADR-297]
enforcement: [lint, review]
---

# Policy tool surface contract

The fourth of four policy contracts. Sibling contracts: [`policy-schema.md`](./policy-schema.md), [`policy-evaluation.md`](./policy-evaluation.md), [`policy-actions.md`](./policy-actions.md).

## One MCP tool: `check_policies`

```ts
check_policies({
  project?: string,
  scope?: 'all' | 'unresolved' | { policyId: string },
  hypotheticalAction?: { kind: 'promote-frontier' | 'add-edge', ... },
  applicableTo?: string,
  authored?: boolean
})
```

One argument picks the mode, and the first one present wins: `applicableTo`, then `authored`, then `hypotheticalAction`; with none of them it is the state read. `scope: { policyId }` narrows the state read and the authored read to that policy.

- **No `hypotheticalAction`** → returns current violations: the ones the live graph has now ([`policy-evaluation.md`](./policy-evaluation.md), current violations on read), never the ledger, so the tool can't call the code clean while violations exist. Under ADR-297 the answer also carries one status line per policy (`pass`, `fail`, `gate-only` or `error`), and a `policy.json` or spec that fails to parse is reported as that error, never as "no violations".

  On main, it reads `GET /policies/violations` and `GET /policies/status` (packages/mcp/src/tools/policy.ts), says when no policy is configured rather than calling the code clean, and reports a `policy.json` the daemon can't read as an error (#2175).
- **`hypotheticalAction` provided** → dry-run evaluation, returns violations that would result.

  On main, `POST /policies/check` evaluates the graph the request reads and does not apply the action, with the OpenAPI specs the `openapi` rules name, and answers 400 naming a spec that fails to load (packages/core/src/api.ts:2196).
- **`applicableTo: <nodeId>`** → the policies that govern that node, as context ([`policies-soft-guardrail.md`](./policies-soft-guardrail.md)). Informs, never blocks.
- **`authored: true`** → the authored policy set and its sources, read from `GET /policies`: each policy's id, name, severity, action and rule type, then each OpenAPI spec, discovered or named by an `openapi` rule (its path, owning service, the rules naming it, whether it loaded and its operation count), each spec that failed to load with the reason, and each part of a loaded spec that was skipped. A `policy.json` that fails to parse is reported as that error, never as an empty set, and a spec that failed to load is named as an error in the answer, never left out.

The audit's two-tool split (`evaluate_policy` + `get_policy_violations`) is rejected per CLAUDE.md framing.

**One policy tool (ADR-297).** Deniz (2026-12-07): "Fold `policy_read` into `check_policies`, so agents get one policy tool." `check_policies` also returns the authored policy set and its sources (`GET /policies`) when asked for it, with `authored: true`, and `policy_read` is removed.

On main, `check_policies` reads `GET /policies` when `authored` is set (packages/mcp/src/tools/policy.ts:73) and renders each policy, then the sources, naming a spec that failed to load as `FAILED TO LOAD` with its load error, and a discovered spec no rule names as not evaluated (packages/mcp/src/tools/policy.ts:265, :291). With no policies authored it still lists the discovered specs, and the failed-to-load count in its summary counts only the specs a rule names (#2290). `policy_read` is gone from the manifest and the `policy` family is `check_policies` alone (packages/mcp/src/session-surface.ts:52).

OpenAPI divergences reach the agent through `get_divergences` ([`divergence-query.md`](./divergence-query.md) §5k), and as violations through `check_policies` when an `openapi` rule covers the service (ADR-297).

## REST endpoints under `/policies`

| Path | Returns |
|------|---------|
| `GET /policies` | parsed `policy.json`, and under ADR-297 the policy sources beside it: `{ version, policies, sources: { specs, errors, skipped } }`. `specs` has one entry per discovered OpenAPI spec and per spec an `openapi` rule names, the named ones first in the order the rules first name them, then the discovered ones no rule names, by path. A spec both named and discovered is listed once, as named, read the way the policies naming it read it. Each entry has `file` (the repo-relative path, normalised), `service` (the nearest discovered service containing the file, ADR-200, absent when none does; a rule's own `service` is on its policy), `policies` (the ids of the rules that name it), `loaded`, and `operations` (a count, present when it loaded). A discovered spec no rule names is listed with `policies: []`, and produces nothing until a rule names it (ADR-297 decision 1): listing it is a read of the discovered set the latest extraction pass kept under the project root ([`policy-schema.md`](./policy-schema.md), Discovery), never a reason to evaluate it, and the route does not re-read it. `errors` is `{ file, message }` for each spec that could not be read, named or discovered (a discovered swagger file, one over the size limit, an `openapi.*` file that fails to parse), `skipped` the same for each part of a read spec that was skipped (a remote or escaping `$ref`). A spec that fails to load is reported there and the route still answers 200, since this is the read that lists the sources; a `policy.json` that fails to parse is a 400, never an empty set |
| `GET /policies/violations` | current violations, `?severity=` and `?policyId=` filterable. `?history=1` returns the `policy-violations.ndjson` ledger instead (ADR-297) |
| `GET /policies/status` | ADR-297: one row per policy: `policyId`, `name`, `ruleType`, `onViolation`, `source` (`policy.json` or a spec path), `status` (`pass`, `fail`, `gate-only` or `error`), `violations` (a count), `evaluatedAt`, and `proof` (`proven`, `refuted` or `unproven`) from the latest stored gate run when there is one |
| `POST /policies/check` | dry-run; body `{ hypotheticalAction }` → `{ allowed, violations }` |

On a hosted project these routes serve the union of the bound repos' policies ([`policy-evaluation.md`](./policy-evaluation.md), "A hosted project's policy set"): `GET /policies` lists each id once, as merged; its `sources` list each repo's named specs and then each repo's discovered specs no rule of its own names, with their load errors and skipped parts, every file as `owner/name:path`, with no `service`, which is read from one repo's tree; and it adds `repos`, each bound repo's policies as its `policy.json` declares them (`[{ repo: 'owner/name', policies }]`), so a policy two repos declare differently shows both rules; a status row's `source` is `owner/name:policy.json` for each repo that declares the policy, joined with `, `; `GET /policies/violations`, `GET /policies/status` and `POST /policies/check` evaluate every repo's rule. A bound repo whose `policy.json` fails to read or parse, or whose sources have not been read since the daemon started, makes each of these routes answer 400 naming the repo, as a local `policy.json` that fails to parse does.

**A hosted project's sources, one merged list (#2290).** A hosted `GET /policies` answers one `sources` for the project, every file prefixed with the repo it is in, rather than a `sources` per bound repo. That keeps the one `PoliciesResponse` shape a local project answers with, so `check_policies` renders both the same way; it names a spec's repo the way a status row's `source` names a policy's (`owner/name:policy.json`) and the way [`policy-evaluation.md`](./policy-evaluation.md) holds a spec to be its own repo's; and `repos` already carries the per-repo view of the policies themselves. The named specs come first, repo by repo in `owner/name` order as the merge lists them, then each repo's discovered specs that no rule in that repo names, in the same repo order and by path. A repo's discovered specs are the set its latest repo-sync pass discovered: the clone is removed after the pass, but the discovered set keeps each spec's file, owner and parsed operations, or the errors that stopped the read, in memory under the pass's source, `owner/name` ([`policy-schema.md`](./policy-schema.md), Discovery). Only the repos the merged set holds are listed, and their messages name no clone directory. A spec named by a rule in another repo is still listed for its own repo, since the same path in two repos is two specs.

On main, `GET /policies/violations`, `GET /policies/status` and `POST /policies/check` read a hosted project's set through one resolver, `policySourcesFor` (packages/core/src/api.ts:2791), over the daemon's `hostedPolicies` lookup (packages/core/src/daemon.ts:1305). `GET /policies` reads the merged set from the same lookup (packages/core/src/api.ts:2234), with its `sources` built in `mergeRepoPolicies` (packages/core/src/policy-union.ts:168), and adds `repos` only on a hosted project.

On main, `GET /policies` answers through `readAuthoredPolicies` (packages/core/src/api.ts:2252, packages/core/src/policy-status.ts:118), which reads the named specs with `loadPolicySpecs` and takes each owner from `specOwner`, then lists the discovered specs no rule names from `discoveredSpecsUnder` over the directory holding `policy.json` (packages/core/src/policy-status.ts:151, packages/core/src/spec-sources.ts:63), deduplicated across extraction sources and sorted by path (`addDiscovered`, packages/core/src/policy-status.ts:208). Nothing it lists is handed to an evaluator. On a hosted project the same call takes the slot's merged set and answers through `hostedAuthoredPolicies` (packages/core/src/policy-status.ts:167), which copies the merge's named sources and adds each declared repo's discovered set, found by its source in `discoveredSpecSets` (packages/core/src/spec-sources.ts:58), with the clone root scrubbed from each message (#2290). Both ADR-297 routes are served (#2175). A status row is `pass` or `fail`: `gate-only` arrives with the `condition` rule type, and no row is `error` yet, since a `policy.json` or a named OpenAPI spec that fails to load fails the whole read with a 400 instead. `proof` is read from the latest stored run's `proven-policies` result, by the `encoded` ids it records ([`formal-proofs.md`](./formal-proofs.md)), and is absent for a run stored before those were.

The audit's `/policy/violations` (singular) is rejected. `/policies` is the resource root with `/violations` as a sub-resource.

On main, `GET /policies/applicable?node=` also exists (packages/core/src/api.ts:1618), and `POST /policies/check` accepts `?ref=` and evaluates one environment, the project's default (packages/core/src/api.ts:1645).

## MCP resource

`neat://policies/violations`: subscribers get `notifications/resources/updated` whenever a new violation appends. Same pattern as `neat://incidents`. Under ADR-297 it notifies when the current set changes, for `alert` and `block` violations only ([`policy-actions.md`](./policy-actions.md)).

On main, the server compares the sorted ids of the `alert` and `block` violations `GET /policies/violations` returns at each poll, and the first poll only seeds (packages/mcp/src/resources.ts:359).

## Three-part response format

`check_policies` returns the format from [mcp-tools.md](./mcp-tools.md). Confidence `1.00` for confirmed violations; lower for hypothetical-action results.

## Project scoping

Routes dual-mount at `/policies` and `/projects/:project/policies` per ADR-026.

Full rationale: [ADR-045](../decisions.md#adr-045--policy-tool-surface-contract). Current violations, status and the hosted surfaces: [ADR-297](../decisions.md#adr-297-policies-read-openapi-specs-and-standing-lean-conditions-and-are-evaluated-wherever-an-agent-reads-them).
