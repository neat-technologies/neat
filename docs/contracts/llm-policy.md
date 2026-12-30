---
name: llm-policy
description: "AI may take part in NEAT, including in its verdicts. It may block a pull request only on the gate's own result or on proof it shows on the pull request: no proof, no block. The offline registry refresh stays maintainer-reviewed, and code an agent proposes through the extend tools is written only after the user accepts it."
governs:
  - "packages/core/**"
  - "packages/mcp/**"
  - "packages/instrumentation-registry/scripts/**"
adr: [ADR-084, ADR-086, ADR-332]
enforcement: [review]
---

# LLM usage policy contract

ADR-332 dropped the rule that there is no LLM anywhere in the product. This contract says where AI may decide and block, and keeps the two older checks that still hold.

## 1. AI may take part in NEAT

AI may take part in NEAT, including in deciding whether a change passes, and NEAT may run a model itself (ADR-332 §1). ADR-086 §1, under which NEAT held no LLM key, no longer binds. `ask` and the other queries that are deterministic today call no model, and ADR-332 doesn't change that: the agent that calls them is the only model.

## 2. When AI may block a pull request

1. **On the gate's own result.** An agent runs Recon, the change doesn't pass the gate, and the pull request is blocked.
2. **By itself, only with proof:** a CVE or other advisory, documentation, or a reproduction. The proof is shown on the pull request.

No proof, no block (ADR-332 §2-4).

## 3. Offline registry refresh

The monthly batch job updating `@neat.is/instrumentation-registry` queries an LLM with public package + version metadata. A maintainer reviews and accepts every proposed entry before publish. The LLM sees public metadata only, never user code.

On main, no scheduled job runs this refresh (instrumentation-registry.md §6).

## 4. Extend tools: nothing is written without confirmation

Any instrumentation the agent proposes for a registry-miss is shown to the user as a diff via `neat_dry_run_extension` and written only on explicit accept. Registry-hit applies are deterministic (no LLM involved). The post-hoc validation a built-in validator would have done is performed by the agent reading `neat_describe_project_instrumentation` after an apply (ADR-086 §3).
