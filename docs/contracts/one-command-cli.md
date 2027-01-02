---
name: one-command-cli
description: NEAT's CLI reaches a one-command shape — `neat <path>` orchestrates discovery + extraction + apply + daemon + summary in one verb. `neat deploy` emits substrate-appropriate artifacts. Auth at the daemon boundary is delegated via `NEAT_AUTH_TOKEN`; loopback-only without one. OTLP honors the same bearer with `NEAT_OTEL_TOKEN` rotation. `.env.neat` keeps the localhost default and rides OTel SDK env precedence in production. `neat-out/` is appended to `.gitignore` automatically.
governs:
  - "packages/core/src/cli.ts"
  - "packages/core/src/server.ts"
  - "packages/core/src/daemon.ts"
  - "packages/core/src/otel.ts"
  - "packages/core/src/otel-grpc.ts"
  - "packages/core/src/neatd.ts"
  - "packages/core/src/registry.ts"
  - "Dockerfile"
adr: [ADR-073, ADR-046, ADR-047, ADR-049, ADR-051, ADR-052, ADR-058, ADR-063, ADR-069, ADR-070, ADR-231]
enforcement: [lint, review]
---

# One-command CLI + deployment + delegated auth contract

The first v0.3.8 contract. Locks the shape of `neat <path>`, `neat deploy`, and the bearer-token boundary at the daemon before the implementation bundles land in A1 / A2 / A3.

Six sections, one rule each. Each maps to one of the six ADR-073 numbered decisions.

## 1. `neat <path>` is a one-command orchestrator

When the first positional argument resolves to a directory and does **not** match a registered verb, the CLI dispatches to the orchestrator. The orchestrator runs, in order:

1. Discovery + extraction (per [`static-extraction.md`](./static-extraction.md)).
2. Project registration (per [`project-registry.md`](./project-registry.md)).
3. SDK install by **attachment** (per [`sdk-install.md`](./sdk-install.md), ADR-232): adds the language's register dependency and writes `.env.neat` (with `NODE_OPTIONS` for Node), editing no source. Source-edit injection runs only under `--source-edit`.
4. Daemon spawn (per [`daemon.md`](./daemon.md)): `neatd start` if no daemon is already running.
5. Summary block: what landed on disk, plus the OTel env-vars block the operator pastes into their deploy platform (matches §5 below).

   On main, `runOrchestrator` (`packages/core/src/orchestrator.ts:1170-1340`) also writes the snapshot, the `.gitignore` entry (§6) and the project identity between steps 1 and 2, and step 4 spawns this project's own daemon (ADR-096) and polls its `/health`.

**Registration leaves other projects alone (ADR-231).** Step 2 registers this project as `active` and changes no other entry's status. Each project has its own daemon on its own ports (`project-daemon.md`), so step 4 for a second project starts a second daemon beside the first; nothing already running is paused, stopped, or re-pointed. `neat init` registers under the same rule. `paused` is a status an operator sets by name with `neat pause`, and a project paused that way stays paused through a sibling's run.

The orchestrator is a **run-once command that returns the prompt**. It spawns the daemon fully detached (its own session, `unref`'d) with stdout and stderr redirected to `<project>/neat-out/daemon.log`, never inherited from the caller. The daemon keeps running in the background exactly as [`project-daemon.md`](./project-daemon.md) describes (binds, serves REST/OTLP, steps ports, writes `daemon.json`, reconciles on exit); the caller prints its summary and hands the terminal back cleanly, so the daemon's ongoing logs never stream into the operator's shell. Daemon startup faults (a `BindAuthorityError`, a bind collision) land in the log file; the orchestrator's own `/health` readiness poll is what surfaces a failed start to the operator, pointing at `neat-out/daemon.log` for the detail.

The summary block leads its closing guidance with how to read the graph locally: query it from the operator's coding agent over NEAT's MCP server (`neat skill --apply`), or straight from this CLI (`neat ask …`). That is the local experience and it comes first. Local NEAT is **CLI-first**: the local dashboard was removed (ADR-289), so the summary advertises no local web URL. A visual dashboard is the hosted experience, surfaced as a single `neat login` pointer. It then closes with the onboarding signpost: the daemon is running, where its log lives, and the honest next step: run the operator's **own app or test suite** so OBSERVED edges fill in as it executes and divergences surface where code and runtime disagree. It never suggests generating synthetic traffic.

Defaults: instrument yes. Overrides:

- `--no-instrument`: skip step 3. Useful for read-only first-look runs.
- `--source-edit`: opt into source-edit injection (the pre-ADR-232 delivery) instead of attachment: write `otel-init` and inject the entry-point require/import. For runtimes that cannot set a `NODE_OPTIONS` / preload. Never chosen automatically, and never on the front-door path.

The removed `--open` / `--no-open` flags (ADR-289) are no longer parsed. A known flag like `--no-instrument` is stripped, so a bare `neat --no-instrument` still reaches the orchestrator; `--no-open` is not a known flag, so a bare `neat --no-open` is read as the command and exits 1 (`unknown command`). `neat <path> --no-open` runs the orchestrator on `<path>` and silently ignores the unrecognized `--no-open`.

`npx neat.is <path>` is the documented shorthand. It forwards through `@neat.is/cli`'s bin entry into the same orchestrator dispatch: no second code path.

On main, there is no `@neat.is/cli`; the `neat.is` package's bin shim requires `@neat.is/core/dist/cli.cjs` (`packages/neat.is/bin/neat`).

The orchestrator is **distinct from `neat init`**. `neat init` keeps its patch-by-default contract (ADR-046 §5): no manifest mutation without `--apply`. The orchestrator instruments unconditionally because the bare-`<path>` shape's intent is "make this work end-to-end", but by **attachment** (ADR-232): it adds a dependency and an env setting and never edits the user's source. Source-edit injection is a strictly-gated fallback that runs only under an explicit `--source-edit`, never automatically, and never on the front-door path.

**One exception, and only one: the interactive front door asks first.** When the first-run menu's local path reaches the orchestrator (`cli-surface.md` §First-run front door), it asks `Instrument the services for OpenTelemetry now?` and names what that does: under attachment (ADR-232) it adds the register dependency, writes `.env.neat`, and runs the package manager to install it; it edits no source, and `--source-edit` can never be reached from this path. Enter takes it, because the OBSERVED layer is the reason the local path exists; `n` runs the same orchestrator with `--no-instrument`. The exception is scoped to that one path and exists because it is the only case where NEAT writes to a repo the person has not yet asked it to touch. Every other route here was invoked deliberately, with a path or a flag. A run that already carries `--no-instrument` or `--dry-run` is not asked, because it has answered. Non-interactive runs are unchanged and still apply unconditionally: there is nobody to ask, and a scripted invocation means what it says.

## 2. `neat deploy` emits substrate-appropriate artifacts

Second top-level verb. Detects substrate, generates a fresh `NEAT_AUTH_TOKEN`, prints the OTel env-vars block.

Detection order:

1. **Docker present** (`docker version` resolves within 2 seconds) → emit a `docker-compose.yml` snippet binding the daemon image, the OTLP receiver port (`:4318`), and the REST port (`:8080`). Declares `NEAT_AUTH_TOKEN` as a required env-var.
2. **Raw machine / systemd-aware host** (no Docker, `systemctl --version` resolves) → emit a `neatd.service` systemd unit running `neatd start --foreground` under a service user. `EnvironmentFile=/etc/neat/neatd.env` holds the token.
3. **Fallback** (neither) → emit a single `docker run` snippet adaptable to the operator's substrate.

   On main, `runDeploy` (`packages/core/src/deploy/detect.ts`) writes `docker-compose.neat.yml` for Docker and `neat.service` for systemd; the unit names no service user; and there is no `--otel-token` flag, so the printed block carries the generated token.

Token generation: 32 bytes cryptographically random, base64url-encoded. Printed once. The artifact written to disk names the env-var but **never** embeds the token value.

`neat deploy` also prints the OTel env-vars block ready to paste into the operator's application services:

```
OTEL_EXPORTER_OTLP_ENDPOINT=https://<host>:4318
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20<token>
OTEL_SERVICE_NAME=<service>
```

The token in the printed block matches `NEAT_AUTH_TOKEN` unless `--otel-token <value>` overrides it (see §4).

## 3. Auth at the daemon boundary is delegated via `NEAT_AUTH_TOKEN`

The token is the daemon-side configuration surface. NEAT does not issue, rotate, or distribute it: that is the deploy platform's job.

**`NEAT_AUTH_TOKEN` set:**

- Middleware on the REST host requires `Authorization: Bearer <token>` on every request under `/api/*` and on the SSE stream at `/events`.

  On main, `mountBearerAuth` requires the bearer on every route, not only `/api/*` and `/events`. It leaves open `/health`, `/healthz`, `/readyz` and `/api/config`, at the root and as `/projects/<project>/<probe>`, matched exactly (`packages/core/src/auth.ts:101-114`), and stands aside for routes marked `BEARER_DELEGATED` (the OTLP routes on the REST listener, the trigger streams). The response body is `{ "error": "unauthorized" }`.
- Missing header → `401 Unauthorized` with a JSON error body.
- Wrong token → `401`. Constant-time comparison only.
- A browser read client (the hosted dashboard) carries the token via the same header, reading it from the `/api/config` negotiation surface (§3a).
- Lifecycle probes `/healthz` and `/readyz` stay unauthenticated: orchestrator probes need to reach them.
- Mounted **before** any project router; no per-project bypass.
- The read/write split is opt-in via `NEAT_PUBLIC_READ`: see §3a below.

**`NEAT_AUTH_TOKEN` unset:**

- Daemon refuses to bind on any address other than `127.0.0.1`.
- Setting any future bind-override env-var to a non-loopback value with no token → `neatd start` exits non-zero with: `NEAT_AUTH_TOKEN is required when binding outside loopback`.

  On main, the bind host comes from `HOST` (`resolveHost`, `packages/core/src/daemon.ts:821-834`), which defaults to `127.0.0.1` with no token; `localhost`, `::1` and `::ffff:127.0.0.1` also count as loopback. The thrown error is `BindAuthorityError`: `NEAT refuses to bind on a public interface without NEAT_AUTH_TOKEN set` (`packages/core/src/auth.ts:38-51`).
- A loopback-only daemon answers this machine's own programs and nothing else (§3b). Reads need no token; changes carry the local token, which every first-party client sends without a step from the user.

## 3b. A loopback daemon without a token

A web page runs on the developer's own machine, so a loopback bind alone does not keep it out. A daemon with no `NEAT_AUTH_TOKEN` and no `NEAT_AUTH_PROXY`:

1. **Serves no cross-origin caller.** No CORS headers are sent, on any listener, with or without a token. The hosted dashboard reaches a daemon through the control plane, never from the browser.
2. **Refuses a request a page could have made**, on a loopback connection, before the body is read (`onRequest`), with `403 { error: 'forbidden', reason }`:
   - a `Host` that names anything but this machine: `localhost`, `127.0.0.0/8` or `[::1]`, with or without a port, any case, with a trailing dot; or the names a container uses for its host (`host.docker.internal`, `gateway.docker.internal`, `host.containers.internal`); or a name in `NEAT_ALLOWED_HOSTS`. This is what stops a page reached through a rebound DNS name. A request with no `Host` is answered by Node itself with `400`.
   - any `Origin`, `null` included, unless `NEAT_ALLOWED_ORIGINS` lists it exactly;
   - a `Sec-Fetch-Site` other than `none` or `same-origin`.
   The REST listener, the OTLP HTTP receiver and the listeners `neat watch` opens all apply it. The gRPC receiver speaks a protocol a page can't. The MCP HTTP transport always requires its own bearer and is unchanged.
3. **Requires the local token on changes.** At first start the daemon makes `~/.neat/local-token` (`NEAT_HOME` moves it): 32 random bytes, base64url, mode `0600`, replaced if it is a link, belongs to another user or holds no token, and closed up if its permissions were opened. Any method but `GET`, `HEAD` and `OPTIONS` needs `Authorization: Bearer <local token>`, except routes that check their own bearer (`/v1/traces` on the REST listener, `/cpu-hold`). A wrong token is `401`. The file is written whole and linked into place, so two daemons starting together settle on one token; where the filesystem has no hard links it is created exclusively instead. If neither works, the daemon still answers reads and refuses every change with `503` and the reason: running with no token is never the quiet result. The CLI, the MCP server and every client built on `project-resolve` send the token to a loopback URL and never to any other.
   - **For one release line**, a change with no token is still accepted when it carries no `Origin` and no `Sec-Fetch-Site`, so a client from before the token keeps working; the daemon logs one line per client name. `NEAT_LOCAL_TOKEN_STRICT=1` refuses it now; the next minor release refuses it by default.
   - Reads stay open to this machine's programs: the guard above keeps pages out, and a token on reads would break every older client for little gain.
   - What stays open until strict: another user on the same machine, or any local program, can make a change without the token.
   - A client sends the token to whatever loopback port it resolved for the daemon. On a machine shared with other users, one who takes that port first, while the daemon is down, receives the token; the daemon owner's own account and file permissions are what keep it, not the port.
4. **OTLP ingest needs no token**, as before: an app's exporter sends spans with none, from the host or from a container.

A daemon with `NEAT_AUTH_TOKEN` or behind `NEAT_AUTH_PROXY` is unchanged except for (1): a page can't attach its bearer, and a proxy on the same machine reaches it with the public host name, so the guard isn't applied there.

## 3a. `NEAT_PUBLIC_READ` — read-anonymous, write-authenticated

Reference deployments (e.g. `try.neat.is`) want the daemon's graph reads publicly available without losing the bearer gate on writes. `NEAT_PUBLIC_READ=true` (or `=1`) flips that split:

- The bearer hook lets `GET` / `HEAD` / `OPTIONS` through anonymously. SSE `/events` is a GET, so the live event stream passes through too.
- Every other verb (`POST` / `PUT` / `PATCH` / `DELETE`) keeps the existing `401`-without-token treatment. Constant-time comparison still applies.
- OTLP ingest at `:4318` (and `:4317` when opt-in) is **not** part of the split: that surface mounts its own middleware against `NEAT_AUTH_TOKEN` / `NEAT_OTEL_TOKEN` and stays gated unconditionally. Randoms can't push spans into a publicly readable reference daemon.
- The bind-authority gate is unchanged. `NEAT_PUBLIC_READ=true` does **not** unlock public binding without a token: `NEAT_HOST=0.0.0.0` plus `NEAT_AUTH_TOKEN` unset still throws `BindAuthorityError`. Public-read enables anonymous reads on top of an already-bound, token-authorized daemon.

  On main, the bind-host variable is `HOST`, not `NEAT_HOST` (`packages/core/src/daemon.ts:821-834`).
- Default: `false`. Anything other than literal `'true'` or `'1'` reads as off. The laptop dev path and the existing reference-implementation auth posture are unchanged.

### `/api/config` — the negotiation surface

`GET /api/config` is **always unauthenticated**, even when the daemon is fully token-gated. It returns exactly three booleans and nothing else:

```json
{ "publicRead": true, "authProxy": false, "requiresAuth": true }
```

- `publicRead` mirrors the `NEAT_PUBLIC_READ` env.
- `authProxy` mirrors `NEAT_AUTH_PROXY` so a read client knows when an upstream reverse proxy terminates auth.
- `requiresAuth` is `true` iff the daemon actually enforces a daemon-side bearer: `NEAT_AUTH_TOKEN` set **and** `NEAT_AUTH_PROXY` unset, the exact condition under which the bearer hook mounts (§3). A tokenless daemon (loopback dev path) and a proxy-terminated one both report `requiresAuth: false`; those two states serve requests with no bearer, so there is nothing to log in with (ADR-139).
- No project list, no version, no environment info, no whoami. A read client (the hosted dashboard) uses the three booleans to decide whether to prompt for login and which mutation affordances to render disabled; nothing else belongs on this surface.

A read client hits `/api/config` before any bearer-carrying call and caches the result. Two separate decisions ride the payload, and they are kept apart (ADR-139):

- **Login redirect** is suppressed when the daemon needs no bearer: `publicRead`, `authProxy`, **or** `requiresAuth === false` (a tokenless local daemon has no bearer to paste, so bouncing it to `/login` is the bug). When `/api/config` is unreachable, `requiresAuth` defaults to `true`: assume secured, keep the gate.
- **Read-only rendering** stays gated on `publicRead` alone. A `NEAT_PUBLIC_READ=true` reference deployment serves reads with mutations disabled; a tokenless local daemon serves fully writable, because anonymous writes actually work there.

## 4. OTLP ingest honors the same bearer; `NEAT_OTEL_TOKEN` rotates independently

The OTLP HTTP receiver at `:4318` checks `Authorization: Bearer <token>` against `NEAT_AUTH_TOKEN` by default.

For rotation independence, the operator may set `NEAT_OTEL_TOKEN`: when set, OTLP validates against that value while the REST host keeps validating against `NEAT_AUTH_TOKEN`. The two are rotated on independent schedules.

When neither is set, OTLP ingest is unauthenticated and inherits the loopback-only refusal from §3.

The same precedence holds for the OTLP routes served on the REST listener (`otel-ingest.md` §One receiver, two doors): `/v1/traces` on the REST port is gated by the OTLP token, and every other REST route by `NEAT_AUTH_TOKEN`. Which token applies is a property of the route, not of the port it arrived on.

The OTLP/gRPC receiver on `:4317` (opt-in via `NEAT_OTLP_GRPC=true` per ADR-049) honors the same precedence.

## 5. `.env.neat` keeps the localhost default; production overrides through OTel SDK env precedence

The SDK installer (ADR-047 §3) continues to write `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318` into each instrumented service's `.env.neat`. Localhost stays the default: that is what makes the orchestrator's "one command and it works" property hold.

Production redirects through whichever deploy platform the operator picked. Setting `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS` on the platform's env dashboard overrides the file-based default per the OTel SDK's documented precedence (process env > `.env`-loaded vars on most runtimes).

NEAT does **not** codegen a second `.env.neat` for prod. NEAT does **not** edit the operator's deploy-platform config. The orchestrator summary (§1) and `neat deploy` (§2) both surface the exact override block (same format) so the operator never composes the headers by hand.

On main, the `neat init` summary's block (`renderOtelEnvBlock`, packages/core/src/summary.ts) is labelled by where the spans go, and both variants first name what every deployed service needs: its `NODE_OPTIONS` (from its `.env.neat`) and a distinct `OTEL_SERVICE_NAME` (#1964). A checkout bound to hosted (`.neat/binding.json`) gets only the hosted lines, the ones the console's instrument step prints: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=<ingestEndpoint>/v1/traces` and `OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20<otelToken>`, both from the project's cli-credential. Any other checkout gets the hosted lines and then this section's self-hosted `neat deploy` block, each labelled, because the console's order runs `neat init --apply` before `neat project set-hosted`, so a checkout headed for hosted is still local when the summary prints. Values stay placeholders: the summary never prints a token.

## 6. `neat-out/` is appended to `<path>/.gitignore` automatically

When the orchestrator (or `neat init`) writes the snapshot under `<projectDir>/neat-out/`, it also ensures `.gitignore` at the project root contains a `neat-out/` line and a `neat.patch` line. `neat.patch` is the SDK install plan a plain `neat init` writes at the project root for review. Ignored, it never lands in a commit by accident, and nothing in the user's repo is deleted to get there (#1975).

Rules:

- **Idempotent, per line.** A line counts as present on an exact match, ignoring surrounding whitespace: `neat-out/` or `neat-out`, and `neat.patch` or `/neat.patch`. Only the missing lines are written, under the NEAT comment header. When both are present, no write occurs.
- **Created when absent.** If `.gitignore` is missing, it is created with both lines.
- **One file outside `neat-out/` itself** that the init flow may modify without an `--apply` opt-in: an un-ignored `neat-out/` leaks the snapshot into git history within one commit, which is a foot-gun no operator wants.
- **Surfaced in dry-run.** `neat init --dry-run` lists the planned `.gitignore` write in the summary alongside the other planned writes.

## Authority

- `packages/core/src/cli.ts`: bare-path dispatch, `neat deploy` verb, summary-block renderer, `.gitignore` append composition.
- `packages/core/src/server.ts`: bearer middleware on `/api/*` and `/events`.

  On main, `mountBearerAuth`, `assertBindAuthority` and `readAuthEnv` live in `packages/core/src/auth.ts`, the orchestrator in `orchestrator.ts`, the `.gitignore` helper `ensureNeatOutIgnored` in `gitignore.ts`, and `neat deploy` in `deploy/detect.ts`.
- `packages/core/src/daemon.ts`: pre-bind validation (`NEAT_AUTH_TOKEN` vs bind address), OTLP bearer wiring.
- `packages/core/src/otel.ts` / `otel-grpc.ts`: `NEAT_OTEL_TOKEN` precedence at the receivers.
- `packages/core/src/neatd.ts`: `neatd start` exit-code branch on the loopback-only refusal.
- `packages/core/src/registry.ts`: the `.gitignore` append helper composes onto the existing init path.
- `Dockerfile`: the deploy-image surface that `neat deploy`'s docker-compose snippet binds against.

## Enforcement

`describe('ADR-073 — one-command CLI + deployment-target + delegated auth')` in `packages/core/test/audits/contracts.test.ts`. Assertions land alongside their implementing PRs; pre-implementation rows surface as `it.todo`. Six families, one per section above.

Full rationale: [ADR-073](../decisions.md#adr-073--one-command-cli-neat-deploy-and-delegated-auth-at-the-daemon-boundary).
