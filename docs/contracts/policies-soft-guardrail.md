---
name: policies-soft-guardrail
description: The launch form of policies, a soft guardrail delivered by context injection, not a gate. The policies reachable from where an agent is working are surfaced into its context via the policy overlay's blast-radius injection, so the agent is aware of the rules. It informs, it does not block; the hard gate is the kernel (ADR-093), not built yet. Authoring stays plain policy.json.
governs:
  - "packages/mcp/src/tools/policy.ts"
  - "packages/core/src/policy.ts"
adr: [ADR-108, ADR-105, ADR-042, ADR-043, ADR-045, ADR-277]
enforcement: [breaker, review]
---

# Policies as a soft guardrail contract

The launch reading of *"every agent stays inside the lines"* (ADR-108). The hard gate that *blocks* a violating change is the kernel ([`policy-evaluation.md`](./policy-evaluation.md) gate path, ADR-093), and it is not built yet. Policies ship as a **soft guardrail**: the relevant policies are injected into the agent's working context so it is *aware* of the rules, not blocked by them.

## 1. Surfacing = policy-blast-radius injection

For the node or region an agent is working in, surface the **reachable** policies via the policy overlay's blast-radius injection (ADR-105 §5), including the far-away ones a similarity search would miss. Relevance is the policy's declared propagation scope × graph distance (ADR-105 §5); a downstream-breaking invariant surfaces, a local rule three hops away does not.

What the code does today: `selectApplicablePolicies(graph, policies, nodeId)` in `policy.ts` returns an `ApplicablePolicy` for each policy that governs the node, with `match: 'subject'` (the node's type is the rule's subject) or `match: 'region'` (the node sits one hop inside the rule's region). `blast-radius` rules go further: the rule surfaces on every node inside a subject's real blast radius (`getBlastRadius` to the rule's `depth`). The general scope × distance walk for the other rule types waits on the policy overlay; the gap is written up in `docs/quirks/policies-soft-guardrail.md`. A node not in the graph gets an empty list.

`matchPolicyToNode` (the per-policy match inside `selectApplicablePolicies`) has one case per rule type, and its `switch` is exhaustive: a new rule type forces a new case at compile time. The `field-guard` rule (ADR-169) matches as a **subject** on the one node it governs: a node whose `type` (and, when the rule narrows it, whose `kind`) is the rule's declared subject. Because the rule reads two attribute sets on that single node, it has no region hop to surface: subject-only.

## 2. Delivery — the MCP read surface + a memory hook

- **MCP read surface.** `check_policies` with `applicableTo: <nodeId>` ([`policy-tools.md`](./policy-tools.md), ADR-045) returns the **applicable** policies for the agent's context, through REST `GET /policies/applicable?node=`. This is the soft guardrail's read path. Same tool, used to inform. The incident card carries the same selection as its governing policies.
- **Memory/context hook.** The applicable set is delivered as a hook at the top of the agent's working context ("a hook to the top of agent memory"), so the rules ride along as the agent works.

## 3. It informs; it does not block

The soft guardrail **never refuses an action.** It is awareness, not enforcement. Blocking lives on other surfaces: the kernel gate (ADR-093), which is not built yet and operates on FRONTIER proposals, and the opt-in pre-merge no-regression gate (ADR-277), which acts on a pull request in CI or at the host. Neither acts on a developer's live edits, and surfacing a policy is not evaluating a gate.

## 4. Authoring is unchanged

Policies are authored as plain `policy.json` ([`policy-schema.md`](./policy-schema.md), ADR-042): no new authoring surface. The soft guardrail is a *delivery* mechanism over the existing policy model, not a new policy language.

## 5. It graduates to the hard gate

This is policy-blast-radius injection **minus the gate.** When the kernel lands (ADR-093), the gate is *added*: the injection stays, the same applicable-policy machinery now also gates FRONTIER proposals. The launch soft guardrail and the eventual hard gate are one overlay at two strengths.

## Authority

`packages/mcp/src/tools/policy.ts` (the `check_policies` `applicableTo` read path renders applicable policies as a context block), `packages/core/src/policy.ts` (`selectApplicablePolicies`, the applicable-policy selection, ADR-105 §5). `packages/core/src/api.ts` serves `GET /policies/applicable`. Injection delivery rides the existing MCP read surface and the agent context hook.

## Enforcement

`enforcement: [breaker, review]`. **Breaker:** the harness asserts that, working at a node with a reachable policy, `check_policies` surfaces it (including a far-away one), and that the soft guardrail never refuses an action: it informs only. **Review:** whether the injected set is the *right* relevance (scope × distance tuning) is a human call until the overlay's relevance is itself measurable.

Full rationale: [ADR-108](../decisions.md#adr-108--policies-as-a-soft-guardrail-the-launch-mvp).
