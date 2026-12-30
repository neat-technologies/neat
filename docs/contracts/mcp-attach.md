---
name: mcp-attach
description: The base attach over MCP. Three tools on the local stdio MCP server (neat_attach_dry_run, neat_attach_apply, neat_attach_rollback) run the same attachment the CLI runs, in the server's own process, on the machine the server runs on. A dry-run writes nothing and returns a plan id; apply needs that id and records what it changes outside the repo; rollback puts the repo back. Never served over HTTP, never reachable through the hosted relay, never `--source-edit`.
governs:
  - "packages/mcp/src/tools/attach.ts"
  - "packages/core/src/installers/attach.ts"
  - "packages/core/src/installers/apply.ts"
adr: [ADR-305, ADR-232, ADR-322, ADR-335, ADR-047, ADR-186, ADR-290, ADR-296, ADR-081]
enforcement: [lint, review]
---

# Base attach over MCP

NEAT's base instrumentation is by attachment (ADR-232, ADR-322, [`sdk-install.md`](./sdk-install.md)): add the language's register dependency, put it on the app's own start command or framework hook, write `.env.neat`, run the package manager. The CLI runs it (`neat <path>`, `neat init --apply`, `neat sync`). This contract puts the same attach behind three MCP tools, so an agent can instrument the repo it is working in, and says where those tools may and may not run.

## 1. Three tools, one family

`neat_attach_dry_run`, `neat_attach_apply` and `neat_attach_rollback` form the `attach` family in `session-surface.ts`. They are separate tools, not one tool with a mode, so a client's per-tool permission can allow the dry-run and still ask before an apply or a rollback.

The family is on by default on the stdio server. It is never registered over the HTTP transport (ADR-296), whatever `NEAT_MCP_TOOLS` says, `all` included. Over HTTP the server's disk is not the caller's, and unlike the extend family there is no switch that turns these tools on there.

## 2. They run in the MCP server's process, on the server's machine

The tools call no daemon route and no control-plane route. They read and write the local filesystem and spawn the local package manager from the MCP server's own process, through `@neat.is/core/installers/attach`. They work the same whether the server's graph tools talk to a local daemon or to hosted NEAT: the attach is always on the machine the stdio server runs on, which is the developer's.

The tools reuse the CLI's attach code and nothing else: `planAttach` builds each service's plan with the same installer `plan` the CLI calls, renders it with the same `renderPatch`, and `applyAttach` runs the same `applyInstallersOver` the orchestrator and `neat sync` run (moved into `installers/apply.ts` so a surface can import it without importing an entry point). Both plan through `planOptionsOver`, so the service names and the repository root a dry-run plans with are the ones the apply uses. There is no second attach implementation.

**Where the attach code comes from.** `@neat.is/mcp` installs no engine ([`mcp-tools.md`](./mcp-tools.md), "Hosting the surface in another process"), and the attach reads source with native parsers that can't be bundled. So the tools import `@neat.is/core/installers/attach` when one is called, never at start, from a `@neat.is/core` installed beside the server. The `neat.is` package has one, so its `neat-mcp` command runs these tools. A server started as `npx -y @neat.is/mcp` has none: each tool then writes nothing and names `npx neat.is <path>` and `npx -y -p neat.is neat-mcp`. Which command the client configs should name is open (ADR-305).

## 3. Attachment only

`sourceEdit` is never set from these tools, and no input can set it. The attach writes what `sdk-install.md` lets an attachment write and nothing else: dependencies in manifests, the start path (ADR-322: `package.json` scripts, `Procfile`, `Dockerfile`, Nx targets, a Go build line, `.neat/services.json`), a framework's hook and its config entry (ADR-335), `.env.neat` and the files an installer generates. It runs the JavaScript package manager, and a uv or Poetry project's own lock tool. Every one of those files is in the dry-run, in the record and in the rollback. A service with no start the preload can go on is skipped, with the reason. It does not extract, register the project, write `.neat/project.json` or `.gitignore`, or start a daemon; those stay with `neat <path>` and `neat init`.

Per language, exactly what the CLI does by attachment:

- **JavaScript / TypeScript:** `@neat.is/otel-node` (plus any instrumentation outside the auto bundle) in `package.json`, the preload on the start commands or the Next.js hook, `.env.neat` (with `NODE_OPTIONS` only when a start is left unplaced), then `<pm> install` where the lockfile lives.
- **Python:** `neat-otel` and the OTel SDK in `requirements.txt` or `pyproject.toml`, and the start commands wrapped. `uv lock` or `poetry lock` runs where a lockfile governs the manifest; the install command is named, not run.
- **Go:** the `go build` line where NEAT can place it (ADR-322), else `.env.neat` only. The eBPF attach itself (`sudo neat attach go`, ADR-290) needs root on Linux, so the tool names the command and never runs it.
- **Ruby, PHP:** the manifest edit and the generated initializer or bootstrap the installer writes; `bundle install` / `composer install` and PHP's PECL step are named, not run (ADR-186).

## 4. The dry-run writes nothing

`neat_attach_dry_run` writes no file. It spawns nothing but a Python lock tool's `--version` (is it on PATH), and asks npm or PyPI only whether NEAT's own packages are served. It returns, for the directory it was given:

- the services found and, per service, what will happen (instrument, already instrumented, skipped and why);
- every file it would change or create, by path;
- the plan itself, as `renderPatch` renders it for `neat init --dry-run`;
- each package-manager and lock command it would run and the directory it would run in, and each command it would only name;
- each installer warning, such as an older `.env.neat` it keeps;
- a **plan id**: a sha256 over the plans and the current bytes of every file the plan would touch.

## 5. Apply runs only the plan that was shown

`neat_attach_apply` takes the plan id. It plans again and refuses, writing nothing, when the id no longer matches, so the agent cannot apply something other than what the dry-run showed, and a file changed in between forces a fresh dry-run. With nothing to do it says so and writes nothing.

Before it writes, apply records, for every file the plan touches, whether it existed and its bytes, plus which lockfiles existed in each directory where a package manager will run, and the sha256 of each lockfile a Python lock tool will update. The record goes to `<NEAT_HOME>/attach/<sha256 of the directory>/<apply id>.json` (`NEAT_HOME` defaults to `~/.neat`), mode `0600`, outside the repo, so the repo's diff is only the attach itself. After the attach it records the sha256 each touched file ended with. NEAT never writes lockfile bytes; the package manager updates the lockfile (`sdk-install.md`, lockfiles never touched).

An installer that fails restores its own files and is counted. When no service was attached, the apply is a failure and the repo is as it was; when some were, the answer says how many of how many and names each failure.

The answer names the files written, the package-manager runs and their exit codes, the commands left for the developer, and how the app picks the attach up, in the CLI's own words (`startPathNextSteps`): the start commands that carry the preload, and what to load for a start left unplaced.

## 6. Rollback puts the repo back

`neat_attach_rollback` undoes the newest apply not yet rolled back for the directory (or the one an apply id names). It refuses, changing nothing, when any file the apply touched no longer has the bytes the apply left, and names those files, so it never overwrites the developer's later edits. Otherwise it:

1. restores each touched file's recorded bytes, and removes each file the apply created;
2. re-runs the same package-manager command in the same directory, so the lockfile and installed packages follow the restored manifest. Where that directory had no lockfile before the apply, re-running would only make one again, so it runs nothing and names the lockfile the apply's install created: NEAT never writes or removes a lockfile (ADR-046), and the developer decides whether to keep it;
3. re-runs a Python project's lock tool in the same way, and says so when the lockfile did not come back to its bytes (a locker may keep a version it moved), since NEAT does not write lockfile bytes;
4. marks the record rolled back, so a second rollback reports there is nothing to undo.

Installed packages outside the repo's tracked files (for example `node_modules`) are left as the package manager leaves them, and the answer says so.

## 7. Which directory

Each tool takes an optional absolute `path`. Without one it is the nearest directory at or above the server's working directory that holds `.neat/project.json`, else the working directory. A path that is not an existing directory, the filesystem root, or the home directory itself is refused. `NEAT_PROJECT` in `.env.neat` is the name in `.neat/project.json`, else the directory's basename.

## 8. Hosted: the agent attaches locally and the relay never writes a repo

A project bound to hosted NEAT is attached the same way: the stdio server runs on the developer's machine and writes the developer's checkout. The tools never read, write or ask for an OTLP token or ingest URL. For spans to reach a hosted project, the answer tells the developer to set `OTEL_EXPORTER_OTLP_ENDPOINT` to the project's ingest URL and `NEAT_OTEL_TOKEN` in the app's environment, which the preload reads ahead of `.env.neat` (`packages/otel-node/src/env.ts`).

The hosted agent relay (neat-infra, INFRA-ADR-026) carries no attach: these tools make no daemon call, so nothing of theirs reaches it, and no daemon or control-plane route exists that runs an attach or writes a customer's repo. Adding one is a change to this contract and to the relay's, and is Deniz's ruling. The extend family stays off the relay, as INFRA-ADR-026 ruled.

## 9. Output

Every answer routes through `formatToolResponse`. Installer and orchestrator messages are collected into the answer through the logger `applyAttach` takes, never written to stdout, which carries the MCP protocol on stdio. The footer is `n/a · n/a`: an attach is a change to the repo, not a graph claim.

## Enforcement

`packages/mcp/test/attach-tools.test.ts` covers the dry-run writing nothing, apply refusing a stale plan id, apply and rollback leaving a fixture byte-identical, rollback refusing after a later edit, and the family's absence over HTTP. `packages/core/test/installers-attach.test.ts` covers the plan id, the record and the lockfile rule. `scripts/check-layers.mjs` holds the import direction: the MCP surface imports the tooling layer, never the orchestrator.

Full rationale: [ADR-305](../decisions.md#adr-305-an-mcp-agent-runs-neats-base-attach-on-its-own-machine-through-three-local-tools).
