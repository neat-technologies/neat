---
name: init
description: neat init is one-time registration. Discovery before mutation. Patch-by-default; --apply opt-in. Lockfiles never touched. Idempotent. init and install are one command.
governs:
  - "packages/core/src/cli.ts"
  - "packages/core/src/installers/**"
  - "packages/core/src/registry.ts"
adr: [ADR-046, ADR-026, ADR-027, ADR-273]
enforcement: [lint, review]
---

# `neat init` contract

The first of four v0.2.5 distribution-layer contracts. Sibling contracts: [`sdk-install.md`](./sdk-install.md), [`project-registry.md`](./project-registry.md), [`daemon.md`](./daemon.md).

## One-time registration

`neat init [path]` is the install moment (the path defaults to the current directory). Like `brew install` followed by `claude init`. Re-running is idempotent but the user's mental model is install-once.

## What `init` does, in order

1. **Discover.** Walk `<path>` honoring `.gitignore` + `IGNORED_DIRS`. Identify services, languages, frameworks. Print a discovery report **before any file mutation.**
2. **Build initial graph.** Run static extraction (per [static-extraction.md](./static-extraction.md)). Write snapshot.
3. **Give the project its identity, then register it.** Write `<path>/.neat/project.json` with a freshly minted `projectId` (or keep the one already there), `<path>/.neat/binding.json` as `local` unless one exists, and `<path>/.neat/.gitignore` listing `binding.json` and `connectors.json` ([`project-identity.md`](./project-identity.md), ADR-273). Then index it in `~/.neat/registry.json` under that `projectId` (per [project-registry.md](./project-registry.md)).
4. **Generate SDK install patch** for every detected service (per [sdk-install.md](./sdk-install.md)).
5. **Apply or hold.** With `--apply`, the patch is applied directly. Without it, the patch is written to `neat.patch` for user review and `NEAT_INSTRUMENT.md` explains how to apply.
6. **Reload daemon.** If running (per [daemon.md](./daemon.md)), signal it to pick up the new project.

   On main, `init` sends the daemon no signal; a running daemon watches the registry directory and reloads (`packages/core/src/daemon.ts:1562-1592`), and `neatd reload` or SIGHUP does it by hand.

   On main, no `NEAT_INSTRUMENT.md` is written (`packages/core/src/cli.ts:806-821`).

   On main, `init` registers with `addProject`, which writes the legacy registry `~/.neat/projects.json`, keyed by name (`packages/core/src/registry.ts:715-755`). The projectId-keyed machine index `~/.neat/registry.json` (`packages/core/src/registry-index.ts`) is rebuilt from known paths.

   On main, `runInit` runs in this order: discovery and the report (`packages/core/src/cli.ts:677`); the SDK install plan, pure data (`:680`); with `--dry-run`, `neat.patch` and a stop (`:685-704`); extraction and the snapshot (`:720`), then the `neat-out/` entry in `.gitignore`; the project identity (`:735`); registration (`:750`); then the patch is applied or written (`:819`).

## Patch-by-default; `--apply` is opt-in

Init **never** modifies user code without explicit consent. The codemod path produces a patch file for review; only `--apply` runs the patch in-place. `--dry-run` prints without writing.

On main, `--dry-run` writes `neat.patch` and nothing else (`packages/core/src/cli.ts:685-704`); `--apply` with `--dry-run` exits 2 (`cli.ts:1350-1353`).

## What `init` doesn't touch by default

- Manifests (`package.json`, `requirements.txt`, `pyproject.toml`, `Gemfile`, `pom.xml`), only modified under `--apply`.
- Lockfiles, never modified directly. Post-`--apply` prints "run `npm install`" so user owns the lockfile commit.
- `.env` and config files, never modified.
- Running processes, never instrumented; SDK install only modifies start commands for next-process start.

## One service: `--only <dir>` (#2642)

`neat init --only <dir>` sets up one service in a monorepo. `<dir>` is relative to the scanned path. The whole repo is still discovered and extracted, so the graph stays whole and every service keeps its name. Only that service's install is planned and applied, so its own files are the only service files written. The other services' files, and the root `package.json`, are left as they are. NEAT's own project files at the root (`.neat/`, `neat-out/`, the `neat-out/` line in `.gitignore`) are written as on any run, and the repo's `.neat/services.json` gets only that service's entry. The lockfile is the user's install, as always. The run prints which services it left alone. A `<dir>` that is no discovered service exits 2 and lists the services there are, writing nothing.

## Discovery report

Lists what `init` will / won't do, what it found, what it skipped. Includes services + language + framework, files patched if `--apply`, target SDK package versions, runtime overhead estimate.

On main, the report (`printDiscoveryReport`, `packages/core/src/cli.ts:615-638`) lists the scan path, project name, mode, each service with its language and path, the languages seen, and where the install patch goes. It shows no frameworks, SDK versions or overhead estimate.

## Idempotency

Re-running on already-initialized: re-runs discovery, keeps the existing `projectId` and binding, refreshes the registry row, re-generates patch (skipping applied changes), re-builds snapshot. No double-install, no duplicate registry entries, and never a second identity for the same repo. Running `init` in a directory that was registered before ADR-273 (a legacy row) mints its identity and keeps its name: that is the one-time adoption.

## Project naming

`--project <name>` sets the display name; default is `<path>` basename. Names are not keys and may repeat across the machine (ADR-273): a second `api` is a second project with its own `projectId`, and `neat list` tells them apart by id and path. When the name is already used elsewhere, `init` says so and where, and carries on.

On main, a name already registered at a different path is refused: `addProject` throws `ProjectNameCollisionError` (`packages/core/src/registry.ts:719-724`), `init` exits 1 (`packages/core/src/cli.ts:756-762`), and a contract test holds that exit (`packages/core/test/audits/contracts.test.ts:3525`).

## `init` and `install` are one command

The audit's split is rejected. One command with `--apply` flag handles both.

## Authority

Owned by `packages/core/src/cli.ts`. Composes `extract/*`, `persist.ts`, `installers/`, `registry.ts`. Does **not** start the daemon: that's `neatd start`.

## Enforcement

`it.todo` for v0.2.5 #119. Discovery-before-mutation is a CLI test (`init --dry-run`, assert no file changes).

On main, these are live tests in the `neat init contract (ADR-046)` block of `packages/core/test/audits/contracts.test.ts:3298`.

Full rationale: [ADR-046](../decisions.md#adr-046--neat-init-contract).
