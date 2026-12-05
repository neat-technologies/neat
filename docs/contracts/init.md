---
name: init
description: neat init is one-time registration. Discovery before mutation. Patch-by-default; --apply opt-in. Lockfiles never touched. Idempotent. init and install are one command.
governs:
  - "packages/core/src/cli.ts"
  - "packages/core/src/installers/**"
  - "packages/core/src/registry.ts"
  - "packages/core/src/project-identity.ts"
adr: [ADR-046, ADR-026, ADR-027, ADR-273]
enforcement: [lint, review]
---

# `neat init` contract

One of four distribution-layer contracts. Sibling contracts: [`sdk-install.md`](./sdk-install.md), [`project-registry.md`](./project-registry.md), [`daemon.md`](./daemon.md).

## One-time registration

`neat init <path>` is the install moment, like `brew install` followed by `claude init`. Re-running is idempotent, but the user's mental model is install-once.

## What `init` does, in order

1. **Discover.** Walk `<path>` honoring `.gitignore` + `IGNORED_DIRS`. Identify services, languages, frameworks. Print a discovery report **before any file mutation.**
2. **Build initial graph.** Run static extraction (per [static-extraction.md](./static-extraction.md)). Write snapshot.
3. **Give the project its identity, then register it.** Write `<path>/.neat/project.json` with a freshly minted `projectId` (or keep the one already there), `<path>/.neat/binding.json` as `local` unless one exists, and `<path>/.neat/.gitignore` listing `binding.json` and `connectors.json` ([`project-identity.md`](./project-identity.md), ADR-273). Then index it in `~/.neat/registry.json` under that `projectId` (per [project-registry.md](./project-registry.md)).
4. **Generate SDK install patch** for every detected service (per [sdk-install.md](./sdk-install.md)).
5. **Apply or hold.** With `--apply`, the patch is applied directly. Without it, the patch is written to `neat.patch` for user review and `NEAT_INSTRUMENT.md` explains how to apply.
6. **Reload daemon.** If running (per [daemon.md](./daemon.md)), signal it to pick up the new project.

On main, `runInit` in `cli.ts` runs in this order: discovery and the report (`cli.ts:677`); the SDK install plan, pure data (`:680`); with `--dry-run`, it writes `neat.patch`, says what else it would write and stops (`:685-704`); extraction and the snapshot (`:720`), then the `neat-out/` entry in `.gitignore` (§6 of one-command-cli.md); the project identity (`:735`); registration with `addProject` (`:750`), which writes the legacy registry `~/.neat/projects.json`, keyed by name (`registry.ts:715-755`; the projectId-keyed machine index `~/.neat/registry.json` in `registry-index.ts` is rebuilt from known paths); then the patch is applied or written to `neat.patch` (`:819`). No `NEAT_INSTRUMENT.md` is written. `init` sends the daemon no signal; a running daemon watches the registry directory and reloads (`daemon.ts:1562-1592`), and `neatd reload` or SIGHUP does the same by hand.

## Patch-by-default; `--apply` is opt-in

Init **never** modifies user code without explicit consent. The codemod path produces a patch file for review; only `--apply` runs the patch in-place. `--dry-run` prints without writing.

On main, `--dry-run` writes `neat.patch` and nothing else (`cli.ts:685-704`), and `--apply` with `--dry-run` exits 2. `--no-install` skips the SDK install entirely.

## What `init` doesn't touch by default

- Manifests (`package.json`, `requirements.txt`, `pyproject.toml`, `Gemfile`, `pom.xml`): only modified under `--apply`.
- Lockfiles: never modified directly. After `--apply`, `init` prints "Run `npm install` (or your language equivalent) to refresh lockfiles" so the user owns the lockfile commit.
- `.env` and config files: never modified.
- Running processes: never instrumented; SDK install only modifies start commands for the next process start.

## Discovery report

Lists what `init` will / won't do, what it found, what it skipped. Includes services + language + framework, files patched if `--apply`, target SDK package versions, runtime overhead estimate.

On main, the report (`printDiscoveryReport`) lists the scan path, project name, mode (`dry-run`, `apply` or `patch-only`), each service with its language and path, the languages seen, and where the install patch goes. It shows no frameworks, SDK versions or overhead estimate. After the run, the summary reports the snapshot, nodes and edges added, findings, the extraction-error banner and, under `--apply`, the per-outcome install counts.

## Idempotency

Re-running on an already-initialized path: re-runs discovery, keeps the existing `projectId` and binding, refreshes the registry row, re-generates the patch (skipping applied changes), and re-builds the snapshot. No double-install, no duplicate registry entries, and never a second identity for the same repo. Running `init` in a directory that was registered before ADR-273 (a legacy row) mints its identity and keeps its name. That is the one-time adoption.

## Project naming

`--project <name>` sets the display name; default is `<path>` basename. Names are not keys and may repeat across the machine (ADR-273): a second `api` is a second project with its own `projectId`, and `neat list` tells them apart by id and path. When the name is already used elsewhere, `init` says so and where, and carries on.

On main, a name already registered at a different path is refused: `addProject` throws `ProjectNameCollisionError` (`registry.ts:719-724`), `init` exits 1 and asks for `--project <other-name>` (`cli.ts:757-763`), and a contract test holds that exit (`contracts.test.ts:3525`).

## `init` and `install` are one command

The audit's split is rejected. One command with the `--apply` flag handles both.

## Authority

Owned by `packages/core/src/cli.ts`. Composes `extract/*`, `persist.ts`, `installers/`, `registry.ts` and `project-identity.ts`. Does **not** start the daemon; that's `neatd start`.

## Enforcement

The `neat init contract (ADR-046)` block in `contracts.test.ts` covers discovery before mutation, no manifest or lockfile changes without `--apply`, `--dry-run` writing only `neat.patch`, and idempotency. `init-project-identity.test.ts` covers the identity files.

Full rationale: [ADR-046](../decisions.md#adr-046--neat-init-contract).
