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
  - "packages/core/src/cpu-hold.ts"
adr: [ADR-049, ADR-063, ADR-112, ADR-048, ADR-026, ADR-027, ADR-071, ADR-072, ADR-130, ADR-297, ADR-309]
enforcement: [lint, review]
---

# Daemon contract

The fourth of four v0.2.5 distribution-layer contracts. Sibling contracts: [`init.md`](./init.md), [`sdk-install.md`](./sdk-install.md), [`project-registry.md`](./project-registry.md).

The daemon is what makes the graph **continuous**. Without it, `init` snapshots once and the user re-runs extraction manually. With it, edits to source, OTel arrivals, and policy changes drive ongoing graph mutation across every registered project — without per-project `neat watch` invocations.

## Single long-lived process

`neatd start` boots one daemon watching every project in the machine registry (`~/.neat/registry.json`, project-registry.md; the pre-273 `~/.neat/projects.json` is read only to migrate). Per-project graphs in `Map<string, NeatGraph>` per ADR-026. No clustering in MVP.

On main, the multi-project daemon reads, watches and writes `~/.neat/projects.json` (`registryPath`, `packages/core/src/registry.ts:54`; writes through `setStatus`, `packages/core/src/registry.ts:866`). With `NEAT_PROJECT` and `NEAT_PROJECT_PATH` set, `neatd start` serves that one project instead and does not read the registry (`packages/core/src/daemon.ts:875`).

## Lifecycle commands

| Command | Effect |
|---------|--------|
| `neatd start [--foreground]` | start the daemon (default backgrounds via nohup/launchd/systemd; user runs it manually in MVP) |
| `neatd stop` | graceful shutdown, bounded. Apply the spans the OTLP receiver already accepted, waiting at most `NEAT_STOP_FLUSH_TIMEOUT_MS` (default 2000 ms, inside Cloud Run's 10 s SIGTERM grace), and never past the shared 2 s close deadline in [persistence.md](./persistence.md); past that, drop what's left with one log line naming the count. Then flush per [persistence.md](./persistence.md), release lock, exit |
| `neatd reload` | re-read the machine registry. Pick up new projects, drop removed ones |
| `neatd status` | print PID, registered projects, last-seen timestamps |

On main, `neatd start` always runs in the foreground and blocks until SIGINT/SIGTERM; backgrounding is left to the supervisor (`packages/core/src/neatd.ts:11`).

## Continuous extraction triggers

Per project, daemon watches:

- **Source file mtimes** via chokidar — re-extract phase per [static-extraction.md](./static-extraction.md).

  On main, a daemon slot extracts once at bootstrap and starts no file watcher; chokidar runs only in `neat watch` (`packages/core/src/daemon.ts:653`, `packages/core/src/watch.ts:4`).
- **`policy.json` mtime** — reload policies per [policy-schema.md](./policy-schema.md).

  On main, each slot's policy loop checks `policy.json`'s mtime every 2s and reloads and re-evaluates on a change (`packages/core/src/policy-triggers.ts:317`); the policy routes still read the file on each request (`packages/core/src/api.ts:1576`).

  Under ADR-297 the daemon also watches every discovered OpenAPI file, and on either change reloads the policy sources and re-evaluates. Its extraction, staleness loop, span paths and hosted repo sync run the policy triggers of [policy-evaluation.md](./policy-evaluation.md), and the hosted repo sync reads `policy.json` and the specs from each clone before removing it. On main, the slot's extraction, staleness loop, both span paths and repo-sync passes run the policy loop (`packages/core/src/daemon.ts:718`). A local slot's loop watches the specs `policy.json` names and the specs the boot extraction discovered under the project root (`packages/core/src/policy-triggers.ts:285`); a spec a repo-sync pass discovers in its clone is held in the slot's discovered set but not watched, since the clone is removed. A hosted slot reads no `policy.json` of its own: its repo sync reads each clone's (`packages/core/src/daemon.ts:853`), the loop evaluates the bound repos' merged set and reloads when it moves, and the REST policy routes serve it ([`policy-evaluation.md`](./policy-evaluation.md), "A hosted project's policy set").
- **`compat.json` mtime** in NEAT's install dir — reload matrix; re-evaluate compatibility policies.

  On main, `compat.json` is imported into the build and not watched (`packages/core/src/compat.ts:5`).
- **OTel HTTP/gRPC ingest** on `:4318` / `:4317` — `handleSpan` per [otel-ingest.md](./otel-ingest.md).

  On main, the daemon opens only the HTTP receiver (see below).
- **Staleness loop** per ADR-024 — every 60s.

## Per-project isolation

Each project's graph is its own `MultiDirectedGraph`. File watching, OTel ingest, policy evaluation scoped to the project. A failure in one project does not affect others.

## Binding observability (ADR-063)

After `neatd start` returns success, the daemon process is reachable through the documented surfaces. "Reachable" is what the contract asserts; "bootstrapped" is not enough.

- **REST host on `:8080`.** One Fastify listener, multi-tenant. Every registered project answers under `/projects/:project/*` per the ADR-026 dual-mount. The default project additionally answers the unprefixed legacy paths (`GET /graph`, `GET /graph/divergences`, etc.).
- **OTLP HTTP receiver on `:4318`.** Single-instance, multi-tenant. Span routing happens at handler time via `routeSpanToProject(serviceName, projects)` — already exported. Spans for unknown services route to the `default` project's FrontierNode flow per ADR-033.
- **The OTLP routes also answer on the REST listener.** `POST /v1/traces` and `POST /projects/:project/v1/traces` are served on the REST port as well as the OTLP one, gated by the ingest token — so a host that routes a single port per service still delivers spans ([otel-ingest.md](./otel-ingest.md) §One receiver, two doors). The `:4318` listener is unchanged.
- **Bind happens within 30 seconds** of the `startDaemon` promise resolving. The deadline tracks the upper bound of realistic bootstrap time on a moderate-multi-project registry, not the lower bound.
- **REST bind failure is fatal.** `EADDRINUSE`, permission denied, or any other REST listen failure aborts `neatd start` with a non-zero exit and a clear error message. Silent fallback to "the supervisor is running but no listeners are bound" is the v0.3.0 failure mode this contract exists to close. The REST port is the daemon's identity for the spawn-reuse `/health` check (project-daemon §7), so it never moves silently under a client.
- **A held OTLP receiver port steps to the next free one, it does not crash the daemon (ADR-112).** `:4318` is the OS-default OTLP port a foreign collector commonly holds, and the per-project allocator can only probe it *before* spawn — a holder that arrives in the race between allocate and bind, or a bare `neatd start` on a busy machine, would otherwise take the whole OBSERVED layer down. Every OTLP consumer resolves the port dynamically from `daemon.json` `ports.otlp` (project-daemon §2/§3), so the receiver steps to the next free port on `EADDRINUSE` and records the port it actually bound. This is not the "half-up, nothing bound" failure the fatal clause exists to close — the receiver *is* bound and discoverable. Only a non-`EADDRINUSE` failure (permission denied) or an exhausted step window aborts `neatd start`.
- **`PORT` and `OTEL_PORT` env vars override** the default ports (`8080`, `4318`) symmetrically with `server.ts`. Same env contract as `neat watch`.

The OTLP/gRPC receiver on `:4317` stays opt-in via `NEAT_OTLP_GRPC=true` per the existing ADR-049 routing section. Only `:4318` is part of the binding contract.

On main, `neatd` never opens the gRPC receiver; `NEAT_OTLP_GRPC=true` is read only by `neat watch` and `server.ts` (`packages/core/src/cli.ts:1433`, `packages/core/src/server.ts:122`).

## OTel routing

Spans route to a project by `service.name` lookup across registered projects. Spans for unknown services route to a fallback `'default'` project for FrontierNode auto-creation per ADR-033.

`routeSpanToProject(serviceName, projects)` matches in three passes (ADR-072):

1. **Exact** — `entry.name === serviceName`.
2. **Token prefix** — `entry.name` is the first hyphen/underscore-separated token of `serviceName`. `brief` matches `brief-api`, `brief_worker`; `briefcase` does not match `brief`. Longest project name wins (so `brief-api` outranks `brief` when both are registered and the span says `brief-api-staging`).
3. **Token containment** — `entry.name` appears as a separator-delimited token inside `serviceName`. `api` matches `brief-api-staging` only when no prefix match was found.

On main, every pass compares case-insensitively and returns the registered `entry.name` (`packages/core/src/daemon.ts:475`).

Routing eligibility by status:

- `active` matches by `service.name` at every pass (steady state).
- `broken` also matches at every pass. The router selects the broken slot so the ingest-time recovery path (below) can attempt a single re-bootstrap before the span is dropped. If recovery fails, the span is dropped with a rate-limited warning that points at `neatd reload`.
- `paused` never matches — the operator paused the project on purpose. The span falls through to the `default` project's FrontierNode flow per ADR-033.

## Ingest-time recovery for broken projects (ADR-071)

A broken project slot is recoverable territory. When a span arrives for a project whose slot is `broken`, the daemon attempts a single inline re-bootstrap via `bootstrapProject(entry)`:

- Success → the slot transitions to `active`, its `status` updates in the registry via `setStatus`, the span lands as a normal OBSERVED edge.
- Failure → the slot stays `broken`, the span is dropped, and the receiver logs a single warning per project per 60 seconds carrying the original error reason and the `neatd reload` hint.

Per-project recovery never affects other slots. The recovery attempt runs the same `bootstrapProject` path used at daemon start, so any rule that holds at bootstrap holds on recovery.

## SIGHUP rebuilds broken slots

`neatd reload` re-reads the registry. New entries get bootstrapped, removed ones get their persist loops stopped, **and any slot currently in `broken` is re-bootstrapped** — the operator's mental model for `reload` is "look at the world again," which includes giving broken slots a second chance against the current disk state. Already-`active` slots are left in place.

## Graceful degradation

- Registry file missing → daemon refuses to boot with a clear error.

  On main, only the multi-project daemon checks for the registry file; a single-project daemon (`NEAT_PROJECT` set) boots without it (`packages/core/src/daemon.ts:875`). The multi-project daemon also reloads on its own when the registry file changes, debounced 500ms (`packages/core/src/daemon.ts:1570`).
- Project path missing → mark `status: 'broken'`, continue with others. The ingest-time recovery path retries on the next span; SIGHUP reload also retries.
- OTel ingest overwhelmed → backpressure via the queue (ADR-033 #1); spans drop, never block.
- Span arrives for a broken project, recovery still fails → drop with a rate-limited warning (1 line per project per 60s) carrying the broken-state reason and the `neatd reload` hint. Never silent.

## Fault containment — a rejected promise never takes the daemon down

An escaped promise rejection from the ingest path — a rejection that slips past the drain loop's own error handling — is contained, not fatal. The daemon installs an `unhandledRejection` handler that logs the fault loud (error + stack, never silent) and keeps serving, so one bad span or one bug in an async ingest branch does not dark the whole OBSERVED layer for every project. This extends the per-project-isolation guarantee to the process boundary: a stray rejection is the smallest possible blast radius, not the death of the daemon.

An `uncaughtException` is a different class of fault and stays fatal. A synchronous throw that reaches the top of the stack leaves the process in an undefined state, so the daemon logs it loud and exits non-zero rather than serve from possibly-corrupt state — supervision restarts it clean. The bind-failure paths are fatal for the same reason: a daemon that cannot bind its listeners is not serving anything and must exit loud. Fault model per [ADR-112](../decisions.md#adr-112--daemon-fault-model-otlp-port-stepping-ingest-fault-containment-crash-reconciliation-amends-adr-049--adr-063--adr-096).

## Crash safety and self-description reconciliation

PID at `~/.neat/neatd.pid` for external supervisors. The daemon does not respawn itself; supervision is the supervisor's job. It does, however, reconcile its own self-description on exit — graceful *or* otherwise. A daemon that goes down for any reason marks its `neat-out/daemon.json` `status: 'stopped'` and clears its machine-wide discovery copy synchronously on process exit, so a dead daemon never leaves a `running` record pointing clients at a port nothing is listening on. The graceful `stop()` path does this first; the process-exit handler is the backstop for the unsupervised case (ADR-112).

## Work between requests (ADR-309)

The daemon does a good deal that no request is waiting on. It applies spans after the exporter has its 200, saves the graph on a timer, evaluates findings, polls connectors, syncs bound repositories and reads dependency code. Some hosts give a process CPU only while it has a request open. On such a host that work stalls, and anything in it with a deadline fails.

1. **The daemon holds its own CPU.** When `NEAT_CPU_HOLD_URL` names the address the host routes to this daemon, the daemon keeps one request to itself open for as long as it has work between requests. The request is `POST /cpu-hold` to that address. It comes back in on the daemon's own listener and is held there, with its headers sent and no body. The daemon ends the response when the work is done; it never hangs up from the calling side, which would leave the host waiting on an answer.
2. **Off unless configured.** Without `NEAT_CPU_HOLD_URL` the daemon makes no request to itself and nothing in this section applies. A local or self-hosted daemon never sets it. A value that is not an http or https URL is refused with a warning and leaves the hold off.
3. **Work is counted, and one request covers all of it.** Each piece of work counts itself in and out. The request opens with the first and ends 250 ms after the last, so work that follows work shares one request. Work that must not start starved (`run`) waits for the request to arrive back, for at most 5 seconds, and then starts either way.
4. **What takes a hold.** Applying a telemetry batch, until its queue has drained. A periodic save that has something to save. Findings, from the trigger to the end of the evaluation. A connector poll, the hosted connector listing, a repository sync pass, a dependency-code tick, an incident-commit retry, and project loading at boot.
5. **What takes none.** A periodic check that can tell from memory that there is nothing to do, which is the save tick on an unchanged graph. Loops that only read and mark what is in memory, which are the staleness loop, the ref sweep, the machine plane and the session recorder: they run the next time the process has CPU, and nothing waits on them. A request the daemon is answering has CPU already.
6. **Never in the way.** A hold that can't be had never stops the work. If the request can't be opened, is refused, or closes before the daemon ended it, the daemon says so once (`cpu hold unavailable`), carries on with whatever CPU the host leaves, and tries again with a backoff from 1 to 30 seconds. It says once when the hold is back.
7. **Bounded.** A request older than 240 seconds is replaced by a fresh one while work goes on, so it stays under a host's request timeout; the new one has arrived before the old one ends. One piece of work keeps the CPU for at most 15 minutes, 30 for boot and for a repository sync pass, and is then let go with a warning.
8. **The door answers only its own process.** `POST /cpu-hold` is outside the graph token, because the daemon calling itself has no user's token. It answers only a request carrying the key this process made at start, 32 random bytes compared in constant time, and that key leaves the process only in the daemon's own request. Anything else gets the same 404 as a path that doesn't exist. A request that carries the key but names no open hold gets 410. The route does nothing but stay open: it reads no graph and writes nothing.
9. **A helper beside the daemon can ask.** `POST /cpu-hold/helper` holds CPU for as long as its caller keeps the request open, for at most 5 minutes. It answers 200 once the CPU is held, so the caller can wait for that before it starts. It takes the bearer the daemon already shares with a sidecar on the same instance (`NEAT_INCIDENT_DURABLE_TOKEN`, 32 bytes or more), and is a 404 without it or with the hold off. It is for a process that has work of its own between requests and no routed port to hold a request on.

`NEAT_CPU_HOLD_LOG=1` logs each request's length and what it covered.

Authority: `packages/core/src/cpu-hold.ts`. The two routes are in `api.ts`. Pinned by `packages/core/test/cpu-hold.test.ts`.

## Self-hosting gate stays closed

Per ADR-027 + the v0.2.x sequencing: self-hosting NEAT on the NEAT codebase only flips on after the MVP-success PR closes. The daemon contract specifies how self-hosting *would* work; running it on the NEAT codebase is post-#126.

## Authority

`packages/core/src/daemon.ts`. Composes:
- `registry.ts` — reads `~/.neat/registry.json`.

  On main, `registry.ts`'s `registryPath()` is `~/.neat/projects.json`; `~/.neat/registry.json` is owned by `registry-index.ts` (`packages/core/src/registry.ts:54`, `packages/core/src/registry-index.ts:41`).

**Per-project daemons are keyed by `projectId` (ADR-273).** A per-project daemon (ADR-096) writes its discovery record to `~/.neat/daemons/<projectId>.json` and serves the `neat-binding` header on every response ([`project-identity.md`](./project-identity.md) §6). A legacy project with no identity yet keeps its name-keyed record until `neat init` adopts it.
- `extract/*` — re-extraction triggers.
- `ingest.ts` — OTel ingest routing.
- `policy.ts` — policy reload + evaluation triggers.

  On main, the daemon does not reload policies; it also starts the per-project connectors plane and the machine plane (`daemon-project-plane.ts`, `daemon-machine-plane.ts`), the dependency-code loop and the findings loop (`packages/core/src/daemon.ts:678`).
- `persist.ts` — per-project snapshot writes.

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
