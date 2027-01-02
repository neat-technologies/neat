---
name: mcp-tools
description: MCP tool surface — manifest-driven; graph tools read-only over the daemon REST API; the hosted connector tools write provider-connection state on the control plane, never the graph; three-part response (NL + structured + confidence/provenance footer), get_dependencies is transitive, project scoping consistent.
governs:
  - "packages/mcp/src/**"
adr: [ADR-039, ADR-091, ADR-102, ADR-132, ADR-198, ADR-228, ADR-258, ADR-259, ADR-287, ADR-295, ADR-296, ADR-297]
enforcement: [lint, review]
---

# MCP tool surface contract

Governs `packages/mcp/src/`. Tools call REST against `NEAT_CORE_URL`; never read `graph.json` or mutate the graph.

## Tool surface (manifest-driven)

The registered tool set is whatever `MCP_TOOL_NAMES` exports from `@neat.is/types`. One manifest, every surface: the MCP server registration and the contracts audit both derive from it, so they never disagree about what tools exist. Adding or renaming a tool is a single edit in that file; the count is not locked here.

**Lean session and tool families (opt-in, #1610, #1675, #1694).** Switches keep a session's setup small and identical from one session to the next. The default surface is the manifest minus any opt-in family.

- `NEAT_MCP_TOOLS` selects which tool families register. Every tool belongs to one family (investigation, navigation, policy, security, extend, connectors, ops, sessions), and a family map in `session-surface.ts` covers the manifest exactly. Unset registers the default families; `all` registers every family, including opt-in ones; `core` registers the graph-read families (investigation, navigation, policy, security) without extend, connectors, ops, or sessions; a comma-list registers exactly the named families. A value that names no real family falls back to the default, so a typo never blanks the surface. The manifest is unchanged and the audit still reads every registration.

  On main, the families also include `gate`, which is on by default and part of `core` (`TOOL_FAMILIES`, `packages/mcp/src/session-surface.ts:36-79`).
- The `recon` family ([Recon tools](#recon-tools-neat1991-j1)) is on by default and part of `core`, like `gate`.
- The `connectors` family (the hosted connector tools, ADR-228) is in the default set only when the session can use it: when `NEAT_CP_URL` and `NEAT_API_KEY` are both set, the configuration those tools read. Without them every connector tool would only answer that connectors aren't configured, so a default session leaves the four out, and naming `connectors` in `NEAT_MCP_TOOLS` (or `all`) still registers them. The check reads the environment once at startup, so the tool list stays identical across a session's turns (#2271, ruled for Deniz by the orchestrator: Recon stays on by default, connectors appear once configured).
- A family left out of the default set is opt-in: its tools are hidden unless named (or with `all`), so the per-turn tool schema stays flat as the surface grows. `ops` and `sessions` are such families (the read-only operational tools below, and the agent-session tools).
- `NEAT_SESSION_LEAD=0` keeps the server `instructions` to the static protocol. The ADR-260 session-start lead is neither read nor prepended, so the instructions are byte-identical across sessions and a client's prompt cache can reuse them. A live incident still reaches the agent through the search hook's incident-loud note, the monitor and `ask`.

Whether any of these becomes a default waits on bench evidence (neat-bench#23), recorded in an ADR at that point.

The audit's `evaluate_policy` + `get_policy_violations` two-tool split remains rejected per CLAUDE.md framing: `check_policies` handles both modes via optional `hypotheticalAction`.

## Read-only operational tools (#1694)

Six read-only tools, and the authored-set read below, surface what the daemon already serves over REST but no tool reached. All are read-only (REST GET, no graph mutation) and answer compactly with a hard cap, so a busy project never returns a wall of text:

- `get_logs` (`GET /logs`), `get_changes` (`GET /graph/changes`), `graph_trust` (per-project `GET /health` coverage), `get_incident_lead` (`GET /incidents/lead`), `get_edges` (`GET /graph/edges/:id`), and `connector_health` (`GET /connectors`) form the opt-in `ops` family, kept off the default surface. `get_edges` tags a service's CONTAINS edge to a route `route unverified` when ingest joined its traffic by the request path because the span's route template could not produce that path (otel-ingest.md, #2286): that route is the one the path matches, not one the instrumentation named. It is the only tool that lists CONTAINS edges, so it is where that tag shows.
- The authored policy set (`GET /policies`) is read through `check_policies` with `authored: true`, in the default `policy` family, so the family is one tool. Under ADR-297 (Deniz, 2026-12-07: "Fold `policy_read` into `check_policies`, so agents get one policy tool") there is no separate `policy_read`. Under ADR-297 `check_policies` with no argument returns the current violations and a status line per policy ([`policy-tools.md`](./policy-tools.md)).

  On main, the `policy` family is `check_policies` alone (packages/mcp/src/session-surface.ts:52), and `authored` reads `GET /policies` (packages/mcp/src/tools/policy.ts:73).

Each answer is capped (lines and characters for logs, a page or bucket for the rest) and names the exact follow-up call for more, the same compact-first rule the security tools follow ([`security-card.md`](./security-card.md)).

## Recon tools (neat#1991, J1)

Ten tools in a `recon` family, on by default and part of `core`, registered on stdio and HTTP alike. They are the agent's way to run Recon, read its verdict and its evidence, keep its suite, and explore the app (the explore pass, below). Deniz ruled two things on #1991 (2026-12-13): `recon_run` runs hosted when the project is connected to hosted, and otherwise locally through `neat gate --sandbox` in the user's Docker, with the verdict in the same shape either way; and the agent hook is opt-in ([`cli-surface.md`](./cli-surface.md), the ship gate). The skill tells an agent to run Recon after a change.

- **Hosted or local.** A project is **connected** when its binding is `hosted` (ADR-273, `hostedProfileFor` in `project-resolve.ts`), or when the control-plane credentials resolve it: `NEAT_API_KEY` (a personal key or a project key), the project from `NEAT_CP_PROJECT_ID` (the control plane's `prj_` id; the binding's own id in `.neat/project.json` is NEAT's, never sent), else the sole project on `GET /me`, and the control-plane URL as `resolveCpUrl` gives it. A project key reaches only its project's start, run and verdict routes (neat-infra recon-runs rule 12), never `GET /me`, so with one and no project id the tool says to set `NEAT_CP_PROJECT_ID`. One core module, `@neat.is/core/recon-run`, owns this choice, and the MCP tools and `neat recon` (neat#1992) both call it. `neat recon --local` can force the local path. Then `recon_run` and `recon_status` use the control plane's Recon routes (neat-infra `docs/hosting/recon-api.md`). Otherwise they use the daemon's ([`rest-api.md`](./rest-api.md), the Recon run routes). The two suite tools always read the daemon, which holds the checkout.
- **`recon_run { scope?, commit?, project? }`** starts a run and answers at once with its id and status; it never waits out a run in one call, and says to follow it with `recon_status`. `scope` is `blast-radius` (the default) or `full`.
  - **Hosted:** `POST /me/projects/:id/recon/runs` with `trigger: { kind: 'agent' }`. The repository and commit come from the daemon's `GET /recon/subject`. A hosted run checks out a commit, so it needs a clean working tree whose `HEAD` is pushed; otherwise the tool starts nothing and says to commit and push, or to run locally. Over HTTP the server can't see the caller's checkout, so `commit` (a full SHA) is required and the subject is that clean commit. A host that knows the project's repository passes it as `repo` in the Recon deps, with its own project id as `NEAT_CP_PROJECT_ID` in their env (the control plane's `/mcp`, INFRA-ADR-039, whose daemon has no checkout to read): the run is that repository at the caller's `commit`, and no `GET /recon/subject` is made. A repeat of the same subject and scope gets the existing run (recon-runs.md rule 5).
  - **Local:** `POST /recon/runs` on the daemon. `409` (one in flight) answers with the run in flight.
- **`recon_status { runId?, commit?, project? }`** reads one run: the given id, or else the newest (hosted: `GET .../recon/runs/:runId`, or the newest in `GET .../recon`; local: `GET /recon/runs/current`). A project key can't list the project's runs, so hosted without `runId` it reads the subject's run through `GET .../recon/verdict` and then that run: the subject is `repo` at `commit` when the host named a repository, else this checkout's (`GET /recon/subject`, with `commit` in place of `HEAD` when given). With neither it says to pass the run id `recon_run` answered with, or the commit. Both render one shape, `ReconRunView` (`@neat.is/types`, below):
  - the verdict, `passed`, `failed`, `unknown`, `in-flight`, `cancelled` or `none`, and whether it **blocks**. Only `passed` doesn't. Every other verdict says that it blocks and why, never as a pass and never as neutral (recon-runs.md rule 8);
  - the run-level reason of an `unknown` or `cancelled` run, a `GateUnknownReason` with its side;
  - the subject: commit, digest and scope;
  - each condition, `{ name, status, source }`, with its reason when unknown, and the counts. A pass that checked nothing (`empty`, no-regression-gate.md section 5) is named with its plain words ("no pages were opened", "nothing to check", "production edges not checked: no production graph") and never counted as passed;
  - **the directives.** D9's `{ code, nodes, locus }` (`ReconDirectiveSchema`), each rendered from a fixed template per code, with its graph ids and its locus. They are what the user must fix on the repo's side; there is no separate directives tool.
- **`recon_suite_get { project? }`** reads `GET /recon/suite`: whether `.neat/recon.yml` exists, its keys as parsed, each malformed entry (file, key path and code, never a value), and `reconFileHash`. Keys the file leaves out come from the default preset (recon-suite.md §4), and the answer says so.
- **`recon_suite_propose { apply?, refs?, dir?, project? }`** reads `GET /recon/flows/proposal` and renders the `FlowProposal`: each proposed flow (ref, steps, sessions), then why the rest are left out (`listed`, `deferred`, `cut` with `cutCounts`, `refusedSessions`), and `sessions` when `add` is empty, so an empty proposal reads as "too few sessions yet".
  - **Applying.** With `apply` and `dir`, it writes the patch for every proposed flow, or for the `refs` named (each must be in `add`). Steps are appended to `.neat/qa.json` `steps` and refs to `.neat/recon.yml` `flows.add`. It edits the YAML as a document, so comments, order and every other key survive.
  - **The basis check comes first.** It reads both files once, takes sha256 over `recon.yml`'s bytes (of the empty string when absent) and counts `qa.json`'s steps. If either differs from the proposal's `basis`, it writes nothing and says to propose again (recon-flows.md §5).
  - **The guards are `check_conditions`':** `dir` inside a git working tree and inside the daemon's project (asked of `GET /recon/suite?dir=`); no write through a symbolic link; each file written atomically, to a temporary file renamed over it. It writes nothing unless both writes are ready.
  - **Without `dir`, or over HTTP,** it writes nothing and returns both files' new contents.
  - **It never commits.** The answer says to commit both files with the change. Accepted flows run from the commit (recon-flows.md §5).
- **`recon_suite_configure { edits, dir?, project? }`** is a person configuring their own suite through their agent ([`recon-suite.md`](./recon-suite.md) section 10). Each edit sets a key path (`budgets.minutes`, `budgets.fixAttempts`, `personas`, `platforms`, `flows.skip`, `flows.deny`, `checks.<condition>`, `testData.accounts`, `testData.seeds`, `testData.database`, `testData.seed`, `autoMerge.classes`) or, with no `value`, removes it, which returns it to the preset. `flows.add` is refused: a flow is accepted with `recon_suite_propose`, which commits its steps with it.
  - **Built by core.** `editReconSuite` (`@neat.is/core/recon-run`) edits the YAML as a document, so comments, order and every other key survive, and starts from the starter file (`RECON_YML_STARTER`) when there is none. The result must parse as a suite (section 7): a change that would leave it malformed, a `warn` on an unwarnable condition among them, is refused with the reason and nothing is written.
  - **Applying.** With `dir`, it writes `.neat/recon.yml` under `recon_suite_propose`'s guards (inside a git working tree and the daemon's project, no symbolic link, one atomic rename) and only if the file still has the bytes it read. Without `dir`, or over HTTP, it writes nothing and returns the new text; with no `dir` and a committed file it can't read in place, it asks for `dir`.
  - **It never commits.** Loosening, which this tool can do where the person asks for it, takes effect only once merged (section 5), so the repository's own review decides. This is the person's request through their own agent, not an agent's proposal, so neat-infra `recon-agents` rule 18's tightening-only set doesn't bind it.
- **`recon_evidence { runId?, workflow?, project? }`** reads a run's n8n and cases evidence: per workflow, per node, per case, and each condition's coverage note. It is read-only.
  - **Local:** the run `recon_status` reads (`GET /recon/runs/current`), then the stored gate run (`GET /gate/verdict`), whose `sandbox` section holds `n8n-workflows` and `cases` in the shapes [`sandbox-qa.md`](./sandbox-qa.md) section 5 fixes (`@neat.is/types`, `recon-evidence.ts`). A run in flight, or one that ended without a record (`worker-lost`, `budget`), has no evidence yet, and the answer says so. A stored run that isn't the newest (a `runId` that doesn't match) isn't served, as with `recon_status`.
  - **What it shows:** each condition's status, reason and side, its `detail`, and its coverage note (`covered` of `total`, with the note's words); each workflow's outcome and why, base and head status and the node it errored at; the nodes that regressed or weren't judged, and a count of the rest. With `workflow` (a key) it lists every node that workflow kept. Each case with its status, reason, target and detail. What the run's bound left out is counted, never hidden.
  - **Hosted:** the control plane's run carries each condition's name and status only (neat-infra `docs/hosting/recon-api.md`), so the answer gives those and says per-workflow, per-node and per-case evidence isn't served for a hosted run yet. It never stands in for it.
  - A run stored before section 5's shapes says per-node evidence wasn't recorded for it, never that nothing ran.
- **`recon_cases_propose { cases, apply?, dir?, project? }`** proposes Recon cases and n8n workflow cases the agent wrote, through the same proposal path as `recon_suite_propose`: core builds the change ([`recon-suite.md`](./recon-suite.md) section 9, `qa.cases`) and the tool carries its file unchanged.
  - **Input.** `cases` is 1 to 20 cases in `.neat/qa.json`'s case shape (sandbox-qa.md section 4): a request case, a webhook case (`service: n8n`) or a workflow case (`workflow: <key>`). Each workflow key is checked against the graph (`GET /graph/node/workflow:n8n:<key>`), so a key the graph doesn't hold as an n8n workflow with an export is refused.
  - **The answer** lists each case to append by its new name (`case:<12 hex> ...`) and target, and each refused one by index and reason. A refused case is never echoed.
  - **Applying.** With `apply` and `dir`, it writes `.neat/qa.json` only, under `recon_suite_propose`'s guards (inside a git working tree and the daemon's project, no symbolic link, one atomic rename). The basis is the sha256 of `qa.json` as read: if the file changed before the write, it writes nothing and says to propose again.
  - **Without `dir`, or over HTTP,** it writes nothing and returns the cases to append under `cases`.
  - **It never commits,** and the answer says to commit `qa.json` with the change. A case lands in a run only from the commit, and base's cases govern (sandbox-qa.md section 4).
- **One verdict shape.** `ReconRunView`: `{ where: 'hosted' | 'local', runId?, status, verdict, blocks, reason?, subject: { owner?, name?, commit?, subjectDigest?, scope }, conditions: [{ name, status, source, reason?, empty? }], counts?, directives, startedAt?, completedAt? }`. `status` is recon-runs.md rule 6's lifecycle, `queued`, `running`, `completed` or `cancelled`. A run is finished when it is `completed` or `cancelled`, and nothing about it changes after that. `runId` is always present once a run has started.
  - Hosted maps K1's run field for field.
  - Local maps the stored `GateRunRecord`: every gate condition is an `oracle` condition, the verdict follows recon-runs.md rule 7 (`passed` when every condition passes, `failed` when any fails, `unknown` otherwise), and the directives are the record's.
- **A control plane that can't be reached is an error, not a verdict.** A transport failure or a `401` from the control plane comes back as an error that names the cause. `unknown` is kept for runs the control plane answered for.
- **Hosted Recon that isn't there.** A `503` from the start route, a `404` for the route itself, or `capabilities.available: false` reads as `unknown` with reason `sandbox-unavailable`, NEAT's side, with the control plane's blockers named. It is never a pass and never an error the agent must decode. A test-only fake control plane drives the hosted path in tests; the runtime has no mock.
- **The explore pass** (draft, [`recon-explore.md`](./recon-explore.md), neat-infra#502). Three tools, local only in v1; over HTTP each says the hosted path isn't built and does nothing.
  - **`recon_explore_start { minutes?, project? }`** posts `POST /recon/explore`, then reads `GET /recon/explore/:sessionId` every 2 seconds for up to 45 while the app boots. It answers the session ready, still booting (call it again: it answers the same session), or ended with the boot's reason.
  - **`recon_explore_http { sessionId, method?, path, headers?, body?, project? }`** posts one `http` action and renders the status, the headers and the body as the daemon handed them over, and the session's action count. It keeps nothing.
  - **`recon_explore_end { sessionId, findings?, project? }`** posts the findings to `POST /recon/explore/:sessionId/end` and renders each kept finding by id and code, each refused one by index and reason, and the findings file every later local `recon_run` replays. It never echoes a step.
  - The browser actions (`navigate`, `click`, `type`, `back`, `read`) are typed on the route and get no tool until they are built.
- **Writes.** `recon_run` asks the daemon or the control plane to start a run; neither touches the graph. `recon_suite_propose` writes the two files above, `recon_suite_configure` writes `.neat/recon.yml`, and `recon_cases_propose` writes `.neat/qa.json`, the same documented exception as `check_conditions` (the Authority section). The rest only read.

## Agent-session tools (ADR-287, [`agent-sessions.md`](./agent-sessions.md))

The opt-in `sessions` family, off the default surface, for the recorded agent-session layer:

- `get_file_sessions` (`GET /graph/file-sessions/:nodeId`) reads which recorded sessions touched a file and what they did (read, edited, wrote), most recent first. Read-only, skip-layer, hard-capped like the rest.
- `submit_session` (`POST /graph/sessions`) hands the daemon this agent's own session; the daemon scrubs and ingests it as the `mcp` agent. The server mutates no graph itself; the write is a session-layer write in core, the sibling of the connector tools' control-plane writes. Both are gated on `NEAT_RECORD_SESSIONS`: with recording off, or on a public-read daemon, a read answers empty and a submit is refused. Their input and answer shapes come from `@neat.is/types` (sessions.ts), and a TOUCHED edge is reported with the `Provenance.EXTRACTED` constant.

## `gate_verdict` (ADR-282)

`gate_verdict` wraps `GET /gate/verdict` and is one of the two tools in the `gate` family, with `check_conditions`, which is on by default and part of `core`. It answers whether the project's last stored `neat gate` run passed: each condition with its detail (a pass that checked nothing, `coverage.empty` in no-regression-gate.md section 5, reads `pass, <its plain words>`), the base and head it compared, when it ran, a findings count, whether the tests outcome was attested, and which evidence sections were recorded (their names, not the blobs). On a run that did not pass, the answer says not to ship or merge until `neat gate` passes. A 404 is an answer, not an error: no gate has run, and the reply names the command. Read-only; it never runs the gate.

**The evidence line** ([`evidence-line.md`](./evidence-line.md), the tiers in [`action-hosted-seam.md`](./action-hosted-seam.md), "The comment's tier"). The answer prints the verdict's `evidence` and decides nothing from edges it counted itself:
- **Checked against production** only when `production` is `true` and `staticOnly` is `false`, with the count and the environment.
- **Static-only** when `staticOnly` is `true`, or the count was taken in an environment that isn't production (`production` false or absent), which it names, with that count for information only. A passing gate that is static-only says it is not an all-clear against production.
- **Unknown** when the verdict has no `evidence`, with `evidenceAbsent` in fixed words when present. Absence is never read as static-only.

When the run recorded `n8n-workflows` or `cases` evidence, the answer names `recon_evidence` as the read for it.

## `check_conditions` (ADR-281 target 4)

`check_conditions` is the agent's one call for stating what its change keeps true. It is the other tool in the `gate` family. It states the conditions, checks them now, and writes them where `neat gate` reads them ([`formal-proofs.md`](./formal-proofs.md) section 6).

- **Input.** `conditions` is an array of 1 to 50 conditions in the `--conditions` shape. Node and edge types are checked against the schema, as the gate checks them. `from`, `to`, each `through` entry and the edge pattern's ends name a node by id or by its exact name. `dir` is an absolute path inside the agent's git working tree, and is optional.
- **Resolution.** It goes through `POST /gate/conditions/check` on the daemon. An id resolves to itself. A name resolves only when exactly one node has it. A name that matches none, or several, is an error for that condition, listing up to five candidates with id, type and file. It never guesses.
- **Preview.** This is a check over the daemon's current graph, without Lean, so it answers in one round trip.
  - `no-path` and `keeps-edge` say holds or fails. On a fail they show the witness `neat gate` would show. `no-path-avoiding` (ADR-297, [`formal-proofs.md`](./formal-proofs.md) section 7) previews the same way.
  - `no-new-edge` and `no-new-node-of-type` compare against the change's base, which only `neat gate` reads, so they say "checked by `neat gate` against the base", with how many matching edges or nodes the graph has now.
  - The answer says the preview is over the daemon's graph, which can lag the working tree, and that `neat gate` decides.
- **The file.** With `dir`, the tool writes the resolved conditions, nodes as ids, to `.neat/conditions.json` at the root of the git working tree that holds `dir`, where every gate path reads it. It replaces what was there. The rules:
  - **It writes nothing unless every condition parses and resolves.** Otherwise the answer lists each problem with its 0-based index and field.
  - **A condition whose preview fails is still written.** The preview informs, and `neat gate` decides.
  - **It refuses a `dir` outside a git working tree, or outside the daemon's project,** and a `.neat` directory or `conditions.json` that is a symbolic link.
  - **It writes atomically**, to a temporary file in `.neat` that is then renamed over the old one, so the gate never reads half a file.
  - **With the daemon down, it writes nothing,** and says to start the daemon (`neat up` in the project), which the agent can do itself.
- **Without `dir`,** it returns the file's contents for the agent to write.
- **The next step.** Either way, the answer says to commit the file with the change, so the GitHub check applies it too. It says the file applies whenever it is there, so it should be rewritten or deleted for the next change. It names the next step: `neat gate`, which the ship hook runs before a push.
- **An empty list is refused,** with the same message the gate gives: no conditions stated; list at least one.

## `security_fix_plan` (ADR-274 fix loop)

`security_fix_plan` wraps `GET /graph/security/fix-plan` and joins the `security` family. Per dependency it returns the ones a single version bump fixes (`fixable`: the package, its current version, the version to move to, and the advisories that bump clears) and the ones a bump cannot (`skipped`: the reason, plus `breakingTo` when a breaking release would clear it). It is read-only: it proposes the plan and never applies it. Applying stays in `neat security fix --apply` and the PR action, never over MCP. Output is compact like the rest of the security family: both lists cap with "N more", `package=<name>` drills into one dependency's entry, `service=<name>` narrows, and a finding's full card comes from `get_reachable_cves`. When advisories are disabled it says so and returns nothing to fix.

## Three-part response (issue #143)

```
{NL paragraph — what was found, why it matters}

{structured block — typed payload, formatted}

confidence: X.XX · provenance: OBSERVED|EXTRACTED|...
```

Confidence and provenance derived per-result. Empty result → footer reads `confidence: n/a · provenance: n/a`.

A helper `formatToolResponse({ summary, block, confidence?, provenance? })` lives in `packages/mcp/src/format.ts`. Every tool routes through it.

**A local daemon off the default ports says so (#1975).** The binding line under the footer (`project-identity.md` §6) already carries the daemon's endpoint. When that daemon is a local one (`binding=local`) on a loopback address and its REST port isn't the first of the default pair (`NEAT_PORTS`, 8080/4318), because something else held those ports when it started, the line ends with `· daemon moved off 8080/4318 (port <n>)`. On the default pair, and for hosted or pinned endpoints, the line is unchanged. The server already knows the endpoint it resolved, so this needs no extra request.

## An answer says what it couldn't count (#2755)

When core's answer carries `notCounted` ([`env-dimension.md`](./env-dimension.md) §7), the tool's answer prints that sentence as it is, in its own paragraph above the footer. It's done once for every tool (`packages/mcp/src/not-counted.ts`), including a tool that reads several routes and a 404 with no result, and a sentence two reads share is printed once. Nothing is printed when nothing was left out.

## Empty results carry a readiness reason (#1101)

An empty answer is ambiguous: "no such edges exist" reads identically to "the first extraction scan hasn't finished, so I haven't seen them yet." A dead daemon is already unambiguous: the transport raises an `isError`, never an empty `200`. But a reachable daemon mid-first-scan returns `200` with a partial graph. So when a tool is about to hand back an empty result on the graph-structure surface (the node-not-found path, blast-radius, dependencies, divergences), it reads the readiness signal the daemon already carries on the per-project `/health` (`coverage`, #883) and appends a one-clause reason to the summary: *index still building* when no full pass has recorded coverage, *index partial* when files failed to parse in the last pass, *graph is current* when the last pass was clean and the empty answer is real.

This stays additive: the footer is still `n/a · n/a`, the three-part shape is unchanged, and the probe is one extra `/health` GET on the (rare) empty path only. It is best-effort: a `/health` that can't answer leaves the empty message plain rather than turning it into an error. The read stays REST-only (no `graph.json`). This lands the "if a query comes back empty, confirm the daemon is up" guidance in the response itself rather than only the docs. Populated results never probe `/health`.

## Transitive `get_dependencies` (issue #144)

Default depth 3, max 10. Calls the core endpoint `GET /graph/dependencies/:nodeId?depth=N` (see ADR-040). Returns flat list with distance, edge type, provenance. Direct-only consumers pass `depth=1`.

## REST-only data path

Every tool calls the daemon's REST API via `client.ts`. No `graph.json` reads.

## Profile resolution and remote mode (ADR-102)

The base URL the tools call is the selected **profile's** `endpoint`: the one seam shared with the CLI and the GUI ([`client-profiles.md`](./client-profiles.md)). The MCP server resolves it (`packages/mcp/src/base-url.ts`) by precedence: `NEAT_CORE_URL` (+ `NEAT_AUTH_TOKEN`; `NEAT_API_URL` honored as alias) → the nearest `neat-out/daemon.json` walking up from cwd → the loopback default. Resolution never throws: a missing, malformed, or `status:"stopped"` daemon record falls through to the next level.

On main, `base-url.ts` checks the cwd's registered project and its daemon discovery record before walking up to `neat-out/daemon.json`, which it does only for an unregistered cwd (`packages/mcp/src/base-url.ts:1-30`). The directory it resolves from is the agent's project directory (ADR-321): `CLAUDE_PROJECT_DIR` when the client sets it, else the process's cwd (`projectDirOf`). The GUI is superseded by ADR-289: there is no local web UI.

A profile may point at a local per-project daemon or a hosted one, so an agent can be pinned at a hosted daemon and run the read/OBSERVED tool surface against production data. The read tools are profile-routable; the `/neat extend` operative tools mutate the local filesystem and stay local-only.

## Startup endpoint validation (#1069)

Resolution never throws, but the URL it lands on can still be the wrong server: outside any NEAT project, with no `NEAT_CORE_URL`, resolution falls back to `http://localhost:8080`, and if another service happens to hold that port, the tools would silently query it and hand the agent an opaque HTML/404 on every call. So once, at boot (before the MCP handshake), the server probes the resolved URL's `/health`: NEAT's identity signal, `{ ok: true, uptimeMs, … }` JSON, mounted ahead of every project route so a real daemon never 404s it ([`rest-api.md`](./rest-api.md), #343). Three outcomes:

- **NEAT**: `/health` answered with that shape → start normally. The happy path costs one extra loopback GET.
- **foreign**: a real HTTP response that is definitively not NEAT (HTML, a 404, some other JSON) → the server prints an actionable error naming the URL, the resolution source, and the fix (run from inside a NEAT project, or set `NEAT_CORE_URL`), then exits non-zero. A fast, legible failure beats a confusing 404 on every tool call.
- **unreachable**: no HTTP response, or an ambiguous `401` / `403` / `5xx` → start normally. A daemon that is merely slow to boot, or gated behind auth this server lacks the token for, must not be misread as foreign; the per-request path already surfaces a clean, bounded error.

**The per-request error names the fix (ADR-259, ADR-321).** A tool call that can't reach a local daemon returns an error that lists the daemons that are running (`project → http://localhost:<port>`) and says how to aim the server: start the agent session from the project's directory (the server serves the project it starts in), or set `NEAT_PROJECT=<name>` in `mcpServers.neat.env`, then restart the agent session. A server that resolved no project at all answers every tool with the resolver's reason, the running projects and the same fix. Neither suggests pinning an address, which would send every repository to one daemon (ADR-321). With no daemon running it says to start one. A `401` says the daemon wants a bearer and where `NEAT_AUTH_TOKEN` goes. A bare fetch error is never the whole answer.

`NEAT_SKIP_ENDPOINT_CHECK=1` bypasses the probe for exotic setups (e.g. a proxy that rewrites `/health`). The check lives in `endpoint-check.ts` and runs from `index.ts`; `base-url.ts` reports which precedence level resolved the URL so the message can be specific. This is the MCP instance of [`client-profiles.md`](./client-profiles.md) §5's rule: a wrong endpoint is reported, never silently used.

## Project scoping

Optional `project?: string`, defaulting to `'default'` per ADR-026. Multi-project routing happens at REST.

## No demo-name hardcoding

`payments-db`, `pg`, `postgresql` allowed only inside Zod `.describe()` strings. Never in branching logic.

## `semantic_search`

Tool description reflects the ADR-025 embedder chain (Ollama → MiniLM → substring), not "keyword search."

## `list_nodes` (neat#2218)

`list_nodes { kind?, limit?, project? }` answers "what does this system have": the graph's nodes of one type, `ServiceNode` unless `kind` names another (`NodeTypeSchema`), sorted by name, with each node's id and provenance from its `discoveredVia` (`static` is EXTRACTED, `otel` is OBSERVED, `merged` is both; absent reads as EXTRACTED), its language when known and its environment when it has one, and the count of every node type the graph holds. It is the whole list, never a search, and says so, so an agent doesn't probe with `semantic_search` or blast radius and call the answer incomplete. `limit` (default 100, at most 500) bounds the nodes listed, never the counts, and the answer says how many it left out. It reads `GET /graph`, the read the `neat://node` resource makes, so it answers on any daemon and through the agent relay. It is in the `navigation` family, part of `core`.

## `ask` — the plain-language door (ADR-198)

`ask` is the front door: one natural-language `question`, one compact provenance-tagged answer. It exists so an agent does not have to know *which* structured tool or the *exact node id* before it can reach the graph: that prerequisite is what pushes an agent to grep instead. `ask` calls `GET /graph/ask?q=…`; the core resolves the question to nodes (token/label overlap + the `semantic_search` embedder against node labels) and routes it to the traversals that already exist (root cause, dependencies, observed runtime calls, incidents, divergences, blast radius), leading with `get_root_cause`'s navigation when the question is root-cause-shaped. Deterministic: the engine calls no LLM ([`llm-policy.md`](./llm-policy.md)); the agent that calls `ask` is the only model. The response routes through `formatToolResponse` like every tool: the compact answer is the summary, the composed sections are the block, and the footer carries the aggregate confidence + provenance. The structured tools stay the right reach when a node id is already in hand and only one traversal is wanted.

A broad opening question that names no entity ("give me an overview", "any divergences?", "recent incidents") is answered graph-wide rather than dead-ending: `overview` returns a system summary, `divergence` runs the divergence query over the whole graph, `incidents` aggregates the incident store across all nodes. A subject-less **failure** question (`root-cause` with no entity named, e.g. "what is failing right now and why?", the most natural on-call opener and the one the `## neat` directive sends through `ask`) answers graph-wide too: the ranked incident store, leading with the top culprit and pointing at `investigate` for its card, instead of dead-ending on a node it never named. The ranking is core's incident lead (ADR-264, `incident-lead.ts`, `GET /incidents/lead`), the same one the MCP session-start lead (ADR-260) and the search hook read, so every surface names the same culprit. It ranks by onset, before volume: a node whose incidents started or rose sharply in the recent window leads, and steady-state noise sits below it. A traffic source is never a culprit, and root cause never names one as the load origin (the same predicate, `traffic-source.ts`). That is a node no runtime edge calls and that consumes from no queue, with at least as many errors on its outbound calls as incidents of its own, such as a load generator. It is listed apart, naming the callees whose calls failed. The remaining intents (dependencies / blast-radius / observed) need a subject and return naming guidance when none resolves. The result carries an optional `scope` (`'node'` | `'global'`) recording which path answered; `sections` / `primaryNode` are unchanged, so the shape stays back-compatible.


**A cut list says it is cut (#2679).** A section shows at most six facts; a node's own recent incidents show four. When it has more, its last fact says how many more there are and names the call that returns them all (`query` with op `dependencies` and the same node and depth, op `observed`, op `dependents` or op `divergences`; or `get_root_cause` or `get_incident_history`), so a short list never reads as the whole answer. That note is never counted towards the limit, and it never takes the place of a fact about the cause: the incidents across the system still name a traffic source before the note, and the root cause section keeps its recommended fix and cuts candidates instead. The overview's busiest services are a top six, and the heading says so.
## `investigate` — the first call for a failing system (ADR-258)

`investigate` is the obvious entry tool for a failing, slow, or crashing system. It takes a `target` (a service name, a symptom, or a node id; `symptom`, `service` and `nodeId` are read as `target` too, the names agents reach for, so a call with one of them is answered rather than rejected by input validation, #2271) and returns the composed incident card (the ADR-244 pull side) for the node it resolves, so the entry point to incident work does not require a node id in hand. It exists because, under Claude Code's deferred MCP tools, the agent's first impression is the server `instructions` and the tool names/descriptions it searches; a tool literally named `investigate` and described as the first call is what an SRE agent's search lands on, and it leads to the composed card in one call rather than losing the comparison to `kubectl get pods`.

Resolution stays on the MCP surface: no new core route. The card route (`GET /graph/incident-card/:nodeId`, ADR-221/244) already composes a card for any node, including one with no recorded incident, so `investigate` only adds name→node resolution in front of it:

1. a `target` that already matches a node id (`<kind>:…`) composes that node's card directly;
2. a bare name is tried as `service:<name>`: the common operations case, and a service with no incident still returns its composed card (ADR-244), so only a genuinely absent service node falls through;
3. on that miss, the same `/search` that backs `semantic_search` resolves the best-matching node, and the card names what it resolved to plus the next matches, so a wrong top match costs one re-aim rather than a dead end back to the shell.
4. a text match can be any node: a generated proto file, a UI component, an idle deployment. So when the project has failing nodes (the incident lead's `ranked`, ADR-264), a failing node among the top four matches wins. That includes the service of a failing file or symbol. If none of them is failing, the target named no failure NEAT can see. The card is then composed for the lead culprit, and the card says so, naming the closest text match and the other failing nodes (#1481). With no failing node in the project, step 3 stands.

`investigate` and `get_incident_card` share one renderer (`composeCardResponse` in `tools.ts`), so the work order reads identically however the agent reached the node; `get_incident_card` remains the exact-node-id form (and the push side's `?errorId=` pin). The tool is read-only: it composes from the daemon's graph over REST like every other graph tool, and the no-graph-mutation invariant holds.

On main, `composeCardResponse` is in `packages/mcp/src/tools/investigation.ts:162`.

## Hosted connector control (ADR-228)

Four tools (`neat_list_connectable`, `neat_connect`, `neat_connection_status`, `neat_disconnect`) let an agent connect a provider to its hosted project headlessly, the point of the bring-your-own-token path (an agent has no browser to complete an OAuth redirect). They are the **only** tools that call the **control plane**, not the daemon: base `NEAT_CP_URL`, authenticated by the durable NEAT API key `NEAT_API_KEY` (`neat_pat_…`, org-scoped, minted from a browser session, durable-api-key design). Every other tool still calls the daemon at the selected profile's endpoint per the sections above; this is the documented exception to "REST-only against `NEAT_CORE_URL`".

They map 1:1 onto the control plane's connect-broker routes (INFRA-ADR-009/010): `GET /me/connectable`, `POST` and `DELETE /me/projects/:id/connections/:provider`, `GET /me/projects/:id/connections`. Project scope for the three project-scoped tools resolves from `NEAT_CP_PROJECT_ID`, or (when unset) the sole project on `GET /me`; an account with several projects and no `NEAT_CP_PROJECT_ID` gets a clear error naming the fix, never a wrong guess. When `NEAT_CP_URL`/`NEAT_API_KEY` are unset the tools degrade to a plain "hosted connectors aren't configured" message rather than erroring, so a local-only MCP server still starts clean.

`neat_connect` and `neat_disconnect` **write**, but they write provider-connection state on the control plane (seal a credential, drop it), never the graph. The credential rides in as a tool argument, is sent only in the POST body, and is never logged or echoed back (the control plane returns a redacted view). These tools route through `formatToolResponse` like every other; connection state is operational, not a graph claim, so the footer reads `n/a · n/a`.

## Agent session tools (ADR-287)

Two tools (both landing in PR 2) surface the agent-session layer ([`agent-sessions.md`](./agent-sessions.md)). A read tool answers "which agent sessions touched this file, and what did they do" over a REST GET, read-only like the rest of the graph surface. A submit tool lets any agent POST its own session to the daemon, which scrubs and ingests it behind the opt-in gate. The submit tool writes session-layer data in core over REST, the documented sibling of the connector tools' control-plane writes above: the MCP server itself calls no graph mutation method, so the no-graph-mutation invariant below still holds. Both join an opt-in `sessions` family, off the default surface, and route through `formatToolResponse`.

## Transports (ADR-296)

Two transports, one surface. Stdio is the default. With `NEAT_MCP_HTTP_PORT` set, the same entry point serves MCP streamable HTTP at `/mcp` on `NEAT_MCP_HTTP_HOST` (default `127.0.0.1`), so an agent on another machine can reach a NEAT that runs elsewhere. SSE-only and WebSocket transports are not offered.

- **Same resolution, same tools.** The HTTP server resolves its daemon exactly as the stdio server does (the sections above, `project-identity.md` §3), stamps the same binding line, and registers the same tool families, except that the `extend` family is off unless `NEAT_MCP_TOOLS` names it: it writes the project's files on the server's disk, which over HTTP is not the caller's. For the same reason `check_conditions` over HTTP ignores `dir`, writes nothing, and returns the file's contents for the agent to commit.
- **Never without a bearer.** Every HTTP request carries `Authorization: Bearer <NEAT_MCP_HTTP_TOKEN>`, compared in constant time; anything else is `401` with a `WWW-Authenticate: Bearer` challenge. With `NEAT_MCP_HTTP_PORT` set and no `NEAT_MCP_HTTP_TOKEN`, the server refuses to start.
- **The inbound token stops at the server.** It is never forwarded to the daemon, never logged and never written, so it never reaches the graph. The server reaches its daemon with its own resolved bearer.
- **One session, one server.** A session opens on `initialize` with a fresh server and its own session-start lead (ADR-260), and its timers stop when it closes: on `DELETE`, on shutdown, or after `NEAT_MCP_HTTP_IDLE_MS` (default 15 minutes) with no request and no open stream. An `initialize` the transport refuses leaves no session and no timer. Open sessions, counting ones being built, are capped by `NEAT_MCP_HTTP_MAX_SESSIONS` (default 64); past the cap a new session gets `503`.
- **The token is per server, not per project.** A caller's `project` argument passes through, so the endpoint token reaches every project the server's daemon bearer reaches.
- **TLS belongs to the deployment.** The server speaks plain HTTP on the address it binds.

### Hosting the surface in another process (#2110)

A host that serves many projects from one process, such as the hosted control plane's `/mcp` (neat-infra#446, neat-infra#432), builds the server itself instead of running the entry point.

- **One factory, one server.** `@neat.is/mcp/server` exports `createNeatMcpServer`. It takes a daemon client, the default project, the binding line, the session instructions and whether the server is remote, and it returns the server and a `stop` for its timers. It registers the same tools and resources the entry point does, and the entry point builds its own server through it, so the two can't drift.
- **A host's own client answers the way `createHttpClient` does.** A host may hand the factory a client that isn't HTTP, one that calls its relay in-process, say. The tools tell a missing project, a missing node and a timeout apart by the error's class, so the entry also exports `HttpError`, `ProjectNotFoundError` and `RequestTimeoutError`, and such a client throws them for the same answers: a non-2xx as `HttpError` with its status, the daemon's `{"error":"project not found","project":...}` 404 as `ProjectNotFoundError`.
- **Importing it starts nothing.** It resolves no target from the environment, binds no port, opens no stdio and starts no poll. The caller names everything the server talks to.
- **Installing it installs no engine.** `@neat.is/mcp` depends on the MCP SDK, zod and `@neat.is/types`. The few `@neat.is/core` helpers its tools use (incident phrasing, project resolution, the daemon registry, the binding line) are bundled into `dist` at build time, so a host that only builds servers doesn't install tree-sitter, its grammars, grpc or pg. The source still imports them from core, as `substrate.md` allows.
- **The binding line belongs to the server.** Each server's tool calls run with its own binding line (`format.ts`, an AsyncLocalStorage scope), so two servers in one process, for two projects, never stamp each other's project on a result or an error. The process-wide line `setBindingLine` sets is only the fallback outside any server's call.
- **The host owns what the HTTP transport owns here.** That covers the inbound bearer and its check, the session cap, idle close and TLS. The rules above still hold: the inbound token stops at the host and never reaches the daemon or the graph, the extend family is off for a remote server, and the tools reach the daemon only over REST with the client the host built.

## The one query tool

`query` is one tool for every exact read of the graph, for when the agent already holds a node id or a kind (`packages/mcp/src/tools/query.ts`). It takes an `op` and the arguments of that read. `ask` stays the front door for a question in plain words; `query` is separate because `ask` can't take a depth, an edge type, a confidence floor or two node ids.

- **Each op keeps its old tool's family** (`QUERY_OP_FAMILIES` in `session-surface.ts`). `query` is listed whenever `navigation`, `ops` or `sessions` is on, and answers only the ops of the families that are; one that is off answers with the family to add. Its description lists only the ops the session answers, so an agent is never offered a read it would be refused. With every family on, it lists all fourteen, the text the skill carries.
- **Fourteen reads are its ops.** Each was a tool of its own and keeps its arguments and its handler:

  | op | was | arguments |
  |---|---|---|
  | `dependencies` | `get_dependencies` | `nodeId`, `depth` |
  | `dependents` | `get_blast_radius` | `nodeId`, `depth` |
  | `observed` | `get_observed_dependencies` | `nodeId` |
  | `edges` | `get_edges` | `nodeId` |
  | `step` | `expand` | `nodeId`, `direction` |
  | `path` | `relate` | `a`, `b`, `maxDepth` |
  | `nodes` | `list_nodes` | `kind`, `limit` |
  | `search` | `semantic_search` | `query` |
  | `divergences` | `get_divergences` | `type`, `minConfidence`, `node` |
  | `stale` | `get_recent_stale_edges` | `limit`, `edgeType` |
  | `diff` | `get_graph_diff` | `againstSnapshot` |
  | `changes` | `get_changes` | `from`, `at` |
  | `health` | `graph_trust` | (none) |
  | `sessions` | `get_file_sessions` | `nodeId` |

  The sections above that name an old tool (`get_dependencies`, `semantic_search`, `list_nodes` and the rest) describe its op.
- **An op answers exactly as its old tool did.** `query`'s schema is every op's arguments, each optional; a name two ops share takes the wider bound (`depth` up to 20, `limit` up to 500). Each call is then checked against the op's own schema, so `dependencies` still refuses a `depth` above 10 and `step` still requires `direction`. A call that doesn't fit is a tool error naming the argument paths and codes, never the values, and reaches no daemon route.
- **Nothing is hidden.** `get_changes`, `graph_trust`, `get_edges` and `get_file_sessions` were in the opt-in `ops` and `sessions` families. As ops of `query`, which is in `navigation`, every session has them. `ops` keeps `get_logs`, `get_incident_lead` and `connector_health`; `sessions` keeps `submit_session`.
- **The old names still answer,** each through `query` with its op, under the rules below. A test calls every old name and `query` with its op on the same fixture and asserts the same answer and the same daemon paths (`packages/mcp/test/query-tool.test.ts`).

## Old tool names (neat#2630)

When tools merge, a name that leaves the manifest keeps working. `TOOL_ALIASES` in `packages/mcp/src/tool-aliases.ts` holds one row per old name: the tool that answers it now, the old input schema, and how the old arguments map to the new ones.

- **It answers as the new tool does.** A call to an old name is checked against the old schema, then its mapped arguments against the new tool's schema, and runs the new tool. A mapping that doesn't fit is a tool error that names the argument paths and codes, never the values. The answer is the new tool's, with one more text item at the end that names the new call, so the first item is still the data.
- **It isn't listed.** Old names stay out of `tools/list`, so the list an agent reads stays short. `NEAT_MCP_TOOLS` naming `legacy` (for example `all,legacy`) lists them, for a client that only calls listed tools. `legacy` changes only the list, never which tools are on: it is removed from the value before families are chosen and before the HTTP rule for the extend tools, so `legacy` alone reads as unset and `all,legacy` as `all`. An old name whose new tool the session hides is hidden too.
- **Every row is tested.** A merge PR adds its rows and, for each one, a test that calls the old name and the new tool on the same fixture and asserts that the answers match apart from the note (`test/support/same-payload.ts`). An old name is never a name in the manifest, and the tool that answers it always is.
- **Removing a row** needs two releases with the old name in place, no NEAT surface (skill, plugin hooks, CLI text, the `CLAUDE.md` block `neat skill --apply` writes, docs) still naming it, and the orchestrator's OK. NEAT doesn't count old-name calls.

## Authority

The enforced invariant is **no graph mutation**: the mutation-authority scan in `contracts.test.ts` asserts `packages/mcp/src/` never calls a graph mutation method (`addNode`, `addEdge`, `mergeNodeAttributes`, …). The graph tools are read-only end to end. The hosted connector tools (ADR-228) may write **control-plane connection state** over REST (as the `/neat extend` tools already write local files over REST), but neither touches the graph, so the invariant holds. `recon_suite_propose` writes `.neat/qa.json` and `.neat/recon.yml` under the same guards, after its basis check (the Recon tools section), and `recon_suite_configure` writes `.neat/recon.yml` under them; it adds steps and refs and never touches the graph. `recon_cases_propose` writes `.neat/qa.json` under the same guards, after its own basis check; it adds cases and never touches the graph. `check_conditions` writes one local file itself, `.neat/conditions.json` at the root of the agent's git working tree, under the guards in its section above; that is the one exception to reaching state only over REST (ADR-281, amended 2026-12-04). The file is the agent's statement about its change, not graph state, and the tool resolves and previews through `POST /gate/conditions/check`, so the invariant holds. `check_conditions` (from the #1885 code PR) writes one local file itself, `.neat/conditions.json` at the root of the git working tree that holds the `dir` the agent names, under the guards in its section. That is an exception to ADR-039's REST-only path, recorded in ADR-281's amendment. The file is the agent's own statement about its change, not graph state, so the invariant holds there too. A tool that proposes a connector write (ADR-295, `connectors.md` §11; it lands with the first writer) sends the proposal to the daemon over REST, and the daemon runs it through the gated write seam. The MCP server holds no gate pass, no credential and no writer, never calls a provider, and never marks the graph itself, so a write an agent proposes meets the same gate as any other and the invariant holds.

`submit_session` (ADR-287, [`agent-sessions.md`](./agent-sessions.md) §8) is the one tool whose request ends in a graph write, and the write is not the MCP server's. The tool POSTs the agent's own session to `POST /graph/sessions`; the daemon validates it against `SubmittedSessionSchema` (`@neat.is/types`), scrubs it, and ingests it into the agent-session layer as the `mcp` agent. That layer is a skipped layer: it sits outside every first-party query, so a submission moves no divergence, root cause, blast radius, policy or incident answer. The write is gated on `NEAT_RECORD_SESSIONS` and refused (403) without it, and refused on a public-read daemon. `packages/mcp/src/` still calls no graph mutation method, so the scan above holds unchanged; `get_file_sessions` is read-only.

Full rationale: [ADR-039](../decisions.md#adr-039--mcp-tool-surface-contract), [ADR-228](../decisions.md#adr-228--hosted-connector-control-over-mcp).
