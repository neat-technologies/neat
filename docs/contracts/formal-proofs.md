---
name: formal-proofs
description: Lean in NEAT's toolchain (ADR-281). NEAT installs a pinned, sha256-checked elan and Lean into NEAT_HOME on demand and proves four gate properties with Lean's kernel over finite data written from its graph - the gate verdict model, no new policy violation, no call path (with a certificate), and the conditions an agent states about its change. Proofs rest on Lean's standard axioms only; NEAT proves first, then the agent may; unproven fails closed; every claim is "proven over NEAT's graph", never "proven safe".
governs:
  - "packages/core/lean/**"
  - "packages/core/src/formal/**"
  - "packages/core/test/formal-*.test.ts"
  - "scripts/sync-lean-sources.mjs"
adr: [ADR-281, ADR-277, ADR-297, ADR-298, ADR-311]
enforcement: [lint, review]
---

# Formal proofs contract

## 1. The toolchain

- elan is pinned (`ELAN_VERSION` in `formal/lean.ts`) with one sha256 per platform from the release's published digests. A download that doesn't match is refused.
- Lean is pinned in `packages/core/lean/lean-toolchain`, and `LEAN_TOOLCHAIN` in `formal/lean.ts` names the same version.
- Everything installs under `$NEAT_HOME/lean`, with `--no-modify-path`. NEAT never writes to the user's own elan, PATH or shell profile.
- Installing happens only when a proof is asked for, and the CLI prints one line on stderr first, naming the size (about 550 MB to download, 2.8 GB on disk) and the directory. A failed install is remembered for the rest of the process, so one run tries it and prints that line once, however many proofs it asks for.
- When Lean can't be made ready, the result carries `leanUnavailable` with the reason, and a gate condition's detail reads `Lean toolchain unavailable: <reason>`, in the human and JSON output alike, so a missing toolchain reads apart from a claim Lean rejected. An unexpected error's full message goes to stderr only. The reason names what failed (no pinned build for the platform, the download's status, a digest mismatch), because the detail is posted on public pull requests.
- The gate registers `proven-policies` when base, head or the default branch has policies, when base's or the default branch's can't be read, or when head has a broken `neat.json`, which makes it `unknown` whatever `policy.json` says ([`policy-schema.md`](./policy-schema.md)), and `stated-conditions` only when conditions were stated (section 6). Once registered, both are required, so unproven fails closed. The exception is a base that had no policies, when the default branch has none either: the project's first policies, or a broken first `neat.json`, are reported and don't decide that pull request.
- **Base's policies always apply to the change** (neat#2715, ADR-333 decision 3). A pull request can add a policy or tighten one, and can't drop or loosen one for itself.
  - The change is held to head's policies and to every policy of base's that head no longer has as it was: one that is gone, and one whose rule or action differs. Base's version of a changed policy is listed as `<id> [as on the base branch]`.
  - A policy counts as the same when its `rule` is the same and its action is the same or now `block`. Its id, name, description and file don't matter, so a move from `policy.json` to `neat.json`, or a new id, is no change.
  - The result names every policy the change removes or changes, in its detail and in its evidence (`policyChanges: { removed, changed }`), whatever its status, unless the prover ran out of time, when it says only that. It says that retiring a policy and adding the code it forbade takes two merges.
  - **The default branch's policies apply too.** A pull request into another branch, such as a release branch, is held to the default branch's policies as well as its base's, so a rule of the default branch can't be left out by choosing another base.
    - The policies are joined. Where the same rule is on more than one side with different actions, the stricter one holds (`block` is stricter than any other). Where the rules differ, or neither action is the stricter, each applies, and the default branch's is listed as `<id> [as on the default branch]`.
    - The comparison is still base against head, so only what this change breaks counts. A break the base branch already had doesn't.
    - When a default branch's `openapi` rule names a spec that neither base nor head has, both are judged by the default branch's copy of it, and the detail names that copy. So a branch made without the spec doesn't escape the rule. When the default branch doesn't have the spec either, the rule isn't judged, and the detail names the rule and says why. The sandbox `openapi` check does the same.
    - The result names the policies that come from the default branch, in its detail and as `defaultPolicies` in its evidence.
    - **Finding it.** The ref form reads the default branch in the repository, and reads nothing more when it is the base commit. A Recon worker fetches it for a run whose base it can't take for the default branch, and names its commit in `NEAT_GATE_DEFAULT_BRANCH` ([`recon-worker.md`](./recon-worker.md) rule 5). In the checkout form that variable may name a directory. Without it, when the GitHub event says the pull request's base isn't the default branch, the gate looks for the default branch in the base checkout's repository. When nothing says so, the base given is taken for the default branch. neat-action uses the checkout form inside the job, so the event tells the gate there. The hosted verdict (`POST /pr-verdict`) can't tell: its caller sends `defaultBranchSha` when base isn't the default branch, or null when it couldn't find it, and a request without the field is held to base's policies only.
    - **When it can't be found or its policies can't be read,** the result is as for base below: a break of the other policies still fails, and a run that breaks none is `unknown`, doesn't block, and says so.
  - **First policies.** When base's policies can be read and there are none, and the default branch has none either, head's are checked and named, `required` is false, and the detail says they don't decide this pull request (`firstPolicies: true` in the evidence). The sandbox `openapi` check follows the same rule. First policies that can't be parsed are `unknown` and don't decide it either. A run told its base isn't the default branch (`NEAT_GATE_SUITE_FROM`, [`recon-worker.md`](./recon-worker.md) rule 5) can't know they are the first, so there they decide as any others.
  - **When base's policies can't be read,** the change is held to head's. A change that breaks one of its own fails and blocks. One that breaks none is `unknown` and doesn't block: the pull request that repairs the file can merge, and the result never reads as if base's rules had been checked. If head has none either, the condition is `unknown` and blocks when base had policies.
  - **The words a person reads.** An `unknown` about a policy file carries no `reason`. A host prints a reason's own sentence in place of the detail, and none of them is about policies, so the detail is what has to be shown.
  - Whether removing a policy also needs a person's approval isn't decided here.
- `NEAT_LEAN_ELAN_HOME` may point at an elan that already holds the pinned toolchain (CI's cache). Nothing else overrides it.
- The library is built from the copy embedded in `formal/lean-sources.generated.ts`. `scripts/sync-lean-sources.mjs --check` passing is a test.

## 2. What counts as proven

- A theorem is proven only when Lean added it and `#print axioms` names nothing beyond `propext`, `Classical.choice` and `Quot.sound`. A failed proof rests on `sorryAx` and never counts. `native_decide` (`Lean.ofReduceBool`) never counts.
- NEAT's own proofs use `decide +kernel`, so the kernel evaluates the decision.
- Each result is `proven`, `refuted` (Lean showed the property false and checked the counterexample) or `unproven` (Lean unavailable, timed out, or rejected the proof). `unproven` fails closed wherever it is a required condition.
- An agent-supplied proof is a Lean term placed under NEAT's own theorem statement. Terms using `sorry`, `admit`, `axiom`, `native_decide`, attributes, `#` commands, `import`, `namespace`, `set_option` or macros are refused before Lean runs. The axiom rule above still decides.

  On main, the refused words also include `implemented_by`, `extern`, `unsafe`, `opaque`, `ofReduceBool`, `ofReduceNat`, `end`, `syntax` and `elab`, and the `#` commands refused are `#eval` and `#exit` (`FORBIDDEN_IN_AGENT_PROOF`, `packages/core/src/formal/proofs.ts:617`).

## 3. The four properties

| Property | Lean | Proven statement | Counterexample on failure |
|---|---|---|---|
| Gate verdict | `Gate.lean` | passed means every required condition ran and passed; non-required conditions never change it | n/a (a model theorem) |
| No new policy violation | `Policy.lean` `check_sound` | every structural, provenance or ownership violation in head was one in base; from ADR-297 also every `condition` and `openapi` route-set violation (section 7) | the violating node, or the edge as a path, each confirmed by the kernel |
| No call path | `Graph.lean` `no_path` | no path from start to target over the followed edge types | the path, checked by `isPath_reach` |
| Stated conditions | `Conditions.lean` `holds_sound` | each condition's plain meaning over base and head | a witness for each refuted condition, confirmed by the kernel (section 6, from the #1885 code PR) |

`buildGateVerdict` is bound to the gate model by `test/formal-gate-conformance.test.ts` and the Lean-generated `test/fixtures/formal/gate-verdict.golden.json`, which CI regenerates and diffs.

`evaluateAllPolicies` is bound to the policy spec the same way (ADR-297, section 7). On main, `test/formal-policy-conformance.test.ts` checks the structural, ownership and provenance rules on 300 generated graphs, and the `openapi` route set on 300 generated base and head pairs; `condition` rules are not in it yet.

## 4. Honesty

- Every proven claim starts "proven over NEAT's graph" (or "over NEAT's model of the gate verdict"). No output, doc or comment says a change is "proven safe".
- The graph is what extraction saw. Dynamic dispatch, reflection, `eval` and unmodelled framework conventions are outside every proof.
- A policy result lists the policies whose rule type isn't encoded (`outside`), and the ids of the ones it held (`encoded`), so a read of a stored run can say which policy the proof covers (`GET /policies/status`, [`policy-tools.md`](./policy-tools.md)). Under ADR-297 a `block` policy that isn't encoded makes the result `unproven` instead, so `proven-policies` is `unknown` and the gate fails, except that `compatibility`, `blast-radius` and `field-guard` are held heuristically until their encodings land (section 7). On main, the result also lists the grace-period policies (`heuristic`) and the `block` policies that fail closed (`failClosed`) (`packages/core/src/formal/proofs.ts:268`).
- No proof here is about advisory reachability. The no-path proof is about NEAT's call graph only. Until the changed-symbol set is narrowed to the fix commit (#1796), any output that pairs a proof with an advisory says "a path to code changed in the fix release", never "a path to the vulnerable function".

## 5. Where proofs run

Proofs are a library (`packages/core/src/formal/`), called inside the features that need them (ADR-298). There is no verb of their own: `neat prove` is gone.

- **The gate** registers `proven-policies` and `stated-conditions` as condition providers (section 1, section 6).
- **The Sniper flow** and **Recon's Sniper usage** are where proofs go next: a fix PR's conditions proven before it merges. Until that lands, the gate is the only caller.
- **A Sniper fix states its conditions** (Recon D5 decision 4, ADR-311). For a NEAT-started merge to be eligible ([`no-regression-gate.md`](./no-regression-gate.md) section 6), the fix's `.neat/conditions.json` states at least one condition and `stated-conditions` is `pass`, and `proven-policies` is `pass`, proven, and not held heuristically under section 7's grace period. A fix that states nothing is not eligible, whatever else passed. On recon-wip, nothing reads this yet.

## 6. Conditions an agent states (ADR-281 target 4)

An agent states what its change keeps true, and the gate holds the change to it. The gate reads `.neat/conditions.json` as well as `--conditions` and refuses an empty list (#1893).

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

## 7. Policies the gate proves (ADR-297)

This section lands with the #1920 code PRs. On main, `proven-policies` encodes structural, provenance, ownership and `condition` rules and the `unimplemented` and `undeclared` checks of `openapi` rules, and holds every policy as the rules below say: `holdingOf` sorts the rest (`packages/core/src/formal/proofs.ts:227`), a `block` policy nothing holds makes the result `unproven` (`packages/core/src/formal/proofs.ts:366`), and the gate provider runs the TypeScript evaluator on the grace-period types and records what it found under `heuristicHold` in the evidence (`packages/core/src/formal/gate-providers.ts:127`). With the sandbox `openapi` check in the run (`SandboxHolds`, `packages/core/src/formal/openapi-encode.ts:41`), a `block` `openapi` rule covering `violated` is listed under `sandbox` in the evidence and its `violated` is left to that check.

**Every policy, whatever its action.** Deniz (ADR-297, Q5): "Every policy required". `proven-policies` stays one required condition, registered when the head has policies, and holds every policy in it: `log`, `alert` and `block` alike. A policy fails it when head has a violation base didn't.

**What is encoded.**

| Rule | Encoding | Proven statement |
|---|---|---|
| `structural`, `provenance`, `ownership` | as section 3 | as section 3 |
| `condition` | the condition, in `Conditions.lean` | base meets it implies head meets it; for `no-new-edge` and `no-new-node-of-type`, whose meaning already relates base and head, the condition itself |
| `openapi`, checks `unimplemented` and `undeclared` | per covered service, the spec's operations and the graph's RouteNodes as interned key sets; TypeScript does the matching (the normalised template rule of [`divergence-query.md`](./divergence-query.md) §5k) | every `spec-unimplemented` and `spec-undeclared` in head was one in base |

The encoding stays TypeScript and trusted (ADR-281 decision 5), including the matching that builds the key sets.

**The OpenAPI route set at the gate.** How the `openapi` row above reads base and head:

- **Which specs.** The rules are the ones the change is held to (section 1): head's, and base's that head dropped or changed. Each spec a rule names is read from each checkout, at the path the rule names, relative to the directory holding `policy.json` in that checkout (the gate's base and head directories), the way `loadPolicySources` reads it for the daemon.
- **What each side holds.** On each side a rule's service is its `service`, else the spec's owner in that side's graph (ADR-200); its operations are its spec's on that side; and a route is declared when it matches an operation of any named spec covering the service on that side, as `get_divergences` judges it. A divergence is keyed as the evaluator keys its violation, `<check>:<service>:<METHOD> <normalised template>`, so one in head is new when base had none with that key.
- **A spec head has and base doesn't.** Base is held to head's copy, as base is held to head's `policy.json`. A change that adds a spec and its rule fails only on the divergences its own code change makes; what base's code already did against that spec is not new.
- **A spec that doesn't load.** A named spec that head can't read, or that base has and can't read, leaves the rules it decides unencoded: the rule naming it, and, on that side, every rule checking `undeclared` for a service the spec covers. Unencoded, a `block` rule fails closed and any other is listed as outside; it never passes. A spec read with parts skipped (a remote or escaping `$ref`) counts as read, with the operations that were read, as in `get_divergences`.
- **A rule with no service.** A rule with no `service` whose spec no ServiceNode in head contains raises nothing in head, so holding it would pass vacuously: it is unencoded. In base it raises nothing, so its head divergences are all new.
- **`violated`.** Lean holds `unimplemented` and `undeclared` only. A rule whose checks include `violated`, as the default does, is held on its other checks, and its `violated` is held by the sandbox `openapi` check when the run has it. Otherwise `violated` is unencoded under the rule below: at `block` it fails closed, otherwise it is listed as outside.
- **A refutation** names each new divergence and the kernel confirms it: for `unimplemented` the operation (method, template, `operationId` when present, and the spec's file and line), for `undeclared` the route (its id, method and template). It carries ids, methods, templates, files and lines, never spec or source text. What to change:

| Check | What to change |
|---|---|
| `unimplemented` | Implement the operation in the service, or take it out of the spec if the service no longer offers it. |
| `undeclared` | Declare the route in the spec, or remove it from the service if it should not be served. |

On main, the gate provider reads head's policy sources and each named spec from base (`readGateSpecs`, `packages/core/src/formal/gate-providers.ts:86`, called at `:122`). `openApiPlan` (`packages/core/src/formal/openapi-encode.ts:179`) applies the cases above and writes each side of each rule as its operations, the service's judged routes and the pairs `operationMatches` found (`packages/core/src/formal/openapi-encode.ts:159`, the function `specFindings` matches by, `packages/core/src/spec-divergences.ts:177`). In `packages/core/lean/NeatProofs/OpenApi.lean`, `unimplemented` and `undeclared` (`:40`, `:44`) say plainly which keys diverge on a side, `check` (`:71`) decides head's against base's with masks, and `check_sound` (`:135`) proves a passing check means every key that diverges in head diverged in base. Each new divergence `#eval` names is confirmed by the kernel against the plain statement (`new_unimplemented`, `:163`, and `new_undeclared`) before it becomes a counterexample (`packages/core/src/formal/proofs.ts:396`). `unheldChecks` (`packages/core/src/formal/openapi-encode.ts:50`) is the one place a check counts as held or not: it drops `violated` when the run's `SandboxHolds` says the sandbox `openapi` check is in the run, which `neat gate` decides from its providers (`packages/core/src/gate-cli.ts:356`, #2229).

**Fail closed on a `block` policy that isn't encoded.** Deniz (ADR-297, Q6): "Fail closed". A `block` policy whose rule isn't in the table makes the result `unproven`, and the detail names each such policy. An `openapi` rule's `violated` check counts as held when the run has `--sandbox`, because the sandbox `openapi` check holds it ([`sandbox-qa.md`](./sandbox-qa.md)); without `--sandbox` it is unencoded, so a `block` rule covering `violated` fails the gate (Deniz, ADR-297: "Yes, fail closed"). A policy that isn't encoded and isn't `block` is listed as outside and doesn't change the result.

**Grace period for `compatibility`, `blast-radius` and `field-guard`.** Deniz (ADR-297, open question 3): "Grace period". This softens the rule above for those three rule types only. Until a type's Lean encoding lands, a `block` policy of that type is held by the TypeScript evaluator: `evaluateAllPolicies` on base and head, failing when head has a violation base didn't and passing otherwise, with the detail and evidence marking it as held heuristically, not proven. Once the type's encoding lands, an unproven result fails closed like any other. Every other unencodable `block` policy or check, including `violated` and any rule type added later, fails closed from the start.

**Standing conditions.** A `condition` rule in `policy.json` ([`policy-schema.md`](./policy-schema.md)) uses the language of section 6, with nodes named by id, and shares its decider, `holds_sound` and witness builder. Its witness is the one section 6 gives the condition. Deniz (ADR-297, Q7): "check_conditions language".

**`no-path-avoiding`.** A fifth condition, for standing and stated conditions alike: `{ kind: 'no-path-avoiding', from, to, through: [<node id>, ...], edgeTypes? }`. It holds when every path from `from` to `to` over the edge types (default `CALLS`) visits a node in `through`: no path remains once the `through` nodes are taken out, and it holds outright when `from` or `to` is in `through`. In `Conditions.lean` it is decided by `no_path` over the edges with neither endpoint in the `through` mask, with a closed-set certificate; its plain meaning is no `Reach` over those edges, and `holds_sound` covers it. Its witness is a shortest path that avoids `through`, hop by hop as for `no-path`, and what to change reads: Route this path through one of the named nodes, or remove a call on it. `through` takes node ids the author names; NEAT marks nothing as auth (ADR-297 defers auth properties).

On main, `noPathAvoiding` is the fifth `Cond` (`packages/core/lean/NeatProofs/Conditions.lean:45`), decided over `avoiding` (`:30`, `:55`) and covered by `holds_sound` (`:94`). The gate encodes `condition` rules in `standingPlan` (`packages/core/src/formal/proofs.ts:467`): a rule is held when the kernel proves head meets it or confirms the witness that base already failed it, and refuted when head fails it and base meets it, with the head witness and base meeting it both confirmed by the kernel. The witness builder `witnessBuilder` serves stated and standing conditions alike. A standing condition naming a node id in neither base nor head is `unproven`, as in section 6.

**The policy conformance test.** A test generates graphs and checks `evaluateAllPolicies` against `Policy.lean`'s `spec*` for every encoded rule type, and against `Conditions.lean` for `condition` rules, on the pattern of `formal-gate-conformance.test.ts`. The encoding carries agent-session nodes in a mask `Policy.lean` skips, as `policy.ts` skips agent-session endpoints, so the two agree on session edges. The header of `Policy.lean` cites this contract.

On main, the encoding carries the session mask (`packages/core/src/formal/encode.ts:102`) and `specEdge` skips it as `evaluateProvenance` skips agent-session endpoints (`packages/core/lean/NeatProofs/Policy.lean:66`, `packages/core/src/policy.ts:185`). The conformance test covers the three encoded rule types, and the `openapi` route set: on generated services, routes (with `ALL` and every param syntax) and specs (with one or several server prefixes), the keys `OpenApi.lean`'s `unimplemented` and `undeclared` give are exactly the violations `evaluateAllPolicies` raises for those checks on base and on head, and `check` passes exactly when head has none base didn't.

**Where Lean runs.** At the gate. Daemon reads use the TypeScript evaluator ([`policy-evaluation.md`](./policy-evaluation.md)), and `GET /policies/status` shows the proof status from the latest stored gate run when there is one.
