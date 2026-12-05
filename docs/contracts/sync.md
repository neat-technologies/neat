---
name: sync
description: `neat sync` is the third top-level verb. Re-runs the orchestrator subset that responds to a moving project layout (discovery + extract + SDK apply + daemon notify) and skips the first-run-only steps (registry register, daemon spawn, first-run summary). Behaviour branches on daemon state; exit codes follow the CLI convention.
governs:
  - "packages/core/src/cli.ts"
  - "packages/core/src/orchestrator.ts"
  - "packages/core/src/cli-verbs.ts"
adr: [ADR-074, ADR-073, ADR-046, ADR-048, ADR-049]
enforcement: [lint, review]
---

# `neat sync` contract

The third top-level verb on the CLI, alongside `neat <path>` (one-command orchestrator, ADR-073 §1) and `neat deploy` (ADR-073 §2). `neat sync` answers the question the orchestrator's one-shot shape leaves open: the project layout has moved, and the operator wants the live graph to catch up without new substrate or first-run steps.

Five sections, one rule each.

## 1. The verb re-runs the orchestrator subset that matters when the project moves

`neat sync` runs, in order, the same primitives `neat <path>` calls, restricted to the steps that respond to layout change:

1. **Discovery + extraction** (per [`static-extraction.md`](./static-extraction.md)), through the orchestrator's `extractAndPersist`. Walks the registered project root and rebuilds the static slice of the graph, then writes the snapshot to the project's snapshot path (`pathsForProject`, [`persistence.md`](./persistence.md)).
2. **SDK install apply** (per [`sdk-install.md`](./sdk-install.md) and [`framework-installers.md`](./framework-installers.md)), through `applyInstallersOver`. Picks up any new services introduced since the last run; idempotent on packages already instrumented. `--source-edit` passes through to the installers.
3. **Daemon notify**. Pushes the fresh snapshot to the running daemon's `POST /snapshot` (per [`rest-api.md`](./rest-api.md)), which merges it into the live graph.

The verb is **distinct from `neat <path>`**. Its consent shape is "the project has moved, catch up the graph", not the first-run "make this work end-to-end". It shares primitives with the orchestrator but not the first-run-only steps named in §2.

## 2. The verb explicitly skips the first-run-only steps

`neat sync` does **not** run:

- **Project registration** ([`project-registry.md`](./project-registry.md)). The project is already registered. `neat sync` refuses to run against an unregistered path with exit code 1 and a message pointing the operator at `neat <path>` or `neat init <path>`.
- **Daemon spawn**. `neat sync` neither starts the daemon nor restarts it. The daemon is the operator's long-running surface; spawning it from a sync call would confuse the lifecycle.
- **First-run summary block**. The orchestrator's one-screen summary (per ADR-073 §1) targets the cold-clone experience. `neat sync` prints a one-line delta instead (nodes and edges added, and the snapshot path), plus the instrumentation counts, and exits.

## 3. Behaviour branches on whether the daemon is running

The daemon is resolved through the same precedence the query verbs use (`resolveClientTarget`, [`client-profiles.md`](./client-profiles.md) §3), falling back to `NEAT_API_URL` and then `http://localhost:8080`. It counts as running when its `GET /health` answers 200.

**Daemon running:**

- `neat sync` writes the new snapshot to disk and pushes it to the daemon's `POST /snapshot`, which merges it into the live graph.
- Exit code `0` on a clean merge. A merge the daemon rejects is a warning naming the on-disk snapshot, exit code `2`.

**Daemon down** (the target can't be resolved, or `/health` doesn't answer 200):

- `neat sync` still writes the fresh snapshot to disk. The static slice is the ground truth even without a running daemon.
- Prints a soft warning: `neat sync: daemon not running; snapshot updated, run \`neatd start\` to serve it`.
- Exit code `2` (soft warning: completed, but the operator should know).
- Does **not** spawn the daemon. `neatd start` and `neat <path>` are the verbs that own daemon spawn; `neat sync` deliberately stays out of that lifecycle.

**Remote push** (`--to <url>`): the snapshot goes to that daemon's `POST /snapshot` instead, with `--token` or `NEAT_REMOTE_TOKEN` as the bearer. A hosted tenant daemon hosts one project named by the control plane, so the verb first resolves that name from the target and pushes under it. A 404 names the project and the daemon's own hint; an HTTP error exits `1`, an unreachable target exits `3`.

## 4. Flags and project selection

`neat sync` invoked inside a registered project directory: defaults to that project.

`neat sync --project <name>`: selects a registered project by name (per [`project-registry.md`](./project-registry.md)). Useful when the operator is outside the project directory (CI, scripted sync from a parent automation).

Flags:

- `--dry-run`: runs discovery + extract in memory, prints the delta, and exits without writing the snapshot, applying installers, or notifying the daemon. Mirrors `neat init --dry-run`.
- `--no-instrument`: skips the SDK install apply step. Useful when the operator has a manual instrumentation workflow they want preserved. Mirrors `neat <path>`'s `--no-instrument`.
- `--source-edit`: plans source-edit injection instead of runtime attachment (ADR-232, [`sdk-install.md`](./sdk-install.md)).
- `--to <url>` and `--token <token>`: push to a remote daemon (§3).
- `--json`: emits the result as a structured JSON payload on stdout instead of the human-readable lines. Mirrors the [`cli-surface.md`](./cli-surface.md) `--json` convention.

`neat sync --help` lists the subset and points to the orchestrator verb for first-run questions.

## 5. Exit codes mirror the orchestrator

- `0`: clean re-sync. Snapshot written, daemon notified.
- `1`: fatal error. Unregistered path, discovery or extraction failure, snapshot write failure, registry read failure, or a remote push the target rejects.
- `2`: soft warning that still completed. The daemon-down branch and a rejected local merge are the canonical cases; SDK apply with conflicts the operator should review (preserved existing files, manifest edits that couldn't be reconciled) also lands here.
- `3`: the `--to` target is unreachable.

Exit codes match [`cli-surface.md`](./cli-surface.md)'s convention (`3` is its "daemon not reachable") so wrappers around the verb (CI jobs, parent automations) can branch on the same shape they use for every other CLI verb.

## Authority

- `packages/core/src/cli.ts`: `neat sync` verb registration, flag parsing, daemon target resolution, and the exit.
- `packages/core/src/cli-verbs.ts`: `runSync`, which sequences the steps, pushes the snapshot, picks the exit code and prints the result.
- `packages/core/src/orchestrator.ts`: the shared primitives `runSync` calls (`extractAndPersist`, `applyInstallersOver`). `runOrchestrator` keeps its first-run shape.

## Enforcement

The `§1 neat sync verb` describe block in `packages/core/test/audits/contracts.test.ts`, inside the ADR-074 block.

Full rationale: [ADR-074](../decisions.md#adr-074--neat-sync-env-dimension-at-ingest-framework-installer-paths).
