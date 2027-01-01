---
name: graph-first
description: Query NEAT's live semantic graph before searching files.
---

# NEAT: Claude Code skill

NEAT does the investigation and the reasoning for a coding agent, so the agent
can spend its effort on the code. Agents are weak at investigating a system and
reasoning about its behaviour; given the right context, they are strong at
writing the change. The clearest example is a failing system: call `investigate`
with the service or the symptom and NEAT returns one work order, where the
failure is, the cause chain with provenance on each hop, what a fix reaches, the
policies that govern the code, and where code and runtime disagree, so the agent
starts at the fix instead of grepping for it. (`get_incident_card` composes the
same work order when you already have the exact node id.)

NEAT answers from a live graph that fuses declarations from code, data schemas
and infrastructure with runtime traffic, incidents and supported provider
telemetry, at the finest grain the evidence permits. Every claim has provenance
and confidence; an unseen path is not proof that it never runs.

## What NEAT investigates for you

- **Why something is failing.** `investigate` (a service, a node id, or a
  symptom sentence as written) returns the work order; `get_incident_card` does the same from an exact
  node id; `expand` and `relate` verify its chain one hop at a time;
  `get_root_cause` and `get_incident_history` give the parts on their own.
- **What a change will break.** `get_blast_radius` for everything downstream,
  and `check_policies` for the architectural rules that govern the code you're
  editing.
- **How the system works and what actually runs.** `ask` in plain language;
  `get_dependencies` and `get_observed_dependencies` for a node you can name;
  `semantic_search` to find one by description.
- **Where code and production disagree.** `get_divergences`.
- **What changed or went quiet.** `get_graph_diff` and `get_recent_stale_edges`.
- **Which known vulnerabilities your code pulls in.** `get_reachable_cves` ranks
  them by exposure, with the importing files to change; `is_reachable` answers
  for one package; `scan_diff` checks a change: what it introduced, removed and
  left in place.

The server also reports instrumentation gaps and, when hosted control-plane
access is configured, manages supported provider connections. The four connector
tools register only once `NEAT_CP_URL` and `NEAT_API_KEY` are set (or when
`NEAT_MCP_TOOLS` names `connectors`), so a session without them won't list them.
The table below is
generated from the registered tool descriptions, so its inventory follows the
shipped server.

<!-- MCP_TOOL_TABLE_START -->
| Tool | Server description |
| --- | --- |
| `get_root_cause` | Why is a node failing? Trace the failing node up its dependency graph toward likely root-cause candidates, ranked with per-candidate classification (primary-failure vs downstream symptom). Returns a provenance-scored cause chain and recorded error context that file search cannot establish from runtime evidence. When the last hop is a dependency NEAT does not observe itself (a database), the answer says so: weigh that failing call as evidence, not as the verdict. A cause that has since recovered is marked so; do not chase it as live. For the whole work order on a failure, call investigate or get_incident_card first. |
| `get_blast_radius` | What depends on this node, and what breaks if I change it? Before changing or redeploying a node, see its downstream dependents and evidence-bearing paths. Returns the bounded blast radius so an edit plan includes the affected services, routes, data, and callers. Confidence here means the dependent exists: errors on an edge do not lower it, so read it as reach, not health. |
| `get_dependencies` | What does this node depend on? Map a node's outgoing dependencies across code, data, and infrastructure. Returns a bounded traversal (default depth 3, max 10) with distance, edge type, provenance, and confidence; depth=1 shows direct dependencies only. Stepping from a service into a file it owns costs no depth. |
| `get_observed_dependencies` | What did this node actually call at runtime? Return only its OBSERVED outgoing dependencies, from spans or supported provider signals. Compare with get_dependencies or get_divergences to tell declared intent from seen behavior. |
| `get_incident_history` | What failed here, and when? Read a node's recorded error events (incidents, crashes, exceptions), newest first, with their deploy/env context; limit caps the page. On a dependency such as a database it also lists the failing calls that were reaching it, which stay recorded on the calling file. The incident ledger preserves failure evidence and timestamps a source search cannot reveal. |
| `get_incident_card` | Compose the incident work order for an exact node id (a service, file, or symbol): the recorded incident, likely cause chain, blast radius, governing policies, and divergences, each claim provenance-tagged: the same card NEAT pushes when it detects a failure. Its fix-readiness line says how ready the card is to act on, and why. Have a symptom or a bare service name instead of a node id? Call investigate; it resolves the name and composes this card. Omit errorId for the latest incident or pin a specific one, then use expand/relate to verify the path. |
| `investigate` | First call for a failing, slow, or crashing system. Give it a service name, a node id, or a symptom sentence as written ("why is /data returning 500s"); there is no need to find a node id first. It returns the composed incident for the node it resolves: the recorded failure with its deploy/env context, the likely root cause and its provenance, the blast radius, the governing policies, and where declared and observed behavior diverge, one work order instead of several queries. A symptom resolves through the matcher ask uses; if nothing matches but something is failing, it starts from NEAT's lead culprit and says so. Then use expand/relate to verify the chain. Same card get_incident_card composes from an exact node id, and the card NEAT pushes when it detects a failure. |
| `semantic_search` | When you cannot name a graph node, find candidate nodes by a natural-language description. Searches node labels through Ollama nomic-embed-text when reachable, then in-process MiniLM, then substring fallback; it does not search arbitrary source contents. MiniLM downloads a ~23 MB quantized model on a cold cache; set NEAT_SEARCH_PROVIDER=substring before daemon startup to avoid model initialization and download. |
| `list_nodes` | What's in this system? List the graph's services (or the nodes of another kind) with how each was found, EXTRACTED from source, OBSERVED at runtime, or both, and how many nodes of every kind the graph holds. The whole list, not a search: use it for "what services does this project have" before semantic_search or blast radius. |
| `get_graph_diff` | What changed since a known-good point? Compare a saved snapshot with the live graph. Returns added, removed, and changed nodes and edges plus both timestamps, so architecture drift and regressions are visible beyond a file diff. |
| `get_recent_stale_edges` | What traffic or integration went quiet? List recent OBSERVED → STALE edge transitions — the edges that stopped being seen, and when. Quiet is a signal to investigate, not proof the dependency is healthy or removed. |
| `check_policies` | The one policy tool. With no argument, the current policy violations and a status line per policy. Before an edit, pass applicableTo to see which architectural policies govern its node; before a proposed action, pass hypotheticalAction to dry-run its policy effect; pass authored: true to read the authored policy set (policy.json) and its sources (the OpenAPI specs its rules name or extraction discovered, and any that failed to load). Covers structure, compatibility, provenance, ownership, blast radius, OpenAPI and standing conditions. Policies inform the agent; this tool does not block changes. |
| `get_divergences` | Where do the code and what's actually running disagree? Return ranked divergences between declared code/config and observed behavior: missing edges, version or host mismatches, compatibility violations, symbol/field mismatches, and observed failures. Each carries confidence and severity; use it for a broad audit before choosing a specific failing node. A service as node covers the files it owns. |
| `expand` | Walk one evidence-bearing hop from a node after investigate or an incident card points to a locus. "up" finds callers/dependents and "down" finds callees/dependencies; each neighbor is classified primary-failure, symptom-only, or unrelated so you can separate cause from downstream symptoms. On a service it steps through the files the service owns, and a neighbor reached from one names that file ("from <file>"). |
| `relate` | Are these two nodes cause and symptom? Test a suspected cause-and-symptom pair. Returns a bounded connecting path, direction, per-hop provenance, and whether error/latency signal carries end to end, judged on runtime hops only, so a service-to-file CONTAINS hop neither breaks nor makes it. It prefers a path whose runtime hops carry the failure. No path within the bound is reported as such, not as proof the nodes are unrelated. |
| `ask` | Ask the graph a question in plain language — the front door to NEAT. Reach for this FIRST, before Read/Grep/Bash, for any question about this system's behaviour, dependencies, failures, root cause, or blast radius. You do NOT need to know which tool or the exact node id: `ask` resolves the entities in your question to graph nodes and routes it to the right traversal (root cause, dependencies, observed runtime calls, incidents, divergences, blast radius), returning one compact answer with every fact provenance-tagged (EXTRACTED/OBSERVED/INFERRED/STALE) and confidence-scored. Ask what a node talks to, connects to, uses, hits, calls, reads from, or writes to for dependencies; add actually, in production, or at runtime for observed calls. Ask who calls or depends on a node, or for its consumers or callers, for blast radius. Ask about slow, latency, p95, or timing for runtime evidence; a why/failure question leads with root cause. Use the structured tools (get_root_cause, get_dependencies, …) when you already have a node id and want just that one traversal. When something is failing, investigate returns the whole incident in one call. |
| `get_reachable_cves` | Which known vulnerabilities in this project's dependencies does its own code actually pull in? Returns one line per vulnerable dependency, ranked by exposure (imported by first-party code first; a package only in the lockfile is context, not a finding): package@version, its highest exposure level, how many advisories hit it (ids listed), and the one reconciled fix that clears them (a single bump often clears several CVEs). The list is paged: when it is truncated the last line says the exact call for the next page (offset=<n>). Pass package=<name> for every advisory on one dependency as full cards, or advisory=<GHSA/CVE id> for one finding's full card (importers, limits, summary), or service=<name> to narrow. Says where the advisories came from and how fresh they are. |
| `is_reachable` | Is a known-vulnerable version of this package reached by the project's own code? Without symbol it answers at dependency grain: reachable is true when an affected version is imported by a first-party file, with one line per advisory on the package and its fix. With symbol it answers at symbol grain: reachable is true when an EXTRACTED call path runs from the project's code to that function in the package, and returns the path. Use it to check a fix: after upgrading, the package should read reachable: false. For a finding's full card, call get_reachable_cves with its advisory. |
| `scan_diff` | Did a change fix the vulnerability, and add none? Compares the known vulnerabilities of two revisions of the project (base against head, or against the working tree): which ones the change introduced, removed and left in place, each as a compact line with the package versions on both sides and the fix, capped per bucket with "N more". Both sides are judged against the same advisories, so a difference comes from the change. Pass advisory=<GHSA/CVE id> for the full before/after card. Use it to verify a dependency upgrade before calling it done. |
| `security_fix_plan` | What is the upgrade plan to clear this project's known vulnerabilities? Returns, per dependency, the ones a single version bump fixes (fixable: package, current version, the version to move to, and the advisories that bump clears) and the ones a bump cannot fix (skipped: the reason, plus the breaking release that would clear it when one exists). Read-only; it proposes the plan and does not apply it. Run `neat security fix --apply` in the CLI to write the fixes. Both lists are capped with "N more"; pass package=<name> for one dependency's entry, or service=<name> to narrow. For a finding's full card call get_reachable_cves. |
| `gate_verdict` | Did this project's last `neat gate` run pass? Returns the stored run: pass or fail, each condition (blast radius, tests, no new divergence, security, and any added checks) with its evidence, the base and head it compared, when it ran, and its evidence line: checked against production only when the counted environment is production (`production: true`) with production edges in scope; static-only when none were, or the count is from staging or unlabelled traffic; unknown when there is no line, which is never static-only. A static-only pass is not an all-clear against production. Read-only; to gate a change now, run `neat gate` in the checkout. Answers "no gate has run" when none is stored. |
| `check_conditions` | State the conditions your change keeps true, check them now, and save them for `neat gate`. Kinds: no-path (no CALLS path, or the edgeTypes given, from one node to another), no-path-avoiding (every such path visits one of the through nodes), keeps-edge (an edge stays), no-new-edge (no new edge matching a pattern), no-new-node-of-type. Name nodes by id or exact name; a name must match exactly one node. Returns a preview over the daemon's graph: no-path, no-path-avoiding and keeps-edge say holds or fails, with the path or the missing edge. With dir (an absolute path in your git working tree) it writes .neat/conditions.json at the tree's root, only when every condition resolves. Commit that file with the change; `neat gate` and the GitHub check hold the change to it. |
| `recon_run` | Run Recon, NEAT's end-to-end QA, for this change. After you change code, call this, then recon_status until it finishes; a change isn't done until Recon passes. On a hosted project it runs in NEAT's sandbox through the control plane, on a commit you have pushed; otherwise locally (neat gate --sandbox in Docker). Answers at once with the run and its id; it never waits it out. |
| `recon_status` | Read a Recon run: its verdict and whether it blocks, why it isn't passing, each condition, and the directives, which are what the user must fix on the repo's side (a deploy, a credential, a dependency). Only `passed` is clear; in-flight, unknown, cancelled and none all block. |
| `recon_suite_get` | Read the project's Recon suite, .neat/recon.yml as committed: budgets, personas, platforms, flows, checks and test data, any malformed entry, and the file's hash. |
| `recon_suite_propose` | Propose user flows NEAT mined from real sessions for Recon to walk, and why others were left out. With apply and dir (an absolute path in your checkout), writes the accepted flows into .neat/qa.json and .neat/recon.yml, only if the files still match what the proposal was built from. Never commits. |
| `recon_suite_configure` | Configure Recon for this repository by editing .neat/recon.yml as the user asks: set or remove keys (budgets.minutes, budgets.fixAttempts, personas, platforms, flows.skip, flows.deny, checks.<condition> as block or warn, testData.accounts, testData.seeds, testData.database, testData.seed, autoMerge.classes). Comments and other keys are kept; with no file it starts from NEAT's pre-configured starter. A result that wouldn't parse is refused. Flows are accepted with recon_suite_propose instead. With dir (an absolute path in your checkout) it writes the file; never commits. |
| `recon_evidence` | Read a Recon run's n8n and cases evidence: each workflow's outcome and why, its nodes (regressed, held, not judged because the stub can't serve them, or not run) with base and head item counts, each case with its target (app, service, n8n webhook or workflow) and outcome, and each check's coverage note. A pass speaks only for what the stub covered. Local runs only; a hosted run gives statuses only. |
| `recon_cases_propose` | Propose Recon cases for .neat/qa.json: a request case (a request, the faults the stub injects, the side effects that must hold), an n8n webhook case (service: n8n, request to /webhook/<path>) or a workflow case (workflow: <key>, no request or expect). NEAT checks each (shape, no credentials or headers beyond accept and content-type, no overlapping faults, a workflow key the graph knows), names it for its content, and with apply and dir writes qa.json only if it still matches what was read. Never commits. |
| `recon_explore_start` | Start an explore pass: NEAT boots this checkout's app in the local sandbox (no route out, external hosts stubbed) for a bounded session, so you can test what you built as a user or client would. Use it only after a substantial feature or redesign, not on every change. Answers with the session id; asking again answers the live session. Then act with recon_explore_http and finish with recon_explore_end. |
| `recon_explore_http` | Send one HTTP request to the app in an explore session and get back its status, headers and body (capped at 32 KiB). The request goes from a container on the app's own network; a destructive GET (delete, logout, reset and the like) is refused. NEAT keeps nothing the app returns. |
| `recon_explore_end` | End an explore session, tearing down everything it booted, and report what you found. Each finding is { code, nodes, steps }: a code (server-error, unexpected-client-error, page-broken, not-saved, duplicate-side-effect, wrong-access, dead-end), the graph ids it concerns, and the requests that show it as QA steps ({ name, request, expect } with what a correct answer looks like). NEAT replays them on base and head with no model in every later local Recon run; only that replay can block. |
| `neat_list_uninstrumented` | When the graph lacks expected runtime evidence, list project libraries outside automatic instrumentation coverage. Returns first-party, third-party, and gap libraries that may need an explicit instrumentation package. In a monorepo it reads each service's package.json and names the service per library; with no package.json anywhere it answers 404 naming the paths checked. |
| `neat_lookup_instrumentation` | When a library is an instrumentation gap, look up its supported registry recipe. Returns the instrumentation package, matching version range, and registration snippet when one exists. |
| `neat_describe_project_instrumentation` | When OBSERVED evidence is missing, inspect this project's instrumentation wiring. Returns hook-file presence, .env.neat presence, and installed OTel dependencies, per service in a monorepo (byService), before you change code. With no package.json anywhere it answers 404 naming the paths checked. |
| `neat_apply_extension` | After reviewing an instrumentation gap and preferably previewing it, apply the chosen library extension. Installs the package and updates the OTel hook, package.json, and lockfile; repeating the same extension is a no-op. |
| `neat_dry_run_extension` | Before filling an instrumentation gap, preview the extension. Returns the exact file diff, dependencies, and install command without changing the project. |
| `neat_rollback_extension` | If a library extension needs reversing, remove its package.json dependency and hook registration. Returns the rollback result; run the package manager afterward because this tool does not refresh the lockfile. |
| `neat_list_connectable` | When a hosted graph lacks provider-side evidence, list the providers this project can connect. Returns control-plane options, or a configuration note when NEAT_CP_URL and a neat_pat_ NEAT_API_KEY are unavailable. |
| `neat_connect` | When authorized to add hosted provider evidence, connect a listed provider with its API credential. The control plane verifies and seals the credential; the daemon then polls or receives the supported telemetry into OBSERVED. Hosted only. |
| `neat_connection_status` | When provider evidence is absent or stale in a hosted graph, inspect connections and their connecting, healthy, error, or needs-reconnect status. Returns control-plane state, not a live graph traversal. |
| `neat_disconnect` | When authorized to remove a hosted provider integration, disconnect it and drop its stored connection. Returns the control-plane result; this changes future provider evidence, not source code. |
| `get_logs` | Recent log lines for this project, newest first, instead of tailing a file. Filter by service, by source (native, supabase, railway, firebase, cloudflare, vercel) and by since (ISO time); the answer is capped by lines and characters, so raise limit or narrow the filters to see more. Each line is time, severity, service or source, and the message. |
| `get_changes` | What changed since the system was last healthy: served feature-flag changes, infrastructure or spec changes, and edges that started erroring, each with the fields that moved. Distinct from get_graph_diff, which compares against a saved snapshot. Pass from=<node id> to scope to one neighbourhood, or at=<ISO time> to pick the compare point. |
| `graph_trust` | Is the graph current and trustworthy here before you rely on its answers? Returns the node and edge counts and the last extraction pass: clean, partial (files failed to parse), or not yet recorded (first scan in flight). Check this when a tool comes back empty or thin, to tell a real empty answer from a still-building index. |
| `get_incident_lead` | Where to start: the ranked culprit across the whole system, onset before volume, with traffic sources listed apart (never culprits). The same ranking investigate and the session-start lead use. Reach for this to pick the node to investigate when several things are failing; then call investigate(<node>) for the composed card. |
| `get_edges` | One node's raw inbound and outbound edges, finer than the get_dependencies and get_blast_radius rollups: each edge with its type and provenance. Use it when you want the exact edge set on a node rather than a traversal summary. |
| `connector_health` | This self-hosted daemon's provider connectors and their poll health: idle, healthy, error or stale, with the last poll time, the last outcome, how many signals the last poll returned, any error, and a warning when a poll succeeded but couldn't read part of what it reads. Distinct from neat_connection_status, which reads the hosted control plane. Use it to check whether provider evidence is flowing. |
| `get_file_sessions` | Which recorded agent coding sessions touched a file, and what they did to it (read, edited, wrote), most recent first. Opt-in: returns nothing unless session recording is on (NEAT_RECORD_SESSIONS). Read-only. |
| `submit_session` | Submit this agent session so NEAT records it as a graph source: the files it touched and what it did to each. The daemon scrubs credentials and ingests it locally under the `mcp` agent; it is stored only when recording is on (NEAT_RECORD_SESSIONS) and never leaves the machine. A touch to a file NEAT has not extracted is counted, not linked. |
| `neat_attach_dry_run` | Before instrumenting a repo for NEAT's runtime layer, preview the base attach. Returns every file it would write (the OTel register dependency in the manifest, the start commands or framework hook that load it, .env.neat), the package-manager command it would run, and a planId; writes nothing. |
| `neat_attach_apply` | After showing the developer a neat_attach_dry_run, apply exactly that plan. Takes its planId and refuses if anything changed since; adds the dependency, puts it on the start commands the plan listed, runs the package manager, and records what it changed so neat_attach_rollback can undo it. |
| `neat_attach_rollback` | If a base attach needs undoing, roll back the latest neat_attach_apply in this directory. Restores the files it wrote to their prior bytes, removes files it created, and re-runs the package manager; refuses if those files were edited since. |
<!-- MCP_TOOL_TABLE_END -->

Hosted connector tools need `NEAT_CP_URL` and `NEAT_API_KEY`, a `neat_pat_` NEAT API key. Keys are minted by the control plane's `POST /me/tokens`; the app.neat.is console doesn't offer them yet. `neat login` stores a daemon token for graph queries; it does not configure control-plane connector tools.

Graph queries read the daemon's live graph. Instrumentation tools can change local instrumentation files and dependencies. Hosted connector actions call the control plane and can change connection state. NEAT does not call an LLM to answer graph questions.

`semantic_search` uses Ollama (`nomic-embed-text`) when reachable, otherwise it can initialize the in-process `Xenova/all-MiniLM-L6-v2` model. MiniLM downloads its ~23 MB quantized model on a cold cache. Set `NEAT_SEARCH_PROVIDER=substring` for search without model initialization or download, `ollama` to use only Ollama, or `transformers` to use MiniLM explicitly. An unset value keeps automatic selection. The same setting applies to the daemon and `neat watch`.

## Where OBSERVED comes from

The observed-facing read tools (`get_observed_dependencies`, `get_divergences`, `get_incident_history`, `get_recent_stale_edges`) reflect two OBSERVED sources, not one:

- **OTel spans**: pushed by the instrumented app at runtime. The `/neat extend` tools above are how that gets wired up.
- **Provider connectors**: NEAT polls supported provider APIs or receives their telemetry through a configured drain, then folds that data into the OBSERVED layer. Run `npx neat.is connector --help` for the current provider list; its usage text reads the connector registry. A provider can supply observed edges, incidents, and staleness even without an app span.

Connectors are configured out of band, not through this skill: `npx neat.is connector add <provider>` / `list` / `remove <id>` / `test <id>` (ADR-130). Credentials are stored as an env-var reference (`$VAR`) resolved at run time and redacted everywhere, so the agent reads the resulting OBSERVED data but never sees a secret. `GET /:project/connectors` reports each connector's poll health over REST if you need it.

A `ServiceNode` may carry a static `platform` hint inferred from repository configuration. It is an EXTRACTED claim, separate from connector observations; inspect the node's provenance rather than assuming a provider is connected.

## Install

For an npx-based setup, run:

```bash
npx neat.is skill --apply
```

This merges the `neat` MCP server into `~/.claude.json` without replacing other entries. To inspect and merge the configuration manually, run `npx neat.is skill --print-config`. If `neat` is installed globally, the same commands work without `npx`.

## Setting NEAT up from zero

The MCP server queries NEAT; it cannot set it up. When every tool answers `no NEAT project here`, set the project up with the CLI first. The full walkthrough, for local and hosted, is [`docs/agent-setup.md`](https://github.com/neat-technologies/neat/blob/main/docs/agent-setup.md). In short:

- **Local.** From the repo root run `npx -y neat.is .` (or `npx neat.is init . --dry-run`, read `neat.patch`, then `init . --apply`, `npm install` in each changed service, `npx neat.is up`). Ask the user before `npx neat.is skill --apply`, which edits their home config. `npx neat.is <verb> --help` prints that verb's help. NEAT adds `neat.patch` to `.gitignore` next to `neat-out/`.
- **Instrumentation is by attachment.** Each Node service gets `@neat.is/otel-node` and a `.env.neat` whose `NODE_OPTIONS` preloads it; no source is edited. The app sends spans only when started with those variables (`set -a; . ./.env.neat; set +a`), and every deployed process needs `NODE_OPTIONS` and its own `OTEL_SERVICE_NAME`.
- **Hosted.** The user fetches `cli-credential` with their `neat_pat_` key in their own terminal (never in chat or a tracked file), runs `neat login --name <project>`, `neat init . --project <project> --apply`, and `neat project set-hosted --org <project>` once per checkout or worktree. Code arrives by binding the repo on app.neat.is; deployed services set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=<ingestEndpoint>/v1/traces` and `OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20<otelToken>`. In `.mcp.json` use `"NEAT_AUTH_TOKEN": "${NEAT_PROJECT_KEY}"`, never the key itself.
- **Verify.** `npx neat.is doctor` for the graph, then traffic and `get_observed_dependencies` on a service for OBSERVED edges. Tracing has attached when `neat-out/daemon.log` shows `first spans from <service>`. When an MCP answer's footer says `daemon moved off 8080/4318 (port N)`, the daemon is on port N because the defaults were taken; `npx neat.is up` names the move too. On a failure, name the service and read `get_observed_dependencies` down the path for the edge whose errors started.

<!-- GRAPH_FIRST_START -->
<!-- NEAT graph-first directive. Paste this block into your agent's project
     instructions, CLAUDE.md, AGENTS.md, .cursorrules, or the equivalent.
     Agent-agnostic: it is plain guidance, no Claude Code features required. -->

## Let NEAT investigate before you search files

**Anything failing, slow, or crashing: call `investigate` first**: give it the
service, the symptom, or a node id, before kubectl, logs, Read, or Grep. One call
composes the incident: the cause with its provenance, the blast radius, and the
fix locus.

This project has NEAT. It does the investigation for this system so you can
spend your effort on the code: what exists, what actually ran, where a failure
began, and what a change will reach. It answers from a live graph that fuses
code, data and infrastructure declarations with runtime traffic, incidents and
supported provider telemetry. The graph is deterministic: you supply the
reasoning about the fix; NEAT resolves named nodes and traverses recorded
evidence rather than asking an LLM to infer architecture from file names.

Every claim carries provenance and confidence. `EXTRACTED` comes from recognized
source or configuration, `OBSERVED` from spans or supported provider signals,
`INFERRED` from a bridged relationship, and `STALE` marks an observed edge that
went quiet. Missing runtime evidence does not prove a path never runs.

**For questions about this system's behavior, structure, data dependencies,
failures, or change impact, call the MCP `ask` tool (`mcp__neat__ask`) before
Read/Grep/Glob/Bash.** You do not need an exact node id. `ask` resolves names
and routes to the relevant graph traversal, returning provenance-tagged facts.
When MCP is unavailable, use the same door through the CLI:

```
npx neat.is ask "why is checkout failing?"
npx neat.is ask "what breaks if I change the orders table?"
npx neat.is ask "what does the payments service depend on at runtime?"
```

For a failing system, start with `investigate`. Give it the service, or the
symptom as a sentence ("why is /data returning 500s"); you do not need a node id
first. It composes one work order: the recorded failure with its deploy/env
context, the likely cause chain with provenance, the blast radius, the governing
policies, and where declared and observed behaviour diverge. (`get_incident_card`
composes the same from an exact node id; `ask` what is failing first if you don't
know the node.) It is one view of the incident, not a separate source of truth;
NEAT also pushes this card to you when it detects a failure worth one (via `neat
monitor`), the work order handed to you rather than fetched. Then
`get_incident_history` and `get_root_cause` for the parts, and `expand` one hop at
a time with `relate` to test whether a suspected cause and symptom share a signal.

Read the answers this way:

- A failing call to a dependency NEAT does not observe itself, such as a
  database, is evidence on the incident, not a verdict. The incident stays on
  the calling file; root cause ends at the dependency and says "NEAT has not
  observed <dependency> itself". Weigh it against the rest of the card.
- A cause that has recovered says so: "It has since recovered: the last failing
  call was N min ago, and the calls observed since are healthy." Don't chase it
  as live.
- Incident messages name what failed: `connection to <host:port> failed`,
  `postgresql call failed (<db> at <host>)`, `500 from <service> on GET /path`.
  A call to `localhost` counts as reaching the service whose route serves it,
  when exactly one does.
- Ask at service grain and you get file-grain answers: `expand`,
  `get_divergences` and `get_dependencies` reach through the files a service owns.
- Blast-radius confidence says a dependent exists, not that it is healthy.
- In a monorepo, blast radius follows an import into a sibling package when the
  importer's manifest resolves the name to the local copy. A note that imports
  couldn't be linked still means the radius may be larger.
- A Django route under `include()` has its full path in its id
  (`/up/databases`, not `/databases`) when NEAT can read the prefix. A prefix
  from a setting or an f-string leaves the path its own file gives. Resolve a
  route again with `ask` rather than reusing an id saved before an update.
- A `staged, not settled` section lists edges Sniper or Recon proposed (FRONTIER),
  apart from the answer above it. They are not facts yet and never change the
  answer. Each graduates when its change merges or production traffic confirms
  it. `gate_verdict` gives only how many a change staged.
- Incident history is newest first. A database id is `database:<engine>:<host>`,
  the host the app connects to.

Before a change, use `get_blast_radius` and `check_policies` to see dependents
and advisory architectural rules. Use `get_divergences` to compare declared
intent with observed behavior, `get_graph_diff` to compare a saved snapshot
with the live graph, and `get_recent_stale_edges` when traffic goes quiet.
`get_dependencies` maps a node's outgoing graph; `get_observed_dependencies`
shows only seen runtime/provider calls. `semantic_search` finds node labels,
not arbitrary source text.

After a change, run Recon, NEAT's end-to-end QA: call `recon_run`, then
`recon_status` until it finishes, and fix what it lists. A change isn't done
until Recon passes: `unknown`, `in-flight`, `cancelled` and `none` block like a
failure. Its directives are for the user (a deploy, a credential, a dependency
outside the repo): tell them rather than working around it.

Trust the graph's answer by its provenance, and stop when the fault is localized,
the failing node and what is wrong with it. Match one query to the symptom
rather than re-running the same query or sweeping every tool; a provenance-tagged
result is the answer, not a cue to re-confirm it by reading source.

Read source when the graph does not model what you need: comments, arbitrary
string literals, config details, unsupported syntax, or a repository that has
not been extracted or connected. If a graph answer is empty, check the daemon
with `npx neat.is list` or restart it with `npx neat.is up`; wire MCP with
`npx neat.is skill --apply`.
<!-- GRAPH_FIRST_END -->

## Recon: QA for each change

Recon runs your change in a sandbox and judges it against the base: the repo's
tests, a call to every route, the QA steps in `.neat/qa.json`, the graph checks,
and the app's pages in a real browser. Run it with `recon_run` and read it with
`recon_status`, as above.

- **A pass speaks for one exact change.** It covers the commit and the working
  tree it ran on. Any later edit, committed or not, needs a new run.
- **On a hosted project, push first.** A hosted run checks out a commit you
  have pushed. Over NEAT's hosted MCP, pass that full SHA as `commit` to
  `recon_run`, and the run id it answers with (or the same `commit`) to
  `recon_status`.
- **No test ran is not a pass.** When base ran tests and the change leaves
  none, `tests` is `unknown` (`no-tests-ran`), which blocks: if your change took
  the tests away, put them back or tell the user. With no tests on either side
  it is a pass marked as having nothing to check, or `no-tests-ran` when the
  runner exits with an error. Neither proves anything about the change.
- **Directives are the user's.** A deploy, a credential or a dependency outside
  the repo is reported for the user to fix. Pass it on; don't work around it.
- **`app.start` decides which app starts.** When base's `.neat/qa.json` sets
  `app.start`, every check starts that app, compose file or not, without the
  compose services. An app that needs their database can fail the same way on
  base and head, and `routes` and `replay` then still pass. The `routes` detail
  counts the routes that error on both sides. A `replay` pass doesn't show it:
  it proves only that nothing changed, not that the app worked. A step or case
  that names a compose `service` still goes to the compose services. A step
  that fails the same way on base reads `unknown` (`failing-on-base`), and the note
  says the app ran without the compose file's services: name the compose
  `service` in the step. A change to `app.start` takes effect once it merges;
  until then a check may read `unknown` and say so.
- **The suite is `.neat/recon.yml`.** It holds policy only: budgets, platforms,
  `flows` (`add`, `skip`, `deny`), `checks` (`block` or `warn`), test-data names
  and auto-merge classes. Boot, steps and traffic stay in `.neat/qa.json`. A
  change can tighten its own suite, but loosening one (a `warn`, a skip, a deny
  word) applies only once it merges.
- **Flows come from real sessions.** Take flow ids from `recon_suite_propose`,
  never by hand, and commit the files it writes.
- **Expect a class against empty data.** In a QA step, prefer
  `"expect": { "class": ["2xx", "3xx", "4xx"] }` to an exact status unless the
  data is seeded.
- **A skipped route isn't a passing route.** The `routes` check never calls a
  route whose path names a destructive action (`logout`, `delete`, `reset`, ...)
  or a word in base's `flows.deny`.
- **A `routes` check that judged nothing is `unknown`, and it blocks.** The
  reason is `nothing-judged`, and it has two causes. When every route NEAT
  called answered 404 (one without a parameter among them), check first that
  your change didn't move or unmount the routes: NEAT doesn't compare 404s with
  base. If it didn't, NEAT likely started another service than the one with the
  routes: set `app.start` in `.neat/qa.json`. When NEAT could call none of the
  GET routes, the detail says why (a destructive name, or `routes.methods`).
- **A route that serves every method is called with GET.** Next.js
  `pages/api`, Django views and `app.all` handlers are `ALL` routes. NEAT calls
  each once with GET, and a 4xx is still an answer. One the change adds never
  fails the check.
- **A route base never answered isn't compared.** When the change errors on a
  route that base gave no answer at all, `routes` can't tell whether the change
  broke it. With no other failure the check is `unknown` (`nothing-judged`) and
  names the route: look at it. If the app stopped answering, the detail says
  so. This is a third cause of `nothing-judged`.
- **`ui` fails when a page that loaded on base breaks on head.** It names the
  page by route template or flow step: fix the page, not the test.
  `visual-unproven` is NEAT's gap, never the change's.
- **Read n8n and cases evidence with `recon_evidence`.** It lists each n8n
  workflow and node (regressed, held, not judged, not run) with base and head
  item counts, each case with where it went, and each coverage note. A node or
  host the stub can't serve isn't tested: a pass speaks only for what it covered.
- **Propose cases with `recon_cases_propose`.** A request case, an n8n webhook
  case (`service: n8n`) or a workflow case (`workflow: <key>`). NEAT checks each,
  renames it `case:<12 hex> ...`, and writes `.neat/qa.json` only with `apply`
  and `dir`. Send only `accept` and `content-type` headers, and no credentials.
  Commit the file; NEAT never does.
- **Configure Recon when the user asks, with `recon_suite_configure`.** Every
  repo starts with a pre-configured `.neat/recon.yml` (`neat init` writes it,
  every key commented, so Recon runs its defaults). To change it, set or remove
  keys (`budgets.minutes`, `platforms`, `checks.<name>`, `testData.*`,
  `autoMerge.classes`, ...) with `dir`; comments survive and a malformed result
  is refused. Loosening applies once merged. Commit the file; NEAT never does.
- **Seeded test data is opt-in.** With `testData.database: seeded` (and
  `testData.seed: <file>.sql`) in base's `recon.yml`, Recon's cases get a Postgres
  filled from that file. It's read from base only, so a change can't reseed its
  own test, and only cases get it.
- **`test-data-unavailable` blocks.** The database didn't start or the seed
  didn't load (missing, outside the checkout, over 1 MB, or psql failed). The
  case is unknown, never run without data. Check `testData.seed`, then run again.
- **Production evidence or static-only.** `gate_verdict` and the PR comment
  count as checked against production only when the evidence line's
  `production` is `true` with production edges in scope. No production traffic,
  or a count from staging or unlabelled traffic, is static-only: never an
  all-clear. No evidence line is unknown, not static-only.
- **In CI, use `neat recon --wait`.** Treat every non-zero exit as not passed:
  `3` means NEAT couldn't be reached, and `4` (started, no verdict) is never a
  pass. A pull request job needs the PR head with full history.
- **The push hook is opt-in.** With `neat hooks --apply --recon`, a push or
  merge checks this change's Recon verdict. If it says Recon is running, wait on
  `recon_status`; don't retry the push.

## When NEAT wakes you for a job

A `neat-sniper` issue in the customer's own GitHub starts one job, and its kind
decides your prompt, your budget, what you may report and which NEAT tools your
key reaches (`NEAT_MCP_TOOLS` shows you those):

- `sniper-fix`: fix one finding. Investigation, navigation, policy, security,
  gate and Recon tools. 60 minutes, 80 turns.
- `cve-patch`: fix one vulnerability by moving one dependency, nothing else.
  Security, navigation and gate tools. 30 minutes, 40 turns.
- `recon-explore`: explore the app NEAT booted in its sandbox. It writes
  nothing to the repository. Recon tools. 30 minutes, 60 turns.

A call outside your kind's tools is refused, not a fault to work around.

**A fix is reported tested, untested or failed.** After you push, ask for
NEAT's re-test as your job's prompt says. The fix reads as `tested` only when
NEAT's re-test of the commit you pushed passed. `failed` opens no pull request.
Anything else (none asked for, held, unfinished, `unknown`, or a re-test of
another commit) is `untested`, which is never a pass: don't call an untested
fix tested.

## Prerequisites

- Build a graph from this project with `npx neat.is` (or run `npx neat.is init . --apply` when setting it up manually). The first-run door starts a per-project daemon in the background.
- Run `npx neat.is skill --apply` to wire this MCP server into Claude Code. Use `npx neat.is list` to see the project's live daemon and its port; `npx neat.is up` restarts it if needed.
- The MCP server depends on `@neat.is/core`, so a fresh `npx -y @neat.is/mcp` installs about 560 MB the first time (about 300 MB with `--omit=optional`); a global `neat.is` install already carries it.

## What's not in MVP

- Auto-detection of an alternate Claude Code config path. The installer assumes `~/.claude.json`.
- Per-project skill overrides. The skill is user-scoped; project-level MCP config can be added later as a follow-up.
- Tool-level disable flags. Every tool is wired in; if you want to hide one, edit the snippet by hand.

## Where to look when it doesn't work

- `npx neat.is list`: shows registered projects and their daemon status/ports.
- `~/.claude.json`: the config file. Look for `mcpServers.neat`.
- `claude mcp list`: Claude Code's built-in inventory of MCP servers.
