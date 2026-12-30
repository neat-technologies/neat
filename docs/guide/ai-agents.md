# Using NEAT with an AI agent

Agents are weak at investigation and reasoning and strong at writing code once they have the right context; NEAT does the investigation so the agent can spend its effort on the code (the [README](../../README.md) is the canonical statement of what NEAT is). This is where that earns its keep. The CLI is for you; the graph is also for the agent sitting next to you. Wire NEAT into Claude Code (or any MCP client) and the agent can walk the graph the same way you would, except it does the walking, and it answers in plain language with the provenance attached.

## MCP in one line

MCP (Model Context Protocol) is the standard way an AI agent calls external tools. NEAT ships an MCP server that exposes the graph as a set of tools the agent can invoke on its own.

## Wire it into Claude Code

The fast path:

```bash
claude mcp add neat -- neat-mcp
```

Or add it to `~/.claude.json` (Claude Code's user-level MCP config) by hand:

```json
{
  "mcpServers": {
    "neat": {
      "command": "neat-mcp"
    }
  }
}
```

With no `env`, the MCP server finds the project from the directory it starts in and talks to that project's daemon, the one `npx neat.is` started. `NEAT_CORE_URL` in the entry's `env` is an explicit override that sends every session to one daemon; use it only for a remote or non-default daemon. The MCP server is a thin bridge: it doesn't hold the graph, it forwards the agent's tool calls to the daemon's REST API. So the daemon has to be up (see [Querying the graph](./querying.md#before-you-start-the-daemon-has-to-be-up)), and the agent sees whatever your live graph currently knows.

Restart Claude Code after editing the config so it picks up the new server.

## The tools

NEAT exposes thirty-eight tools by default, in the groups below (the read tools, `neat extend` and Recon). The four connector tools join them once `NEAT_CP_URL` and `NEAT_API_KEY` are set, since until then they could only say connectors aren't configured, which makes forty-two. Eight more are opt-in and not counted here: six read-only operational tools (`NEAT_MCP_TOOLS=ops`) and two agent-session tools (`NEAT_MCP_TOOLS=sessions`).

### Twenty-two read tools, query the graph

These are the same questions the [CLI query verbs](./querying.md) answer, handed to the agent as callable tools:

| Tool | What it answers |
|------|-----------------|
| `ask` | Anything, in plain language. The front door, it resolves the entities in your question to nodes and routes to the right traversal, so you don't have to know which tool or which node id. |
| `get_divergences` | Where does code disagree with production? The most NEAT-shaped query, start here on an unfamiliar codebase. A service as `node` covers the files it owns. |
| `get_root_cause` | A node is failing, which upstream component is the actual culprit? When the chain ends at a dependency NEAT doesn't observe itself, such as a database, it says so, and the agent weighs that failing call as evidence rather than a verdict. A cause that has since recovered is marked as recovered. |
| `get_blast_radius` | What breaks downstream if this node fails or is redeployed? Its confidence says a dependent exists; errors on an edge don't lower it. |
| `get_dependencies` | What does this node depend on, transitively, static and runtime? A service reaches through its own files without spending depth on them. |
| `get_observed_dependencies` | What did this node actually call in production (OBSERVED only)? |
| `get_incident_history` | Recent error events recorded against a node, newest first. On a database it also lists the failing calls that were reaching it, still recorded on the calling file. |
| `get_incident_card` | One self-sufficient work order for an incident, the incident fused with its root-cause chain, blast radius, governing policies and node divergence, each claim provenance-stamped. |
| `semantic_search` | Find a node by natural-language description. |
| `list_nodes` | What's in this system? The graph's services (or the nodes of another kind), each with how it was found, from source, at runtime or both, and how many nodes of every kind the graph holds. |
| `get_graph_diff` | What changed in the architecture between a saved snapshot and now? |
| `get_recent_stale_edges` | Which integrations have gone quiet? |
| `check_policies` | What architectural assertions are currently violated, or would be, for a hypothetical change? With `authored: true`, the policies this project declares (`policy.json`) and their sources: each OpenAPI spec a rule names, and any that failed to load. |
| `expand` | Take one navigation step from a node and classify each neighbour primary-failure / symptom-only / unrelated. Walk a failure a hop at a time instead of trusting one verdict. On a service it steps through the files the service owns. |
| `relate` | Are these two nodes connected, which way, and does the connecting path actually carry the failure? It prefers a path whose runtime hops carry it. |
| `investigate` | A failing, slow, or crashing system, start here. One call composes the whole incident work order (the failure, likely cause, blast radius, governing policies, divergences) from a service name, a node id, or a symptom sentence as written ("why is /data returning 500s"). |
| `get_reachable_cves` | Which known vulnerabilities in your dependencies does your own code actually reach, ranked by exposure, with the bump that clears each? |
| `is_reachable` | Is a known-vulnerable version of a package reached by your code, at dependency grain or, given a symbol, by an extracted call path? |
| `scan_diff` | Did a change fix a vulnerability and add none? Compares the known vulnerabilities of two revisions. |
| `security_fix_plan` | The upgrade plan to clear your reachable vulnerabilities: per dependency, the bump that fixes the most. |
| `gate_verdict` | Did the last `neat gate` run pass? The stored verdict, each condition with its evidence, and the base and head it compared. |
| `check_conditions` | State the conditions your change keeps true, check them now against the graph, and save them where `neat gate` reads them. |

For `ask`, phrases such as “talks to,” “connects to,” “uses,” “hits,” “calls,”
“reads from,” and “writes to” request dependencies. Add “actually,” “in
production,” or “at runtime” to ask for observed calls. “Who calls,” “who
depends on,” “consumers of,” and “callers of” ask for dependents. “Slow,”
“latency,” “p95,” and “timing” ask for runtime evidence. A failure question,
such as “why is checkout slow?”, still leads with root-cause navigation.
“Which services talk to the database?” leads with the services that call it,
even when the database also has its own configuration dependencies.

`ask` also understands a generic node kind such as “the database,” “the service,”
or “the route.” It resolves that wording only when exactly one matching node
exists. When several nodes have that kind, it lists their IDs and asks you to
name one; it never selects one arbitrarily.

### Six `neat extend` tools, close instrumentation gaps

NEAT instruments the common runtimes out of the box (see [installer scope](../installer-scope.md)). But the long tail (a less common client library, a niche ORM) sometimes needs its own OpenTelemetry instrumentation package before it emits spans. Rather than make you hand-wire that, NEAT hands the job to the agent. Backed by a versioned instrumentation registry, the agent can find the gap, look up the right package, and splice it in:

| Tool | What it does |
|------|--------------|
| `neat_list_uninstrumented` | List libraries in the project that need instrumentation beyond the bundled set. In a monorepo, each library names its service. |
| `neat_lookup_instrumentation` | Look up the registry entry for a library, the canonical package, version, and registration snippet. |
| `neat_describe_project_instrumentation` | Report the current OTel state: which hook files exist, whether `.env.neat` is present, which deps are installed, per service in a monorepo. |
| `neat_dry_run_extension` | Preview an install (the exact file diff, deps to add, install command) without changing anything. |
| `neat_apply_extension` | Install the instrumentation package and splice its registration into the existing OTel hook file. Idempotent. |
| `neat_rollback_extension` | Undo the last `apply` for a library. |

These only touch instrumentation files, `package.json`, and the lockfile, never your application logic. The pattern an agent follows is `list → lookup → dry-run → apply`: find the gap, confirm the fix, preview the diff, then apply. After an `apply` or `rollback`, run your package manager's install to sync the lockfile.

### Three attach tools, instrument the repo from the agent

Before any OBSERVED edge can appear, the app has to send spans. The attach tools do what `neat <path>` does for that, from your agent's session: add NEAT's OpenTelemetry register dependency, put it on your start commands, write `.env.neat`, and run your package manager (ADR-232, ADR-322, ADR-305). They need NEAT's installers, which come with the `neat.is` package: start the MCP server as `npx -y -p neat.is neat-mcp` to use them. From `npx -y @neat.is/mcp` they write nothing and name the command to run instead.

| Tool | What it does |
|------|--------------|
| `neat_attach_dry_run` | Show every file the attach would write, the package-manager command it would run, and a plan id. Writes nothing. |
| `neat_attach_apply` | Apply exactly the plan the dry run showed. Refuses if anything changed since. |
| `neat_attach_rollback` | Undo the last apply: the files go back to their bytes, and the package manager brings the lockfile back. |

They run on your machine, in the MCP server your agent started, so they work the same when the graph lives in hosted NEAT. They are never served over HTTP.

### Four connector tools, attach a provider to a hosted project

They appear once `NEAT_CP_URL` and `NEAT_API_KEY` are set for the MCP server; `NEAT_MCP_TOOLS=connectors` (or `all`) registers them regardless.

These are the headless half of `neat connect`: an agent pastes a provider API token instead of walking a human through a browser consent screen. They're the only tools that talk to the control plane rather than your daemon, so they need `NEAT_CP_URL` and a `neat_pat_` API key, without those they return a "not configured" note rather than failing. Hosted projects only.

| Tool | What it does |
|------|--------------|
| `neat_list_connectable` | List the providers you can connect to this project (Supabase, Railway, …). |
| `neat_connect` | Connect a provider by pasting its API token. NEAT verifies it against the provider, seals it, and pulls the provider into the graph as OBSERVED. |
| `neat_connection_status` | List connected providers and each connection's status, connecting, healthy, error, needs reconnect. |
| `neat_disconnect` | Disconnect a provider and drop its stored connections. |

### Recon tools, QA for each change

Recon runs a change in a sandbox and judges it against the base. Runs are local, in your Docker: hosted Recon isn't available yet (it waits on the hosted run API), and a hosted project's run says so rather than passing. Only `passed` is clear.

| Tool | What it does |
| --- | --- |
| `recon_run` | Starts a run for this change and answers at once. |
| `recon_status` | The run's verdict, whether it blocks, each condition, and the directives: what the user must fix outside the repo. |
| `recon_suite_get` | Reads `.neat/recon.yml`, the suite's committed policy. |
| `recon_suite_propose` | Proposes user flows mined from real sessions, and can write them into `qa.json` and `recon.yml`. It never commits. |
| `recon_evidence` | A local run's n8n and cases evidence: each workflow and node (regressed, held, not judged, not run) with base and head item counts, each case with where it went, and each coverage note. A node or host the stub can't serve isn't tested. |
| `recon_suite_configure` | Configures Recon as you ask: sets or removes keys in `.neat/recon.yml` (budgets, platforms, which checks block or warn, test data, auto-merge), keeping comments. Every repo starts with a pre-configured file from `neat init`. It never commits. |
| `recon_cases_propose` | Checks cases you wrote (request, n8n webhook or workflow cases), names each for its content, and can write them into `qa.json`. It never commits. |
| `recon_explore_start` | Starts a bounded explore session: boots this checkout's app in the local sandbox, with no route out and external hosts stubbed, so you can test what you built as a user would. For a substantial feature or redesign, not every change. |
| `recon_explore_http` | Sends one HTTP request to the app in an explore session and answers its status, headers and body (capped at 32 KiB). A destructive GET is refused, and NEAT keeps nothing the app returns. |
| `recon_explore_end` | Ends the session, tearing down what it booted, and takes what you found as findings with their QA steps. |

In CI, `neat recon --wait` runs the same check and exits non-zero on anything but a pass. `neat hooks --apply --recon` makes the push hook judge a push by its Recon verdict.

A few rules that change what an answer means:

- **`app.start` decides which app starts.** When base's `.neat/qa.json` sets `app.start`, every check starts that app, with or without a compose file, and without the compose services. An app that needs their database can fail the same way on base and head, and `routes` and `replay` then still pass. The `routes` detail counts the routes that error on both sides. A `replay` pass doesn't show it: it proves only that nothing changed, not that the app worked. A step or case that names a compose `service` still goes to the compose services. A step that fails the same way on base reads `unknown` with `failing-on-base`, and the note says the app ran without the compose file's services: name the compose `service` in the step. A change to `app.start` takes effect once it merges; until then a check may read `unknown` and say why.
- **Seeded test data.** `testData.database: seeded` with `testData.seed: <file>.sql` in base's `.neat/recon.yml` gives Recon's cases a Postgres filled from that file. Only cases get it, and only base's setting counts. A database that doesn't start or a seed that doesn't load makes those cases `unknown` with `test-data-unavailable`, which blocks: NEAT never runs them without the data.
- **A `routes` check that judged nothing.** `routes` is `unknown` with `nothing-judged`, and it blocks, for one of two causes. When every route NEAT called answered 404 (one without a parameter among them), check first that your change didn't move or unmount the routes: NEAT doesn't compare 404s with base. If it didn't, NEAT likely started another service than the one with the routes: set `app.start` in `.neat/qa.json`. When NEAT could call none of the GET routes, the detail says why (a destructive name, or `routes.methods`). A route that serves every method (Next.js `pages/api`, Django views, `app.all`) is called once with GET, and one the change adds never fails the check.
- **A route base never answered.** When the change errors on a route that base gave no answer at all, `routes` can't tell whether the change broke it. With no other failure the check is `unknown` with `nothing-judged` and names the route: look at it. If the app stopped answering, the detail says so. This is a third cause of `nothing-judged`.
- **Production or static-only.** `gate_verdict` and the PR comment call a change checked against production only when the evidence line's `production` is `true` and production edges were in scope. With none, or with a count from staging or unlabelled traffic, it is static-only and never an all-clear. A verdict with no evidence line is unknown, which isn't static-only either.
- **No test ran.** When base ran tests and the change leaves none, `tests` is `unknown` with `no-tests-ran`, which blocks: if the change took the tests away, put them back or tell the user. With no tests on either side it is a pass marked as having nothing to check, or `no-tests-ran` when the runner exits with an error. Neither proves anything about the change.

### When NEAT wakes your agent for a job

On the customer runner, a `neat-sniper` issue in your repository starts one job, and its kind decides the prompt, the budget, the outcomes it may report and the NEAT tools its key reaches: `sniper-fix` (fix one finding, with the investigation, navigation, policy, security, gate and Recon tools), `cve-patch` (move one dependency, with security, navigation and gate) and `recon-explore` (explore the sandboxed app and write nothing, with Recon). A pushed fix is reported `tested` only when NEAT's re-test of that commit passed, and `failed` when it failed, which opens no pull request. Anything else, including no re-test asked for, is `untested`, and the pull request says so: untested is never a pass.

## A worked example

You're staring at a flaky checkout. You ask:

> Why is checkout failing?

The agent doesn't guess. It calls the tools:

1. **`semantic_search("checkout")`** to resolve the node, `service:checkout`.
2. **`get_root_cause("service:checkout")`** to walk upstream. It comes back with a path, the provenance of each edge crossed, and a confidence number.
3. If the answer is thin, **`get_divergences(node: "service:checkout")`** to check whether checkout is doing something its code never declared.

Then it answers you in plain language, and because every edge carried its provenance, so does the answer:

> Checkout fails because `src/checkout/tax.ts` calls `tax-api.example.com`, and that call is the slowest hop in the path. I watched it happen, the `CALLS` edge is `OBSERVED`, confidence 1.0, last seen 4 seconds ago. Notably, your code never declares this call (it shows up as a `missing-extracted` divergence), so it's likely dynamic dispatch or a client library the static extractor doesn't recognize. Fix: pin a timeout on the tax client, and consider declaring the dependency so it's legible in source.

That's the part worth dwelling on. The agent's answer distinguishes **"your code says so"** from **"I watched it happen."** A claim built on `OBSERVED` edges is reproducible from real traffic. A claim built on `EXTRACTED`-only edges is a hypothesis from the source. The agent reads provenance the way you'd read a citation, and it tells you which kind of claim it's making, so you know whether you're looking at a fact or a guess. The full ranking and how confidence travels along a path is in [PROVENANCE.md](../../PROVENANCE.md).

## Next

- **[What an agent can do with NEAT](../agent-facing/capabilities.md)**: an inventory from October 2026, each capability with the source behind it.
- **[Wire incidents into your agent](../recipes/incident-dispatch.md)**: hand each new incident card to an agent as its task with `neat monitor --json`.
- **[Querying the graph](./querying.md)**: the same questions from the command line, so you can sanity-check what the agent reports.
- **[Troubleshooting](./troubleshooting.md)**: if the agent's answers are all `EXTRACTED` and never `OBSERVED`, your spans aren't landing; start here.
