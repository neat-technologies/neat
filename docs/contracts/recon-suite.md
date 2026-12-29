---
name: recon-suite
description: The committed Recon suite file, `.neat/recon.yml` (Recon D8, neat#1989). It holds suite policy only (budgets, personas, platforms, flows to add or skip, which checks block or warn, test-data names, and the auto-merge classes) and refers to `.neat/qa.json` steps by name instead of repeating them. YAML, parsed with the existing `yaml` dependency, strict. A graph-derived default preset fills what the file leaves out. The base checkout governs: a change can tighten its own suite and cannot loosen it. A malformed file makes Recon's conditions unknown, never a skip.
governs:
  - "packages/types/src/recon.ts"
  - "packages/core/src/sandbox/recon-suite.ts"
  - "packages/core/test/sandbox-recon-suite.test.ts"
  - "packages/types/src/recon-suite-change.ts"
  - "packages/core/src/sandbox/recon-suite-change.ts"
  - "packages/core/test/sandbox-recon-suite-change.test.ts"
adr: [ADR-286, ADR-282, ADR-294, ADR-297]
enforcement: [review]
---

# Recon suite contract

Recon is NEAT's one sandbox system (Deniz, 2026-12-07, neat#1932): it plans an end-to-end QA run from the graph, runs it in the sandbox, fixes what it can and blocks until the run passes (epic neat-infra#509). This contract governs the file a repo commits to tune that run. Every rule below that names a decision is one of the Recon D8 rulings, accepted by Deniz on 2026-12-13 as recommended: https://github.com/NEAT-Technologies/neat-infra/issues/509#issuecomment-7663103159.

The schema is `ReconSuiteSchema` in `@neat.is/types` (`recon.ts`). The reader and resolver are `packages/core/src/sandbox/recon-suite.ts`, in the tooling layer beside `qa-config.ts`.

The destructive-GET list that `flows.deny` extends is `DESTRUCTIVE_GET_WORDS` and `isDestructiveGet` in `packages/core/src/sandbox/destructive-get.ts`, ported from Recon v0. Nothing reads the resolved suite yet: the planner, the oracles and the control plane's budget pin take it in their own code PRs.

## 1. The file

- **Where.** `.neat/recon.yml`, at the root of the repository's working tree or checkout, found the way `.neat/conditions.json` is found ([`formal-proofs.md`](./formal-proofs.md) section 6). It is committed. [`project-identity.md`](./project-identity.md) section 2a reserved the name for this file.
- **YAML** (D8 decision 2), parsed with core's existing `yaml` dependency. No new dependency.
- **Parsed quietly and strictly.** The parser's own logging is off, so it never prints a line of the file. Any parser error or warning makes the file malformed. That includes an explicit tag (`!!js/function`, `!!python/object`), which the parser would otherwise turn into a plain string with a warning. A duplicate key and an alias expansion past the parser's limit are errors.
- **Strict keys.** Every key is optional, and a key the schema doesn't name is rejected at every level, as in `.neat/qa.json`. An empty file is an empty suite.

## 2. What it holds, and what it doesn't

`recon.yml` is suite policy only (D8 decision 1). It never repeats what another committed file already holds:

| What | Where it lives |
|---|---|
| How the app starts, its port, readiness and literal env; route methods; QA steps | `.neat/qa.json` ([`sandbox-qa.md`](./sandbox-qa.md) section 4) |
| Recorded requests to replay | `.neat/traffic.json` (same) |
| Conditions a change states about itself | `.neat/conditions.json` ([`formal-proofs.md`](./formal-proofs.md) section 6) |
| Policies, including OpenAPI specs | `policy.json` ([`policy-schema.md`](./policy-schema.md)) |
| Test-data **values** (accounts, seed secrets) | the control plane's vault, referred to here by name only (neat-infra#517) |
| Budgets, personas, platforms, flows to add or skip, block or warn per check, test-data names, auto-merge classes | **`.neat/recon.yml`** |

A QA step from `qa.json` is referred to by its `name`, never copied.

## 3. The keys

```yaml
version: 1                    # optional; the only version
budgets:
  minutes: 20                 # the run's wall clock; lower only (section 5)
  fixAttempts: 2              # fix attempts per failure; lower only
personas: [idiot, expert]     # persona names (Recon S2, neat-infra#503)
platforms: [web]              # platform names (Recon J4, neat-infra#508)
flows:
  add:  ["flow:3f9a1c0b7d2e"] # a mined flow accepted into the suite (Recon D3)
  skip: ["step:legacy probe"] # a flow or a qa.json step left out
  deny: [archive, export]     # more destructive-GET words, added to core's list
checks:
  routes: block               # a sandbox or Recon condition: block or warn
  replay: warn
testData:
  accounts: [hubspot-sandbox] # vault names, never values
  seeds: [shop-items]
  database: seeded            # branch | seeded | staging (neat-infra#517)
  seed: db/seed.sql           # fills a seeded database (sandbox-qa.md section 10)
  seedHook: qa/accounts.mjs   # makes each UI flow's accounts (recon-ui-flows.md section 4c)
autoMerge:
  classes: [advisory-bump]    # opt in; a subset of core's auto-merge classes
```

- **A name** (a persona, a platform, a test-data entry) is lowercase letters, digits and dashes, up to 63 characters. Platform names are the closed set in [`recon-ui.md`](./recon-ui.md) §1: `web`, `mobile-web` and `electron`, with `android`, `ios` and `desktop-native` reserved. A persona or platform name the run doesn't know makes the run's plan `unknown`. It is never skipped quietly.
- **A flow reference** is `flow:<id>` for a flow Recon mined and the repo accepted (D3 decision 3: mined, then proposed into this file for acceptance), or `step:<name>` for a step in `qa.json`. The prefix is required, so a flow and a step can never be confused. A flow id is `flow:` plus the first 12 hex characters of the sha256 of the flow's ordered `(method, route)` steps, the same on every mining run ([`recon-flows.md`](./recon-flows.md), neat#2021). A person never writes one by hand: it is copied from a mined proposal. Accepting it also commits its steps to `qa.json`, named `flow:<id> n/k ...` ([`recon-flows.md`](./recon-flows.md) §5), and the ref resolves only to those committed steps. A `flow:` ref with no committed steps, or with a missing or repeated step, makes the suite malformed (section 7), never a skip.
- **`flows.deny`** extends core's destructive-GET list, Recon v0's list brought into core ([`recon-flows.md`](./recon-flows.md), neat#2021). A step is safe only when its method is `GET` or `HEAD` and its route template matches no word on the list. Each entry is one more whole word, lowercase letters, digits and dashes, matched the way core's list is. The file can add words and never remove one of core's. A deny word makes the `routes` check and the flow emitter skip a route, which loosens the run, so a change's new words apply only once it merges (section 5).
- **`flows.skip`** leaves flows and steps out of a run: a `flow:<id>` leaves out that flow's committed steps, all of them, and a `step:<name>` every step of that name. It is read from base only (section 5), and it applies wherever a run plans its QA steps: `steps`, the Recon oracles' traffic and the UI walk. What it leaves out is named in the `steps` evidence with the reason `suite-skip` and counted in the coverage, as a step the deny list skips is ([`recon-flows.md`](./recon-flows.md) §5). A check with every step left out passes and says so.
- **`checks`** maps a gate condition's name to `block` or `warn`. Every condition blocks unless this file says `warn`, except `visual`, which warns unless this file says `block` (Deniz, neat-infra#508), and stays non-required even then until its determinism experiment passes ([`recon-ui.md`](./recon-ui.md) §5 and §6) (the gate's fail-closed rule, [`no-regression-gate.md`](./no-regression-gate.md) section 5). `warn` makes the condition non-required: it is listed, and it never affects `passed`. This is how an owner moves a quarantined check to warn, in a reviewed change (D5 decision 3).

  `warn` reaches only the conditions the sandbox and Recon add (`routes`, `steps`, `replay`, `n8n-workflows`, `openapi` and Recon's own). It never reaches a condition another contract holds required:
  - the four built-ins (`blast-radius`, `tests`, `no-new-divergence`, `security`), which a provider replacing one "always counts toward `passed`, whatever its `required` says" (`no-regression-gate.md` section 5, ADR-277);
  - `proven-policies` and `stated-conditions`, which are required once registered ([`formal-proofs.md`](./formal-proofs.md) section 1).

  A `warn` on one of those names makes the file malformed. So a quarantined `tests` stays blocking. Deniz ruled on 2026-12-13 (on #2023, recorded on neat#1989): "A quarantined `tests` can't be moved to warn. ADR-277 stands: built-ins and proofs always count, and every other sandbox and Recon check can be warned."
- **`testData`** names entries in the vault and the kind of database a run uses. Never production (neat-infra#517). Test data reaches Recon's own flows only, never the `n8n-workflows` check, whose credentials are always fakes NEAT writes ([`sandbox-qa.md`](./sandbox-qa.md) section 1, ADR-294). `testData.seed` is the repo-relative path of one `.sql` file that fills a `seeded` database, and only `database: seeded` may name one: segments of letters, digits, dots, dashes and underscores, no `..`, ending in `.sql`. It is a path, never SQL, and the file stays the repo's: NEAT stores no dump (sandbox-qa.md section 10, neat#2165). `testData.seedHook` is the path of one script in the checkout, under the same path rules, ending in `.js`, `.mjs`, `.cjs`, `.py` or `.sh`. It makes the accounts a recorded UI flow signs in with, once per replay, inside the sandbox ([`recon-ui-flows.md`](./recon-ui-flows.md) section 4c, neat#2334). It needs no `database`: a hook can sign accounts up through the app. It is a path, never a command, and no account value is ever in this file.
- **`autoMerge.classes`** turns on auto-merge for the classes it lists, from core's closed set. That set is a dependency bump the deterministic applier wrote and that clears an advisory, `advisory-bump` (D5 decisions 1 and 2, Deniz's own pick). A class core doesn't have is rejected. **Auto-merge is off until a repo opts in** (Deniz, 2026-12-13, ruled on #2023 and recorded on neat#1989): with no `autoMerge` key, or an empty list, NEAT starts no merge on its own. Listing a class is a change to this file, so it takes effect only once merged (section 5), which makes it a reviewed change.

## 4. The default preset

What the file leaves out comes from one default preset, derived from the graph (D8 decision 4):

- budgets at the control-plane maxima (30 minutes for a pull request run, neat#1932);
- the personas and platforms Recon's planner picks for the app;
- the flows Recon plans, with no skips;
- every check `block`;
- no test data;
- no auto-merge classes: auto-merge stays off until the repo lists one (section 3).

The preset is whatever those owners define (the planner, D3, S2, J4); this contract only fixes that the file overrides it key by key, and that there is one preset, not named ones.

## 5. Base and head: a change can't weaken its own suite

The suite a pull request runs under is resolved from the preset, the base checkout's file and the head checkout's file (D8 decision 3). Base governs, and head can only tighten. This is the rule `sandbox-qa.md` section 4 already holds for `qa.json` steps, extended to the suite:

| Key | Head can | Head can't (takes effect once merged) |
|---|---|---|
| `budgets.minutes`, `budgets.fixAttempts` | lower | raise |
| `personas`, `platforms`, `flows.add` | add | remove |
| `flows.deny` | (nothing) | anything: read from base only, as `testData` is |
| `flows.skip` | (nothing) | add a skip |
| `checks` | turn `warn` into `block` | turn `block` into `warn` |
| `autoMerge.classes` | remove | add (turning auto-merge on is a reviewed change) |
| `testData` | (nothing) | anything: read from base only, as `routes.methods` is |

On the change that first adds the file, base has none, so base is the preset and the head's tightenings apply. A file whose head copy is malformed doesn't loosen anything: base and the preset still govern, and the run reports the head file as malformed (section 7).

**A relaxation comes only from a known base (neat#2477).** When the run may not take a relaxation from its base (recon-worker.md rule 5, `NEAT_GATE_SUITE_FROM=none`), base's file applies without its `warn`s and its auto-merge classes. Everything that tightens stays: budgets, personas, platforms, `flows.add` and `block`. `flows.deny` and `flows.skip` stay too, so nothing they leave out is sent, but a check that reads them can't pass while either lists anything: its pass becomes `unknown`, and a fail stays a fail. Base's `qa.json` can only add to what the routes check calls, never take from it. Head can still only tighten, and the run still compares against that base. With `NEAT_GATE_SUITE_FROM=base`, or unset as in a local `neat gate`, base's files are read as above; any other value is read as `none`.

**The resolved suite has one hash.** `resolveReconSuite` returns the resolved suite with its `hash`: the sha256 of the resolved suite as canonical JSON (keys sorted, lists in their resolved order), as Recon v0's `policyHash` was. A run records it, and runs are compared only under one hash ([`recon-oracles.md`](./recon-oracles.md), neat#2019). The resolver is the hash's one owner, and no other module hashes the suite.

**Budgets are capped from outside the repository.** The file can only lower a budget below the control-plane maxima, never raise it (D8 decision 5; neat-infra `recon-runs.md` rule 9). The resolved budgets are what the run pins before dispatch (`recon-runs.md` rule 1).

## 6. What reaches a verdict

The resolved suite's names, counts and choices may appear in a verdict, a check run and the run record: persona and platform names, flow and step names, which checks warn, budgets, and the database kind. A test-data value never does, and neither does any text from the file beyond those names ([`sandbox-qa.md`](./sandbox-qa.md) section 2, `recon-runs.md` rule 10).

## 7. Missing or malformed

- **Missing.** The preset alone. Only a file that isn't there is missing: one that is there and can't be read (a directory, no permission) is malformed, with the reason `.neat/recon.yml: could not be read`, because unknown fails closed.
- **Malformed** (not YAML, a parser warning, an unknown key, a value outside its type). Recon's conditions are `unknown`, so a required one fails the verdict. It is never a skip. The reason names the file, the key path and the kind of problem, never the value: `.neat/recon.yml: checks.tests: invalid_enum_value`. The schema library's own messages are not used, because some quote the value they rejected.

## 8. Not decided here

- The persona and platform name sets (S2, J4). The flow id is [`recon-flows.md`](./recon-flows.md)'s (neat#2021).
- Per-service boot for a repo with several services: still a `qa.json` concern ([`sandbox-qa.md`](./sandbox-qa.md) section 6), Recon D6.
- How a quarantine is recorded (Recon D5).


## 9. Agent proposals: tightening only (Recon S5, draft)

**Draft, for Deniz.** neat-infra `recon-agents.md` rules 18 to 20 (Sinan, 2026-12-13, waiting on Deniz's acceptance) say an agent may propose only tightening changes to the suite, as a pull request, and that core writes the patch. This section is core's half: what the patch is, how a backed-up finding becomes `qa.json` steps, and the check that refuses anything else. The choices marked **(chosen)** are open for Deniz; the alternative is beside each.

### 9a. The change

`ReconSuiteChangeSchema` in `@neat.is/types` (`recon-suite-change.ts`), built by `buildSuiteChange` in `packages/core/src/sandbox/recon-suite-change.ts`. Pure: text in, text out. It holds:
- `files`: the whole new text of each file it changes, `.neat/qa.json` and `.neat/recon.yml`, written by core's `patchSuiteFiles` (so comments, key order and every other key of `recon.yml` survive), each with the sha256 of its text so a consumer can show it carried it unchanged. A file the change leaves alone is absent, so a findings-only change never creates a `recon.yml`. A consumer commits them as they are and writes no YAML or JSON of its own (recon-agents rule 20).
- `basis`: sha256 of each file as read, of the empty string when absent. A consumer applies nothing unless the files it is about to replace still hash to these. This is stronger than `FlowProposal.basis` (a step count), because a finding adds steps whose names must not already be there.
- `tightening`: at least one entry, from the closed set below. Ids, names and counts only.
- `refused`: each finding left out, as `{ finding, reason }`.
- `refusedCases`: each proposed case left out, as `{ index, reason }`, its 0-based place in what the agent proposed (9c, cases). Present only when cases were proposed.

There is no change with nothing in it: with no tightening, `buildSuiteChange` returns `change: null` with the refusals.

### 9b. The closed set

An agent may propose these four, and nothing else (recon-agents rule 18):

| `kind` | What | From |
|---|---|---|
| `flows.add` | a mined flow's ref appended to `flows.add`, its steps appended to `qa.json` | `FlowProposal.patch` (recon-flows.md §5), selected by ref |
| `qa.steps` | a backed-up finding's steps appended to `qa.json` (9c) | `recon-repro`'s evidence and the pass it judged (recon-findings.md) |
| `platforms` | a platform name appended to `platforms` | the caller (J4's planner) |
| `checks.block` | a condition set to `block`, where base has it `warn` or leaves `visual` to warn | the caller |
| `qa.cases` | a case appended to `qa.json` `cases` (9c, cases) | the agent, through `recon_cases_propose` (mcp-tools.md) |

**(chosen) Cases join the set** (neat-infra Phase 2, "propose cases and workflow cases through `recon_suite_propose`'s path"). A case only adds what a run must hold, and base's cases always run (sandbox-qa.md §4), so appending one tightens. The alternative, leaving cases to a person's hand edit, keeps the agent from writing the webhook and workflow cases n8n coverage depends on (sandbox-qa.md §10).

**(chosen) The set is an allowlist, not a denylist of loosenings.** Section 5 lets a head lower a budget or remove an auto-merge class, which also tighten, but rule 18 doesn't list them, so an agent can't propose them: a person makes those changes. The alternative is to allow every section 5 tightening; it would let an agent cut a run's minutes below what the suite needs, which fails runs on time rather than on behaviour.

### 9c. From a backed-up finding to `qa.json` steps

`findingSteps` takes the agent pass `recon-repro` judged, the replay's per-finding evidence (`ReconReproEvidence.findings`), the current `qa.json` and the suite's deny words, and returns the steps to append and the findings refused. A finding becomes steps only when every point holds; the first that fails is its refusal reason:

1. **Backed up** (`not-backed-up`): its replay outcome is `regressed`. A pre-existing, unreproduced or refused finding is never proposed.
2. **Passes on the default branch** (`failed-on-base`): every step that failed on head passed on base. A step that failed on both sides would fail the suite on the branch it is committed to.
3. **Safe** (`destructive-get`): no GET or HEAD step is a destructive GET under the deny list of the `recon.yml` being changed (`isDeniedStep`). `recon-repro` already refused these; the check is repeated because the deny list may have grown since.
4. **No credentials** (`header`, `credential`). A committed file is read by everyone with the repository. **(chosen)** A step may send only the `accept` and `content-type` headers, and a step whose request, as JSON, holds a value `redactSecretValues` (`credential-scrub.ts`) would redact is refused. The alternative, stripping the header or value, changes the request the replay judged, so the committed step would no longer be the one that regressed.
5. **Not there already** (`listed`): no `qa.json` step is named for the finding.
6. **Fits** (`qa-steps-cap`): `qa.json` stays within 100 steps, after the proposed flows. Findings fill the room in the pass's order, never split, as flows do.

The steps keep their `service`, `request` and `expect` exactly. **(chosen) Their names are replaced** with `finding:<12 hex> n/k METHOD`, the finding's id (recon-findings.md §1), its position and its method, because the agent wrote the original names and recon-findings.md §4 keeps agent text out of a verdict, which a step name reaches. The id makes them findable, as `flow:<id>` does for flows. Unlike a flow prefix, `finding:` is not reserved in the QA parser: the steps are ordinary steps, run every time.

**Known limit.** `recon-repro` sends a finding's steps from an empty app. In `qa.json` they run after every earlier step, against the state those wrote (sandbox-qa.md §5). A step can pass or fail differently there. The suite pull request's own Recon run (recon-agents rule 19) is where that shows.

### 9c, cases. From a proposed case to `qa.json` cases

`proposeCases` (`recon-suite-change.ts`) takes the cases the agent wrote, the current `qa.json`, the suite's deny words and the n8n workflow keys the graph holds, and returns the cases to append and each one refused, by its 0-based index. A case is appended only when every point holds; the first that fails is its refusal reason:

1. **A case** (`invalid`): it parses as `QaCaseSchema` (sandbox-qa.md §4). Nothing of the rejected value is echoed.
2. **Safe** (`destructive-get`): its request, when it has one, is not a destructive GET under the deny list (`isDeniedStep`).
3. **No credentials** (`header`, `credential`): 9c point 4's rule, applied to the whole case, effects' recipient values included: only `accept` and `content-type` headers, and nothing `redactSecretValues` would redact.
4. **Faults that don't overlap** (`overlapping-faults`): `overlappingFaults` finds no pair (sandbox-qa.md §9). A case that overlaps would make the whole `cases` check `unknown`.
5. **A workflow the graph knows** (`unknown-workflow`): a workflow case names the key of an n8n `WorkflowNode` with an export. The consumer passes the keys it checked against the graph. Whether that workflow can be started by `n8n execute` (sandbox-qa.md §10) is not checked here: the export isn't in the graph, so the suite pull request's own Recon run is where a webhook-started workflow named by a workflow case shows, as a malformed case.
6. **Not there already** (`listed`): no case in `qa.json` has its name, or equals it apart from its name.
7. **Fits** (`qa-cases-cap`): `qa.json` stays within its 100 cases, filled in the order given.

**(chosen) A case's name is replaced** with `case:<12 hex> <METHOD>`, or `case:<12 hex> workflow` for a workflow case: the first 12 hex of the sha256 of the case as canonical JSON without its name, then its method. The agent wrote the name, and a case name reaches a verdict (sandbox-qa.md §2), so this is 9c's rule for finding steps. The path never goes in the name, since a webhook case's path is the endpoint's guard (sandbox-qa.md §10). The alternative, keeping the agent's name, would put agent text in a public verdict.

### 9d. The tightening check

`checkSuiteTightening(before, after)` compares two pairs of file texts and answers `{ ok: true, tightening }` or `{ ok: false, reasons }`. Each reason names the file, the key path and a code, never a value, as section 7's reasons do. It refuses:
- either `recon.yml` malformed (section 7), or either `qa.json` not a valid QA file (sandbox-qa.md §4);
- in `recon.yml`, any change to `version`, `budgets`, `personas`, `flows.skip`, `flows.deny`, `testData` or `autoMerge`; a platform or `flows.add` ref removed; a check removed, set to `warn`, or moved from `block`;
- in `qa.json`, any change outside `steps` and `cases`, or any change to an existing step or case (the existing ones must be the new file's first, unchanged and in order);
- an appended case not named `case:<12 hex> ...` for its own content (9c, cases);
- an appended step not named for a flow ref newly in `flows.add` or for a finding, or a flow or finding whose appended steps don't give each of `1/k` to `k/k` exactly once;
- a ref newly in `flows.add` with no appended steps.

`buildSuiteChange` runs the check on its own output and throws `SuitePatchError` when it refuses, so core never hands out a change that loosens. A consumer that only carries the files (the hosted control plane) relies on that, and on each file's hash to show it carried them unchanged.

### 9e. Where it runs

Core's function runs where its inputs are, and every consumer takes `ReconSuiteChange` and nothing else:
- **Locally**, `recon_suite_propose` (mcp-tools.md) can build one from the daemon's flow proposal. It keeps its own path until a code PR moves it over.
- **Locally**, `recon_cases_propose` (mcp-tools.md) builds one from the cases an agent wrote, with `buildSuiteChange`'s `cases` input, and applies its `qa.json` under `recon_suite_propose`'s guards and a basis check on the file's sha256. It never commits.
- **Hosted** (neat-infra#506): the Recon worker, which holds the pass, the replay's evidence and the checkout, builds the change at the end of a run whose `recon-repro` failed, and posts it to the control plane on the run's credential. Flows reach the worker in its dispatch, from the tenant daemon's `GET /recon/flows/proposal`, once that hand-off is built. **(chosen)** The alternative, a daemon route that builds the change, would need the control plane to forward a pass's steps to the daemon, and recon-runs rule 10 keeps request bodies out of the control plane's hands except in transit to the repository.

## Evidence

Checked locally on 2026-12-13, before this contract, with a draft of the schema and resolver in a throwaway script (zod 3.25.76 and yaml 2.8.3, the versions in the workspace):

- **Two real apps.** I wrote suites for two apps in this repo: the demo shop in `demo/` (service-a calls service-b, which reads Postgres) and the n8n lead-intake workflow under `packages/core/test/fixtures/n8n-cloud`. Both parse under the schema above.
  - Two needs fell outside the file, each by design. The demo shop needs per-service boot, which is a `qa.json` concern (section 8). The n8n repo wanted a real HubSpot account, which ADR-294 rules out, so section 3 keeps test data away from `n8n-workflows`.
- **Base and head.** Ten cases, one per row of section 5, each resolve as the table says.
- **Malformed files.** Seven malformed files are each rejected, with a reason naming the key path. For a bad enum value, zod's default message repeats the value (with a secret-shaped string, it printed the string); the path-and-code reason doesn't. That is why section 7 bans the library's messages.
- **YAML hazards.** An alias bomb is rejected ("Excessive alias count"), and so is a duplicate key. `!!js/function` and `!!python/object` don't execute; they come back as plain strings with a parser warning, and by default the parser prints that warning with the file's line on stderr. Parsed with `logLevel: 'silent'`, the warning is still in the document's warnings and nothing is printed. That is section 1's rule.
- **Cost.** A full suite parses and validates in about 0.23 ms.

**Pending, and not claimed here.**

- No real history of a committed `qa.json` exists in this repo, so the base-and-head rule hasn't been replayed on real pull requests. The cases above are written ones. A replay on real repositories runs once Recon suites exist in the wild.
- Nothing here needs the hosted runner (neat-infra#499).


## 10. Pre-configured, and configured by the person

Decided by Sinan, 2026-12-15 (neat-infra#579): "recon.yml should come pre-configured, but talking to the sniper or your own Claude with the MCP should allow the person to configure their own."

- **The starter file.** `RECON_YML_STARTER` (`@neat.is/types`, `recon-suite-starter.ts`) is `version: 1` with every other key written out as a comment, each with what it does and its default. It parses to `{ version: 1 }`, which resolves to the preset alone with the preset's hash (section 5): writing it changes no run. One copy, read by `neat init` and by the hosted console.
- **`neat init` writes it.** At the root of a git working tree (or a directory outside git), where Recon reads the file, `neat init` creates `.neat/recon.yml` from the starter when there is none, and says to commit it. It never overwrites a file that is there, readable or not, and a project inside a larger repository gets none. A write that fails never fails init: a missing file is the preset (section 7). `--dry-run` says it would.
- **The person's own agent configures it** with `recon_suite_configure` (mcp-tools.md), which sets or removes keys as a document edit and refuses a result that wouldn't parse. It can loosen as well as tighten, because the person asked: section 5 still holds, so a loosening applies only once merged. It never commits.
- **Hosted, the console's chat configures it** through the control plane's suite-file pull request (neat-infra `recon-suite-file`): owners and admins only, a pull request, never a write to a branch. A repository with no file is shown the starter, so the first edit commits a pre-configured file.
- **Section 9 is unchanged.** Recon's own agents still propose tightening only; this section is a person's request.

