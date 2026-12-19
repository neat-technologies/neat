---
name: policy-tools
description: Single MCP tool check_policies (covers state-read and dry-run). With no argument it returns the current violations and a status line per policy, never the ledger (ADR-297). REST under /policies, including GET /policies/status. MCP resource at neat://policies/violations.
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
  hypotheticalAction?: { kind: 'promote-frontier' | 'add-edge', ... }
})
```

- **No `hypotheticalAction`** → returns current violations: the ones the live graph has now ([`policy-evaluation.md`](./policy-evaluation.md), current violations on read), never the ledger, so the tool can't call the code clean while violations exist. Under ADR-297 the answer also carries one status line per policy (`pass`, `fail`, `gate-only` or `error`), and a `policy.json` or spec that fails to parse is reported as that error, never as "no violations".

  On main, it reads `GET /policies/violations` and `GET /policies/status` (packages/mcp/src/tools/policy.ts), says when no policy is configured rather than calling the code clean, and reports a `policy.json` the daemon can't read as an error (#2175).
- **`hypotheticalAction` provided** → dry-run evaluation, returns violations that would result.

  On main, `POST /policies/check` evaluates the graph the request reads and does not apply the action, with the OpenAPI specs the `openapi` rules name, and answers 400 naming a spec that fails to load (packages/core/src/api.ts:2196).

The audit's two-tool split (`evaluate_policy` + `get_policy_violations`) is rejected per CLAUDE.md framing.

On main, `check_policies` also takes `applicableTo` (the soft guardrail read), and a second tool, `policy_read`, returns the authored `policy.json` through `GET /policies` (packages/mcp/src/tools/policy.ts:214, packages/mcp/src/tools/policy.ts:221).

**One policy tool (ADR-297).** Deniz (2026-12-07): "Fold `policy_read` into `check_policies`, so agents get one policy tool." `check_policies` also returns the authored policy set and its sources (`GET /policies`) when asked for it, and `policy_read` is removed. This lands with the #1920 code PRs; until then both tools are on main as above.

OpenAPI divergences reach the agent through `get_divergences` ([`divergence-query.md`](./divergence-query.md) §5k), and as violations through `check_policies` when an `openapi` rule covers the service (ADR-297).

## REST endpoints under `/policies`

| Path | Returns |
|------|---------|
| `GET /policies` | parsed `policy.json`, and under ADR-297 the policy sources (each discovered OpenAPI file, its owning service and operation count) |
| `GET /policies/violations` | current violations, `?severity=` and `?policyId=` filterable. `?history=1` returns the `policy-violations.ndjson` ledger instead (ADR-297) |
| `GET /policies/status` | ADR-297: one row per policy: `policyId`, `name`, `ruleType`, `onViolation`, `source` (`policy.json` or a spec path), `status` (`pass`, `fail`, `gate-only` or `error`), `violations` (a count), `evaluatedAt`, and `proof` (`proven`, `refuted` or `unproven`) from the latest stored gate run when there is one |
| `POST /policies/check` | dry-run; body `{ hypotheticalAction }` → `{ allowed, violations }` |

On a hosted project these routes serve the union of the bound repos' policies ([`policy-evaluation.md`](./policy-evaluation.md), "A hosted project's policy set"): `GET /policies` lists each id once, as merged, and adds `repos`, each bound repo's policies as its `policy.json` declares them (`[{ repo: 'owner/name', policies }]`), so a policy two repos declare differently shows both rules; a status row's `source` is `owner/name:policy.json` for each repo that declares the policy, joined with `, `; `GET /policies/violations`, `GET /policies/status` and `POST /policies/check` evaluate every repo's rule. A bound repo whose `policy.json` fails to read or parse, or whose sources have not been read since the daemon started, makes each of these routes answer 400 naming the repo, as a local `policy.json` that fails to parse does.

On main, the four routes read a hosted project's set through one resolver, `policySourcesFor` (packages/core/src/api.ts:2781), over the daemon's `hostedPolicies` lookup (packages/core/src/daemon.ts:1299). `GET /policies` adds `repos` only on a hosted project.

On main, both routes are served (#2175). A status row is `pass` or `fail`: `gate-only` arrives with the `condition` rule type, and no row is `error` yet, since a `policy.json` or a named OpenAPI spec that fails to load fails the whole read with a 400 instead. `proof` is read from the latest stored run's `proven-policies` result, by the `encoded` ids it records ([`formal-proofs.md`](./formal-proofs.md)), and is absent for a run stored before those were.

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
