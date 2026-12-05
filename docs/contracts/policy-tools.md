---
name: policy-tools
description: Single MCP tool check_policies (covers state-read and dry-run). REST under /policies. MCP resource at neat://policies/violations.
governs:
  - "packages/mcp/src/tools/policy.ts"
  - "packages/mcp/src/tools.ts"
  - "packages/mcp/src/resources.ts"
  - "packages/core/src/api.ts"
adr: [ADR-045, ADR-039, ADR-040, ADR-026]
enforcement: [lint, review]
---

# Policy tool surface contract

The fourth of four policy contracts. Sibling contracts: [`policy-schema.md`](./policy-schema.md), [`policy-evaluation.md`](./policy-evaluation.md), [`policy-actions.md`](./policy-actions.md).

## One MCP tool: `check_policies`

```ts
check_policies({
  project?: string,
  scope?: 'all' | 'unresolved' | { policyId: string },
  hypotheticalAction?:
    | { kind: 'promote-frontier', frontierId: string }
    | { kind: 'add-edge', source: string, target: string, edgeType: EdgeType, provenance: Provenance },
  applicableTo?: string
})
```

- **No `hypotheticalAction`** → returns current violations, read from the ledger through `GET /policies/violations`. `{ policyId }` narrows to one policy; `'unresolved'` is reserved and behaves like `'all'`.
- **`hypotheticalAction` provided** → dry-run through `POST /policies/check`, returns violations that would result. Today the route evaluates the graph the request reads; it does not yet apply the action shape before evaluating.
- **`applicableTo` provided** → the soft guardrail read ([`policies-soft-guardrail.md`](./policies-soft-guardrail.md)): the policies that govern that node, through `GET /policies/applicable`. It takes precedence over the other two modes and carries no verdict.

The handler lives in `packages/mcp/src/tools/policy.ts`. The same module holds `policy_read` (#1694), which returns the authored `policy.json` through `GET /policies` and evaluates nothing.

The audit's two-tool split (`evaluate_policy` + `get_policy_violations`) is rejected per CLAUDE.md framing.

## REST endpoints under `/policies`

| Path | Returns |
|------|---------|
| `GET /policies` | parsed `policy.json` |
| `GET /policies/violations` | `{ violations }` from the ledger, `?severity=` and `?policyId=` filterable |
| `GET /policies/applicable?node=` | `{ node, applicable }`, the policies that govern the node (soft guardrail) |
| `POST /policies/check` | body `{ hypotheticalAction? }` → `{ allowed, violations }` (plus `hypotheticalAction` when given). Evaluates for one environment, the project's default (`env` on the response). Accepts `?ref=` ([`ref-views.md`](./ref-views.md) §6) |

The audit's `/policy/violations` (singular) is rejected. `/policies` is the resource root with `/violations` as a sub-resource.

## MCP resource

`neat://policies/violations`: subscribers get `notifications/resources/updated` whenever a new violation appends. Same pattern as `neat://incidents`.

## Three-part response format

`check_policies` returns the format from [mcp-tools.md](./mcp-tools.md). Confidence `1.00` for confirmed violations; `0.7` for hypothetical-action results.

## Project scoping

Routes dual-mount at `/policies` and `/projects/:project/policies` per ADR-026. The MCP tool calls the prefixed form when it has a project.

Full rationale: [ADR-045](../decisions.md#adr-045--policy-tool-surface-contract).
