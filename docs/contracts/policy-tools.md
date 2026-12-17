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

On main, `check_policies` reads `GET /policies` when `authored` is set (packages/mcp/src/tools/policy.ts:72) and renders each policy, then the sources, naming a spec that failed to load as `FAILED TO LOAD` with its load error (packages/mcp/src/tools/policy.ts:262). `policy_read` is gone from the manifest and the `policy` family is `check_policies` alone (packages/mcp/src/session-surface.ts:52).

OpenAPI divergences reach the agent through `get_divergences` ([`divergence-query.md`](./divergence-query.md) §5k), and as violations through `check_policies` when an `openapi` rule covers the service (ADR-297).

## REST endpoints under `/policies`

| Path | Returns |
|------|---------|
| `GET /policies` | parsed `policy.json`, and under ADR-297 the policy sources beside it: `{ version, policies, sources: { specs, errors, skipped } }`. `specs` has one entry per discovered OpenAPI spec and per spec an `openapi` rule names, the named ones first in the order the rules first name them: `file` (the repo-relative path, normalised), `service` (the nearest discovered service containing the file, ADR-200, absent when none does; a rule's own `service` is on its policy), `policies` (the ids of the rules that name it), `loaded`, and `operations` (a count, present when it loaded). A discovered spec no rule names is listed with `policies: []`, and produces nothing until a rule names it (ADR-297 decision 1). `errors` is `{ file, message }` for each spec that could not be read, `skipped` the same for each part of a read spec that was skipped (a remote or escaping `$ref`). A spec that fails to load is reported there and the route still answers 200, since this is the read that lists the sources; a `policy.json` that fails to parse is a 400, never an empty set |
| `GET /policies/violations` | current violations, `?severity=` and `?policyId=` filterable. `?history=1` returns the `policy-violations.ndjson` ledger instead (ADR-297) |
| `GET /policies/status` | ADR-297: one row per policy: `policyId`, `name`, `ruleType`, `onViolation`, `source` (`policy.json` or a spec path), `status` (`pass`, `fail`, `gate-only` or `error`), `violations` (a count), `evaluatedAt`, and `proof` (`proven`, `refuted` or `unproven`) from the latest stored gate run when there is one |
| `POST /policies/check` | dry-run; body `{ hypotheticalAction }` → `{ allowed, violations }` |

On main, `GET /policies` answers through `readAuthoredPolicies` (packages/core/src/api.ts:2207, packages/core/src/policy-status.ts:87), which reads the named specs with `loadPolicySpecs` and takes each owner from `specOwner`. It lists the named specs only: extraction doesn't discover unnamed ones yet (#2228). Both ADR-297 routes are served (#2175). A status row is `pass` or `fail`: `gate-only` arrives with the `condition` rule type, and no row is `error` yet, since a `policy.json` or a named OpenAPI spec that fails to load fails the whole read with a 400 instead. `proof` is read from the latest stored run's `proven-policies` result, by the `encoded` ids it records ([`formal-proofs.md`](./formal-proofs.md)), and is absent for a run stored before those were.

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
