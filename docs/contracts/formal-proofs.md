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

  On main, the refused words also include `implemented_by`, `extern`, `unsafe`, `opaque`, `ofReduceBool`, `ofReduceNat`, `end`, `syntax` and `elab`, and the `#` commands refused are `#eval` and `#exit` (`FORBIDDEN_IN_AGENT_PROOF`, `packages/core/src/formal/proofs.ts:352`).

## 3. The four properties

| Property | Lean | Proven statement | Counterexample on failure |
|---|---|---|---|
| Gate verdict | `Gate.lean` | passed means every required condition ran and passed; non-required conditions never change it | n/a (a model theorem) |
| No new policy violation | `Policy.lean` `check_sound` | every structural, provenance or ownership violation in head was one in base | the violating node, or the edge as a path, each confirmed by the kernel |
| No call path | `Graph.lean` `no_path` | no path from start to target over the followed edge types | the path, checked by `isPath_reach` |
| Stated conditions | `Conditions.lean` `holds_sound` | each condition's plain meaning over base and head | a witness for each refuted condition, confirmed by the kernel (section 6, from the #1885 code PR) |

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

An agent states what its change keeps true, and the gate holds the change to it. This section lands with the #1885 code PR. Until then the gate reads only `--conditions`, and an empty list is not refused.

**Where the conditions come from.**

- **The file.** `.neat/conditions.json` lives at the root of the git working tree, or checkout, of the head the gate checks. The location is the same on every path:
  - the default ref form reads it from the repository root's working tree;
  - the checkout form reads it from the root of the head checkout;
  - neat-action reads it from the repository root, whatever its `scan-path`.
  A gate run from a subdirectory of a monorepo still finds it.
- **The format.** It's a JSON array of conditions in the `--conditions` shape, with nodes named by id. Indices count from 0.
- **It is committed with the change, and applies whenever head has it.** The `check_conditions` tool overwrites it for each change. When a change has to break a condition an earlier change stated, the agent edits the file or deletes it, and a deleted file states nothing.
- **Uncommitted conditions.** When the local gate or the ship hook reads a file that differs from the copy committed at `HEAD`, or one with no committed copy, its output says: `.neat/conditions.json applies locally; commit it for the GitHub check`.
- **`--conditions <file>`** is read as well, and always applied.
- **Joining the two.** The two lists are joined, the file's conditions first. Two conditions are the same when they are structurally equal, after `edgeTypes` defaults to `["CALLS"]` and is sorted. An absent `from`, `to` or `edgeType` is a wildcard, and equals only another absent one. A repeat is dropped, and the first copy is kept.
- **`--proof`** still needs `--conditions`. Its keys are 0-based positions in the `--conditions` file, and a proof for a dropped repeat applies to the copy that was kept.
- **Registration.** `stated-conditions` is registered only when head has the file or `--conditions` is given. Once registered, it is required.

**What makes the condition `unknown`.** Each of these fails the gate. The detail names the source (`.neat/conditions.json` or `--conditions`) and, where there is one, the 0-based index and the field, never the file's contents:

| Problem | Detail |
|---|---|
| a source that went missing | `<source>: file not found` |
| a source that can't be read | `<source>: could not be read` |
| a source that isn't JSON | `<source>: not valid JSON` |
| an empty list | `<source>: no conditions stated; list at least one`, and for the file `, or delete the file` |
| a malformed entry | `<source>: condition 2: to must be a non-empty string` |
| a node type or edge type the schema doesn't have | `<source>: condition 0: edgeTypes: CALS is not an edge type` |
| more than 50 conditions after joining | `more than 50 conditions stated (73); state fewer` |

A missing `--conditions` file is a usage error before anything runs, as before.

**Types and ids.** `nodeType`, `edgeType` and `edgeTypes` are checked against NEAT's schema (`NodeType` and `EdgeType` in `@neat.is/types`), so a mistyped type is a malformed entry and never a vacuous pass. A real type that the repo happens not to have is fine: `no-new-node-of-type DatabaseNode` in a repo with no databases holds.

A node id that neither base nor head has would otherwise hold or fail vacuously: a mistyped `no-path` target holds. So that condition is `unproven`, and `stated-conditions` is unknown, so the gate fails. The detail reads `condition 1: to service:admn is in neither base nor head`.

**A witness for every refuted condition.** Each refuted condition carries a witness drawn from the head graph. A second kernel run confirms each claim the witness makes, as the policy counterexamples are confirmed (section 3). A witness the kernel does not confirm, or one NEAT can't build, leaves the condition `unproven`.

| Condition | Witness |
|---|---|
| `no-path` | a shortest path, hop by hop: each edge's source, target and type, with the file and line of its evidence when it has one |
| `keeps-edge` | the edge, which head lacks, and whether base had it |
| `no-new-edge` | the head edges matching the pattern that base did not have, with file and line, at most 20, and a count of the rest |
| `no-new-node-of-type` | the head nodes of that type that base did not have, with their file, at most 20, and a count of the rest |

Witnesses carry node ids, edge types, files and lines, never source text, so they may appear in a verdict posted on a public pull request.

**What the agent is told.** Each refuted condition reaches the agent in the gate's output and in the ship hook's note ([`cli-surface.md`](./cli-surface.md), the ship gate), as three lines: the condition as stated, its witness, and what to change.

| Condition | What to change |
|---|---|
| `no-path` | Break the path by removing or rerouting one of these calls. |
| `keeps-edge`, base had the edge | Restore this call, which the change removed. |
| `keeps-edge`, base had no such edge | Base had no such edge either; check the ids and the edge type. |
| `no-new-edge` | Remove these calls, or narrow the pattern if they are intended. |
| `no-new-node-of-type` | Remove these, or drop the condition if adding them is intended. |

An `unproven` condition says why: a missing toolchain (section 1), a timeout, a proof Lean did not accept, or a node id that neither base nor head has.
