---
name: no-regression-gate
description: The `neat gate` verb and the action's `no-regression-gate` input (ADR-277). The verb turns a pull request's base and head checkouts into the NoRegressionGateVerdict (four tri-state conditions: blast radius bounded, test suite green, no new divergence, security scan clear, plus a parallel Sniper-targetable findings list), reusing pr-verdict's buildGateVerdict over two extracted graphs, and prints the verdict as JSON. neat-action shells to it in CI, posts the four conditions, and blocks a merge only when a repo opts in with no-regression-gate: fail. Off by default, fail-closed. Condition providers add conditions to the same verdict through one seam (section 5).
governs:
  - "packages/core/src/gate-cli.ts"
  - "packages/core/test/gate-cli.test.ts"
  - "packages/core/src/gate-verdict-file.ts"
  - "packages/core/test/gate-verdict-file.test.ts"
  - "packages/core/src/gate-providers.ts"
  - "packages/core/test/gate-providers.test.ts"
  - "packages/action/src/gate.mjs"
  - "packages/action/src/gate-step.mjs"
  - "packages/action/src/github.mjs"
  - "packages/action/test/gate-step.test.mjs"
  - "packages/action/action.yml"
adr: [ADR-277, ADR-235, ADR-286, ADR-291, ADR-310, ADR-311, ADR-325]
enforcement: [lint, review]
---

# No-regression gate contract

The build-out of ADR-277's opt-in, fail-closed pre-merge gate on the CI path. The verdict, its four built-in conditions and its findings are fixed by ADR-277 and the `@neat.is/types` `gate.ts` schemas; this contract governs the seam the action reaches it through, and the seam other checks add conditions through (section 5).

## 1. The `neat gate` verb

`neat gate` is public (Deniz, 2026-11-29): one verdict, one exit code. It has two forms. [`cli-surface.md`](./cli-surface.md) governs the ref form people and agents run (`neat gate [--base <ref>] [--head <ref>] ...`). This contract governs the checkout form neat-action shells to:

```
neat gate --base <checkout> --head <checkout> \
  --max-files <N> --max-services <N> [--tests pass|fail | --sandbox [--steps <file>]]
```

- **Which form.** When `--base` or `--head` names a directory, the verb is in the checkout form, and both must then be directories. A directory mixed with a ref is a usage error. The checkout form is byte-compatible with the hidden verb it replaces, so an action pinned to an older release keeps working.
- **Required flags.** `--base`, `--head` and the two ceilings are required, and the ceilings are positive integers. `--tests` is the one optional flag: when it is absent, the tests condition is `unknown`. When it is present, the outcome is the caller's attestation (in CI, the workflow's test job), and the condition's detail says `(attested by caller, not run by NEAT)`. `--json` is refused here, because the output is already JSON.
- **`--sandbox`** adds the sandboxed checks as condition providers (ADR-286, [`sandbox-qa.md`](./sandbox-qa.md)): `tests`, which replaces the built-in, then `routes`, then `steps` and `replay` when the checkouts declare them. `--tests` cannot be given with it. `--steps <file>` is only valid with it.
- **Checkouts, not graphs.** `--base` and `--head` are two checkouts on disk. The caller gives them the same leaf directory name, so a `package.json` with no name is the same service on both sides (#1557), not one removed and one added. The ref form does the same for the checkouts it writes.
- **Usage errors.** A missing or malformed flag, or a checkout that is not a directory, exits 2.

## 2. Placement

The code follows the layer contract ([`substrate.md`](./substrate.md), `layers.json`):

- **`pr-verdict.ts` (queries).** `gateFromCheckouts` extracts the two checkouts into scratch graphs and assembles the verdict with `buildGateVerdict`, the same assembly the hosted `POST /pr-verdict` route (ADR-235) runs. The gate is computed one way for both paths.
- **`gate-cli.ts` (surfaces).** The verb: flag parsing, the two forms, turning refs into scratch checkouts (`materializeRef`, `mergeBaseOf` in `security-diff.ts`), producer silencing, and the output.

## 3. Isolation and output

The verb writes nothing. Both graphs are scratch, registered under no project, and dropped when the process exits. Extraction runs with producers silenced, because the one line on stdout is the verdict.

- **One JSON object on stdout**, the `NoRegressionGateVerdict` the caller decodes: `{ conditions, findings, passed, advisory?, coverage?, evidence?, evidenceAbsent? }`. `advisory` names the conditions in `conditions` that never count toward `passed`: non-required provider conditions (section 5) and an advisory blast radius (section 3a). It is absent when every condition counts, and a reader that doesn't know it gets the same `passed`. `evidence` is the PR scope's evidence line ([`evidence-line.md`](./evidence-line.md) §3 and §4): the production edges in scope, in the production environment, and `staticOnly`. It's present only when the verdict was built with a live graph and a production environment resolved; otherwise `evidenceAbsent` gives the reason (`no-live-graph` or `environment-required`), and the verdict never reads as static-only. The PR comment prints it and never recounts. Finding fields carry identifiers and loci only, never messages, snippets or source.
- **`stagedCount`** (optional, ADR-310) is how many FRONTIER edges the PR's candidate has staged in the project graph ([`provenance.md`](./provenance.md)). Only the count: the staged edges, their run and their PR reference never appear in the verdict, which may be posted on a public PR ([`sandbox-qa.md`](./sandbox-qa.md) §2). It never affects `passed`.
- **`coverage`** says how much of the base and head the verdict covered: whether a file was skipped after crashing a native parser, and whether the time budget ran out ([`cli-surface.md`](./cli-surface.md), the scan guard). It is the coverage note ADR-282 decision 3 left open. Incomplete coverage is a note for every condition but `security`: whenever the time budget ran out, a passing `security` is `unknown` instead, so the gate doesn't pass (ADR-282 amendment, ruled by Deniz 2026-12-01). The hosted `POST /pr-verdict` path, which runs no guard, leaves it absent.
- **Where a vulnerability finding points** depends on how it is fixed (ruled by Deniz 2026-11-21, #1751). A `bump-to-fixedIn` is fixed in the dependency's manifest: `affectedNode` is the importing service (the graph has no node for a manifest file) and `locus` is the card's `dependency.manifest`. Anything else (`remove-or-replace`, or no fix action) means the calling code changes: `affectedNode` is the first first-party caller, the head of the call path for a `reachable-static` card or the first importer seen running for a `reachable-observed` one, and `locus` is that node's file and symbol. A card with no such caller points at the service with a null `locus`. The finding id does not depend on where it points. The findings ledger uses the same rule ([`finding-triggers.md`](./finding-triggers.md) §2).
- **No live OBSERVED graph.** A CI run has no connected daemon, so observed breaks are empty here, and the verdict carries `evidenceAbsent: 'no-live-graph'` in place of `evidence`. A runtime break is a Sniper target on the hosted path, never a gate condition (ADR-277).
- **Security is the one network step** (the advisory lookup). A failure, or advisories off, leaves the security condition `unknown`, never a pass.
- **A `precondition-unmet` card doesn't count** (security-card.md §2d, ADR-292). An introduced vulnerability whose every call site fails the fix's option guard is not a security failure and not a finding.
- **Nor does a card whose advisory is limited to an OS the service doesn't build for** (`platform.applies` false, security-card.md §2e).
- **Exit codes.** 0 means the gate passed. 1 means it did not (a verdict is printed either way), or the graphs could not be built (no verdict, read as unevaluable). 2 means malformed usage. Fail-closed: a caller treats a missing or non-pass verdict as not passed.

## 3a. What the built-in conditions measure (ADR-291)

Ruled by Deniz on 2026-12-07; built in `pr-verdict.ts` (`blastReach`, `unlinkedWorkspaceImports`, `observedEdgesAt`) and `gate-cli.ts`.

- **`security` covers dependency advisories only, and says so.** The name stays `security` on the wire. Its pass detail reads "no known-vulnerable dependency introduced (dependency advisories only; the change's own code is not analysed)" and a fail names the count with "(dependency advisories only)". The CLI summary, `neat gate --help`, the `gate_verdict` MCP tool, the ship-gate hook's note and the action's label each show "dependency advisories only" beside the name.
- **`blast-radius` is changed files plus one hop of EXTRACTED dependents.** A dependent is a file with an EXTRACTED `IMPORTS` or `CALLS` edge into a changed file or one of its symbols, the changed files excluded; OBSERVED edges don't count. The file ceiling applies to that total and the service ceiling to the changed and dependent files' services, and the detail gives both numbers: "N file(s) (C changed, D depend on them), S service(s) (ceiling F/V)". The same count serves `neat gate` and the hosted `POST /pr-verdict`. This is the gate condition's radius only. Recon picks a pull request's flows with a wider, transitive radius ([`recon-selection.md`](./recon-selection.md)); the two are never confused.
- **Over the default limit warns; a limit the repo sets blocks (ADR-325, ruled by Deniz 2026-12-24, neat#2445).** Each ceiling is set or not set, on its own: `--max-files` / `--max-services` on `neat gate`, `gate-max-files` / `gate-max-services` on the action, and `gate.blastRadius.maxFiles` / `maxServices` on `POST /pr-verdict` and in a Recon dispatch's `blastRadius`. A ceiling that isn't set is measured at its default (50 files, 10 services), and "not set" reaches the verdict as not set: no caller fills the defaults in. The count, the status and the detail don't change: over a ceiling is still `fail`, with the same detail. What changes is whether it counts. Blast radius is listed in the verdict's `advisory`, and never affects `passed`, when it is not `unknown` and neither ceiling it exceeds was set. So:
  - **Neither ceiling set:** advisory whatever its status. Over the default it fails, shows its count, and doesn't block.
  - **Both set:** never advisory. Over either one blocks, as before.
  - **One set:** advisory unless it exceeds the one that was set. A repo that sets only `maxFiles` blocks on files alone; going over the default service count warns.
  - **`unknown` (`graph-uncovered`) is never advisory.** That is missing coverage, not size, and it still blocks.
  - **A provider named `blast-radius` replaces the built-in and always counts,** as any provider that replaces a built-in does (section 5).
  - **The surfaces say so.** The action's comment marks the row as not blocking and names the inputs that enforce it, and its check concludes `success` with the warning in the title (ruled by the orchestrator, 2026-12-24). `neat gate`'s summary and the `gate_verdict` MCP tool say the same. The hosted check reads `advisory` the same way (neat-infra's contract).
  - **A connector write still refuses it.** A gated write passes only when every condition is `pass` (ADR-295 decision 2), so an advisory blast radius that failed still refuses a write.
- **An unlinked workspace import is a coverage note, not `unknown`.** A workspace package a changed service declares (a `workspace:`, `file:`, `link:` or `portal:` version, or a dependency named like another service in the graph) that no EXTRACTED `IMPORTS` or `CALLS` edge from the service's files reaches puts "N imports couldn't be linked; radius may be larger (names)" in `coverage.notes`, and blast radius is judged on what NEAT counted. A change NEAT has no node for stays `unknown` (#1855).
- **Runtime evidence is findings.** When the ref form reaches this project's daemon, the OBSERVED edges it holds into the changed files and their services (`GET /graph/edges/:id`, at most 40 nodes, each bounded) are added to `findings` as `observed-edge` findings, at most 50. The hosted `POST /pr-verdict` reads them from the project's own graph. They inform the verdict and never fail it on their own; without a daemon the verdict is unchanged. The checkout form, which has no daemon, adds none.

## 4. The action input

`no-regression-gate` wires the verb into neat-action, with the same exit-code shape as the security gate ([`policy-actions.md`](./policy-actions.md), `exit.mjs` sets `process.exitCode = 1` and does not throw, so the comments still post):

- **`off` (default).** The gate does not run. The gate is opt-in, so an existing action user pays nothing until they ask for it.
- **`report`.** The gate runs and posts the four conditions as a sticky comment, and never fails the check.
- **`fail`.** The gate runs, posts the four conditions, and fails the check when the verdict does not pass. A condition NEAT cannot evaluate counts as not passed (fail-closed), so a missing input never reads as a pass.

In both `report` and `fail`, the comment shows all four conditions, so a repo sees the answers before it opts in to blocking. `tests-result` carries the workflow's test-job outcome (`success` is green, `failure` is red, anything else leaves the condition unknown), and `gate-max-files` / `gate-max-services` set the blast-radius ceilings. Each is empty by default, which means not set: the action passes a flag only for a ceiling the repo set, so going over the default warns rather than blocks (section 3a). An engine older than 0.14.2 refuses the checkout form without both ceilings (exit 2, its usage line); on exactly that refusal, with no ceiling set, the action runs it once more with 50 and 10, so an older engine behaves as it always did. Only the second run's verdict counts, and if it fails too, that failure is the one reported. A full checkout (`fetch-depth: 0`) lets the action read the base commit; without it the gate is unevaluable and fails closed when it blocks.

### The named check and merge on pass

The gate runs three ways (Deniz, 2026-11-29): as a local command, as a GitHub check, and as an agent hook. On the GitHub side:

- **The `NEAT gate` check.** When the gate runs and the token can write checks (`checks: write`), the action creates a completed check run named `NEAT gate` on the PR's head commit, so branch protection can require the gate by name, apart from whatever else the workflow job does. It concludes `success` only on a verdict that passed. A verdict that did not pass, or no verdict at all, concludes `failure` in `fail` mode and `neutral` in `report` mode. The summary is the same table as the comment. A token that can't write checks still gets the comment, and in `fail` mode the job's own result still carries the gate.
- **`merge-on-pass`** (`off` by default, or `auto`). Merging on a passing gate is allowed by three routes: GitHub auto-merge, neat-action, or the agent (Deniz, 2026-11-29). With `auto`, a verdict that passed merges by the first route that applies:
  1. **GitHub auto-merge** (squash). The action turns it on, and GitHub merges once every required check is green.
  2. **neat-action, directly.** When GitHub refuses auto-merge because the pull request can already be merged (`clean status`, nothing pending), the action calls the merge API with squash, pinned to the head sha the gate checked. GitHub refuses that merge if the head has moved, so a newer commit can't ride the pass.

  The log names the route that merged. Any other verdict, including none, turns auto-merge off and never reaches the merge API, so a later commit that doesn't pass can't merge on an earlier enable. Any other refusal from GitHub merges nothing and is logged. The route needs the repository to allow auto-merge (for route 1) and a token with `pull-requests: write` and `contents: write`.
- NEAT never merges on a gate that failed or did not run. [`direction.md`](../direction.md) item 5 states the rule. The agent route is the agent's own merge command after the ship-gate hook has cleared it.
- A merge NEAT starts on its own, not a repo owner's `merge-on-pass`, needs more than a passing gate: it needs merge eligibility (section 6, ADR-311).

## 5. Condition providers

A check that needs more than the two graphs (running the repo's tests, booting the app, reading runtime data) adds its condition to the same verdict as a **condition provider** (`packages/core/src/gate-providers.ts`, queries layer). This amends ADR-277's "four conditions": the four built-ins are always present, and providers may add more. The workstream ADR records the amendment.

- **The shape.** `GateConditionProvider { name, required, section?, run(ctx) }`. `run` gets a `GateContext { baseDir, headDir, baseGraph, headGraph, changedPaths }`, reads it only, and returns a `GateCondition` plus an optional `evidence` blob. The condition carries the provider's `name`, whatever name `run` returned.
- **The production graph** (neat#1982). `GateContext` gains an optional `liveGraph`: the project's own graph, where the run has one (the hosted `POST /pr-verdict` holds it as `ctx.liveGraph`). A provider that needs production evidence reads it, and says so in `coverage.note` when it is absent rather than returning `unknown` ([`recon-oracles.md`](./recon-oracles.md) §3).
- **Where providers come from.** `gateFromCheckouts` runs the providers in the process-wide registry (`gateProviders`) unless the caller passes a `providers` list, after extraction, one at a time, in order. `buildGateVerdict` takes the outcomes as `extra`. The hosted `POST /pr-verdict` path passes the proof providers that apply to the head, `proven-policies` and `stated-conditions` chosen as below, and none from the registry, so a hosted pull request is held to the repo's policies and stated conditions as `neat gate` holds them (ADR-297 decision 6). It passes no sandbox provider, so the built-in `tests` stays `unknown` with `tests-not-run`: on hosted a test result is the subject's Recon run's to give (neat#1932). `neat recon worker` runs `neat gate --sandbox` on a per-run VM ([`recon-worker.md`](./recon-worker.md)), and the control plane concludes one check for the pull request from both: the tenant's gate, where `tests` unknown is the only condition left, is held pending until the Recon run's verdict concludes it, and the check passes only when both do (neat-infra `recon-runs` rule 8, `src/github/check-run.ts` `completionFromVerdict`). `neat gate` passes one list: the registry's providers (with `--sandbox`, the sandbox's, which include the registry's), then the proof providers that apply to the run (`formal/gate-providers.ts`): `proven-policies` when the head has a `policy.json`, `stated-conditions` with `--conditions`, or (from the #1885 code PR) a `.neat/conditions.json` at the root of the head's working tree or checkout, read from the repository root whatever the action's `scan-path`.
- **The run's deadline and progress (neat#2208).** `NEAT_GATE_DEADLINE` (epoch ms) gives `neat gate` a deadline. No provider is started with less than a minute left, and one still running at the deadline is stopped. Each becomes `unknown` with `budget` ("not started: the run's time ran out", or "stopped at the run's deadline"), the providers already run keep their outcomes, and the verdict is printed. A run that stopped a provider then removes its sandbox (`sandbox/cleanup.ts`) and exits, so nothing still running holds it. `NEAT_GATE_PROGRESS=1` makes the gate write one `NEAT-PROGRESS {json}` line to stderr at each stage (`gate-progress.ts`, recon-worker.md rule 10). Neither changes a verdict made in time.
- **`GateCondition.name`** is any non-empty string. `GateConditionNameSchema` keeps naming the four built-ins.
- **Order.** The four built-ins come first, in their fixed order, then the added conditions in provider order.
- **Required.** A required provider's condition must be `pass` for the verdict to pass. One that comes back `unknown` or `fail` fails the verdict. A provider's run result may carry `required` (ruled by the orchestrator, 2026-12-13): when present, it replaces the provider's static `required` for that run, so a condition whose weight depends on what the run found (Recon's `visual`, required only when every engine it compared is proven, [`recon-ui.md`](./recon-ui.md) §5) says so explicitly. A provider sets it only for its own condition, and only when its own contract defines a run-dependent weight (today only `visual`); any other provider's run-result `required` is ignored. When it is used, the condition's detail says so. A provider that throws keeps its static value.
- **Not required.** A non-required provider's condition is listed and never affects `passed`. The verdict and the stored run record name these conditions in `advisory` (absent when there are none), beside an advisory blast radius (section 3a), so a reader outside the run, such as the hosted Recon worker ([`recon-worker.md`](./recon-worker.md) rule 6), can tell them apart without recomputing the split. A provider that replaced a built-in always counts, so it is never in `advisory`.
- **Fail closed on a throw.** A provider that throws becomes an `unknown` condition, so a required one fails the verdict. The other providers still run. The detail says the check errored and leaves out the error's message, because the verdict is posted on public pull requests and a message can quote source or a path.
- **Applies, and a run note** (ruled by the orchestrator, 2026-12-13, for Recon's UI conditions, [`recon-ui.md`](./recon-ui.md) §1). Two optional members, so no existing provider changes:
  - **`applies?(ctx)`** returns whether the condition is in this run at all, decided from the built graphs. When it returns false, the condition is left out: it isn't run, isn't listed, files no evidence and never touches `passed`. It decides from base and head together, so a check base had is never left out because of the change: a change can't drop a required check by removing what made it apply, which would loosen its own QA (sandbox-qa.md §4, the same reasoning as base's deny words). A fact on NEAT's side, such as no pinned driver image, is still a valid reason to leave a check out. Some checks can only be decided once a graph exists, and a check that never ran should never show as a passing condition. A provider that throws in `applies` becomes an `unknown` condition, exactly as a throw in `run` does. A crash is never read as "left out", so it can't silently drop a check.
  - **`note?(ctx)`** returns one plain-language line or null, called whether or not the condition applies. A line is appended to the verdict's `coverage.notes` (a `ScanCoverage` with `complete: true` when the run has no scan coverage of its own), which the CLI and the stored run already print. A note never affects `passed`. A throw in `note` adds no note and changes nothing else. This is how a run says why a check was left out ("UI driver not available yet") rather than saying nothing. A note holds names and counts only, never source, a path or a value (sandbox-qa.md §2).
- **Replacing a built-in.** A provider named after a built-in (`tests`, say) replaces that condition in place, and always counts toward `passed`, whatever its `required` says. This is how the test run feeds the tests condition. With no provider registered, the verdict is the same four conditions it was before this section.
- **One name, one provider.** The registry refuses to register a name twice, a run refuses a list that names one provider twice, and `buildGateVerdict` refuses `extra` conditions that share a name, a built-in's included. Every entry point holds one condition per name, so a direct caller can't build a verdict the gate's proof model doesn't describe.
- **Evidence.** A provider that declares a `section` (`sandbox`, `proofs` or `sessions`) and returns `evidence` has the blob filed under that section, keyed by provider name (`gateEvidence`). Evidence never affects the verdict. It is what a stored gate run (`GateRunRecord` in `gate.ts`, `{ verdict, baseSha?, headSha?, computedAt?, sandbox?, proofs?, sessions? }`) carries next to the verdict. A provider that throws files no evidence.

  On main, `GateRunRecord` also carries an optional `testsSource` (`attested` or `provider`) (`packages/types/src/gate.ts:94-107`).
- **Coverage notes.** A check that ran but couldn't fully evaluate is not a fail (Deniz, 2026-11-29). It says what it couldn't cover in the condition's optional `coverage`, `{ note, covered?, total? }` (`GateCoverageNoteSchema` in `gate.ts`): `note` is one line, and `covered` of `total` is the measure when the check has one, with `covered` never above `total`. It is shown beside the status and never read by `passed` (Recon D2 decision 6, ruled by Deniz 2026-12-13, neat-infra#509). A check with nothing to cover returns `pass` with a note, never `unknown`: `routes` with no route to call is the first case ([`sandbox-qa.md`](./sandbox-qa.md) section 5). `coverage` on a condition is a different thing from the verdict's `coverage` (section 3), which says how much of the two checkouts extraction read.
- **Why a condition is unknown.** An `unknown` condition may carry a `reason` from a closed set (`GateUnknownReasonSchema` in `gate.ts`), and only an `unknown` one may; the schema refuses it on `pass` or `fail`. Each reason has a side, in `GATE_UNKNOWN_REASON_SIDE`:
  - the repo's: `no-runtime-plan`, `no-test-command`, `build-failed`, `repo-timeout`, `quarantined`, `capacity`, `service-exited`, `finding-refused`, `nothing-judged`, `failing-on-base`, `advisories-off`, `spec-unreadable`, `no-tests-ran`, `base-unrun`, `expectation-changed`, `recording-stale`;
  - NEAT's: `sandbox-unavailable`, `budget`, `allowance`, `superseded`, `worker-lost`, `teardown-failed`, `no-run-spans`, `sink-truncated`, `fault-unproven`, `stub-missed-host`, `stub-unread-body`, `visual-unproven`, `test-data-unavailable`, `prover-unavailable`, `graph-uncovered`, `advisories-unavailable`, `tests-not-run`, `tests-need-database`, `platform-unavailable`.

  The tests check's three (neat#2436; `no-tests-ran` and `base-unrun` agreed with neat-infra#736, `tests-need-database` ruled by the orchestrator on 2026-12-24, neat-infra#738):
  - `no-tests-ran` (repo): the test command ran and collected no tests. It is never `no-test-command`, which means the repo names no test command at all;
  - `base-unrun` (repo): this change's tests fail, and base's couldn't be run to a result for a repo-side cause, so there is nothing to compare against. A head that failed never carries base's bare reason. When base's cause is NEAT's (no Docker, say), that NEAT reason stays;
  - `tests-need-database` (NEAT): this change's tests fail and base's pass, and every failure head's output lists is a database driver failing to connect, or the output lists none NEAT can read. The sandbox's test run gives tests no database and the repo can't change that, so it is neither the change's fault nor the repo's. Like every reason, it never passes. Failures that aren't the database's, next to it, stay a fail.

  Two closed fields go with them, from NEAT's own plan and run and never from repo text, so a host can say what happened without the command line or the output (either can carry a repo's values):
  - `testRunner` (`npm-test`, `pnpm-test`, `yarn-test`, `pytest`, `unittest`), only beside `no-tests-ran`;
  - `testNeeds` (`database`), only beside `no-tests-ran`, `failing-on-base`, `base-unrun` or `tests-need-database`.

  The schema refuses either anywhere else. Like `reason` and `coverage`, both ride from the provider's result onto the verdict's condition unchanged, and from there into the Recon worker's callback (recon-worker.md rule 6, neat#2441).

  The five Recon run checks added (decided by the orchestrator, 2026-12-13, for Recon D1, D2 and D6):
  - `capacity` (repo): the app's services don't fit the run's 8 GB;
  - `service-exited` (repo): a booted service on a case's flow exited before it was ready;
  - `no-run-spans` (NEAT): NEAT attached the instrumentation and got no spans from the run;
  - `sink-truncated` (NEAT): the run's span sink hit its cap, so the run's graph is incomplete;
  - `fault-unproven` (NEAT): an injected fault couldn't be shown to have taken effect, and the stub that injects it is NEAT's.
  - `stub-missed-host` (NEAT): a failing call went to a host the run's stub doesn't serve, so the sandbox couldn't resolve it. It is NEAT's gap, never the user's DNS (Recon D9, [`incident-card.md`](./incident-card.md) section 7; decided by the orchestrator, 2026-12-13).
  - `stub-unread-body` (NEAT): a side effect's recipients couldn't be judged because the stub couldn't read the request body (empty, over 1 MB, or neither JSON nor form-encoded). The read limit and the formats the stub reads are NEAT's, so the cause is too ([`sandbox-qa.md`](./sandbox-qa.md) section 9; decided by the orchestrator, 2026-12-13).
  - `finding-refused` (repo): a Recon QA agent's findings were refused before replay: the pass doesn't match `ReconAgentPassSchema`, or a finding has a step that is a destructive GET under base's deny list ([`recon-findings.md`](./recon-findings.md) §3). The findings come from the user's own agent, so the cause is theirs, and a re-run with the same findings can't change it.
  - `visual-unproven` (NEAT): `visual` can't fail yet, because the determinism experiment that proves its threshold hasn't passed, so it stays non-required even under `checks: { visual: block }`. The proof is NEAT's ([`recon-ui.md`](./recon-ui.md) §5; decided by the orchestrator, 2026-12-13).
  - `test-data-unavailable` (NEAT): a case needed the run's seeded database and it couldn't be provided: it didn't become ready, or its seed didn't load. It never falls back to no database. The name and side match neat-infra's recon-test-data rule 9, where a run with no database is `action_required` with Re-run ([`sandbox-qa.md`](./sandbox-qa.md) section 10, neat#2165).

  - `prover-unavailable` (NEAT): the Lean toolchain couldn't be installed or run in time on this host, so the proof didn't run; NEAT's to fix. It is set on `proven-policies` and `stated-conditions` when Lean is unavailable, and on the hosted `POST /pr-verdict` when the proofs outlast what is left of the verdict's deadline. A proof Lean ran and couldn't decide stays `unknown` without it, and a refuted one fails (neat#2193, ruled by the orchestrator, 2026-12-16).

  - `nothing-judged` (repo): a check ran and judged nothing, so it has no evidence either way: `n8n-workflows` when no workflow node the stub covers ran (sandbox-qa.md section 5). The repo's side gives it evidence: a fixture for a host in `.neat/stubs.json`, or a workflow `n8n execute` can start (neat#2211, ruled by the orchestrator, 2026-12-16).
  - `failing-on-base` (repo): the repo's own tests fail on base as they do on head, so the run can't tell whether the change broke any (sandbox-qa.md section 5, neat#2214). The suite is the repo's to fix, and a re-run can't change it.

  - The four the built-in conditions carry (ADR-315, ruled by Deniz through the orchestrator, 2026-12-18): `graph-uncovered` (NEAT): `blast-radius` is unknown because changed source files aren't in NEAT's graph, so their reach can't be counted; `advisories-unavailable` (NEAT): `security` is unknown because the advisory lookup failed; `advisories-off` (repo): `security` is unknown because advisories are disabled for the repo; `tests-not-run` (NEAT): the built-in `tests` is unknown because no test outcome was given to the gate (a `tests` provider, the sandbox's, replaces it when one runs). With these, every unknown condition the gate makes carries a reason and a side.
  - The three `ui-replay` carries (ADR-320, [`recon-ui-flows.md`](./recon-ui-flows.md) §4): `expectation-changed` (repo): head changed a recorded flow's anchors, which only a person's override clears; `recording-stale` (repo): a recording's step isn't on screen on base, so it needs a repair; `platform-unavailable` (NEAT): a flow's platform has no runner yet.
  - `spec-unreadable` (repo): an OpenAPI spec that an `openapi` rule names couldn't be read, on head, or on base when base has it, so the `openapi` sandbox check can't judge against it ([`sandbox-qa.md`](./sandbox-qa.md) section 5). It is the repo's own spec failing to load, and no other reason says that (neat#2229, ruled by the orchestrator, 2026-12-20).

  These are condition reasons. A Recon run ends `unknown` with one of them only when one of its conditions did, so neat-infra's declared copy of the list (below) carries them too.

  **One list for both repos.** A Recon run's reason (neat-infra `recon-runs.md` rule 8) is a string from this same set, and a run's NEAT-side reasons are the codes its conditions carry when the run ends unknown. `gate.ts` is the source. neat-infra doesn't depend on `@neat.is/types` yet, so it declares the list against this contract, as its `src/types.ts` does for every wire type, and switches to the import when it takes the dependency. A new reason is added here first.

  **`repo-timeout` and `budget`.** The line is whose limit ran out. `repo-timeout` is one check's own build or run limit (`sandbox-qa.md` section 1), spent by the repo's build, tests or app, so the repo is slow or hangs. `budget` is the run's whole time (30 minutes for a pull request, neat#1932 point 3), which NEAT's own steps and the other checks also spend, so a re-run can pass where the repo didn't change.

  The side decides how a host shows the check: `failure` for a repo cause, `action_required` with a re-run for a NEAT cause, never `neutral` or `success` (Deniz, 2026-12-07, neat#1932 points 7 and 8). The codes are #1932's, plus `quarantined` for a check Recon marked flaky (D5 decision 3, ruled 2026-12-13). A reason never changes `passed`: the condition is still `unknown`, so a required one still fails the verdict. How a host shows an `unknown` that carries no reason is the host's contract to say (neat-infra `recon-triggers`); this one only guarantees that the reason, when present, is from the set.
- **Passed through.** `runGateProviders` keeps a provider's `reason` and `coverage` on the condition it files, and `buildGateVerdict` keeps every condition as given. A provider whose `applies` or `run` throws files `unknown` with `sandbox-unavailable`: the throw is NEAT's own code failing, which is what that code means for a runner or driver ([`sandbox-qa.md`](./sandbox-qa.md) section 5), and with no reason the hosted check would conclude `failure` and blame the repo for it (ruled by Jed, neat#2293, 2026-12-22). So every unknown the gate makes carries a reason, with no exception.

  The action's comment and the `gate_verdict` MCP tool print `detail` only; the hosted `NEAT gate` check reads the reason to pick its conclusion (neat-infra `src/github/check-run.ts`).

## 6. Change classes and merge eligibility (ADR-311)

Recon D5, ruled by Deniz on 2026-12-13 (https://github.com/NEAT-Technologies/neat-infra/issues/509#issuecomment-7663103159). This section governs a merge **NEAT starts on its own**: a Sniper fix pull request, or a change Recon passed, merged with no person asking. The `merge-on-pass` input (section 4) is a repo owner's own opt-in for their pull requests, and this section doesn't change it.

**Change classes.** A gate run's change class comes from a closed set, `GateChangeClassSchema` in `gate.ts`. The set has one class, Deniz's own pick: `advisory-bump`, a dependency bump the deterministic applier wrote that clears an advisory. A change is `advisory-bump` only when all of these hold:

1. every changed path is an npm manifest (`package.json`) or its lockfile (`package-lock.json`), the applier's scope (`security-apply.ts`);
2. each changed manifest is byte-equal to what the applier's manifest edit (`applyFixAction`) writes on the base checkout for the advisories the change clears. The edit moves a direct spec to the fixed version, keeping its range operator, or pins a transitive one through `overrides`. The lockfile is not compared byte for byte, because npm's resolver regenerates it and can resolve differently as new versions are published;
3. `security` passes, and its diff removes at least one advisory and introduces none.

Any other change has no class, and no class is ever eligible.

**Eligibility.** `mergeEligibility` (`packages/core/src/merge-eligibility.ts`, queries layer) is the one rule, and the action and the control plane both read it. A NEAT-started merge is eligible only when all of these hold:

- the gate verdict passed;
- the Recon verdict passed for the same subject, the exact commit and file-hash digest (neat-infra `recon-runs.md` rule 2);
- `proven-policies` is `pass`, proven, and not held heuristically under the grace period ([`formal-proofs.md`](./formal-proofs.md) section 7);
- for a Sniper fix, `stated-conditions` is `pass` with at least one condition stated ([`formal-proofs.md`](./formal-proofs.md) section 5);
- the change's class is in core's set (`AUTO_MERGE_CLASSES`) and in the repo's `autoMerge.classes`, read from the base checkout's `.neat/recon.yml` ([`recon-suite.md`](./recon-suite.md) sections 3 and 5). Auto-merge is off until a repo opts in (Deniz, 2026-12-13, recorded on neat#1989). With no `.neat/recon.yml` in base, no `autoMerge` key, or an empty list, no class is in the repo's set, so nothing is eligible. That holds whatever the default preset says. The file can list only classes in core's set.

Anything else is not eligible, and the merge doesn't start. The result names which of these failed, by condition name or class, never with a message.

**Pinned to the subject.** An eligible merge is made at the head sha eligibility was computed on, the way `merge-on-pass` pins its direct merge (section 4). A newer commit has no eligibility until it is computed again.

On recon-wip, nothing here is built: `GateChangeClassSchema`, `AUTO_MERGE_CLASSES` and `merge-eligibility.ts` don't exist. Eligibility also depends on two things that aren't built. The `proven-policies` grace-period marker comes with the #1920 code PRs. The Recon verdict lookup comes with neat-infra#497.

## 7. The verdict file and its check (neat-infra#490)

`neat gate --sandbox --verdict-file <file>` writes the run's verdict to a file bound to the files it covered, and `neat gate check [<file>]` says whether that verdict still speaks for the checkout in front of it. The sandbox run can take half an hour; the check runs no Docker, makes no network call and needs no daemon, so CI can run it on every push. [`cli-surface.md`](./cli-surface.md) has the flags and exit codes. It applies neat-infra `recon-runs.md` rule 2, a verdict authorizes its subject and nothing else, to a tree instead of a commit, because committing the verdict file moves the commit.

**What it covers.** Every file in the repository that git tracks or doesn't ignore (`git ls-files --cached --others --exclude-standard`), not only the changed ones: the repo's tests can read any of them, so a narrower list would claim more than the run showed. Three things are left out:
- the verdict file itself, by the path it is written to or read from;
- what the sandbox's build copy leaves out by name ([`sandbox-qa.md`](./sandbox-qa.md) section 1: `node_modules`, virtual environments, `.env` and `.env.*`), so no hash of an env file is ever written;
- a tracked file that is gone from the working tree.

**The hashes** are the ones `recon-runs.md` rule 1 defines, not a second kind: the same path spelling, the same hash per path, and the same digest over the sorted `<path>\0<hash>\n` lines, computed by the same code (`recon-subject.ts`). Only the set differs. Rule 1's set is what differs from a commit; this one is the whole tree. So a chmod alone doesn't count here either. A submodule counts as its checked-out commit, and one with uncommitted changes has no hash, so it can't be covered.

**The file** (`GateVerdictFileSchema`, `@neat.is/types`) is JSON: `version`, `passed`, the conditions as `{ name, status, reason?, required }`, `baseSha`, `commit` (`HEAD` when it ran), `computedAt`, `expiresAt`, `digest` and `files` (`{ path, hash }`, sorted). It carries no condition detail, no evidence and no file content. The paths and hashes stay in the user's repository: nothing posts the file, and the stored run and the control plane still get digests only.

**Writing it.**
- Only from a `--sandbox` run on the working tree, at the full scope. A `--head` ref, the checkout form and `NEAT_GATE_SCOPE=blast-radius` are refused as misuse, because the files on disk wouldn't be the ones judged, or not all of them would have been.
- A verdict that did not pass is written as one, so the file never keeps an older pass over a newer failure. A run that ends with no verdict writes nothing, and an earlier file still speaks only for its own hashes. The gate's exit code is unchanged by a written file.
- The files are hashed before the run and again after it. If they moved, no file is written and the gate exits `1`.
- An existing file that isn't a NEAT verdict file is never overwritten.

**Its age.** A verdict expires 14 days after it was computed, or after `--max-age <days>`, at most 90. Dependencies, base images and advisories move while the files stand still. The check takes `--max-age` too, and the shorter of the two holds: CI can tighten a verdict's age and never extend it. A file whose dates give it more than 90 days, or that was computed in the future (five minutes of clock skew aside), is refused as unreadable.

**The check refuses, with exit `1` and one plain reason**, a verdict that is:
- `missing`: there is no file;
- `unreadable`: not JSON, not the schema, or contradicting itself (`passed` with a required condition that isn't `pass`, no `tests` condition, or a digest its own file list doesn't give);
- `not-passed`: the run failed or was unknown;
- `expired`: past its age;
- `stale`: a covered file changed or is gone, or a file exists that the verdict never covered. It names up to ten of them, with the count;
- `checkout-unreadable`: git couldn't list the checkout, or a file couldn't be read.

Nothing else passes, and there is no flag that turns a refusal into a pass. A pull request job that checks out GitHub's merge commit gets `stale` whenever the default branch has moved, and that is right: the merged tree is not the tree that was tested. A step that leaves unignored files in the checkout has the same effect, so the check runs before a build.

**What it proves, and what it doesn't.** It proves that the files on disk are the ones the file lists, that the file agrees with itself, and that it isn't past its age by the machine's clock. It catches the ordinary case, a gate that quietly went out of date.

It does not prove that a run happened. The file isn't signed, and anyone who can edit the repository can write one with the right hashes and `passed: true`, or change the workflow that runs the check. A key kept where the repository's own jobs can use it wouldn't change that. It also doesn't prove the change was compared with today's base: `baseSha` says which commit it was held against, and the check never re-runs the comparison. A repository that needs a pass its authors can't write requires the hosted Recon check, whose verdict the control plane derives and keeps (neat-infra `recon-runs.md` rule 7), or runs `neat gate --sandbox` in CI. The check says "matches", never "verified".
