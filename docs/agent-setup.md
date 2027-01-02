# Setting NEAT up, for a coding agent

This page is written for a coding agent (Claude Code, Codex, Cursor, or any MCP client) that has been asked to set NEAT up on a repository and then use it. A human can follow it too. It was written against NEAT 0.12.4. The local steps were tested end to end by fresh agent sessions that had only this page; the hosted steps were run on a real repository up to binding it on app.neat.is, and sending spans to a hosted project has not been run yet. The places where 0.12.4 still trips you up are marked **Known issue** with the issue that tracks them.

## What NEAT is, in one paragraph

NEAT keeps a live graph of a software system: what the code declares (services, routes, calls, databases, config), what actually runs (OpenTelemetry spans and supported provider telemetry), and the failures recorded against it. Every edge carries provenance, so an answer says how much to trust it. You query the graph through NEAT's MCP server instead of grepping, and it answers questions an agent is bad at working out from files alone: why something is failing, what a change will reach, what actually talks to what at runtime, and where the code and production disagree.

## What it needs

- Node 20 or newer, and a git repository.
- On macOS, the Xcode Command Line Tools (`xcode-select --install`). The CLI compiles tree-sitter grammars when it installs; a `gyp` error means they are missing. npm 11 warns that some packages "have install scripts not yet covered by allowScripts" (tree-sitter grammars, sharp, protobufjs); the CLI still works.
- The CLI is the `neat.is` package: `npm install -g neat.is` gives the `neat`, `neatd` and `neat-mcp` commands, or prefix every command with `npx neat.is` and install nothing. There is no Homebrew package.
- By default NEAT sends the names and versions of your dependencies to api.osv.dev to look up known vulnerabilities. The setup command does not mention this; only `neat doctor` does, afterwards. Tell the user before you start. To stop it, export `NEAT_ADVISORIES=off` in the shell you run the setup and `neat up` from, so the daemon starts with it. (`neat doctor` prints the OSV notice even when it is off; see #1975.)
- Even a local setup writes one file outside the repo: the machine-wide project registry `~/.neat/projects.json`. `npx neat.is list` shows every project registered on the machine, including ones from other repos.

The MCP server (`@neat.is/mcp`) only queries NEAT. **It cannot set NEAT up**: before a daemon exists every tool answers `no NEAT project here`. Do the setup with the CLI, then use MCP.

## Choose: local or hosted

- **Local**: the daemon runs on this machine, next to the code. Best for working on a repo you can run locally. Nothing leaves the machine apart from the advisory lookup above.
- **Hosted**: the user has a project on app.neat.is. The daemon runs in NEAT's cloud, the code arrives from GitHub, and deployed services send spans to the project's ingest URL.

Ask the user which one if they have not said. If they mention app.neat.is, a project key (`neat_pat_...`) or a deployed environment, it is hosted.

## Local setup

From the repository root:

```bash
npx -y neat.is .
```

That one command finds every service, builds the graph, instruments each Node service by attachment (below), runs the package manager, and starts a per-project daemon in the background. On a two-service repo it takes under 20 seconds. Its summary counts only the services' own code (for example "11 nodes, 10 edges"); `neat doctor` then reports a larger graph that keeps growing for a few minutes as dependencies from the lockfiles it created are read (in a test: 252 nodes seconds later, 835 a minute after). All of these are right at the time. The first run may offer a short menu when it runs in an interactive terminal; run from an agent it does not. If you want to see the changes before they are made, use the step-by-step form instead:

```bash
npx neat.is init . --dry-run   # writes neat.patch and changes nothing else; read it
npx neat.is init . --apply     # applies it in place; does NOT run the package manager
npm install                    # in each service directory that init changed
npx neat.is up                 # starts this project's daemon
npx neat.is doctor             # checks node, project and daemon
```

`neat.patch` may list `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=...` under its `.env.neat` section; the written `.env.neat` does not contain it, and does not need it locally (#1964).

To stop the project's daemon later: `npx neat.is pause <project>`. `npx neat.is list` then shows it as `registered` with no ports. To start it again run `npx neat.is up` from the repo root, which is what the error messages suggest too. `list` also has a `hosted` section for projects bound to app.neat.is from other checkouts on the machine; only the row with this repo's path is yours.

Then wire the MCP server into the agent. **Ask the user first**: this edits their home configuration.

```bash
npx neat.is skill --apply
```

It merges `mcpServers.neat` (`npx -y @neat.is/mcp`) into `~/.claude.json`, adds a `## neat` block to the repo's `CLAUDE.md`, and installs two hooks. `npx neat.is skill --print-config` prints the configuration instead, for other clients. Restart the agent session so it loads the server.

Files `init` creates or changes, and what to commit:

| File | Commit it? |
| --- | --- |
| `.neat/project.json` (the repo's NEAT id and name) | Yes |
| `.neat/.gitignore` | Yes; it keeps `.neat/binding.json` and `.neat/connectors.json` (created later, if ever) out of git |
| `.neat/binding.json` | No; per checkout, ignored by the file above |
| `<service>/.env.neat` | Yes; it holds no secret |
| `package.json` (one added dependency; `init` may also reformat the file) | Yes |
| `package-lock.json` (created by the package manager if there was none) | Yes |
| `neat-out/` (graph snapshot, daemon record) | No; `init` adds it to `.gitignore` |
| `neat.patch` | No; delete it after reading |

## How instrumentation works

NEAT instruments by **attachment**: no source file is edited. For each Node service `init --apply`:

1. adds one dependency, `@neat.is/otel-node`, to that service's own `package.json`;
2. writes `<service>/.env.neat` with `OTEL_SERVICE_NAME`, `NEAT_PROJECT`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` and `NODE_OPTIONS="--require @neat.is/otel-node/register"` (`--import` when the package is `"type": "module"`).

`NODE_OPTIONS` loads OpenTelemetry before any of the app's code, so it works the same for `node dist/server.js` after a TypeScript build as for plain JavaScript. **The app only sends spans when it starts with those variables set.** Locally:

```bash
(cd service-a && set -a && . ./.env.neat && set +a && exec npm start) &
```

The setup summary's next step shows only `. ./.env.neat`; if the app needs its own settings (database host, credentials), load those first, the way its README starts it (`. ../.env.example && . ./.env.neat`), so `.env.neat` is applied last. Run each service in the background and stop it by its port or PID when you are done; `$!` is the subshell's PID, not node's. Locally no token is needed: `.env.neat` mentions `NEAT_OTEL_TOKEN`, which only matters when the daemon requires one (hosted does, through the headers below).

For a deployed service, copy the values into the platform's environment instead (see the hosted section). If one package runs several processes (a server, a worker, a cron), set `NODE_OPTIONS` on every one of them and give each a different `OTEL_SERVICE_NAME`.

Other languages: Python gets OpenTelemetry packages in `requirements.txt` and `opentelemetry-instrument` in front of the Procfile's python lines; Ruby gets gems and, for Rails, an initializer; PHP gets Composer packages and a bootstrap (the PECL extension is a system install you must do); Go changes no source and is attached at run time with `neat attach go` (Linux). React Native and Expo apps, Vite front ends, Bun, Deno, Workers and Electron are skipped on purpose.

Before you apply:

- **Known issue (#1964): an old `.env.neat` is kept.** If a service already has a `.env.neat` without a `NODE_OPTIONS` line (from an older NEAT), `init` leaves it as it is. Delete it, then run `init --apply` again. Re-running never changes the repo's NEAT id.
- **Sentry.** `@sentry/node` v8 and later starts its own OpenTelemetry setup. With both on their defaults, errors still reach Sentry but Sentry's performance tracing stops. Tell the user before applying to a service that uses Sentry tracing (#1965 tracks the supported way to run both).
- **What spans carry.** The standard OpenTelemetry auto-instrumentation with its defaults: no request or response bodies and no headers. Full URLs, query strings included, are recorded, so a call such as a Supabase REST filter (`?email=eq.someone@example.com`) carries that value (#1965). Sample with the standard `OTEL_TRACES_SAMPLER=parentbased_traceidratio` and `OTEL_TRACES_SAMPLER_ARG=0.1`.

## Hosted setup

You need from the user: the project's name and id from app.neat.is, and a **project key** (Settings, API keys). The key starts with `neat_pat_`; the whole string, prefix included, is the key. **Never ask the user to paste the key into the chat, and never put it on a command line or in a tracked file.** Have them run these lines in their own terminal:

```bash
# 1. Read the key without echoing it. Paste the whole key, starting neat_pat_.
read -rs NEAT_API_KEY
# 2. Fetch the project's daemon endpoint and tokens with it.
CRED=$(curl -fsS -H @<(printf 'Authorization: Bearer %s\n' "$NEAT_API_KEY") \
  https://api.neat.is/me/projects/<project-id>/cli-credential)
# 3. Sign the CLI in to the project's daemon. The profile name must match --org below.
jq -r .authToken <<<"$CRED" | neat login --endpoint "$(jq -r .endpoint <<<"$CRED")" --token-stdin --name <project-name>
```

Then in the repository:

```bash
neat init . --project <project-name> --apply
neat project set-hosted --org <project-name>
```

`set-hosted` writes only `.neat/binding.json`, which is gitignored, so **every checkout and every git worktree needs it once**. A checkout without it is treated as local. The id in `.neat/project.json` is the repo's own NEAT id, not the hosted project's id; that is expected, and hosted routing goes through the login profile named by `--org`.

**Get the code into the hosted graph** by connecting the repository in the console: Repositories, install the NEAT GitHub App, bind the repo. The hosted daemon clones and extracts it, and re-extracts on every push. The page reads "cloning", then "Synced" with node and edge counts. You can also push a snapshot from the checkout:

```bash
NEAT_REMOTE_TOKEN=$(jq -r .authToken <<<"$CRED") neat sync --project <project-name> --to "$(jq -r .endpoint <<<"$CRED")" --no-instrument
```

- **Known issue (#1963): on 0.12.4 `neat sync --to` fails with `413` for any snapshot over 1 MiB** (a few thousand nodes), and then still prints `pushed:`. Use the GitHub binding instead until a fixed CLI and daemon ship.

**Get spans into the hosted graph.** On every deployed service or process, set:

| Variable | Value |
| --- | --- |
| `NODE_OPTIONS` | the line from that service's `.env.neat` |
| `OTEL_SERVICE_NAME` | a distinct name per process |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | `<ingestEndpoint>/v1/traces`, from `jq -r .ingestEndpoint <<<"$CRED"` |
| `OTEL_EXPORTER_OTLP_HEADERS` | `Authorization=Bearer%20<otelToken>`, from `jq -r .otelToken <<<"$CRED"`; store it as a secret |

These two OTLP variables take precedence over anything else, so nothing in `.env.neat` or `neat-out/` can redirect a deployed service. The ingest token does not expire; rotating it (`POST /me/projects/<id>/rotate` with `{"token":"otel"}`) stops the old one at once.

- **Known issue (#1964): `init --apply` prints `set OTEL_EXPORTER_OTLP_ENDPOINT=https://<your-neat-host>:4318`.** Ignore that line for a hosted project; use the table above.

**Point the agent at the hosted graph** with a project-scoped `.mcp.json`. First check whether the file is tracked: `git ls-files --error-unmatch .mcp.json`. Either way, keep the key out of it and let Claude Code read it from the environment:

```json
{
  "mcpServers": {
    "neat": {
      "command": "npx",
      "args": ["-y", "@neat.is/mcp"],
      "env": {
        "NEAT_CORE_URL": "https://api.neat.is/me/projects/<project-id>/agent",
        "NEAT_AUTH_TOKEN": "${NEAT_PROJECT_KEY}",
        "NEAT_DEFAULT_PROJECT": "<project-name>"
      }
    }
  }
}
```

The user exports `NEAT_PROJECT_KEY` in their shell profile. `NEAT_PROJECT` and `NEAT_DEFAULT_PROJECT` are different settings: the first picks which project and daemon the server talks to, the second is the project used when a tool call names none. If an older entry sets `NEAT_CORE_URL=http://127.0.0.1:8080` and `NEAT_PROJECT=default`, it points at a local daemon; replace it.

## Check that it worked

1. **The graph exists.** `npx neat.is doctor` reports node and edge counts, or `ask` "give me an overview" over MCP. Tool answers may end with "index still building" for the first few minutes, sometimes only after an earlier answer came back clean; `doctor` does not show it (#1973). OBSERVED data flows in meanwhile, so carry on.
2. **Spans arrive.** Run the app with the variables set and send it some traffic (or run its integration tests), then call `query` (`op: "observed"`) on a service, for example `{"nodeId":"service:service-a"}`. Each runtime call appears as an OBSERVED edge with a span count and latency, plus `errors=` once any call failed (it is left out at zero). Spans count operations, not requests: one request that connects to a database and queries it shows as two database spans. Nothing in the app's own output says tracing attached; querying is the only check. Locally, if the daemon moved to another port because 8080 or 4318 was taken, the preload still finds it through `neat-out/daemon.json`.
3. **Divergences make sense.** `query` (`op: "divergences"`) lists where code and runtime disagree. Right after setup expect `missing-observed` for edges no traffic has exercised yet, and `missing-extracted` for calls the static scan cannot see (a URL built from an environment variable).
4. **Hosted only:** the Instrument page on app.neat.is reads the same graph and shows which steps it can confirm.

## Which tool for which question

| You want to know | Call |
| --- | --- |
| Anything, in plain words, when unsure which tool | `ask` |
| Why something is failing, slow or crashing | `investigate` with a service name or node id (a plain-words symptom often does not resolve yet, #1970), then `query` (`op: "observed"`) on it for failing edges |
| What a change will break | `query` (`op: "dependents"`), then `check_policies` |
| What a node depends on, declared and seen | `query` (`op: "dependencies"`); `query` (`op: "observed"`) for runtime only |
| Where code and production disagree | `query` (`op: "divergences"`) |
| What changed or went quiet | `query` (ops `diff`, `stale`) |
| Which known vulnerabilities the code reaches | `get_reachable_cves`, `is_reachable`, `scan_diff`, `security_fix_plan` |
| Whether a change passed the gate | `gate_verdict`; set conditions with `check_conditions` |
| A node's id when you only have a description | `query` (`op: "search"`) (matches node labels, not source text) |

Six more read-only tools (`query` (`op: "health"`), `get_incident_lead`, `query` (`op: "changes"`), `get_logs`, `query` (`op: "edges"`), `connector_health`) appear only when the server starts with `NEAT_MCP_TOOLS=all` (or a list that includes `ops`). Do not call them unless you set that.

Node ids look like `service:<name>`, `file:<service>:<path>`, `route:<service>:GET /path` and `database:postgresql:<host>`. A database is named by the host its configuration declares (here from `service-b/db-config.yaml`), not by its docker-compose service name; the setup summary does not print it, so find it with `query` (`op: "dependencies"`) on the service or `query` (`op: "search"`).

## Reading provenance

| Provenance | Means | Trust it as |
| --- | --- | --- |
| `EXTRACTED` | Read from source or config | What the code declares, not proof it runs |
| `OBSERVED` | Seen in spans or provider telemetry | What actually ran, with counts and errors |
| `INFERRED` | Bridged by NEAT between observed pieces | Likely; verify with `query` (`op: "path"`) if it matters |
| `STALE` | Was observed, has gone quiet | A signal to look, not proof it was removed |
| `FRONTIER` | A staged proposal, not yet confirmed | A hypothesis |

An edge with no runtime evidence is not proof the path never runs; it may simply not have had traffic yet.

## How NEAT helps the developer

- **Root cause.** On a failure, `investigate` returns one work order: the recorded incident, the likely cause chain with provenance on each hop, the blast radius, the governing policies and the divergences. Start the fix there instead of searching.
- **Blast radius.** Before an edit or a deploy, `query` (`op: "dependents"`) lists every dependent, declared and observed.
- **The gate.** `neat gate` checks a change against blast radius, tests, new divergences, security and the conditions saved with `check_conditions`; on GitHub it runs as a check on the pull request.
- **Policies.** `check_policies` reports which architectural rules govern the code being edited, and dry-runs a proposed change against them.
- **Divergences.** `query` (`op: "divergences"`) finds calls the code never declared, declared calls that never happen, and failing edges.
- **Security.** `get_reachable_cves` ranks vulnerabilities by whether the project's own code imports them, with the one upgrade that clears each.

**What to expect on a failure, on 0.12.4.** When a downstream dependency fails (a database that stopped, say), the incidents are recorded against the calling file, not the dependency (#1969). In a test with the database stopped:

- `investigate service-a` pointed at service-a's own call site, low confidence, and labelled service-a's failures "500 on GET /query", which is service-b's route (#1976). Incident counts run higher than failed requests, because client and server sides and each file and service record their own; `get_root_cause` named service-b with "unknown error" at confidence 0.26; `get_incident_history` on the database said none were recorded.
- `ask` matched the word "data" in the question to an npm package and gave no cause. Name a service or node instead of a free-text symptom.
- `expand service:<svc> down` and `query` (`op: "path"`) did not surface the failing database edge, and `query` (`op: "divergences"`) flagged only the upstream call (#1971).
- What did work: `query` (`op: "observed"`) on each service in the failing path. The database edge showed `errors=42` (a healthy run had none), and that led straight to the cause. The edge gives a count and `lastObserved`, not the error text: a refused database connection came through as "unknown error" with no error code.

The server's own instructions tell an agent to call `ask` or `investigate` with the symptom first. On 0.12.4 prefer this page: for a failure, name the failing service, read `query` (`op: "observed"`) down the path for the edge whose errors started, and confirm outside NEAT (container status, connectivity) before telling the user. Do not tell the user NEAT named the dependency unless it did.

## When it does not work

| Symptom | Fix |
| --- | --- |
| `no NEAT project here` | Run the setup above from the repo root. |
| A tool errors with the daemon unreachable | `npx neat.is list` shows each project's daemon and port; `npx neat.is up` restarts it. |
| `notarget No matching version found for @neat.is/core@^x.y.z` | The release published minutes ago and npm is not serving it yet (#1974). Wait and retry, or pin the previous version. |
| `neat_describe_project_instrumentation` or `neat_list_uninstrumented` answers 500 with `ENOENT ... package.json` | The repo has no root `package.json` (#1972). Use the CLI's `neat init --dry-run` output instead. |
| `Tool <name> not found` | The tool is in the opt-in operational set; see the note under the tools table. |
| No OBSERVED edges after traffic | The app was not started with `.env.neat` loaded (locally) or the four variables set (deployed). |
| Hosted: `401` fetching `cli-credential` | The key was pasted without its `neat_pat_` prefix, or was revoked. |
| Hosted: repo stuck on "Syncing" | The project's daemon is not running yet (check Home), or it started under five minutes ago; its next pass picks the repo up. |
