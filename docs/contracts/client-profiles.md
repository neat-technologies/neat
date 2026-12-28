---
name: client-profiles
description: One profile — { endpoint, authToken? } — is how every NEAT client (GUI, CLI, MCP) reaches a daemon. Talk to the daemon at its root (ADR-096). Resolution precedence is explicit-profile → NEAT_CORE_URL override → local daemon discovery → sole running daemon (CLI and MCP) → loopback. Reads are profile-routable to any endpoint including hosted; local mutations stay local. The profile source is the only local↔hosted swap point.
governs:
  - "packages/core/src/cli-client.ts"
  - "packages/core/src/cli.ts"
  - "packages/mcp/src/base-url.ts"
adr: [ADR-102, ADR-101, ADR-096, ADR-073, ADR-241, ADR-259, ADR-273, ADR-289]
enforcement: [lint, review]
---

# Client profile contract

Every NEAT client (the GUI, the `neat` CLI, the `neat-mcp` server) reaches a daemon through one **profile**. A profile is how a client answers "which NEAT am I talking to," and it is the same shape and the same code path whether the daemon is a local per-project daemon or a hosted one. This is the canonical local↔hosted seam (ADR-102), generalizing the web profile of ADR-101 to every client.

## 1. Profile = `{ endpoint, authToken? }`

A profile is exactly two fields: the daemon's REST `endpoint` and an optional bearer `authToken`. A client's API base **is** the selected profile's `endpoint`. No client branches on local-vs-hosted; the difference is carried entirely by the profile's values: a loopback endpoint with no token, or a hosted endpoint with one.

## 2. Talk to the daemon at its root

A daemon serves its one project at the REST root (`GET /graph`, not `/projects/:name/graph`) per the project-daemon contract (ADR-096). A profile `endpoint` is therefore a daemon **root**; the project *is* the daemon, and its name is only the profile's label.

The CLI's `/projects/:name` prefix (`cli-client.ts` `projectPath`, cross-cutting rule 7 / ADR-026) is the pre-ADR-096 dual-mount path; it reconciles to root-addressing as the daemon refactor lands. New client code targets the profile endpoint root.

## 3. Resolution precedence (CLI + MCP)

> **Superseded by ADR-273 for target resolution.** The project-scoped resolution in [`project-identity.md`](./project-identity.md) §3–§4 replaces the table below once the resolution rewrite ships. Two rows change meaning: **level 3** (the persisted `active` profile) no longer routes anything (being logged in supplies credentials for hosted-bound projects only) and **level 4b** (the sole running daemon) is retired in favour of an error that names the running daemons. Levels 1–2 (an explicit profile, the env pin) survive as project-identity level 1. The table stays as the description of `NEAT_LEGACY_ROUTING=1` (project-identity §7) for one minor release.

On main, the ADR-273 resolution has shipped: the CLI resolves through `project-resolve.ts` and the MCP server through `resolveServerTarget` (packages/mcp/src/base-url.ts:300). The table below is the `NEAT_LEGACY_ROUTING=1` chain (`resolveBaseUrlWithSource`, base-url.ts:187).

A client with no explicit selection resolves its profile in this order, falling through on each miss. This extends the existing `NEAT_CORE_URL → daemon.json → loopback` chain (`mcp/base-url.ts`) with profile selection on top, keeping the primitives:

| # | Source | Yields |
|---|--------|--------|
| 1 | `--profile <name>` (CLI) / `NEAT_PROFILE` (env) | the named profile from the per-user store (§4) |
| 2 | `NEAT_CORE_URL` (+ `NEAT_AUTH_TOKEN`); `NEAT_API_URL` honored as alias | an ad-hoc unnamed profile: the explicit pin the hosted/prod substrate uses |
| 3 | the store's persisted `active` profile (§4) | the default `neat login` sets: a named profile carrying its token |
| 4 | the local project's daemon: both CLI and MCP use the registered project the cwd sits in (own path or nearest ancestor), then its machine-wide discovery record; MCP falls back to the nearest `neat-out/daemon.json` only when the registry has no cwd entry | `{ endpoint: http://localhost:<ports.rest> }`, no token: the local project daemon |
| 4b | the cwd names no registered project (and, for MCP, no `neat-out/daemon.json` above it) and **exactly one** local daemon is running (#1381, ADR-259) | `{ endpoint: http://localhost:<ports.rest> }`, no token: the sole running daemon |
| 5 | none of the above | `{ endpoint: http://localhost:8080 }`: loopback default |

An explicit `--profile` / `NEAT_PROFILE` (level 1) names a profile and always wins; naming one the store doesn't have is an error, not a fall-through: an explicit selection of a missing endpoint is reported, never silently swapped (§5). An env pin (level 2) is next (the fixed `NEAT_CORE_URL` the hosted/prod substrate and CI set) so it overrides a stored default. The persisted `active` pointer (level 3) is the login default: `neat login` connects the machine and sets `active`, and a bare client resolves there: above local daemon discovery, so once logged in the CLI and MCP read from the hosted daemon until the user switches profiles or logs out. A machine that never logged in has no `active` and falls straight through to local discovery, unchanged.

Level 4 is where the working directory enters. Both clients take the project the cwd belongs to from the machine registry and read that project's discovery record. MCP retains the `daemon.json` walk for directories with no registry entry. A registered project whose discovery record is missing falls to loopback, so a stale `daemon.json` cannot redirect it. The cwd never reaches past level 4: it selects a local daemon and names a local project, and is not sent to an endpoint chosen at levels 1–3, whose project names are not this machine's.

Level 4b (CLI) catches the gap level 4 leaves. A verb run from a directory that is not a registered project (a scratch copy, a sibling repo) resolves no project, and under level 4 alone would fall to loopback `:8080` even when the project's daemon is on another port (#1381). When exactly one local daemon is running, the CLI resolves to it; zero or several live daemons fall through to loopback, where the verb surfaces an actionable hint (run from the project directory, pass `--project`, or set `NEAT_API_URL`). `neat sync` resolves through this same chain. MCP takes level 4b too (ADR-259), after its `daemon.json` walk. The walk only covers a directory inside a project tree; an agent harness that starts the MCP server from a scratch or workspace directory has neither a registry entry nor a `daemon.json` above it, and fell to loopback `:8080` while the project's daemon ran on `:8098`, so every tool call failed. With zero or several live daemons it still falls to loopback, and the tool result names the running daemons and the fix (mcp-tools.md).

**Installers write no address (ADR-321, superseding ADR-259's installer decision).** `neat skill --apply`, `neat claude install` and `neat codex` write `mcpServers.neat` (Codex: `[mcp_servers.neat]`) with no `NEAT_CORE_URL`. The MCP server serves the project its session starts in: it resolves from `CLAUDE_PROJECT_DIR` when the client sets it, else its working directory (project-identity.md §3). A user-level entry that pinned an address sent every repository on the machine to one project's daemon (neat#2278). The env carries `NEAT_MCP_ENV=installer`, NEAT's marker, plus `NEAT_AUTH_TOKEN` when the installing shell carries one; a local daemon records no token, so none is invented. A re-run keeps every env key the user added, removes a `NEAT_CORE_URL` or `NEAT_API_URL` an earlier NEAT wrote, and keeps one the user set. Without the marker, a pin counts as NEAT's only when it is loopback `http`, with no path, on `8080` or on a REST port a NEAT daemon has recorded on this machine. `NEAT_CORE_URL` stays an explicit override the user sets. The shipped snippet (`claude_code_config.json`, the plugin's `.mcp.json`) pins no address.

On main, the env is `migrateNeatEnv` (packages/core/src/mcp-entry-env.ts), written by `writeClaudeMcpEntry` (packages/core/src/cli.ts) and `codexNeatEntry` (packages/core/src/codex-cli.ts), and the server's directory is `projectDirOf` (packages/mcp/src/base-url.ts).

Resolution never throws below level 1: a missing, malformed, or `status:"stopped"` daemon record (or an `active` pointer naming a profile that isn't there) falls through to the next level. The hosted dashboard resolves the same profile shape in the hosted-web repo (ADR-101): choose a profile, then talk to its endpoint.

## 4. Named profiles are a client address book, not a daemon registry

Named profiles persist in `~/.neat/profiles.json`: a per-user list of the remote NEATs this machine talks to. It is a **client** config:

On main, the store is built (packages/core/src/profiles.ts:1), and a read warns when the file's mode is looser than `0600`.

- Daemons never read it and never coordinate through it.
- It is not a rendezvous; losing or rebuilding it costs convenience, not correctness.
- It does not reintroduce the shared coordination registry ADR-096 leaves behind. That rule governs how daemons coordinate; a client's address book is orthogonal.

Each entry is `{ name, endpoint, authToken? }`. The token may be stored or sourced from the environment / a secret store: and is never written to a snapshot or a graph (cross-cutting rule 13 in spirit). A top-level `active` names the profile a bare client selects when no `--profile` / `NEAT_PROFILE` flag and no `NEAT_CORE_URL` pin is set (§3 level 3): the persisted default `neat login` writes when it connects this machine to a hosted NEAT. It is a pointer by name: removing its target clears it, so the file never carries a dangling `active` and a client falls through to local discovery rather than a stale endpoint. The file is written mode `0600`: the `authToken` is a bearer at rest.

## 5. Remote mode — reads route, local mutations stay local

| Surface | Mode | Why |
|---|---|---|
| Read/query verbs (`root-cause`, `blast-radius`, `dependencies`, `observed-dependencies`, `incidents`, `search`, `diff`, `stale-edges`, `policies`, `divergences`) and the read MCP tools | **profile-routable** | REST GET/POST against a daemon: works against any endpoint, including a hosted one with a bearer. This is "run OBSERVED queries against hosted NEAT from the terminal / point an agent at hosted." |
| `neat init`, `neat watch`, the bare-`<path>` orchestrator, the `/neat extend` operative tools, the SDK installers | **local-only** | They mutate the local filesystem and spawn or instrument a local daemon. They ignore a remote profile and never silently target one. |
| `neat sync --to <url\|profile>` | **deliberate remote write** | The one write that crosses to a remote daemon: pushes a freshly extracted snapshot (ADR-074). `--to` may name a profile. It resolves the target project from the daemon rather than the local directory name: a hosted tenant daemon hosts exactly one project (`GET /projects` marks it `hostedHere: true`), and the snapshot lands under that name, so the local repo need not be named the same as the hosted project. When `GET /projects` is unreachable or reports no `hostedHere` entry it falls back to the local project name, keeping local/self-host sync unchanged. |

A read verb run against an unreachable profile exits `3` (daemon not reachable), the same as local ([`cli-surface.md`](./cli-surface.md)). A profile-routable surface targets the selected endpoint only: a stale or dead profile is reported, never silently swapped for a different endpoint.

## 6. Auth is per-profile and single-sourced

The bearer travels as `Authorization: Bearer <token>` on REST and SSE; OTel exporters send the same header (ADR-073). Every read site reads the token from the one resolver (`resolveAuthToken`), so a new client call site cannot quietly skip auth. A loopback local profile omits the token: a loopback daemon stays reachable without one; a hosted profile carries it.

## 7. The profile source is the only local↔hosted swap point

> Since ADR-273 the swap point is the **project's binding** (`.neat/binding.json`), resolved per command; the profile store supplies the endpoint and bearer for a hosted binding's `org`, and nothing else.

- **Local:** enumerate per-project daemon discovery, `neat-out/daemon.json` for the cwd project (CLI/MCP), the machine-wide running-list for the GUI switcher, one profile per running daemon.

  Superseded by ADR-289 for the GUI switcher: there is no local GUI.
- **Hosted (additive, later):** the platform's project list, each entry an `{ endpoint, authToken }`.

Same clients, same resolution, same request code. Hosted adds a source and a token; it does not fork the client. Building every client to this contract is what lets hosted hook in with no rewrite.

## Authority

`packages/core/src/cli-client.ts` (the shared REST helper + `resolveAuthToken`) and `packages/core/src/cli.ts` (profile selection / `--profile`) for the CLI; `packages/mcp/src/base-url.ts` for the MCP server. The hosted GUI resolves the same profile shape in the hosted-web repo (ADR-101); the local web UI was removed in 0.13.0 (ADR-289). The per-user store at `~/.neat/profiles.json`. The CLI client and the MCP client share one REST helper module: one endpoint surface, two consumers.

On main, the MCP server has its own REST client (packages/mcp/src/client.ts:1) and does not import `cli-client.ts`.

## Enforcement

`it.todo` until the implementation wave. Regression tests cover: the four-level precedence and fall-through; reads route to the selected endpoint and never swap on failure; local-only verbs ignore a remote profile; the bearer is attached from the single resolver on every routed read; `~/.neat/profiles.json` is read by clients only: no daemon code path reads it.

On main, the profile store has tests (packages/core/test/profiles.test.ts).

Full rationale: [ADR-102](../decisions.md#adr-102--one-profile-seam-for-every-client-gui--cli--mcp-and-remote-mode).
