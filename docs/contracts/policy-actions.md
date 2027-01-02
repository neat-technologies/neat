---
name: policy-actions
description: Three onViolation actions: log, alert and block. Defaults derive from severity. Block applies to FrontierNode promotion gating. The pre-merge no-regression gate (ADR-277) holds every policy whatever its action, and a block policy Lean can't encode fails it closed, after a heuristic grace period for compatibility, blast-radius and field-guard rules (ADR-297).
governs:
  - "packages/core/src/policy.ts"
  - "packages/core/src/ingest.ts"
  - "packages/mcp/src/resources.ts"
adr: [ADR-044, ADR-093, ADR-094, ADR-277, ADR-297, ADR-311]
enforcement: [lint, review]
---

# Policy onViolation actions contract

The third of four policy contracts. Sibling contracts: [`policy-schema.md`](./policy-schema.md), [`policy-evaluation.md`](./policy-evaluation.md), [`policy-tools.md`](./policy-tools.md).

## Three actions: `log`, `alert`, `block`

No others in MVP.

### `log`

Append to `policy-violations.ndjson`. No surface effect.

On main, the MCP server notifies only when the set of `alert` and `block` violations changes (packages/mcp/src/resources.ts:359), but `PolicyViolationsLog.append` still emits a `policy-violation` event for every new violation, `log` ones included (packages/core/src/policy.ts:819).

### `alert`

`log` + emit MCP `notifications/resources/updated` for `neat://policies/violations`.

### `block`

`log` + `alert` + **prevent** the action that would cause the violation.

**MVP scope: FrontierNode promotion gating only.** A `block`-action policy with a `provenance` or `compatibility` rule can return `{ allowed: false, violations: [...] }` from `canPromoteFrontier(nodeId)`, preventing the rewire.

On main, the signature is `canPromoteFrontier(graph, frontierId, policies, ctx)` (packages/core/src/policy.ts:445). Neither production caller passes policies to `promoteFrontierNodes` (packages/core/src/watch.ts:313, packages/core/src/extract/index.ts:319), so this gate does not run.

Other gating points (deploy, codemod, OTel auto-create) need their own ADRs.

## Severity-driven defaults

When `onViolation` is omitted:

| Severity | Default |
|----------|---------|
| `info` | `log` |
| `warning` | `alert` |
| `error` | `alert` |
| `critical` | `block` |

Override per-policy.

## Authority

`packages/core/src/policy.ts`. Calls `appendPolicyViolation` (persist.ts) and `emitMcpNotification`. `block` returns `false` from gating checks; never reverts state.

On main, there is no `appendPolicyViolation` or `emitMcpNotification`. `PolicyViolationsLog.append` writes the ledger (packages/core/src/policy.ts:810), and the MCP server polls `GET /policies/violations` and sends the notification itself (packages/mcp/src/resources.ts:359).

## `block` widens to the FRONTIER-graduation gate (ADR-093)

The kernel widens `block` from FrontierNode-promotion-only to the **FRONTIER-graduation gate**: a `block`-action policy evaluated against the proposed state `real ∪ delta` ([`policy-evaluation.md`](./policy-evaluation.md) gate path, ADR-094 / ADR-105) **refuses graduation** of a FRONTIER edge: the proposal never lands. Foreign-key-constraint semantics on the proposal channel.

On main, the FRONTIER-graduation gate is not built: `promoteFrontierEdges` graduates FRONTIER edges without evaluating policies (packages/core/src/ingest/frontier.ts:47).

This stays a **prevention primitive, not a revert.** `block` returns `{ allowed: false, violations }` from the graduation gate; it never mutates settled state. Positive OTel evidence cannot override a `block` at graduation; only a human can (ADR-094). The settled flag path is untouched: `block` on a settled fact still only flags, because a fact cannot be un-happened. The MVP FrontierNode-promotion gate above is the first instance; the kernel generalizes it to every proposed FRONTIER edge.

## Block scope tightly bounded

Adding new block points requires an ADR amendment. The FRONTIER-graduation gate (ADR-093) is the sanctioned generalization; other gating points (deploy, codemod, OTel auto-create) still need their own ADRs.

The pre-merge no-regression gate (ADR-277) is the second sanctioned block point: an opt-in, fail-closed gate that refuses a pull request's merge when its blast radius, test suite, divergence delta or security scan does not pass. Like the graduation gate it is a prevention primitive, not a revert, and it gates a pull request in CI or at the host rather than a developer's live edits. It is off unless a repo turns it on, and when on a condition it cannot evaluate counts as not passed.

Merge eligibility (ADR-311, [`no-regression-gate.md`](./no-regression-gate.md) section 6) is the third. A merge NEAT starts on its own, a Sniper fix or a change Recon passed, is refused unless its class is in core's closed set and the repo's `.neat/recon.yml`, every policy is proven, and the gate and Recon both passed for that exact subject. Like the other two, it prevents and never reverts: an ineligible change is left for a person to merge. A repo owner's own `merge-on-pass` is not this gating point.

## What the gate holds (ADR-297)

The no-regression gate is not limited to `block`. Deniz (ADR-297, Q5): "Every policy required".

- **Every policy.** The gate's `proven-policies` condition is required, except for a project's first policies, and holds the head's policies, and base's that the change drops or loosens ([`formal-proofs.md`](./formal-proofs.md) section 1), whatever their `onViolation`: `log`, `alert` and `block` alike. A policy fails it when head has a violation base didn't. `onViolation` still decides what the flag path does (the ledger, the notification, the promotion gate above); it does not decide whether the gate counts a policy.
- **Fail closed on a `block` policy Lean can't encode.** Deniz (ADR-297, Q6): "Fail closed". A `block` policy whose rule isn't encoded ([`formal-proofs.md`](./formal-proofs.md) section 3) makes `proven-policies` `unknown`, so the gate fails. An `openapi` rule's `violated` check is held by the sandbox `openapi` check ([`sandbox-qa.md`](./sandbox-qa.md)) when the run has `--sandbox`, and is unencoded without it, so a `block` rule covering `violated` fails the gate without `--sandbox` (Deniz, ADR-297: "Yes, fail closed"). The sandbox is Recon, and a hosted pull request gets a Recon run (Deniz, ADR-297, 2026-12-07: "A `block` openapi rule needs Recon ... It's never a silent pass."). The hosted `POST /pr-verdict` holds policies the same way `neat gate` does. A spec an `openapi` rule names that head can't read, or that base has and can't read, leaves the rule unencoded, so at `block` it fails the gate; how base and head specs are read is [`formal-proofs.md`](./formal-proofs.md) section 7.
- **Grace period for `compatibility`, `blast-radius` and `field-guard`.** Deniz (ADR-297, open question 3): "Grace period". This softens the rule above for those three rule types only. Until a type's Lean encoding lands, a `block` policy of that type is held by the TypeScript evaluator: `evaluateAllPolicies` on base and head, failing when head has a violation base didn't and passing otherwise, with the detail and evidence marking it as held heuristically, not proven. Once the type's encoding lands, an unproven result fails closed like any other. Every other unencodable `block` policy or check, including `violated` and any rule type added later, fails closed from the start.
- **Other policies Lean can't encode** (`log` or `alert`) are listed as outside the proof and don't change the result.

On main, the gate holds policies this way (packages/core/src/formal/proofs.ts:227, packages/core/src/formal/gate-providers.ts:127), and the `unimplemented` and `undeclared` checks of an `openapi` rule are encoded (packages/core/src/formal/openapi-encode.ts:179). An `openapi` rule's `violated` is held by the sandbox `openapi` check when the run's providers include it (`unheldChecks`, packages/core/src/formal/openapi-encode.ts:50; `neat gate` passes that to the proof at packages/core/src/gate-cli.ts:356), and a `block` rule covering it fails closed otherwise.

Full rationale: [ADR-044](../decisions.md#adr-044--policy-onviolation-actions-contract). What the gate holds: [ADR-297](../decisions.md#adr-297-policies-read-openapi-specs-and-standing-lean-conditions-and-are-evaluated-wherever-an-agent-reads-them).
