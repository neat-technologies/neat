---
name: formal-proofs
description: Lean in NEAT's toolchain (ADR-281). NEAT installs a pinned, sha256-checked elan and Lean into NEAT_HOME on demand and proves four gate properties with Lean's kernel over finite data written from its graph - the gate verdict model, no new policy violation, no call path (with a certificate), and the conditions an agent states about its change. Proofs rest on Lean's standard axioms only; NEAT proves first, then the agent may; unproven fails closed; every claim is "proven over NEAT's graph", never "proven safe".
governs:
  - "packages/core/lean/**"
  - "packages/core/src/formal/**"
  - "packages/core/src/prove-cli.ts"
  - "packages/core/test/formal-*.test.ts"
  - "scripts/sync-lean-sources.mjs"
adr: [ADR-281, ADR-277]
enforcement: [lint, review]
---

# Formal proofs contract

## 1. The toolchain

- elan is pinned (`ELAN_VERSION` in `formal/lean.ts`) with one sha256 per platform from the release's published digests. A download that doesn't match is refused.
- Lean is pinned in `packages/core/lean/lean-toolchain`, and `LEAN_TOOLCHAIN` in `formal/lean.ts` names the same version.
- Everything installs under `$NEAT_HOME/lean`, with `--no-modify-path`. NEAT never writes to the user's own elan, PATH or shell profile.
- Installing happens only when a proof is asked for, and the CLI prints one line on stderr first, naming the size (about 550 MB to download, 2.8 GB on disk) and the directory. A failed install is remembered for the rest of the process, so one run tries it and prints that line once, however many proofs it asks for.
- When Lean can't be made ready, the result carries `leanUnavailable` with the reason, and a gate condition's detail reads `Lean toolchain unavailable: <reason>`, in the human and JSON output alike, so a missing toolchain reads apart from a claim Lean rejected. An unexpected error's full message goes to stderr only. The reason names what failed (no pinned build for the platform, the download's status, a digest mismatch), because the detail is posted on public pull requests.
- The gate registers `proven-policies` only when the head has a `policy.json`, and `stated-conditions` only when conditions were stated (section 6). Once registered, both are required, so unproven fails closed.
- `NEAT_LEAN_ELAN_HOME` may point at an elan that already holds the pinned toolchain (CI's cache). Nothing else overrides it.
- The library is built from the copy embedded in `formal/lean-sources.generated.ts`. `scripts/sync-lean-sources.mjs --check` passing is a test.

## 2. What counts as proven

- A theorem is proven only when Lean added it and `#print axioms` names nothing beyond `propext`, `Classical.choice` and `Quot.sound`. A failed proof rests on `sorryAx` and never counts. `native_decide` (`Lean.ofReduceBool`) never counts.
- NEAT's own proofs use `decide +kernel`, so the kernel evaluates the decision.
- Each result is `proven`, `refuted` (Lean showed the property false and checked the counterexample) or `unproven` (Lean unavailable, timed out, or rejected the proof). `unproven` fails closed wherever it is a required condition.
- An agent-supplied proof is a Lean term placed under NEAT's own theorem statement. Terms using `sorry`, `admit`, `axiom`, `native_decide`, attributes, `#` commands, `import`, `namespace`, `set_option` or macros are refused before Lean runs. The axiom rule above still decides.

## 3. The four properties

| Property | Lean | Proven statement | Counterexample on failure |
|---|---|---|---|
| Gate verdict | `Gate.lean` | passed means every required condition ran and passed; non-required conditions never change it | n/a (a model theorem) |
| No new policy violation | `Policy.lean` `check_sound` | every structural, provenance or ownership violation in head was one in base | the violating node, or the edge as a path, each confirmed by the kernel |
| No call path | `Graph.lean` `no_path` | no path from start to target over the followed edge types | the path, checked by `isPath_reach` |
| Stated conditions | `Conditions.lean` `holds_sound` | each condition's plain meaning over base and head | a witness for each refuted condition, confirmed by the kernel (section 6) |

`buildGateVerdict` is bound to the gate model by `test/formal-gate-conformance.test.ts` and the Lean-generated `test/fixtures/formal/gate-verdict.golden.json`, which CI regenerates and diffs.

## 4. Honesty

- Every proven claim starts "proven over NEAT's graph" (or "over NEAT's model of the gate verdict"). No output, doc or comment says a change is "proven safe".
- The graph is what extraction saw. Dynamic dispatch, reflection, `eval` and unmodelled framework conventions are outside every proof.
- A policy result lists the policies whose rule type isn't encoded (`outside`).
- No proof here is about advisory reachability. The no-path proof is about NEAT's call graph only. Until the changed-symbol set is narrowed to the fix commit (#1796), any output that pairs a proof with an advisory says "a path to code changed in the fix release", never "a path to the vulnerable function".

## 5. The `neat prove` verb

Hidden, like `gate`. One JSON result on stdout; exit 0 proven, 1 refuted or unproven, 2 bad usage.

```
neat prove gate
neat prove no-path --dir <checkout> --from <node-id> --to <node-id> [--edge-types CALLS,IMPORTS]
neat prove policies --base <dir> --head <dir> [--policy <policy.json>]
neat prove conditions --base <dir> --head <dir> --conditions <file.json> [--proof <file.json>] [--policy <policy.json>]
```

## 6. Conditions an agent states (ADR-281 target 4)

An agent states what its change keeps true, and the gate holds the change to it.

**Where the conditions come from.**

- `.neat/conditions.json` at the root of the head the gate checks. In the default ref form that is the working tree, uncommitted changes included. The file is a JSON array of conditions in the `--conditions` shape: `no-path`, `no-new-edge`, `keeps-edge`, `no-new-node-of-type`, with nodes named by id.
- The file belongs to one change. It is written by the `check_conditions` MCP tool ([`mcp-tools.md`](./mcp-tools.md)) or by hand, and it is not meant to be committed. The tool's answer says so. A committed copy is read like any other head file, so CI holds a change to it too.
- `--conditions <file>` is read as well. The two lists are joined, the file's conditions first, and a condition listed in both counts once. `--proof` indices still refer to positions in the `--conditions` file.
- `stated-conditions` is registered when either source exists. Once registered, it is required.

**A list that states nothing is refused.** An empty array, in the file or from `--conditions`, is not a vacuous pass. `parseConditions` rejects it, and so does a malformed entry. The condition is then `unknown`, so the gate fails, and its detail names the source and the problem: `.neat/conditions.json: no conditions stated; list at least one, or delete the file`, or `.neat/conditions.json: condition 2: from must be a node id`. These details carry the file name, the index and the field, never the file's contents.

**A witness for every refuted condition.** Each refuted condition carries a witness drawn from the head graph, and a second kernel run confirms it, as the policy counterexamples are confirmed (section 3). A witness the kernel does not confirm leaves the condition `unproven`.

| Condition | Witness |
|---|---|
| `no-path` | the path, hop by hop: each edge's source, target and type, with the file and line of its evidence when it has one |
| `keeps-edge` | the edge that was in base and is not in head |
| `no-new-edge` | the head edges matching the pattern that base did not have, with file and line, at most 20, and a count of the rest |
| `no-new-node-of-type` | the head nodes of that type that base did not have, with their file, at most 20, and a count of the rest |

Witnesses carry node ids, edge types, files and lines, never source text, so they may appear in a verdict posted on a public pull request.

**What the agent is told.** Each refuted condition reaches the agent in the gate's output and in the ship hook's note ([`cli-surface.md`](./cli-surface.md), the ship gate), as three lines: the condition as stated, its witness, and what to change. The rows are these:

- `no-path`: break the path by removing or rerouting one of these calls.
- `keeps-edge`: restore this call, which the change removed.
- `no-new-edge`: remove these calls, or narrow the pattern if they are intended.
- `no-new-node-of-type`: remove these, or drop the condition if adding them is intended.

An `unproven` condition says why: a missing toolchain (section 1), a timeout, or a proof Lean did not accept.
