---
name: cli-surface
description: Eleven `neat <verb>` commands mirroring the MCP tool allowlist. REST-only data path. Two output modes (human + --json). Exit codes branch on misuse vs server error vs daemon-down.
governs:
  - "packages/core/src/cli.ts"
  - "packages/core/src/cli-verbs.ts"
  - "packages/core/src/cli-client.ts"
  - "packages/core/src/monitor.ts"
  - "packages/core/src/editors-cli.ts"
  - "packages/core/src/doctor-cli.ts"
  - "packages/core/src/debug-cli.ts"
  - "packages/core/src/debug-recorder.ts"
  - "packages/core/src/welcome.ts"
  - "packages/claude-skill/hooks/neat-ship-gate.mjs"
  - "packages/core/test/hook-ship-gate.test.ts"
adr: [ADR-050, ADR-039, ADR-026, ADR-060, ADR-102, ADR-130, ADR-132, ADR-159, ADR-162, ADR-163, ADR-164, ADR-172, ADR-176, ADR-198, ADR-261, ADR-297]
enforcement: [lint, review]
---

# CLI surface contract

The first of two v0.2.8 contracts. Sibling: [`frontend-api.md`](./frontend-api.md).

Closes the terminal-vs-agent gap. Today every reach into the graph goes through MCP. Engineers debugging at a terminal need the same query tools without a Claude wrapper.

## Eleven verbs, locked

```
neat root-cause <node-id>                            ← get_root_cause
neat blast-radius <node-id>                          ← get_blast_radius
neat dependencies <node-id> [--depth N]              ← get_dependencies
neat observed-dependencies <node-id>                 ← get_observed_dependencies
neat incidents [--limit N]                           ← get_incident_history
neat search <query>                                  ← semantic_search
neat diff [--since <date>]                           ← get_graph_diff
neat stale-edges                                     ← get_recent_stale_edges
neat policies [--node <id>] [--hypothetical-action <action>]   ← check_policies
neat divergences [--min-confidence N]                ← get_divergences
neat logs [--source <name>] [--service <name>] [--limit N] [--since <date>]   ← get_logs
neat ask "<question>"                                 ← ask
```

`divergences` joined the verb set with the divergence query (ADR-060); `logs` joined it with the unified logs surface (ADR-132): `--source` is repeatable, filtering to one or more of `native | supabase | railway | firebase | cloudflare | vercel`. `ask` joined it with the plain-language door (ADR-198): one natural-language question, resolved to nodes and routed to the right traversal, answered in the same three-part shape. The verb set is locked the same way the MCP allowlist is locked (ADR-039). Adding the next verb requires a successor ADR.

On main, `QUERY_VERBS` holds eleven verbs, every verb above except `logs`; `neat logs` is not built (packages/core/src/cli.ts:1767).

## `neat ask "<question>"` — the plain-language door (ADR-198)

`ask` is a query verb (dispatched through `runQueryVerb`, the same three-part shape and `--json` and exit codes as the others), but it takes a free-text question rather than a node id: quoted or not, the positional args are joined. It hits `GET /graph/ask?q=…`, which resolves the question to graph nodes (token/label overlap + the `semantic_search` embedder, no LLM) and routes it to the existing traversals, returning one compact provenance-tagged answer. It is the front door (reach for it first) and mirrors the `ask` MCP tool exactly, since both call the one REST endpoint. A broad question that names no entity but is graph-wide (an overview, divergences, incidents, or a subject-less failure question like "what is failing?") is answered across the whole graph instead of dead-ending; the result's optional `scope` (`'node'` | `'global'`) records which path answered.

`NEAT_SEARCH_PROVIDER=substring|ollama|transformers` selects the search index at daemon or `neat watch` startup. Unset keeps the automatic Ollama → in-process MiniLM → substring chain. `substring` avoids any model initialization or download; `ollama` uses Ollama only and falls back to substring if unavailable; `transformers` uses the in-process MiniLM model and may download it on a cold cache. An unrecognized value is ignored with a startup warning and automatic selection applies: search configuration never stops the daemon from starting. This changes search quality and startup cost, not the deterministic routing or the query verb's response shape. The hosted default remains a separate decision.

## `neat claude <install|uninstall|print>` — the always-on query-first directive (ADR-198)

A config command family (alongside `neat hooks` / `neat codex`), **not** a query verb, so it stays off the locked allowlist above and parses its own argv. `install` writes a `## neat` section carrying the query-first directive into the project's local `CLAUDE.md` (which loads every session, so the directive is always in front of the agent with no manual trigger); `uninstall` removes it; `print` emits the block for a manual paste. The write is **idempotent**: `install` appends the section or replaces the one already there (never a duplicate) preserving the user's own content around it, and a re-run writes byte-identical bytes. The target file is overridable via `NEAT_CLAUDE_MD` so tests never touch a real one. `neat claude` installs the directive on its own, for an agent that wants it without the MCP server or the hook; `neat skill --apply` installs the same directive alongside the server and the hook by default (below).

## `neat skill [--apply [--block-ship] | --mcp-only | --print-config]`: wire NEAT into Claude Code (ADR-145, ADR-259)

A config command family alongside `neat claude` / `neat hooks`, **not** a query verb, so it stays off the locked allowlist above and parses its own argv. It is the one-step install. `--apply` writes all four legs of the Claude Code integration, each idempotent and each merging into the user's own files without overwriting them:

1. `mcpServers.neat` in `~/.claude.json` (the MCP server, at the daemon address this directory resolves to per [`client-profiles.md`](./client-profiles.md) ADR-259),
2. the `## neat` graph-first directive in the project's `CLAUDE.md` (the same section `neat claude install` writes, ADR-198), and
3. the PreToolUse search-nudge hook in `~/.claude/settings.json`, with its script and guidance under `~/.neat/` (the same hook `neat hooks --apply` installs), and
4. the PreToolUse ship-gate hook in `~/.claude/settings.json` (matcher `Bash`, a 600-second timeout), with its script and the path of the `neat` CLI that installed it under `~/.neat/hooks/`.

The directive and the hook are installed **by default** so the push to the graph does not depend on a second command (the ruling behind #1705). The hook is a **nudge, never a gate**: `neat skill --apply` never installs the hard-gate mode; that stays opt-in behind `neat hooks --apply --gate`. **`--mcp-only`** (with `--apply`) writes only leg 1, for a user who wants the server without the directive or the hook. **`--print-config`** prints the MCP JSON snippet and writes nothing. With no flag, `neat skill` is **plan-only**: it prints the three targets it would write and changes nothing, matching the `neat init` plan-by-default discipline (ADR-046). A re-run of `--apply` is byte-stable on the directive and refreshes its own hook entry in place rather than duplicating it. The writers behind each leg (`applyDirective`, `applyHooks`) are shared with `neat claude` and `neat hooks`, so the three commands can never diverge on what they write. All three target files are overridable (`NEAT_CLAUDE_CONFIG`, `NEAT_CLAUDE_MD`, `NEAT_CLAUDE_SETTINGS`) so tests never touch a real one.

On main, the plan prints four targets: the MCP server, the directive, the search-nudge hook and the ship-gate hook (packages/core/src/cli.ts:1024).

## Naming convention

- Drop the `get_` prefix.
- Kebab-case.
- Prefer noun verbs (`incidents`, `policies`) over `get-*`.
- Action-flavored only where the noun would be ambiguous (`search`, `diff`).

## REST-only data path

Every verb hits `NEAT_API_URL` (default `http://localhost:8080`) via a shared client. **No `graph.json` reads at request time.** Multi-project routing follows `--project <name>` flag → `NEAT_PROJECT` env → the project the working directory belongs to → registry resolution (ADR-026).

**A verb that names no project means the one you are standing in.** When neither the flag nor the env is set, the verb looks the working directory up in the machine registry (the registered project whose path is the cwd or its nearest ancestor, so a subdirectory of a repo resolves to that repo) and uses it twice: to find the daemon (that project's discovery record, `client-profiles.md` §3 level 4) and to name the project on the request. Each project's daemon binds its own ports (ADR-096), so without this a verb run from a second repo reaches whichever daemon holds the loopback default and answers from that project's graph. The cwd project applies only to a local target. When the endpoint comes from `--profile`, an env pin, or the active profile, the daemon on the other end has its own project names and this machine's registry says nothing about them, so the verb falls through to the daemon-side resolution below. The lookup never throws: an unreadable registry, or a directory outside every registered project, is no cwd project.

With no flag, no env, and no cwd project, the bare verb resolves its target from the daemon's registered projects (`GET /projects`) rather than blindly routing to `'default'` (issue #500: `npx neat.is` registers under the cwd basename, so no `'default'` slot exists after a one-command run): exactly one registered project is used; a project literally named `'default'` keeps the legacy unprefixed routes; several registered with no `'default'` errors and lists them (exit 2, never a silent pick); none registered errors clearly. A daemon that can't be reached still exits 3 with the "is the daemon running?" message.

The CLI client and the MCP client share the same REST helper module. One endpoint surface, two consumers.

On main, the MCP server has its own REST client (packages/mcp/src/client.ts:1) and does not import `cli-client.ts`; both hit the same endpoints.

## Profiles and remote mode (ADR-102)

The endpoint every verb hits is the selected **profile's** `endpoint`: `{ endpoint, authToken? }`, the one seam shared with the MCP server and the GUI ([`client-profiles.md`](./client-profiles.md)). Selection precedence: `--profile <name>` / `NEAT_PROFILE` → `NEAT_CORE_URL` (+ `NEAT_AUTH_TOKEN`) → local `neat-out/daemon.json` discovery → loopback default.

A profile may point at a local per-project daemon or a hosted one. The query verbs are **profile-routable**: `neat --profile <hosted> blast-radius …` runs the read/OBSERVED surface against a hosted daemon over a bearer, so an engineer (or an agent during development) queries production NEAT from the terminal. Lifecycle verbs (`init`, `watch`, the bare-`<path>` orchestrator) stay local: they operate on the local filesystem and the local daemon and ignore a remote profile. `neat sync --to <url|profile>` remains the one verb that writes to a remote daemon.

`sync --to` targets the daemon's project, not the local directory's. A hosted tenant daemon hosts exactly one project (named by the control plane, not derived from the caller's folder) and marks it `hostedHere: true` in `GET /projects`. So before pushing, `sync --to` reads the target daemon's `GET /projects` (over the same bearer) and pushes the snapshot under the sole `hostedHere` project's name. The local project name need not match the hosted one. The resolution is conservative: if `GET /projects` is unreachable or reports no `hostedHere` entry, `sync --to` falls back to the local project name and pushes exactly as before, so a local or self-host sync (a daemon that serves the same project you extracted) is unchanged. If the push still 404s, the daemon's own hint (`GET /projects lists what it serves`) leads the error.

A verb run against an unreachable profile exits `3`, the same as an unreachable local daemon; a selected profile is never silently swapped for a different endpoint.

## Two output modes

**Default (human):** prose summary + plain-text table + `confidence: X.XX · provenance: ...` footer. Mirrors the three-part MCP response from ADR-039 in plain text.

**`--json`:** machine-readable JSON, same three sections as named fields:

```json
{
  "summary": "service:checkout fails because pg@7.4.0 is incompatible with PostgreSQL 15.",
  "block": { ... typed payload ... },
  "confidence": 0.84,
  "provenance": "OBSERVED"
}
```

Stdout for results. Stderr for diagnostics. Never mix the two.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | success |
| `1` | server error (4xx / 5xx: body's error message goes to stderr) |
| `2` | misuse (missing required arg, malformed flag, handled before any network call) |
| `3` | daemon not reachable (connection refused / timeout) |

`3` is distinct from `1` so scripts can branch on "is the daemon up?" without parsing error text.

## Read-only

Every MCP tool is read-only and so is every CLI verb. Lifecycle commands (`init`, `watch`, `pause`, etc.) keep their existing semantics; mutation never lands behind a query verb.

## `neat monitor` — the live-context stream (ADR-159)

`neat monitor [--project <name>] [--json]` is a lifecycle/config-style verb, alongside `watch` / `connector` / `hooks` / `codex`: **not** a twelfth query verb, so it stays off the locked query allowlist above (which still needs a successor ADR to grow). It is read-only: it composes surface that already exists (the daemon's SSE `/events` bus as the trigger, the REST reads as the context) and computes nothing new.

It resolves the daemon exactly like a query verb (profile / `NEAT_CORE_URL` → local daemon record → loopback) and holds the SSE connection open instead of doing a one-shot read. On a structural trigger it debounces briefly and reads the matching live query, then emits **one human-readable line per new high-signal fact** to stdout. The trigger→read→line pairs (ADR-162 extends the set to the finer grains and the policy query):

- a fresh divergence between declared and observed (`⚠ divergence [<type>] …`, read from `GET /graph/divergences` on an `extraction-complete`, a new OBSERVED `edge-added`, or a `stale-transition`). At **column grain** the line names the drifting column (`orders.amount declared, never observed in production` / `production writes orders.amount — not declared in code`, ADR-157), not just the table;
- an integration that just went stale (`⋯ stale  <src> → <tgt>`, from the `stale-transition` payload);
- a new observed runtime dependency (`+ observed  <src> → <tgt>`, from the OBSERVED `edge-added` payload, gated to the dependency edge types);
- a freshly-tripped **policy violation** (`⚠ policy [<severity>] <policyName> — <message>  (<subject>)`, read from `GET /policies/violations` on a `policy-violation` trigger). This is the soft-guardrail "before you edit" fact (ADR-108) made ambient: deduped on the violation's deterministic id (ADR-043), read authoritatively from the query rather than the event payload;
- a fresh **incident** (`✖ incident [<kind>] …`, and the full work-order card under `--json`, read from `GET /graph/incident-card/:nodeId` on the `incident` trigger). The push side of the pull `get_incident_card` tool: an agent wired to `neat monitor --json` wakes on every production failure with the composed card (root cause and its per-hop-stamped chain, blast radius, governing policies, node divergence, recovered locus) deduped on the incident id (ADR-221).

A seen-set keeps each fact to one line, so the stream stays **silent when nothing is new**. It never fabricates (only facts the graph already computed reach stdout) and an unreachable daemon means a clean exit (code 0) with no output and no stack trace, so the plugin's `monitors/` mechanism reads nothing and the agent hears nothing. `--json` emits one JSON object per line for non-Claude consumers; stdout carries facts, stderr carries diagnostics, never mixed. The SSE taxonomy grew twice: to nine types when ADR-221 added `incident`, the one append-only fact the bus must push rather than recompute, and to ten when ADR-279 added `finding`; divergence and policy stay computed queries the monitor reads, not persisted events. The monitor's one new REST dependency is the composed incident-card route (`GET /graph/incident-card/:nodeId`, ADR-221); it remains a read-only REST client alongside the existing divergence and policy endpoints. Observed-only symbols (ADR-158 §5) are held back until a query surfaces them: the divergence detector excludes symbol-grained buckets by design, so there is no computed set for the monitor to render yet.

## `neat doctor` — the setup preflight

`neat doctor [--json]` is a diagnostic command in the same family as `neat connector` / `neat monitor`: **not** a query verb, so it stays off the locked allowlist above and parses its own argv. Reaching a live graph takes a few independent things in place (a supported Node, a project set up in the current directory, the daemon actually answering) and `doctor` names which of them is missing in one read-only pass, with a one-line remediation on each failing check.

Two properties separate it from both the query verbs and `neat ps`:

- **It runs when everything is down.** It is the command reached for *because* a query came back unreachable, so it never depends on the daemon being up and never throws on the way: a refused connection or a timeout is caught and rendered as a finding.
- **It probes over HTTP, not by pid.** The daemon check does a real `GET /health` round-trip (a short timeout, the `NEAT_AUTH_TOKEN` bearer when set), so it catches a daemon whose process is alive but whose REST surface has stopped answering: a state a pid-based liveness list (`neat ps`) reports as running.

**v1 checks the daemon path:**

- **node**: the running Node is ≥ 20 (`engines.node`).
- **project**: the project this directory resolves to, by the resolution every command shares ([`project-identity.md`](./project-identity.md) §3): `--profile`/env pin, `NEAT_PROJECT`, the nearest `.neat/project.json`, a legacy registration. The detail is the binding line (§6). Nothing resolving is a failed check, and doctor stops there: it does not probe a loopback daemon on a guess.
- **daemon**: the endpoint that resolution routes to answers `/health`: this machine's daemon for a local project, the hosted endpoint with that profile's bearer for a hosted one, the pinned URL for a pin. A local project whose daemon isn't running fails with the resolver's reason and `neat up`, with no probe. A hosted-bound project is never reported on whatever daemon holds a local port.
- **connectors**: asked only when the daemon answered and has connectors configured for the project: every one reads `GET /connectors` as polling. A connector the daemon skipped (an unset credential) or whose last poll failed fails the check, with its reason ([`connectors.md`](./connectors.md) §8). No connectors configured adds no row.

  On main, doctor also reports an `advisories` row that always passes and says where the dependency list goes (packages/core/src/doctor-cli.ts:274).

**Exit codes are its own, distinct from the query-verb table above:** `0` when every check passes, `1` when any check fails. It deliberately never exits `3`: a daemon being down is a normal result `doctor` reports, not a fatal error that aborts the run. `--json` emits `{ ok, checks: [{ name, ok, detail, fix? }] }` for scripts and CI.

`NEAT_LEGACY_ROUTING=1` keeps the pre-ADR-273 probe (env pin → the directory's recorded REST port → loopback), as for every command (§7 of the identity contract).

An index-readiness line is held for a later increment (readiness rides with the empty-result work). The locked query allowlist is unchanged: `doctor` grows the diagnostic family, not the query surface.

## `neat debug`: the pilot-testing switch (#878)

`neat debug <on|off|status|watch|report>` is a diagnostic command family beside `neat doctor` and `neat monitor`: **not** a query verb, off the locked allowlist, parsing its own argv and printing its own `--help`. It is for watching how an agent uses NEAT during a pilot.

- **The switch.** `on` writes `~/.neat/debug/enabled` (holding the time it ran, also kept in `~/.neat/debug/last-on`); `off` removes it and keeps the log; `status` says which, since when, and how many rows the log holds. `NEAT_DEBUG_MODE=1` or `0` overrides the flag for one process. Machine-level, like the hook flags under `~/.neat/hooks/`. Off is the default.
- **What is recorded while on.** Two writers append to one log, `~/.neat/debug/events.ndjson`, through the ledger credential scrub:
  - the daemon, once per REST query it answers: route (with the `/projects/:project` prefix removed), method, path, status, milliseconds, the `x-neat-client` header (`mcp` from the MCP server, `cli` from the CLI), and a few numbers read from the answer (`totalAffected`, and the length of each top-level array). The answer itself is never stored. Liveness, the SSE streams, OTLP ingest, `neat debug watch`'s own reads (`x-neat-client: debug`) and an MCP server's background resource poll of incidents and policy violations (`x-neat-client: mcp-poll`) are not recorded. The check reads the flag at most once every two seconds, so `on` and `off` reach a running daemon without a restart, and off costs a cached boolean per response;
  - the search hook, per the search hook section below.
- **`watch`** resolves the daemon the way `neat monitor` does and redraws one view every `--interval` seconds (default 5): node and edge counts and the change since the watch began, edges by provenance, the span count on runtime (`OBSERVED`/`STALE`) edges with its per-minute rate, the highest severity among `blast-radius` policy violations, graph queries and traversal queries (root cause, blast radius, dependencies, observed dependencies, expand, relate, incident card) in the last minute, text searches the hook saw in the last minute, the latest blast-radius query's `totalAffected`, and the latest log rows. A daemon it cannot reach is shown as unreachable and the log half keeps updating. `--json` prints one object per refresh.
- **`report`** reads the log from the last `on` (or `--since <iso>`, or `--all`) and prints how NEAT was used (queries by route and client, errors, empty answers, average time) and where it fell short (node ids the graph did not hold, daemon errors, answers whose every list was empty or whose blast radius was 0, queries over two seconds), plus the hook's search behaviour (searches before and after a session first asked NEAT, denials, sessions that searched and never asked NEAT). `--json` prints the same as one object.
- **Read-only towards the graph.** Debug mode reads the graph over REST and writes only its own log. It is local: a hosted daemon has no flag and records nothing.
- **Exit codes:** `0` success, `2` misuse (no subcommand, an unknown one, an unknown flag, a bad `--interval` or `--since`). An unreachable daemon is not an error for `watch`.

## `neat up` — start or recover this project's daemon

`neat up [--project <name>] [--json]` makes sure the current project has a live daemon. It is a config-style command in the same family as `neat doctor`: **not** a query verb, so it stays off the locked allowlist above and parses its own argv.

**Reads stay reads.** A query verb that cannot reach its daemon still exits `3` and starts nothing; a question does not acquire a process. What it does is name the way out: against a loopback endpoint the daemon-down message ends with ``run `neat up` to start it`` (carrying `--project <name>` when the verb was given one). `neat up` is that way out, under its own name, so recovery is something the user chose to do.

**It does one step.** `neat up` runs the daemon step of the bare run and nothing else: no extraction, no instrumentation, no registration. The project is the one named by `--project` / `NEAT_PROJECT`, else the registered project the working directory sits in (its own path or nearest ancestor). A daemon already answering `/health` for that project is left alone and reported; otherwise one is spawned on the ports the project used last time when they are free, so an instrumented app's exporter endpoint stays where it was, and on a fresh free set when they are not.

**Loopback only.** `neat up` resolves its target with the query verbs' precedence (`client-profiles.md` §3). When that lands on a daemon this machine doesn't run (a hosted profile, a remote pin) it says where queries from here go and that the daemon isn't this machine's to start, and starts nothing: a local daemon brought up beside a hosted profile would leave every query still pointed at the hosted one.

**It says what it is doing, in the bare run's words.** When a daemon has to be spawned, both `neat up` and the bare run say `starting the daemon for <name>…`, and `still waiting for <name>'s daemon (Ns)` every ten seconds it hasn't answered: the same sentences under each command's own prefix, because both go through one wait. Reusing a live daemon says neither, and `--json` stays a single object.

**It says what it did.** One of: already running (with the endpoint), started (endpoint, OTLP port, log path), or why it would not come up: the daemon's own last lines from `neat-out/daemon.log`, as the bare run shows them. A running daemon with a connector it skipped or can't poll gets one stderr line per connector naming it and the reason, read from the daemon's `GET /connectors` ([`connectors.md`](./connectors.md) §8); the exit stays `0`, since the daemon is up. `--json` emits one object, `{ project, path, status, endpoint?, ports?, error?, connectorProblems?, log }`, where `status` is `already-running` | `spawned` | `timed-out` | `peer-timeout` | `spawn-failed` | `no-ports`.

**Exit codes:** `0` the daemon is running (already, or now); `1` it was started and did not come up; `2` misuse: an unknown argument, a directory that isn't a project, a project name nothing is registered under, or a target that isn't local; `3` no free port set, the same environmental code the bare run uses for a port collision.


## `neat project` — this machine's binding to a project (ADR-273)

`neat project set-local [--project <id|name>]` and `neat project set-hosted --org <org> [--project <id|name>]` set how this machine reaches a project by writing its `.neat/binding.json` ([`project-identity.md`](./project-identity.md) §2). It is a config-style command, off the locked query allowlist, and parses its own argv.

- **The project** is resolved the way every command resolves it (§3 of the identity contract): `--project`, else the nearest `.neat/project.json`. A legacy project with no identity yet is told to run `neat init` first; no project is an error.
- **Nothing moves.** No graph is pushed and no daemon is started or stopped; that is `neat project promote` (Phase 1). The output says what the flip means here: a local daemon still running for a now-hosted project no longer answers its commands, and a now-local project with no daemon running is told to `neat up`.

  On main, `neat project promote` exists (packages/core/src/project-cli.ts:135).
- **`set-hosted` requires `--org`**; without it nothing is written. Flipping to the binding a project already has reports that and changes nothing.
- The run ends with the project's binding line (§6).

**`neat project clone <name | prj_id> [path]`** (WO-1.2, #1521) gives a local checkout a hosted project's identity, so the checkout and the hosted project are one project with two bindings.

- **The project** is looked up in the control plane's `GET /me` by its `neatProjectId`, or by a name exactly one of the account's projects has (`displayName` or `name`). A shared name is an error listing each id; an unknown name lists the account's projects. A project created in the console has no `neatProjectId` and can't be cloned, and the error says to promote a checkout to it instead. Authentication is `NEAT_API_KEY` against `resolveCpUrl` (`NEAT_CP_URL`), as for `neat connect`.
- **What it writes:** `.neat/project.json` with that `projectId`, never a new one (`writeProjectIdentity`), and a `local` `.neat/binding.json`, in `path` (default: the cwd). A directory that is already a different project is refused and left as it was; the same id again is accepted.
- **Nothing moves.** The hosted graph is not copied down (live sync is out of scope, ADR-273 decision 2), connectors are not re-keyed, and no daemon is started; the output says to `neat up`.
- **Exit codes:** `0` written; `1` the control plane couldn't be reached or refused, the project can't be named or cloned, or the directory is another project; `2` misuse: no project argument, an unknown flag, a `path` that isn't a directory, or no `NEAT_API_KEY`.
- The run ends with the project's binding line (§6).

## `neat login` / `neat logout` — connect this machine to a hosted NEAT

`neat login` and `neat logout` are a config command family alongside `neat connector` / `neat doctor`: **not** query verbs, so they stay off the locked allowlist above and parse their own argv. They are the write side of the client profile store: `login` records a hosted NEAT in `~/.neat/profiles.json` ([`client-profiles.md`](./client-profiles.md) §4) and sets it `active`, so the CLI's read verbs and the MCP server both resolve there (§3): connecting the machine to the cloud is one profile write, not a per-client reconfiguration.

`login` takes the hosted daemon's **endpoint** and **token** (the pair the hosted console surfaces as "point your CLI at this daemon") from `--endpoint` / `--token`, from `--token-stdin` (read from a pipe, so it never sits in argv or an agent's transcript), from `NEAT_LOGIN_TOKEN`, or interactively (the token is read without echo so it never lands in shell history or scrollback). `--token` and `--token-stdin` together is misuse. Before writing anything it probes `GET /health` at the endpoint with the token, the same round-trip `neat doctor` uses: a secured daemon answers 401/403 to a bad bearer, so a wrong token fails at login rather than being stored and failing on the first read. On success it writes `{ name, endpoint, authToken }` (default name `hosted`) and makes it active.

`logout` with no argument clears the `active` pointer: the CLI and MCP server fall back to local discovery, and the stored profile is kept; `--name <name>` removes that profile from the store outright.

**Exit codes are its own:** `0` on success, `1` when the endpoint or token is rejected (a probe that answers 401/403, or a non-NEAT endpoint), `2` on misuse (a bad flag, or a missing endpoint/token with no interactive terminal to prompt from), `3` when the endpoint is unreachable. `login --json` emits `{ status, profile, endpoint }`.

`login` has three methods, all ending at the same profile write. **Paste** (`--endpoint <url> --token <token>`, or interactive: the token read without echo) takes a daemon endpoint + token directly. **Browser** (`--browser`) opens the hosted login and, via a one-shot `127.0.0.1` loopback the GUI's bridge page redirects back to (`…/callback?token=…&state=…`, `state`-validated), receives a short-lived control-plane session token. **Token** (`--sso-token <jwt>`, or `NEAT_LOGIN_TOKEN`) takes that session token directly: the headless / scripted path.

The browser and token methods run the same exchange against the control plane: `GET /me` lists the account's projects, `GET /me/projects/:id/cli-credential` resolves the chosen **running** project's `{ endpoint, authToken, ingestEndpoint, otelToken }` (a non-running project answers 409 and is reported, not silently used), the read profile (`endpoint` + `authToken`) is written and made active, and the OTLP block (`ingestEndpoint` + `otelToken`) is printed for the user to instrument their app. Two things guard that exchange and one step follows it.

**A project's `running` is not a heartbeat.** Status is written once, when the project is provisioned, and is never revisited from the tenant's health: so a daemon that died afterwards still reads `running` and still answers with a credential. Login therefore probes the daemon's `/health` after resolving the credential and **before** writing anything: on success nothing changes, and on failure it reports that the project is provisioned but its daemon isn't answering, writes no profile, and exits `3` (unreachable) or `1`, exactly as the pasted-endpoint path already behaves. The probe tolerates a cold start, so a tenant merely scaled to zero still passes rather than being reported dead.

**A fresh account has no project**, which is the common first run, not an edge case. Rather than model provisioning, the CLI opens the console's `/onboarding` (which routes the account onward itself, including whether it may provision at all) then polls `GET /me` until a project reads `running` and continues into the same post-login step. `Ctrl-C` leaves cleanly with `130`. `--json` keeps the terminal error instead, so a script never blocks.

**Login connects an account, not a directory.** The working directory is never read during the exchange, so the run ends by saying where *this* repo stands: bound to the project already (named, with its sync status), or not part of it yet.

**Which project an unbound repo joins is asked, never assumed.** The step used to answer that silently with whichever project the login connected to, and it is a real choice: a project each costs a daemon each, and a shared project costs a collision: two repos in one project mint the same `FileNode` ids for the same relative paths, so each sync's retire sweep can drop the other's files (#1294). So both destinations are offered, with no default and no recommendation, and that cost is stated on the shared option, naming what is already bound there. **A project of its own** is the one write in the step: `POST /me/projects`, then `POST /me/projects/:id/provision`. Two calls with three outcomes, reported apart: created and running; created but needing a plan (the 402 from the provision gate, with `<webUrl>/checkout`), which leaves a real project behind that must not be made a second time; or not created at all. Creating one does not move the profile this login wrote, so the step names the project the CLI is still pointed at and the `neat login --project <name>` that switches it.

Once a destination is chosen, the two routes into it are named. **Bind** opens `<webUrl>/config/repos?project=<id>`, where the hosted daemon clones and extracts the repo itself and keeps doing so; the option is worded off `github.installed` from `GET /me`, and describes the destination rather than asserting a state when an older control plane omits that field. **Push** is a snapshot, not a subscription, and it names the daemon's **endpoint and token** (`neat sync --to <url> --token <token>`) never the project name: `--to` is a base URL, so a name reaches `fetch()` as one and fails to parse (#1302). Both values come from the credential this login resolved; where they are not known the push route points at the console rather than printing a command that cannot run. When no `neat-out/graph.json` exists yet the step names the extraction that has to come first, rather than sending the user at a command that would fail on a missing file. A directory with no GitHub remote is offered the push route only.

Apart from that one create, the step is read-only and best-effort throughout: a control plane that cannot answer, or a repo that is not on GitHub, makes it say less rather than fail. It is human-only: `--json` stays a bare object.

The session token is used transiently and **never persisted**: only the long-lived daemon token lands in the profile (`client-profiles.md` §6). `NEAT_CP_URL` / `--cp-url` overrides the control-plane base URL (it defaults to `https://api.neat.is`, not the raw Cloud Run URL, which carries a project number that can change); the browser bridge lives on the GUI at `NEAT_WEB_URL` / `--web-url`; `--project <name|id>` picks among several running projects. A device-code flow may follow; it would write the same profile through the same exchange.

## First-run front door — bare `neat` and `neat welcome`

A bare `neat` (`npx neat.is`) with no command runs the local zero-to-graph orchestrator on the current directory: the right thing for a returning user, but a first-timer lands mid-extraction with no chance to say whether they meant the local path or their hosted account. The front door closes that gap without changing what a returning user or a script sees.

**When the menu opens.** Only on a **true first run in an interactive terminal**: all of:

- no positional command was given (a bare `neat`, flags allowed), **and**
- both `stdin` and `stdout` are TTYs, **and**
- **this directory is not yet a NEAT project**: no `.neat/project.json` at or above the cwd ([`project-identity.md`](./project-identity.md), ADR-273), **and** no legacy registration (a pre-273 registry row) whose path is the cwd. A `neat-out/` with no `.neat/project.json` is an orphan, not a project: the door opens, and `neat init` adopts it.

In **every other case** the pre-existing behaviour is unchanged: a non-interactive / piped / CI session, a path or command given, or a directory that is already a project all fall straight through to the orchestrator (or the matched verb). The gate is **conservative and never throws**: an unreadable registry or a failed read is treated as *not* a first run, so uncertainty can never hijack a scripted invocation.

**The question is about the project, not the machine.** The gate reads the machine registry and the cwd; it does **not** read the client profile store. Gating on profiles meant a single `neat login` anywhere closed the door for every future project on that machine, so the first run in a new repo (the case the door exists for) dropped straight into an extraction. The returning-user case the profile gate was protecting is covered better by the project test: a directory you have already set up falls through immediately, and one you have not opens the door however long you have used NEAT elsewhere.

**The wordmark comes first**, then the menu: the block-letter NEAT artwork and the version, printed before anything else, so the first thing a new user sees is the product rather than the middle of an extraction.

**The menu.** Two options, each ending in an existing flow:

1. **Log me into Hosted Neat** → the hosted login flow with its default (browser) method: the same `neat login --browser` path (§`neat login`), so the account's running project is connected and made active. Because the front door opens on a *new project*, this option lands on an account that often has none yet and on a directory the hosted project has never seen; both are handled there rather than here: the account is sent to onboarding and waited for, and the run ends by offering to bind or push the repo the user is standing in.
2. **I'd like to self-host or use it locally (copy a prompt)** → offer to print a short, copy-paste **agent-setup prompt** (accurate to the shipped commands: `init --apply`, `watch`, `skill --apply`) the user can hand to their own coding agent, then **ask what to call this project** if its basename is taken, then **ask before instrumenting**, then proceed to the **same local orchestrator** a bare `neat` runs today, on the current directory.

   **The door's header is the header.** The front door opens with the wordmark and version, so the orchestrator it hands over to skips its own banner: one introduction per run. Every other way into the orchestrator (a bare run in a directory that is already a project, `neat <path>`) has had no header and keeps the banner. The door says so through the same overrides it uses for the name and the instrument answer; it is not a flag.

   **Since ADR-273 names are not keys**, so a basename used elsewhere no longer blocks the run: the project gets its own `projectId`, and the door only mentions that the name is in use and where. The rest of this paragraph describes the pre-273 behaviour, kept under `NEAT_LEGACY_ROUTING=1`. **A name is asked for when the directory's basename is already taken.** Project names are unique across the machine and default to `basename(cwd)`, so a second `api` or `app` collides with one registered elsewhere. The door names the clash and its path, offers the first free `<name>-N`, and takes a typed name instead: validated as a directory basename can be, since the name becomes `<name>.json` under `neat-out/`. The chosen name reaches the orchestrator as `--project` would. This is asked **before** anything is registered, rather than letting the run reach the registry and fail with advice a menu offers no way to take. Non-interactively the collision stays an error, since there is nobody to ask: but the error names commands that can actually be run.

   **Then it asks before instrumenting.** The question is `Instrument the services for OpenTelemetry now?`, under a line naming what it does: edits `package.json` / `requirements.txt` / `go.mod` and runs the package manager. **Enter takes it**: the runtime half is the point of the local path, and a graph with only the declared side is the lesser product. `n` runs the same orchestrator with `--no-instrument` and says what was skipped and how to get it back. A run already carrying `--no-instrument` or `--dry-run` is not asked. The answer is passed on as the flag it stands for, so the orchestrator's own instrument prompt does not ask it a second time. This is the single exception to the orchestrator's apply-unconditionally rule (`one-command-cli.md`), and it is scoped here because this is the only path where NEAT would write to a repo nobody pointed it at.

**The menu is navigable.** `↑`/`↓` (and `j`/`k`) move a highlighted row, `Enter` chooses it, and the digits still jump straight to an option. Keys come from `process.stdin.setRawMode` and are decoded in-process: **no new dependency** (see below). Where raw mode is unavailable the menu degrades to the numbered `Choose 1 or 2` prompt, behaving exactly as it did before. `Ctrl-C` or `Escape` **exits** (a fresh line and status `130`, the conventional 128+SIGINT) rather than starting the run the person refused. EOF is different and unchanged: nobody can answer, so it falls through to the local path exactly as a bare `neat` does. The same holds at the `[Y/n]` prompt that follows, where an interrupt used to surface node's `AbortError` stack.

**`neat welcome`** re-opens this menu on demand: a config-style command alongside `neat login` / `neat doctor`, **not** a query verb, so it stays off the locked query allowlist. It is the always-available door back to "log in, or set up self-hosted" for a user who skipped or wants to redo the first-run choice.

The menu itself is dependency-injected (the login fn, the orchestrator fn, an output sink, a line reader, a **key reader**, and the cursor move the repaint uses), matching the `neat login` testing seam, so the whole flow (the arrow menu included) is unit-tested without a real TTY, login round-trip, or orchestration. The gate's registry read and snapshot check are injected the same way. No new runtime dependency: the line reader is `node:readline/promises`, keys come from `node`'s own raw mode, and the wordmark is hand-written block glyphs.

**The bare-`neat` orchestrator is CLI-first.** When the orchestrator runs (a returning user, or the self-hosted branch above), its end-of-run summary leads with how to read the graph **locally**: query it from the operator's coding agent over the MCP server (`neat skill --apply`), or straight from this CLI (`neat ask …`). It does **not** advertise a local web-dashboard URL, and the run does **not** open one: the local dashboard was removed (ADR-289). Local NEAT is CLI-first, and a visual dashboard is the **hosted** experience, surfaced as a single `neat login` pointer. The summary's closing signpost is specified in [`one-command-cli.md`](./one-command-cli.md) §1.

## `neat codex` — install NEAT into the OpenAI Codex CLI (ADR-163)

`neat codex [--apply | --print-config | --print-guide]` is a config command family alongside `neat connector` / `neat hooks`: **not** a twelfth query verb, so it stays off the locked query allowlist. It mirrors `neat skill`/`neat hooks` (ADR-145) for a second agent, closing the Codex half of the ADR-159 distribution gap.

Plan by default: with no flag it prints what it would change and writes nothing; `--apply` writes. It does two things, both merges:

- Adds an `[mcp_servers.neat]` table to `~/.codex/config.toml` (Codex's user-level MCP config; a project-scoped `.codex/config.toml` is also read by Codex): `command = "npx"`, `args = ["-y", "@neat.is/mcp"]`, `env = { NEAT_MCP_ENV = "installer" }`: the same invocation the Claude skill writes, with no daemon address, so the server serves the project each Codex session starts in (ADR-321). A re-run migrates an existing table's env as `client-profiles.md` §3 says: NEAT's earlier `NEAT_CORE_URL` removed, one the user set kept and named. The file is parsed with `smol-toml` and only NEAT's own table is spliced in; every other server, key, and comment is preserved, the result is re-verified against the original parse before write, and a re-run writes identical bytes. A malformed existing config is a clear error with **no partial write**: a wrong config stops Codex at startup, worse than none.
- Writes NEAT's agent-agnostic graph-first block (`packages/claude-skill/GRAPH_FIRST.md`, verbatim: the same one `neat hooks --print-guide` emits) into `AGENTS.md` at the project root, delimited by stable `<!-- neat:graph-first -->` … `<!-- /neat:graph-first -->` markers so a re-run replaces only NEAT's block and leaves the user's own instructions intact.

Codex has no equivalent of the Claude Code PreToolUse hook, so the search-nudge is not part of this command; the guidance block is how a Codex agent learns to reach for the graph first. `--print-config` / `--print-guide` print the two artifacts for a manual install.

### The ship gate (`neat skill --apply`)

The agent-hook leg of `neat gate` (Deniz, 2026-11-29: the gate runs as a local command, a GitHub check and an agent hook). When the agent runs a Bash command that contains `git push` or `gh pr merge`, the hook runs `neat gate --json` in the agent's working directory. That is the fork point against the working tree, as the `neat gate` section defines it.

- **A pass** gets a one-line note that the gate passed, and the command runs.
- **Anything else, including a gate that could not run or gave no readable verdict** (fail-closed), gets the default: a nudge, and a strong one (Deniz, 2026-11-29: "for hook default YES and REALLY STRONG"). The note leads with `NEAT GATE DID NOT PASS. Do not push this change.` (or `merge`, or `COULD NOT RUN`). It lists each condition that is not passing (`not run` for `unknown`) with its detail, tells the agent to ship only when `neat gate` says passed, and names the opt-in that turns the nudge into a block. The command still runs.
- **Block (opt-in).** `neat skill --apply --block-ship` writes `~/.neat/hooks/ship-block-enabled`, and the same note then denies the push or merge. A plain `--apply` removes the flag. `NEAT_SHIP_BLOCK=1` or `0` overrides it at run time, and `NEAT_SHIP_GATE=0` turns the hook off.
- **A refuted stated condition** is spelled out under the failing list: the condition as stated, its witness (the path, the missing edge, or the new edges or nodes, with file and line), and what to change ([`formal-proofs.md`](./formal-proofs.md) section 6). The witness is read from the run's `proofs` evidence.

  On main, the hook prints no witness yet; that lands with #1885's code (packages/claude-skill/hooks/neat-ship-gate.mjs).
- **Which `neat`.** `NEAT_GATE_CLI` first, then the CLI path `neat skill --apply` recorded in `~/.neat/hooks/ship-gate.json`, then `neat` on PATH.
- **Recon (opt-in, neat#1991).** With Recon on, the hook judges a push or merge by the change's Recon run rather than a plain `neat gate`. Deniz ruled on #1991 (2026-12-13) that the agent hook is opt-in and that `neat init` doesn't install it.
  - **Turning it on and off.** `neat hooks --apply --recon` writes `~/.neat/hooks/ship-recon-enabled`, and `neat hooks --apply --no-recon` removes it. A plain `--apply`, `neat skill --apply` and `neat init` never write or remove it. `NEAT_SHIP_RECON=1` or `0` overrides it at run time.
  - **What it checks.** It never runs Docker inline: a run can take 30 minutes, and the hook has 600 seconds. It asks through `neat recon-hook <push|merge> --command <the command>`, an internal helper that resolves the daemon the way every CLI command does and prints one JSON line (the command text is one argument, never a shell string). For a local project, the helper asks the daemon for the checkout's subject (`GET /recon/subject`), then for **that subject's** verdict (`GET /recon/verdict`, [`rest-api.md`](./rest-api.md)), keyed on the repository, `HEAD`, the digest and the scope. It never judges by the newest run, which can be on another subject (neat-infra recon-runs.md rules 2 and 5).
    - **The scope.** A push to the repository's default branch, or a `gh pr merge`, asks for `full`. Any other push asks for `blast-radius`, which a `full` pass also answers (rule 3).
    - **`passed`** gets the one-line pass note, and the command runs. A pass on another repository, commit, digest or a narrower scope never counts.
    - **`in-flight`** gets `NEAT RECON IS STILL RUNNING. Do not push this change yet.`, and says to wait on `recon_status`.
    - **`cancelled`** is treated as `none`: the subject has no verdict, so a run starts (below).
    - **`failed` or `unknown`** gets `NEAT RECON HAS NOT PASSED for this change. Do not push this change.`, with the conditions that didn't pass and the run's directives. It starts nothing: the subject already has its verdict, and a new run needs a change or an explicit `recon_run`.
    - **`none`** starts a run (`POST /recon/runs`). If another subject's run is in flight, the route refuses, and the note says so. Either way, the note leads with `NEAT RECON HAS NOT PASSED for this change. Do not push this change.`, names the run, and says to push once `recon_status` says passed.
    - **An unreachable daemon or an unreadable answer** gets the `COULD NOT RUN` note (fail-closed).
  - **Block.** The note is a nudge, and `--block-ship` turns it into a block, as for the plain gate.
  - **A hosted project.** For a hosted-bound project (ADR-273), the helper asks hosted for this subject's verdict, and the hook never runs `neat gate` in its place (Jed on #2294, 2026-12-22). Before a push, hosted has usually never seen the commit, so the pull request's Recon check is what judges it once it's pushed. The rules above for a local project don't apply; these do:
    - **The subject.** The helper reads the checkout's subject itself, with the same read the daemon's `GET /recon/subject` makes, since a hosted daemon doesn't hold the checkout. A hosted run always checks out a clean, pushed commit. So a working tree with changes that aren't committed, or a `HEAD` no remote branch contains, isn't on hosted, and nothing is asked.
    - **The read.** It reads hosted's verdict for the repository, `HEAD` and the scope through the control plane's verdict route, then that run (`GET .../recon/runs/:runId`). It uses the module and credentials `recon_status` uses ([`mcp-tools.md`](./mcp-tools.md), the Recon tools). The run answers for this subject only when its repository and commit are this subject's and its digest, when it carries one, is too. When the ship asks for `full`, the run's scope must be `full`.
    - **Deny.** Only a run on exactly this subject whose verdict is `failed` or `unknown` gets `NEAT RECON HAS NOT PASSED for this change. Do not push this change.`, with the conditions that didn't pass and the run's directives, as for a local project. It starts nothing. Like every other note it is a nudge, and `--block-ship` turns it into a block.
    - **Allow with a note.** Every other case lets the command run, whatever the block setting:
      - **`passed`** gets the one-line pass note;
      - **no verdict** for this subject (`none`, `cancelled`, or a run on another subject) says hosted has no verdict for this commit yet, and that the pull request's Recon check will judge it;
      - **a run in flight** names the run, and says the pull request's Recon check will judge it;
      - **a dirty or unpushed tree** says hosted Recon judges only a commit you have pushed, so push first;
      - **hosted unreachable, unavailable or refusing the credentials, or no credentials at all**, says hosted's verdict couldn't be read and why, and points to `neat login` when the credentials are the cause.
    - **Never a permanent deny on NEAT's side.** The helper never starts a hosted run, and the hook never falls back to the local gate. An error reading hosted allows.

    On main, the helper's hosted answer is `hostedDecision` (packages/core/src/recon-hook-cli.ts:140), which reads through `readHostedSubjectRun` (packages/core/src/recon-run.ts:412) and checks the run with `isThisSubject` (packages/core/src/recon-hook-cli.ts:113). Every hosted answer carries `where: 'hosted'`, and the hook lets all but `not-passed` through (packages/claude-skill/hooks/neat-ship-gate.mjs:147). The credentials are `NEAT_API_KEY` and `NEAT_CP_PROJECT_ID`, as `recon_status` reads them: `neat login` writes a hosted daemon profile, not that key.
- Silent on every other command and tool. The hook only reads: the gate it runs writes nothing. With Recon on, it may start a local Recon run, which writes the gate-runs ledger and nothing else. It never starts a hosted one.

### The search hook (`neat hooks`, the plugin)

The PreToolUse hook (`neat-search-nudge.mjs`, matcher `Grep|Glob|Bash|mcp__neat__.*`) steers an agent to the graph before it reaches past it. It never slows a session by more than one bounded GET and never errors: an unreadable payload, an unreachable daemon or a failed write is silence.
- **What it watches:**
  - text search: Grep, Glob, and a Bash grep / rg / ag / ack / find / fd;
  - ops probes (ADR-261): a Bash command whose first word, after `VAR=value` assignments and `sudo`, is `kubectl`, `docker`, `docker-compose`, `curl`, `journalctl`, `gcloud`, `aws` or `az`.
- **Consulted.** Any `mcp__neat__*` call, or a Bash `neat <query>`, marks the graph consulted for the session. An ops probe is steered only until then.
- **Incident-loud (ADR-261, default).** Before the graph has been consulted, the hook asks the daemon once per session for incidents stamped in the last 30 minutes (`GET /incidents?since=`, a 1.5 s timeout, cached under `~/.neat/hooks/live/`). It finds the daemon the way the MCP server does: `NEAT_CORE_URL` in its env, else one the user set in `mcpServers.neat.env` (the installers no longer write one, ADR-321), else the running daemon whose project holds the session cwd, else the only running one.
  - With a live incident, the note leads with `NEAT sees <what> on <service>; call investigate first.` and points at `investigate`. The incident named is the daemon's lead culprit (`GET /incidents/lead`, ADR-264), not the newest event, so a traffic source's steady errors never make it loud. A daemon without that route falls back to the newest incident since the cut-off.
  - `NEAT_SEARCH_DEBUG_LOUD=block` denies the first such call of the session with that message, then only speaks.
  - `NEAT_SEARCH_DEBUG_LOUD=0` turns the loud mode off.
- **Nudge (default otherwise).** The graph-first note, which always lets the call run.
- **Debug-loud** (opt-in, `NEAT_SEARCH_DEBUG_LOUD=1`, `=block`, or `~/.neat/hooks/debug-loud`): a text search after an incident or root-cause query gets the stay-in-the-graph note.
- **Gate** (opt-in, `neat hooks --apply --gate` or `NEAT_SEARCH_GATE=1`): denies a text search until the graph has been consulted. Ops probes are never gated.
- **Debug rows** (`neat debug on`, #878): while debug mode is on, each search, ops probe and NEAT query the hook sees is appended to `~/.neat/debug/events.ndjson` as `{ ts, source: 'hook', session, tool, kind, consulted, action }`. It records what the hook did and changes none of it. Off, the hook writes nothing.
- **Nudge once** (opt-in, #1610; `NEAT_SEARCH_NUDGE_ONCE=1` or `~/.neat/hooks/nudge-once`, with `=0` forcing it off): the graph-first nudge speaks on the first text search or ops probe of a session and stays silent after that. Incident-loud, debug-loud and the gate are unaffected. Whether this becomes the default waits on bench evidence (neat-bench#23).
## `neat cursor` / `neat devin` — install into the VS Code MCP family (ADR-164)

`neat cursor` and `neat devin` are config commands, alongside `skill` / `hooks` / `connector`: **not** query verbs, so they stay off the locked allowlist above and each parses its own argv. Each wires NEAT into one VS Code-family MCP client the way `neat skill` wires it into Claude Code: it writes NEAT's stdio MCP server (`{ "command": "npx", "args": ["-y", "@neat.is/mcp"] }`) into the client's `mcpServers` config, and NEAT's graph-first guidance (`packages/claude-skill/GRAPH_FIRST.md`, the same block `neat hooks` hands out) into the client's rules file. The destinations, verified against each client's docs:

- **Cursor**: MCP config `~/.cursor/mcp.json` (top-level `mcpServers`; project `.cursor/mcp.json` is the same shape); rules file `.cursorrules` at the project root.
- **Devin Desktop (Cascade)**: MCP config `~/.codeium/windsurf/mcp_config.json` (Cognition's successor to Windsurf kept the legacy Codeium path; same top-level `mcpServers`); rules file `.windsurfrules` at the project root, the legacy surface the Cascade agent inherited from Windsurf. Devin's current docs don't re-document an always-on rules file, so the MCP config is the verified half and the guidance write is best-effort (additive, marker-fenced, harmless if a Cascade build ignores it).

Both follow the `neat init` discipline (ADR-046): **plan by default** (print what would change, write nothing), `--apply` to write. The MCP write is **additive**: every other server and top-level key is preserved, only `mcpServers.neat` is set. The guidance is **marker-fenced** (`<!-- neat:graph-first -->` … `<!-- /neat:graph-first -->`) so a re-run replaces only NEAT's block and leaves the rest of the rules file untouched; re-running either verb produces byte-identical files. A malformed existing MCP config is a **hard stop**: the verb names the file to fix and exits non-zero with nothing written, no partial state. None of them writes a daemon address (ADR-321); a user who wants one daemon from every project sets `NEAT_CORE_URL` in the server's env themselves.

## `neat gemini` / `qwen` / `amazonq` / `roocode` / `zed` — the rest of the stdio-MCP client family (ADR-172)

Five more config commands in the same family, each wiring NEAT into one stdio-MCP agent client that keeps its own config. They share `neat cursor`'s implementation (one client descriptor carries the few things that differ) and stay **off** the locked query allowlist. Plan by default, `--apply` to write; the merge is additive and a re-run is a no-op. Destinations verified against each client's docs (Aug 2026):

- **Gemini CLI**: `~/.gemini/settings.json`, `mcpServers`; guidance in `GEMINI.md` at the project root (loaded every prompt).
- **Qwen Code**: `~/.qwen/settings.json`, `mcpServers` (a gemini-cli fork, same shape); guidance in `QWEN.md`.
- **Amazon Q Developer CLI**: `~/.aws/amazonq/mcp.json`, `mcpServers`; **MCP-config-only**: its rules surface is a directory (`.amazonq/rules/*`), not a single file.
- **Roo Code**: the project's `.roo/mcp.json`, `mcpServers`, meant to be committed (so it targets the project file, not the OS-variant `globalStorage` blob); **MCP-config-only** for the same directory reason.
- **Zed**: `~/.config/zed/settings.json` (Windows `%APPDATA%\Zed\settings.json`), under **`context_servers`**, in **JSONC**; guidance in `.rules`.

The descriptor generalizes the merge over three fields: the container key (`mcpServers` for the first four, `context_servers` for Zed), the file format (`json` vs `jsonc`), and an optional rules file (omitted for the MCP-config-only verbs). Zed is the one that isn't a plain JSON rewrite: its `settings.json` ships with `//` comments, so NEAT edits it **in place** via `jsonc-parser` (inserting only `context_servers.neat` and leaving every comment and other setting byte-intact, never round-tripping through `JSON.stringify`) and writes the flat `command`-string shape Zed's current schema expects, not the legacy nested `command:{path,args}` form. Each verb keeps a `NEAT_<CLIENT>_CONFIG` env override so tests never touch a real file.

The honesty line holds: a verb ships only where the client's config is a single, stable, documented file NEAT can merge without guessing, and the graph-first guidance file lands only where the client's always-on context file is one verified file. That rules out Cline and Roo Code's global store (OS-variant `globalStorage`), JetBrains AI Assistant (no on-disk file), Goose (interactive-command YAML), and Aider (no MCP client). OpenCode and Crush keep a stable config file but describe an stdio server with their own object shape: the next increment (ADR-176) reaches them.

## `neat opencode` / `crush` — the `mcp`-key clients with their own server shape (ADR-176)

Two more config commands in the same family, reaching the terminal agents that keep a stable config file but describe an stdio server differently from the seven above. Both nest servers under an **`mcp`** key and take NEAT's server keyed as `neat`; plan by default, `--apply` to write, additive, no-op on re-run. The one thing that differs is the server object itself, so the descriptor gains an optional per-client server entry (default: the flat `{ command, args }` the other clients take). Destinations verified against each client's docs (Aug 2026):

- **OpenCode**: `~/.config/opencode/opencode.json` (`$XDG_CONFIG_HOME`-aware; a project `opencode.json` is the same shape), `mcp`. NEAT's entry is `{ "type": "local", "command": ["npx", "-y", "@neat.is/mcp"], "enabled": true }`: the command is an **array** under `type: "local"`, with `enabled`. Guidance in `AGENTS.md` at the project root (OpenCode's always-on instructions file).
- **Crush**: `~/.config/crush/crush.json` (`$XDG_CONFIG_HOME`-aware; a project `crush.json` / `.crush.json` is the same shape), `mcp`. NEAT's entry is `{ "type": "stdio", "command": "npx", "args": ["-y", "@neat.is/mcp"] }`: an explicit `type: "stdio"` with a string command and `args`. Crush reads `CRUSH.md` and `AGENTS.md`; guidance lands in the agent-agnostic `AGENTS.md` (the same file `neat codex` writes).

The single new seam is that per-client server entry on the descriptor; the merge is otherwise the same clobber-never merge (spread the existing config and the existing `mcp` container, set only `mcp.neat`, no-op when it already matches) it reads the entry off the descriptor instead of a module constant, so the seven shipped verbs inherit the default and are untouched. Each verb keeps a `NEAT_OPENCODE_CONFIG` / `NEAT_CRUSH_CONFIG` env override so tests never touch a real file. Continue.dev keeps a YAML config written by dropping a file into a directory rather than an in-place merge: a different write mode that rides its own later increment; the honesty line above stands, and the GUI-only / no-MCP-client clients ADR-172 named stay out.

## `neat security <scan|diff|fix>` — the daemon-less security surface (ADR-274)

`neat security scan [path]`, `neat security diff [path] --base <ref> [--head <ref>]` and `neat security fix [path]` are a config-style command family alongside `neat doctor` / `neat connector`: **not** query verbs, so they stay off the locked allowlist above and parse their own argv. They are the one surface that runs the security engine ([`security-card.md`](./security-card.md)) **in-process**: no daemon, no REST round-trip, so the neat-action PR gate and any CI run it self-contained on a fresh checkout. `scan` and `diff` are read-only; `fix` is the one verb that writes (the ADR-047 remediation exception, [`dependency-inventory.md`](./dependency-inventory.md) §3).

- **`scan`** extracts `path` into a scratch graph (the checkout root, or a subdirectory of it; default the cwd), loads the code of the advisory-matched dependency versions from their installed copies (dependency-inventory.md §5, the same step the daemon's dependency-code loop runs, so the CLI grades as far as the daemon does), and composes its security cards, emitting a `SecurityScanResult`: `findings` (cards at `imported` or above) and `context` (`present` cards), with the advisory source and `asOf`.
- **`diff`** compares `base` against `head` (a ref or commit each; `head` defaults to the working tree), loading matched dependency code on each side the same way (a side materialized from git has no installed packages, so its cards say so), and emits a `SecurityDiff`: `introduced`, `removed`, `stillPresent`, and `context`. The gate reads `introduced`: a finding the change added.
- **`fix`** remediates: it plans by default (the deterministic bumps it would make, and the findings it cannot auto-fix), and `--apply` edits the manifest and regenerates the lockfile (`security-apply.ts`), then re-verifies with `scan_diff` that the fixes cleared the vulnerabilities and introduced none. It applies one bump per dependency; `remove-or-replace` and non-npm dependencies are reported, never guessed.
- `scan` and `diff` are the shapes `security-card.md` §4/§6 defines, carried verbatim; the MCP and REST surfaces return the same shapes.

**Two output modes, stdout/stderr split.** `--json` prints the result object on stdout and nothing else; without it, a short human summary. Progress and diagnostics always go to stderr, so a consumer parses stdout as one JSON value. `--service <name>` scopes to one service. `NEAT_ADVISORIES` / `NEAT_HOME` and a test `fetchImpl` reach the engine the same way they do elsewhere.

**Exit codes are its own, like `neat doctor`'s**: it reaches no daemon, so it never exits `3`:

| Code | Meaning |
|---|---|
| `0` | the verb completed. For `scan` / `diff`, advisories disabled (`NEAT_ADVISORIES=off`) still completes: the result reports `advisories: 'disabled'`, which a surface renders as "not checked" and never as "no vulnerabilities"; findings never change the code, and the gate decides pass/fail from the JSON (`introduced`) |
| `1` | the engine could not produce a result (an error during extraction, the scan, or the apply); `fix` also exits `1` when advisories are disabled, since it cannot remediate without them |
| `2` | misuse: an unknown subcommand, a missing `--base`, an unexpected argument, or a `path` that isn't a directory |

The locked query allowlist is unchanged: `security` grows the config-command family, not the query surface. Reaching a running daemon's graph stays the REST-only query path above; this is the CI-time, daemon-less complement.

## `neat gate`: one verdict for a change (ADR-277)

`neat gate [--base <ref>] [--head <ref>] [--tests pass|fail | --sandbox [--steps <file>] [--findings <file>]] [--max-files <N>] [--max-services <N>] [--conditions <file> [--proof <file>]] [--json]` is the no-regression gate as one pass or fail verdict with one exit code (Deniz, 2026-11-29). Like `security`, it is a config-style command, not a query verb: it parses its own argv, stays off the locked allowlist, and runs in-process, with no daemon and no REST round-trip. [`no-regression-gate.md`](./no-regression-gate.md) governs the verdict, the conditions and the CI seam. Under ADR-291 the output shows `security` with a "dependency advisories only" label and the blast radius as changed files plus their direct dependents, puts a coverage note under the conditions when a workspace import couldn't be linked, and in the ref form asks the project's daemon for OBSERVED edges into the change, which become findings (`no-regression-gate.md` §3a).

- **The base** defaults to the fork point: the merge base of the head and the first of `origin/HEAD`, `origin/main`, `origin/master`, `main`, `master` that resolves. **The head** defaults to the working tree, uncommitted changes included, so an agent can gate what it is about to commit. Both take a ref name, a sha, or either with `~N` / `^`.
- **Fail-closed.** A condition that could not be evaluated fails the gate, and so does a verdict that could not be built. With nothing supplying a test outcome, the tests condition is `unknown` and the gate fails.
- **`--tests` is an attestation.** It is the CI path, where neat-action passes the real outcome of a workflow's test job. An outcome from the flag is the caller's claim, not a test run NEAT made, so the condition's detail says `(attested by caller, not run by NEAT)` and `--json` carries `testsSource: 'attested'`. When a `tests` gate provider runs the suite ([`no-regression-gate.md`](./no-regression-gate.md) section 5), its outcome replaces the built-in condition, so the flag cannot override it, and `testsSource` is `'provider'`.
- **`--sandbox` runs the checks in Docker** (ADR-286, [`sandbox-qa.md`](./sandbox-qa.md)): the repo's own tests, a call to every extracted route, the QA steps in `.neat/qa.json`, and a replay of `.neat/traffic.json`. The tests it runs take the place of the tests condition (`testsSource: 'provider'`), so `--tests` with `--sandbox` is a usage error. `--steps <file>` adds QA steps from a JSON file, and is a usage error without `--sandbox` or when the file cannot be read. `--findings <file>` reads a Recon QA agent pass, `{ "findings": [...] }`, and adds `recon-agent` (advisory) and `recon-repro` (the replay with no model, required) to the run ([`recon-findings.md`](./recon-findings.md) section 5). It is a usage error the same way `--steps` is. Both flags work in both forms. Without Docker, each sandboxed condition is `unknown` and the gate fails.
- **Proofs** ([`formal-proofs.md`](./formal-proofs.md), ADR-281). `--conditions <file>` is a JSON array of conditions the change states it meets (no-path, no-new-edge, keeps-edge, no-new-node-of-type, and from ADR-297 no-path-avoiding). It adds the `stated-conditions` condition. So does a `.neat/conditions.json` at the root of the head's working tree, with no flag (#1893): the two sources' conditions are joined when both apply, an empty list is refused rather than passed (the condition is `unknown` and its detail says what to fix), and an uncommitted file applies locally, with the output saying to commit it for the GitHub check ([`formal-proofs.md`](./formal-proofs.md) section 6). `--proof <file>` maps a condition's index to a Lean proof, tried only where NEAT's own proof fails, and needs `--conditions`. When the head has a `policy.json`, the gate adds `proven-policies` with no flag. It holds every policy whatever its action, and under ADR-297 a `block` policy Lean can't encode makes it `unknown`, except `compatibility`, `blast-radius` and `field-guard` rules, which are held heuristically until their Lean encodings land ([`formal-proofs.md`](./formal-proofs.md) section 7). Both are added only when they apply, are required once added, and are `unknown` (so the gate fails) when the proof can't run. When that is because Lean is missing, the detail reads `Lean toolchain unavailable: <reason>`. A missing `--conditions` or `--proof` file is a usage error. Both flags work in the ref form and the checkout form.

  On main, the gate reads the head's `.neat/conditions.json`: the committed file in the ref form, the working tree's in the checkout form (packages/core/src/gate-cli.ts:155, packages/core/src/formal/gate-providers.ts:26).
- **Output.** Without `--json`: a short human summary on stdout, one line per condition, then `passed.` or `did not pass`. With `--json`: one JSON object, the `GateRunRecord` `{ verdict, baseSha, headSha?, computedAt, sandbox?, proofs?, sessions?, testsSource? }`. `headSha` is absent when the head is the working tree, and the evidence sections carry what gate providers returned. Diagnostics go to stderr.
- **The run is stored** (ADR-282 decision 8). After printing, the ref form posts the run to the daemon this directory resolves to (`POST /gate/runs`, with the bearer that endpoint was resolved with), so `GET /gate/verdict` and the `gate_verdict` MCP tool can serve it. Posting is best-effort with a three-second timeout. A directory with no project, a daemon that isn't running, or a refusal prints one `run not stored` line on stderr and changes neither the output nor the exit code. The checkout form, the CI seam, posts nothing.
- **The checkout form.** When `--base` and `--head` name directories, the verb is neat-action's CI seam ([`no-regression-gate.md`](./no-regression-gate.md) section 1): both ceilings required, the bare verdict printed as JSON.

**Exit codes are its own.** It reaches no daemon, so it never exits `3`:

| Code | Meaning |
|---|---|
| `0` | the gate passed |
| `1` | the gate did not pass, including when the verdict could not be built |
| `2` | misuse: an unknown or repeated flag, a malformed value, a ref that does not resolve, no git repository, no default branch to fork from, or a checkout directory mixed with a ref |


### The scan guard: crash isolation, the time budget and `coverage` (#1821, #1822)

`neat security scan`, `neat security diff` and `neat gate` run under the scan guard. `neat security fix` doesn't, because it writes files.

- **Crash isolation.** The command runs as a worker process under a supervisor (`scan-supervisor.ts`). A native parser can abort the whole process with an assert in its C scanner, and no `try/catch` can catch that. Before a producer can hand a file to a parser, the worker records the file's content hash and path, synchronously (`scan-guard.ts`, through `loadSourceFiles`). If the worker dies on a signal (SIGABRT, SIGSEGV, SIGBUS, SIGILL, SIGFPE), the supervisor adds the last recorded file's content hash to a skip list and starts the worker again, up to 5 restarts.
  - A file is skipped by its content, so the same file in a diff's base and head, or in a fresh temp checkout, is skipped too.
  - The worker's stdout is passed through only from an attempt that exited normally. A worker killed by any other signal (SIGKILL, SIGTERM, an OOM kill) passes nothing through and exits `1`.
  - SIGTERM and SIGINT sent to the supervisor are forwarded to the worker, and the supervisor's temp directory is removed before it exits on them.
  - A worker that crashes with no file recorded, crashes again on a file already skipped, or passes the restart limit fails closed: stderr names what happened, and the exit code is `1`.
  - `NEAT_SCAN_SUPERVISE=0` runs the command in-process, without isolation.
  - The worker's `TMPDIR`, and `TEMP` and `TMP` for Windows, point inside the supervisor's temp directory, so the temp checkouts a crashed attempt leaves behind (its own cleanup never ran) are swept before the next attempt and when the supervisor finishes.
  - Dependency code loaded from installed packages isn't read through `loadSourceFiles`, so a crash there isn't isolated yet.
- **The time budget.** `--budget <seconds>` (`0` for none), else `NEAT_SCAN_BUDGET_SECONDS`, else **900 seconds (15 minutes)**, the default Deniz ruled on 2026-11-30.
  - The deadline is fixed once, when the command starts, so restarts share it.
  - Past it, `loadSourceFiles` hands the remaining phases no files, so the command finishes with what it has rather than running unbounded. The first phase cut short is recorded.
  - Phases that don't read source through `loadSourceFiles` (the dependency inventory among them) still run.
  - A malformed `--budget`, or one with no value (a trailing `--budget`, `--budget` followed by another flag, an empty `--budget=`), is a usage error, exit `2`. `--budget N` and `--budget=N` are both accepted, by every guarded command.
- **`coverage`** (`ScanCoverage`, `@neat.is/types` `coverage.ts`) is on the scan result, the diff result and the gate verdict: `{ complete, skippedFiles?: [{ path, reason: 'native-abort' }], budget?: { limitMs, stoppedInPhase } }`.
  - `complete` is false when a file was skipped or the budget ran out.
  - A path is relative to the repository the file sits in (the nearest `.git`), never the cwd. A file in a diff's or gate's temp checkout is reported under the subdirectory the checkout came from, so it reads the same as the working tree's copy. With no repository, it falls back to the cwd, then to the absolute path.
  - A file skipped on a restart stays listed even when the budget stops the walk before that file comes round again.
  - Incomplete coverage also prints one `coverage incomplete: …` line on stderr, and a line in the human output.
  - It is a note: it never changes a scan's or diff's exit code (ADR-282 decision 3). A gate the budget cut short decides its conditions from what it read (Deniz, 2026-11-30), with one exception, `security`: whenever the budget ran out, a passing `security` is reported `unknown` instead, which fails the gate. A `security` fail stands, because what was read found it (Deniz, 2026-12-01).

## `neat recon`: run Recon for this change, and wait for its verdict in CI (#1992)

`neat recon [--wait [--timeout <minutes>]] [--local] [--base <ref>] [--scope blast-radius|full] [--trigger <kind>] [--json]` runs Recon for the commit in front of it and exits with its verdict, so a CI job can block on it. It's a config-style command like `gate` and `security`: it parses its own argv, stays off the locked allowlist, and owns its exit codes. Scoped on #1992 and ruled by the orchestrator, 2026-12-13 (decisions 1b, 2a, 3a, 4a, 5a).

- **Hosted or local.** One owner decides it: the shared "run Recon here" module J1 defines for `recon_run` (`packages/core/src/recon-run.ts`, [`mcp-tools.md`](./mcp-tools.md), the Recon tools). `neat recon` never decides it itself. A project counts as connected when the environment carries the control-plane credentials (`NEAT_CP_URL` and `NEAT_API_KEY`, the project from `NEAT_CP_PROJECT_ID` or the only one on `GET /me`), or when its ADR-273 binding is `hosted` ([`neat project`](#neat-project--this-machines-binding-to-a-project-adr-273)). CI usually has the credentials and no project registry, which is why the environment counts. `--local` forces the local path whatever the project is bound to.
- **Hosted.**
  - **The subject** comes from `recon-run.ts`'s shared `readSubject(dir)`: `{ owner, name, commit, clean, pushed, subjectDigest }`. The CLI, the daemon's routes and the hook all judge "clean" with that one function ([`rest-api.md`](./rest-api.md), the Recon run routes). The CLI calls it on its own checkout and needs no daemon, because CI has none.
  - **A dirty working tree is refused** with exit `2`: "commit and push first, or run with `--local`". So is a `HEAD` the remote doesn't have. A hosted run checks out a commit, and a verdict for a commit that isn't what's on disk would mislead.
  - **The base commit** (neat-infra recon-runs.md rule 1). It's `--base <ref>`, resolved to a full SHA. Without that, in a GitHub pull request workflow (`GITHUB_BASE_REF` set), it's the merge base of `HEAD` and `origin/<GITHUB_BASE_REF>`. Other CIs pass `--base`. A `pull-request` or `push` run with no base that resolves is refused with exit `2`. An `agent` run sends none.
  - **A pull request run is keyed on the pull request's head, never GitHub's merge commit** (ruled by the orchestrator, 2026-12-13). The check a run feeds is keyed on the head commit, and `actions/checkout` checks out a synthetic merge commit by default. So when `GITHUB_EVENT_PATH` holds a `pull_request` event whose `pull_request.head.sha` isn't `HEAD`, the run is refused with exit `2`, naming `ref: ${{ github.event.pull_request.head.sha }}`. A shallow clone with no merge base with `origin/<GITHUB_BASE_REF>` is refused with exit `2`, naming `fetch-depth: 0`. `--help` shows both settings.
  - **A wait that runs out** prints the run with `verdict: unknown` and `reason: budget`. A `429`'s `Retry-After` is honoured, but never waits past the deadline.
  - It starts the run with the run API's start body and nothing else (neat-infra `docs/hosting/recon-api.md`): `{ owner, name, commit, baseCommit?, scope, trigger: { kind } }`. No source, diff, path or file hash leaves the machine. `--scope` defaults to `blast-radius`, and to `full` for a publish or deploy (below). `--trigger` passes `trigger.kind` through and is never checked here: which kinds a project key may name is neat-infra #498's, and a refusal comes back as the control plane's error. It defaults to `agent` outside CI. When `CI` is set, it's `pull-request` if `GITHUB_BASE_REF` is set, else `push`, so the run page doesn't label a CI run as an agent's.
  - **Without `--wait`** it prints the run id and exits `4`: started, no verdict yet. It never exits `0`, so a CI step that forgot `--wait` can't go green by accident, and a script that only starts a run checks for `4`.
  - **With `--wait`** it polls the run until it is `completed` or `cancelled`. It honours `Retry-After` on a `429` and keeps polling through a `503`. It stops at the timeout: the run's own budget, 30 minutes (#1932 ruling 3), plus 5, or `--timeout <minutes>`. For a publish or deploy it is 65 minutes, because a hosted run of the full suite has 60. Past it, the verdict is `unknown` with "no verdict in time", and the run is left alone.
  - **A publish or a deploy asks its own question** (neat#2587). With `--trigger publish` or `--trigger deploy` on the hosted path, the exit code comes from the control plane's verdict read asked with `for=publish` or `for=deploy`, not from the run alone:
    - It asks at `full` scope, whatever run it joins. `--scope blast-radius` with either trigger is misuse on the hosted path, exit `2`.
    - It asks before it starts anything. A pass that still counts, or an override in force, answers at once. Anything else starts or joins the run, and the question is asked again when the run finishes. That includes a pass too old to count (`expired`): the answer is about the newest finished attempt, so a re-run already going is joined and waited for. With no re-run going, starting joins the old finished run, the answer is still `expired`, and it exits `1` and says to re-run it from Recon's page. With `--wait` it is also asked at each poll, so an override made meanwhile isn't left waiting.
    - `0` only when the answer is `passed` and doesn't block, or when it carries an override and doesn't block. Under an override it prints "Overridden by an owner or admin. Recon did not pass", unless the pass itself counts. An answer that can't be read is never a pass, and an override is never inferred.
    - With `--json` the view also carries `ship`: `{ for, verdict, blocks, override? }`, the answer as the control plane gave it, and the view's `blocks` is that answer's.
    - No other trigger asks it, so an override or a pass's age never changes what a pull request or a push job exits with. `--local` has no such question: it always runs afresh.
- **Local.** `neat gate --sandbox` in this checkout, in the user's Docker (ADR-286, [`sandbox-qa.md`](./sandbox-qa.md)), run in-process the way `neat gate` runs, with no daemon. It's synchronous, so it always waits, with or without `--wait`. The run is stored the way `neat gate`'s ref form stores it, best-effort, with `GateRunRecord.subject` `{ owner, name, commit, subjectDigest, scope }` from the same `readSubject`, so a later verdict lookup matches it. Its scope is `full` whatever `--scope` asked, as J1's local runs record it ([`rest-api.md`](./rest-api.md), the Recon run routes), until D4's selection reaches `gate --sandbox`. Without Docker every sandboxed condition is `unknown`, so the verdict is `unknown` (fail-closed, as `neat gate` is).
- **One verdict shape for both paths** (#1991 ruling): `ReconRunView` ([`mcp-tools.md`](./mcp-tools.md), the Recon tools), with the verdict per neat-infra recon-runs.md rule 7. Without `--json`: one line with where it ran, the run id, the verdict and its reason, then one line per condition that didn't pass, and one per pass that checked nothing (`empty`, its plain words, [`no-regression-gate.md`](./no-regression-gate.md) section 5). With `--json`: the `ReconRunView` alone on stdout. Diagnostics go to stderr.

**Exit codes are its own.** Every code except `0` fails a CI job, so a job never passes on a verdict it didn't get:

| Code | Meaning |
|---|---|
| `0` | Recon passed. For `--trigger publish` or `deploy`: the pass still counts, or an owner's or admin's override is in force |
| `1` | Recon failed, or is `unknown` (hosted Recon unavailable included), or the run was cancelled, or no verdict came in time; also a control-plane `4xx` not listed below, with its message on stderr |
| `2` | misuse or set-up: an unknown or repeated flag, a malformed value, no git repository, a dirty working tree, an unpushed `HEAD` or no base for a `pull-request` or `push` run on the hosted path, `--timeout` without `--wait`, or a control-plane `404` (the repository isn't bound to the project) |
| `3` | the control plane can't be reached, refuses the credentials, or isn't running (connection refused, a timeout, a `401`, a `409` for a tenant that isn't running), so CI can tell "NEAT was down" from "the change didn't pass" |
| `4` | hosted without `--wait`: the run started, and there's no verdict yet. The run id is on stdout |

## `neat attach go`: attach to a running Go service with no source edit (ADR-290)

`neat attach go (--exe <path> | --pid <n>) [--service <dir>]` runs OpenTelemetry Go automatic instrumentation (eBPF) against a Go service's built binary, so its HTTP and `database/sql` traffic reaches the daemon with no change to the source. Like `security` and `gate`, it is a config-style command: it parses its own argv and stays off the locked allowlist.

- **The target.** `--exe` names the binary the service runs as. The instrumenter waits for a process running it and attaches when one starts. `--pid` attaches to one running process instead. Exactly one of the two is given.
- **The service.** `--service` is the Go service's directory, by default the working directory. The service name and the endpoint come from that directory's `.env.neat`, which the bare run writes (`sdk-install.md`), so spans arrive under the extracted service's name. A directory with no `.env.neat` is a usage error that names the bare run.
- **The binary.** The pinned `otel-go-instrumentation` release is fetched by digest on first use, sha256-checked and kept under `NEAT_HOME`. A one-line notice with the download size goes to stderr before it downloads.
- **Privilege.** eBPF needs root. Without it the verb attaches nothing and prints the same command prefixed with `sudo`. On anything but Linux it attaches nothing and says Go runtime attach needs Linux, naming `neat --source-edit` as the in-source alternative.
- **Lifetime.** It runs in the foreground until the target exits or the verb is interrupted, and passes the instrumenter's own diagnostics through on stderr.

| Code | Meaning |
|---|---|
| `0` | the target exited, or the verb was interrupted, after attaching |
| `1` | the instrumenter could not be fetched or exited with an error |
| `2` | misuse: neither or both of `--exe` and `--pid`, a missing `.env.neat`, an unknown flag |
| `4` | not attachable here: not Linux, or not root |

## No demo-name hardcoding

Same rule as MCP (cross-cutting rule 8). `--help` examples reference real-shape ids (`service:<name>`, `database:<engine>:<host>`) without committing to specific demo names.

## `--help` is binding documentation

Each verb's `--help` lists args, flags, exit codes, and one example invocation. `neat --help` lists every verb (lifecycle + query) in one block. `--help` text is treated as part of the contract surface: drift between contract and `--help` is a regression.

`-h` / `--help` anywhere on a command's line prints **that command's** usage when it has one (`connector` and its subcommands, `connect`, `doctor`, `debug`, `project`, `up`, `login`, `logout`, `hooks`, and the agent-install verbs), exiting 0 before any side effect. A command without its own usage, `neat --help` itself, and a `--help` that would otherwise reach a positional argument (`init --help`) print the global screen. Per-command usage that `--help` can't reach is a regression.

On main, `security` and each agent-install verb also print their own usage (the `OWN_HELP` set, packages/core/src/cli.ts:1044).

## Authority

`packages/core/src/cli.ts` extends to dispatch the new verbs. New file `packages/core/src/cli-verbs.ts` for the handlers if the surface gets large. REST client at `packages/core/src/cli-client.ts`, shared with `packages/mcp/src/client.ts`.

On main, `cli-verbs.ts` exists, and each config family has its own module (`connector-cli.ts`, `doctor-cli.ts`, `up-cli.ts`, `login-cli.ts`, `project-cli.ts`, `claude-cli.ts`, `hooks-cli.ts`, `codex-cli.ts`, `editors-cli.ts`, `security-cli.ts`, `gate-cli.ts`, `welcome.ts`). The MCP client is a separate module (packages/mcp/src/client.ts:1).

## Enforcement

`it.todo` for v0.2.8 #23. Regression tests cover: every verb registered, REST-only data path, exit-code branching, `--json` shape matches the three-part schema, `--project` propagation matches ADR-026.

Full rationale: [ADR-050](../decisions.md).
