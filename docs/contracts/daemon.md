---
name: daemon
description: Single long-lived process watching every registered project. Per-project graph isolation. File-mtime + OTel + policy.json triggers. REST + OTLP binding is the observable contract surface. Graceful per-project failure. Self-hosting gate stays closed during v0.2.5.
governs:
  - "packages/core/src/daemon.ts"
  - "packages/core/src/neatd.ts"
  - "packages/core/src/cli.ts"
  - "packages/core/src/ingest.ts"
  - "packages/core/src/extract/index.ts"
  - "packages/core/src/persist.ts"
adr: [ADR-049, ADR-063, ADR-112, ADR-048, ADR-026, ADR-027, ADR-071, ADR-072, ADR-130]
enforcement: [lint, review]
---

# Daemon contract

The fourth of four v0.2.5 distribution-layer contracts. Sibling contracts: [`init.md`](./init.md), [`sdk-install.md`](./sdk-install.md), [`project-registry.md`](./project-registry.md).

The daemon is what makes the graph **continuous**. Without it, `init` snapshots once and the user re-runs extraction by hand. With it, edits to source, OTel arrivals, and policy changes drive ongoing graph mutation across every registered project, without per-project `neat watch` invocations.

## Single long-lived process

`neatd start` boots one daemon watching every project in the machine registry (`~/.neat/registry.json`, project-registry.md; the pre-273 `~/.neat/projects.json` is read only to migrate). Per-project graphs live in `Map<string, NeatGraph>` per ADR-026. No clustering.

On main, the multi-project daemon reads and watches `~/.neat/projects.json` (`registryPath`, `packages/core/src/registry.ts:54`) and writes it through `setStatus` and `touchLastSeen` (`packages/core/src/registry.ts:866`).

`neatd start` has two modes. With `NEAT_PROJECT` and `NEAT_PROJECT_PATH` set (how the orchestrator spawns a per-project daemon, ADR-096), it serves that one project and writes its `neat-out/daemon.json`. Without them it runs the multi-project daemon this contract describes. A single-project daemon takes its project from the spawn args, so it neither requires nor watches the registry file.

## Lifecycle commands

| Command | Effect |
|---------|--------|
| `neatd start [--foreground]` | start the daemon. It runs in the foreground and blocks until SIGINT/SIGTERM; backgrounding is the supervisor's job (launchd, systemd, nohup) |
| `neatd stop` | send SIGTERM to the PID in `~/.neat/neatd.pid`. Graceful shutdown: flush per [persistence.md](./persistence.md), release lock, exit |
| `neatd reload` | send SIGHUP: re-read the machine registry, pick up new projects, drop removed ones |
| `neatd status` | print PID, registered projects, last-seen timestamps |

The multi-project daemon also watches the registry's directory and reloads (debounced 500ms) when the registry file changes, so a project registered while the daemon runs is picked up without `neatd reload`. If the watch can't start, the daemon logs it and keeps running; `neatd reload` still works.

## Continuous extraction triggers

Per project, daemon watches:

- **Source file mtimes** via chokidar, re-extract phase per [static-extraction.md](./static-extraction.md).
- **`policy.json` mtime**, reload policies per [policy-schema.md](./policy-schema.md).
- **`compat.json` mtime** in NEAT's install dir, reload matrix; re-evaluate compatibility policies.
- **OTel HTTP/gRPC ingest** on `:4318` / `:4317`, `handleSpan` per [otel-ingest.md](./otel-ingest.md).
- **Staleness loop** per ADR-024, every 60s (`startStalenessLoop`). Each tick also reconciles FRONTIER surfaces (`reconcileFrontierSurfaces`).

On main, a daemon slot extracts once at bootstrap and starts no source watcher; chokidar watching lives in `neat watch` (`packages/core/src/daemon.ts:653`, `packages/core/src/watch.ts:4`). `policy.json` is not watched: the policy routes read it from the project root on each request (`packages/core/src/api.ts:1576`). `compat.json` is imported into the build, not watched (`packages/core/src/compat.ts:5`). The daemon opens no gRPC receiver (see below).

Each slot also starts the connectors plane, the machine plane (k8s substrate and flag stores), the dependency-code loop ([dependency-inventory.md](./dependency-inventory.md) §5), the findings loop ([finding-triggers.md](./finding-triggers.md) §4) and, on a hosted tenant, repo sync.

## Per-project isolation

Each project's graph is its own `MultiDirectedGraph`. File watching, OTel ingest, policy evaluation are scoped to the project. A failure in one project does not affect others.

## Binding observability (ADR-063)

After `neatd start` returns success, the daemon process is reachable through the documented surfaces. "Reachable" is what the contract asserts; "bootstrapped" is not enough.

- **REST host on `:8080`.** One Fastify listener, multi-tenant. Every registered project answers under `/projects/:project/*` per the ADR-026 dual-mount. The default project also answers the unprefixed paths (`GET /graph`, `GET /graph/divergences`, etc.). A single-project daemon answers unprefixed paths for its one project.
- **OTLP HTTP receiver on `:4318`.** Single-instance, multi-tenant. Span routing happens at handler time via `routeSpanToProject(serviceName, projects)`. Spans for unknown services route to the `default` project's FrontierNode flow per ADR-033.
- **The OTLP routes also answer on the REST listener.** `POST /v1/traces` and `POST /projects/:project/v1/traces` are served on the REST port as well as the OTLP one, gated by the ingest token, so a host that routes a single port per service still delivers spans ([otel-ingest.md](./otel-ingest.md) §One receiver, two doors). The `:4318` listener is unchanged.
- **Bind happens within 30 seconds** of the `startDaemon` promise resolving. The deadline tracks the upper bound of realistic bootstrap time on a moderate multi-project registry, not the lower bound.
- **REST bind failure is fatal.** `EADDRINUSE`, permission denied, or any other REST listen failure aborts `neatd start` with a non-zero exit and a clear error message. Silent fallback to "the supervisor is running but no listeners are bound" is the v0.3.0 failure mode this contract exists to close. The REST port is the daemon's identity for the spawn-reuse `/health` check (project-daemon §7), so it never moves silently under a client.
- **A held OTLP receiver port steps to the next free one; it does not crash the daemon (ADR-112).** `:4318` is the OS-default OTLP port a foreign collector commonly holds, and the per-project allocator can only probe it *before* spawn. A holder that arrives between allocate and bind, or a bare `neatd start` on a busy machine, would otherwise take the whole OBSERVED layer down. Every OTLP consumer resolves the port from `daemon.json` `ports.otlp` (project-daemon §2/§3), so the receiver (`listenSteppingOtlp`) steps to the next free port on `EADDRINUSE` and records the port it actually bound. This is not the "half-up, nothing bound" failure the fatal clause exists to close: the receiver *is* bound and discoverable. Only a non-`EADDRINUSE` failure (permission denied) or an exhausted step window aborts `neatd start`.
- **`PORT` and `OTEL_PORT` env vars override** the default ports (`8080`, `4318`) symmetrically with `server.ts`. Same env contract as `neat watch`.
- **Bind host.** `HOST` sets it. With no `HOST` and no `NEAT_AUTH_TOKEN`, the daemon binds `127.0.0.1`; with a token set it binds `0.0.0.0`. A public bind without a token is refused (`BindAuthorityError`, exit 1).

The OTLP/gRPC receiver on `:4317` stays opt-in via `NEAT_OTLP_GRPC=true` per the existing ADR-049 routing section. Only `:4318` is part of the binding contract.

On main, `neatd` never opens the gRPC receiver; `NEAT_OTLP_GRPC=true` is read by `neat watch` and `server.ts` only (`packages/core/src/cli.ts:1433`, `packages/core/src/server.ts:122`).

## OTel routing

Spans route to a project by `service.name` lookup across registered projects. Spans for unknown services route to a fallback `'default'` project for FrontierNode auto-creation per ADR-033.

`routeSpanToProject(serviceName, projects)` matches in three passes (ADR-072), each case-insensitive (#879). It returns the registered `entry.name`, so the canonical casing is kept downstream.

1. **Exact.** `entry.name` equals `serviceName`.
2. **Token prefix.** `entry.name` is the first hyphen/underscore-separated token of `serviceName`. `brief` matches `brief-api`, `brief_worker`; `briefcase` does not match `brief`. Longest project name wins (so `brief-api` outranks `brief` when both are registered and the span says `brief-api-staging`).
3. **Token containment.** `entry.name` appears as a separator-delimited token inside `serviceName`. `api` matches `brief-api-staging` only when no prefix match was found.

Routing eligibility by status:

- `active` matches by `service.name` at every pass (steady state).
- `broken` also matches at every pass. The router selects the broken slot so the ingest-time recovery path (below) can attempt a single re-bootstrap before the span is dropped. If recovery fails, the span is dropped with a rate-limited warning that points at `neatd reload`.
- `paused` never matches: the operator paused the project on purpose. The span falls through to the `default` project's FrontierNode flow per ADR-033.

## Ingest-time recovery for broken projects (ADR-071)

A broken project slot is recoverable territory. When a span arrives for a project whose slot is `broken`, the daemon attempts a single inline re-bootstrap via `bootstrapProject(entry)`:

- Success: the slot transitions to `active`, its `status` updates in the registry via `setStatus`, and the span lands as a normal OBSERVED edge.
- Failure: the slot stays `broken`, the span is dropped, and the receiver logs a single warning per project per 60 seconds carrying the original error reason and the `neatd reload` hint.

Per-project recovery never affects other slots. The recovery attempt runs the same `bootstrapProject` path used at daemon start, so any rule that holds at bootstrap holds on recovery.

## SIGHUP rebuilds broken slots

`neatd reload` re-reads the registry. New entries get bootstrapped, removed ones get their persist loops stopped, **and any slot currently in `broken` is re-bootstrapped**. The operator's mental model for `reload` is "look at the world again," which includes giving broken slots a second chance against the current disk state. Already-`active` slots are left in place.

## Graceful degradation

- Registry file missing: the multi-project daemon refuses to boot with a clear error (`neatd: registry not found at …`). A single-project daemon doesn't need the registry file.
- Project path missing: mark `status: 'broken'`, continue with others. The ingest-time recovery path retries on the next span; SIGHUP reload also retries.
- OTel ingest overwhelmed: backpressure via the queue (ADR-033 #1); spans drop, never block.
- Span arrives for a broken project and recovery still fails: drop with a rate-limited warning (1 line per project per 60s) carrying the broken-state reason and the `neatd reload` hint. Never silent.

## Fault containment — a rejected promise never takes the daemon down

An escaped promise rejection from the ingest path (one that slips past the drain loop's own error handling) is contained, not fatal. `neatd start` installs an `unhandledRejection` handler (`installIngestFaultHandlers`, after `startDaemon` resolves) that logs the fault loud (error and stack, never silent) and keeps serving. One bad span or one bug in an async ingest branch does not dark the whole OBSERVED layer for every project. This extends the per-project-isolation guarantee to the process boundary: a stray rejection is the smallest possible blast radius, not the death of the daemon.

An `uncaughtException` is a different class of fault and stays fatal. A synchronous throw that reaches the top of the stack leaves the process in an undefined state, so the daemon logs it loud and exits non-zero rather than serve from possibly-corrupt state; supervision restarts it clean. The bind-failure paths are fatal for the same reason: a daemon that cannot bind its listeners is not serving anything and must exit loud. Fault model per [ADR-112](../decisions.md#adr-112--daemon-fault-model-otlp-port-stepping-ingest-fault-containment-crash-reconciliation-amends-adr-049--adr-063--adr-096).

## Crash safety and self-description reconciliation

PID at `~/.neat/neatd.pid` for external supervisors. The daemon does not respawn itself; supervision is the supervisor's job. It does reconcile its own self-description on exit, graceful *or* otherwise. A daemon that goes down for any reason marks its `neat-out/daemon.json` `status: 'stopped'` and clears its machine-wide discovery copy synchronously on process exit (`reconcileDaemonRecordSync`), so a dead daemon never leaves a `running` record pointing clients at a port nothing is listening on. The graceful `stop()` path does this first; the process-exit handler is the backstop for the unsupervised case (ADR-112).

## Self-hosting gate stays closed

Per ADR-027 and the v0.2.x sequencing: self-hosting NEAT on the NEAT codebase only flips on after the MVP-success PR closes. The daemon contract specifies how self-hosting *would* work; running it on the NEAT codebase is post-#126.

## Authority

`packages/core/src/daemon.ts`, started by `packages/core/src/neatd.ts`. Composes:
- `registry.ts`: the machine registry and daemon discovery.
- `extract/*`: extraction on bootstrap.
- `ingest.ts`: OTel ingest and the staleness loop.
- `policy.ts`: policy evaluation.
- `persist.ts`: per-project snapshot writes.
- `daemon-project-plane.ts` and `daemon-machine-plane.ts`: the per-project connectors plane and the machine plane.

**Per-project daemons are keyed by `projectId` (ADR-273).** A per-project daemon (ADR-096) writes its discovery record to `~/.neat/daemons/<projectId>.json` and serves the `neat-binding` header on every response ([`project-identity.md`](./project-identity.md) §6). A legacy project with no identity yet keeps its name-keyed record until `neat init` adopts it.

## Enforcement

`packages/core/test/audits/contracts.test.ts` under `Daemon contract (ADR-049)`:

- Daemon writes `graph.json` only via `persist.ts` loop and shutdown handlers.
- Per-project graph isolation: failure in one project does not affect others.
- OTel span routing matches by `service.name` across registered projects.
- Missing registry refuses to boot with a clear error.
- Daemon writes PID to `~/.neat/neatd.pid`.
- SIGHUP triggers registry re-read.
- ADR-063 binding contract: REST `:8080` bound within 30s of `startDaemon` resolving.
- ADR-063 binding contract: OTLP `:4318` bound within 30s of `startDaemon` resolving.
- ADR-063 binding contract: every registered project answers `GET /projects/:project/graph` with 200.

Full rationale: [ADR-049](../decisions.md#adr-049--daemon-contract), [ADR-063](../decisions.md#adr-063--neatd-start-binds-rest-and-otlp-per-project-amends-adr-049).
