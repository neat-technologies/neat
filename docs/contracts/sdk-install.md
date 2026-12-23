---
name: sdk-install
description: Per-language installer modules. Plan/apply decoupled. Manifests touched, lockfiles never. Idempotent. Composable with init. Delivery is by attachment (ADR-232): NODE_OPTIONS/register for Node, PyPI bootstrap for Python, eBPF automatic instrumentation for Go (Linux, ADR-290), editing no source; source-edit injection (generated otel-init + entry-point require) is a --source-edit fallback.
governs:
  - "packages/core/src/installers/**"
  - "packages/core/src/cli.ts"
  - "packages/otel-node/src/tooling.ts"
  - "packages/otel-node/src/tooling-processes.json"
adr: [ADR-047, ADR-046, ADR-027, ADR-069, ADR-070, ADR-186, ADR-232, ADR-245, ADR-290, ADR-322]
enforcement: [lint, review]
---

# SDK install contract

The second of four v0.2.5 distribution-layer contracts. Sibling contracts: [`init.md`](./init.md), [`project-registry.md`](./project-registry.md), [`daemon.md`](./daemon.md). ADR-069 extends the Node apply surface to write generated SDK setup, inject entry-point imports, and configure per-package service naming (v0.3.6). ADR-070 extends entry detection to `src/`-layout services and scripts-declared entries (v0.3.6).

NEAT's MVP success criterion (ADR-027) requires runtime telemetry. Pre-v1, NEAT installs the OTel SDK across the user's codebase via `neat init`. eBPF and service-mesh capture out of MVP.

On main, Go is built with OpenTelemetry's compile-time instrumentation where NEAT finds the service's `go build` (Go start path, below; packages/core/src/installers/go-start-path.ts), and otherwise attached by eBPF (`neat attach go`, ADR-290; packages/core/src/installers/go-attach.ts). Attachment is the default delivery for every runtime (ADR-232, below).

**Delivery is by attachment (ADR-232).** The default runs the SDK setup, including NEAT's call-site span processor, by runtime attachment, editing no source: **JS/TS** load `@neat.is/otel-node` via `--require` / `--import`, wired through `NODE_OPTIONS` in `.env.neat`; **Python** installs `neat-otel` (PyPI), loaded by a bootstrap; **Go** is attached by eBPF (ADR-290, amending ADR-232 for Go): the installer writes only `.env.neat` (one per binary of a multi-binary module, ADR-255) and prints the `sudo neat attach go` command, once per module. That verb runs the pinned OpenTelemetry Go automatic instrumentation binary (fetched by digest, sha256-checked, and run from a private verified copy) against the built service binary. It needs Linux and root. Without root, or on macOS or Windows, it attaches nothing and says why, naming `--source-edit`; nothing falls back to a source edit. Dependencies still install so the app boots (Node drives `<pm> install`; Python names the follow-up install; Go's eBPF path adds none), but no source file is edited. The source-edit apply this contract describes below (the generated `otel-init` plus the injected entry-point require/import) is retained as a strictly-gated fallback that runs only under an explicit `--source-edit`, for runtimes that cannot set a preload. Rust/C++ stay symbol-static + service-runtime (#1198). When the app itself uses an OpenFeature server SDK, the preload also records each flag evaluation as a semconv `feature_flag.evaluation` event on the active span, never a string value or the evaluation context (ADR-245); it takes no dependency on OpenFeature.

## Start path (ADR-322)

NEAT writes the start path, so the build or launch command of the app process carries the instrumentation and nothing else does (ADR-322, amending ADR-232 §1). These rules hold for every language:

- **The app process only.** The preload goes on the build or launch command of the app: a `node` or `python` command, a task runner's own option for the process it launches, an image's `CMD`, `ENTRYPOINT` or `ENV`, or for a compiled language with no preload (Go), the build command that produces the app's binary. Never in an environment that package managers or task runners inherit.
- **A fallback for what can't be rewritten.** For a start NEAT can't rewrite, `.env.neat` keeps `NODE_OPTIONS` (or its language's equivalent). The preload then skips the processes a data list names as tooling, kept as data beside the other per-library facts, never in code.
- **Deterministic.**
  - The same repo gives the same patch.
  - Every start-path edit appears in the plan with its file and what changed, before and after.
  - A second run changes nothing, and each file can be restored. The restore is built with the writer; `neat init` has no rollback verb on main yet.
  - A start NEAT can't place the preload in is listed as unplaced, with the reason, never guessed.
- **Reviewed.** `neat init` writes the patch; `--apply` and the bare `neat` run apply it and print each start-path edit. On a hosted project the change arrives as a pull request the gate checks.
- **No endpoint or token** is written into a start-path edit. Locally the preload discovers the daemon; a deployed service reads its endpoint and token from its environment.

What each language rewrites lands with the PR that builds it:

### Node

Not yet built (#2270 step 1).

#### Tooling skip list (the fallback)

When the preload reaches a process through an inherited `NODE_OPTIONS` (the `.env.neat` fallback for a start NEAT can't rewrite), package managers and task runners inherit it too. The preload doesn't start the SDK in those (ADR-322 decision 2, #2271):

- **The list is data.** `packages/otel-node/src/tooling-processes.json` names each tooling process by the path its entry script ends with (`process.argv[1]`, symlinks resolved, `/` separators), with the tool's name and a source link to the published file that proves the path. A `*` matches within one path segment (`.yarn/releases/yarn-*.cjs`). Code reads the list; no tool name is written in code.
- **Entry scripts, never shims that host the app.** An entry is listed only when the process it names never runs the app's own code in-process. A runner that loads the app in the same process (`ts-node`, `tsx`, Nx's `node-with-require-overrides.js`, Nx's `run-executor.js`) is never listed, so the app under it still starts the SDK.
- **The variable stays.** A skipped process leaves `NODE_OPTIONS` as it is, so the app it launches as a child still loads the preload and starts.
- **Overrides.** `NEAT_OTEL_FORCE=1` starts the SDK in a listed process anyway. `NEAT_OTEL_DEBUG=1` prints one line naming the entry that was skipped. `NEAT_OTEL_DISABLED` still wins over both.

On main, the check runs first in both entries (`register.cjs`, `register.mjs`), before any OpenTelemetry module or ESM loader hook is loaded (packages/otel-node/src/tooling.ts).

### Python

By attachment, the Python installer writes `opentelemetry-instrument` onto the command that starts the app process. `opentelemetry-instrument` configures the SDK in the process it execs, so package managers and task runners that only start the app don't load it. It also puts its `sitecustomize` directory on `PYTHONPATH`, so every Python process the app starts carries the SDK too: a server's reloader or spawned workers, and also a Python tool the app shells out to (alembic, a management command, `python -m pip`).

- **Where.** In the service directory, in this order: each `Procfile` process line (the `release` phase is a deploy step, not the app, and is left alone); in each `Dockerfile`, `Dockerfile.<x>` and `<x>.Dockerfile`, the effective `ENTRYPOINT`, or the `CMD` when there is no `ENTRYPOINT` or it is only `tini`/`dumb-init`, of the final stage, following `FROM <stage>` back through earlier stages (exec and shell form, line continuations joined, heredoc bodies skipped); and a `Makefile` `run:` target that is one plain command.
- **What is wrapped.** `python`, `python3`, `python3.N`, `uvicorn`, `gunicorn`, `hypercorn`, `daphne`, `granian`, `celery`, `fastapi run`/`dev` and `flask run`, after leading `VAR=value` words, `exec`, and `uv run`, `poetry run` or `pipenv run`. The prefix goes before the launcher word, and nothing else on the line changes. A launcher given by path (`/opt/venv/bin/gunicorn`, `.venv/bin/uvicorn`) gets the wrapper from the same directory (`/opt/venv/bin/opentelemetry-instrument`), since the venv it names is often not on `PATH`. A launcher in a system bin directory (`/usr/bin`, `/bin`, `/usr/local/bin`, `/usr/sbin`, `/sbin`, `/usr/local/sbin`, such as an apt-installed `/usr/bin/python3`) and a bare launcher get the bare `opentelemetry-instrument`, found on `PATH` where pip installed it, since pip never puts console scripts beside the distribution's Python. Gunicorn needs no generated `post_fork` hook: the SDK re-creates the batch processor's worker thread in each forked child, and traces work under pre-fork servers with `opentelemetry-instrument`. NEAT sends traces only.
- **Unplaced, with the reason.** A chained shell command (`&&`, `||`, `;`, `|`, `&`, command substitution); a start inside `sh -c`/`bash -c`; a shell script; any other launcher; a final stage that declares no start and takes it from its base image; a `uv run` option that may take a value; a launcher path whose directory isn't literal (`$VENV/bin/gunicorn`); a `Makefile` `run:` target that isn't a single plain command; and every start, when no manifest will carry `opentelemetry-distro`, since the prefixed command would not be found.
- **Instrumentation packages.** `opentelemetry-instrument` activates only the instrumentation packages that are installed, so the manifest also gets one for each library the service uses. The table is the one `opentelemetry-bootstrap` reads (`bootstrap_gen.py` in opentelemetry-instrumentation), vendored as data and pinned to the release it came from (0.67b2, `==0.67b2` as bootstrap writes it), with its source linked. The libraries are the names the manifest declares plus, for a locked project, every package the lockfile's dependency graph reaches from them (a declared `sqlmodel` locks `sqlalchemy`). A name the graph reaches that isn't itself a locked package (excluded by a marker, or behind an extra nobody asked for) won't be installed, so it doesn't count. The walk never goes through `neat-otel` or an `opentelemetry-*` package, so what NEAT's own packages pull in (`grpcio` for the gRPC exporter, `asgiref` for the ASGI instrumentation) is never read as a library the app uses, and a second run over the new lock adds nothing. `uv.lock` and `poetry.lock` both record each package's dependencies. Each library in the table adds its package, and bootstrap's always-installed set (asyncio, dbapi, exceptions, logging, sqlite3, threading, urllib, wsgi) is added too. A package already declared or locked is skipped. They are OTel packages, so the lock check accepts them as additions. The table is upstream's verbatim except two rows, left out on purpose. `pydantic >= 1.10.2` → `opentelemetry-instrumentation-tortoiseorm`: upstream lists it because Tortoise models are pydantic models, but pydantic is in nearly every FastAPI app, so the row would add the Tortoise ORM instrumentation to apps with no Tortoise; upstream's own `tortoise-orm` row still maps it. `psutil >= 5` → `opentelemetry-instrumentation-system-metrics`: psutil is a common transitive dependency, and system metrics add nothing to the trace graph NEAT reads. Rows that name the same library under another name (`google-cloud-aiplatform` → vertexai, `scylla-driver` → cassandra) stay. One more departure from upstream's set: when `opentelemetry-instrumentation-sqlalchemy` is added or already declared, a driver instrumentation it covers (`-psycopg`, `-psycopg2`, `-asyncpg` and the default `-sqlite3`) is left out unless the service's own code imports that driver (`import psycopg`, `from asyncpg import …`). That is read statically from every `.py` file under the service, skipping what extraction skips: ignored and virtualenv directories, and test and fixture material. The plan lists each decision: "<driver instrumentation> left out: opentelemetry-instrumentation-sqlalchemy already traces these queries, and the service's code doesn't import <module>", or "kept beside opentelemetry-instrumentation-sqlalchemy: <file>:<line> imports <module> directly", accepting that a query through SQLAlchemy is then traced twice. A manifest dependency on the driver doesn't count, since SQLAlchemy needs the driver installed either way. A query through a raw DBAPI connection bypasses SQLAlchemy's events too, so it has no span without the driver's instrumentation. So the same scan also looks for `raw_connection(` (`Engine.raw_connection()`, `AsyncEngine.raw_connection()`), `get_raw_connection(` (`AsyncConnection.get_raw_connection()`), and `.dbapi_connection` / `.driver_connection`. When the service's code uses any of them, the instrumentation of each driver the service uses (declared or locked: `psycopg`, `psycopg2` or `psycopg2-binary`, `asyncpg`) is kept, and `-sqlite3` is kept only when it uses none of those. The plan line names the place: "…psycopg kept beside …sqlalchemy: app/x.py:12 calls engine.raw_connection(), which bypasses SQLAlchemy's events". With both installed, every query makes two DB CLIENT spans that are siblings or separate traces, never nested, so ingest can't fold them. The SQLAlchemy span carries what ingest needs for the database edge on its own: `db.system`, `db.statement`, `db.name` and the peer host (`net.peer.name`). The SQLAlchemy span's peer host gives the same DatabaseNode id extraction mints from the connection URL (`database:<engine>:<host>`), so no twin node appears. Django's instrumentation makes no DB spans (only the request span and optional sqlcommenter comments), so a Django app keeps its driver instrumentation. Like bootstrap, a library whose known version is outside the range its row gives is skipped, and the plan lists it ("<library> <version> is outside <package>'s supported range <range>"). A known version is one the lockfile resolved, or an exact pin in the manifest (`==` in a requirement, or a plain version in a Poetry table). With no known version the package is added, and the plan says so ("<library> version unknown: <package> added without a check against its range <range>"). A bare `openai-v2` is written as `*` in a Poetry table. Unlike `opentelemetry-bootstrap -a install`, which reads what is installed at runtime, this is the same patch every time.
- **Dependencies.** `neat-otel`, `opentelemetry-distro`, `opentelemetry-exporter-otlp` and the instrumentation packages go into `requirements.txt` when there is one, else into `pyproject.toml`: PEP 621 `[project].dependencies` (pip, uv, hatch, PDM, Poetry 2), or Poetry's `[tool.poetry.dependencies]`. A pyproject entry lands before the first existing name that sorts after it (Poetry's `python` key stays first), in the list's own quote style, indentation and trailing-comma habit. A list declared `dynamic` and a `setup.py` are unplaced with the reason. A `requirements.txt` that pins hashes (`--hash=`), or that a Dockerfile installs with `--require-hashes`, is not edited: an entry without a hash would fail the whole install, so the packages and every start are unplaced with the command to regenerate it.
- **Locked projects.** A project whose dependencies install from a lockfile (`uv.lock` or `poetry.lock` in the manifest's directory or above it; `uv sync --frozen` and `poetry install` read only the lockfile) would build without the new packages, and a wrapped start would then fail to find `opentelemetry-instrument`. So the apply runs the project's own lock tool after the manifest edit, in the lockfile's directory, the way the Node apply runs `<pm> install`: `uv lock` for `uv.lock`, and for `poetry.lock` `poetry lock` on Poetry 2 (which keeps locked versions by default) or `poetry lock --no-update` on Poetry 1. Both keep the versions already locked and add the new packages. The lock tool writes the lockfile; NEAT does not write the new lock. NEAT checks the result instead of trusting it:
  - **The diff.** It parses the lockfile before and after the lock, compares the package `name` and `version` entries, and lists every change (package, old version → new version, or added) in the apply output. The plan says which packages the lock adds and that every existing pin must hold.
  - **What is accepted.** Packages that weren't in the lockfile may be added: the OTel packages and what they pull in. An existing package keeps its version, except an OpenTelemetry package (`opentelemetry-*`, `neat-otel`), which may move forward within the same major version by at most one minor version, as a new distro requires.
  - **What is rejected.** If any other existing package is removed or changes version, or an OTel package moves further than that or goes back, NEAT puts the lockfile and the manifest back byte for byte. That restore is the only time NEAT writes a lockfile's bytes, and it writes only the bytes that were there before. No start is wrapped; each is listed as unplaced with the changes it refused and the exact command for the user to run and review (`uv add …` or `poetry add …` with the three packages, in the service's directory).
  - **A failed lock.** If the lock tool itself fails, the apply restores every file the same way and reports the failure.
  - **Starts last.** The start-path edits are written only after the lock is accepted. When the lock tool is not on `PATH`, or the lockfile is `pdm.lock` (whose lock NEAT doesn't run), the manifest edit is planned but every start is unplaced: "its dependencies install from <lockfile>, which doesn't have the OTel packages yet: run `<lock command>` and re-run neat". A start is never wrapped half-way. The apply summary names what's left to run: `uv sync`, `poetry install`, `pip install -r requirements.txt` or `pip install -e .`.
- **Service name.** The spans' `service.name` must equal the name static extraction gives the service (the name inside the ServiceNode's id, which is its `pkg.name`: for Python `[project].name`, then `[tool.poetry].name`, then the directory name; for a service discovery qualified by its directory, the qualified `web@web`, never the display name `web (web/)`, since spans join their node by the id), or runtime and static split into two services. The start path carries it, and an explicit setting always wins:
  - a Dockerfile whose start is wrapped gets `ENV OTEL_SERVICE_NAME=<name>` on the line after the final stage's `FROM`, unless the final stage or a stage it builds on already sets `OTEL_SERVICE_NAME` with `ENV`; an `ENV` is overridden by `docker run -e` and platform settings;
  - a wrapped Procfile or Makefile command is prefixed with `OTEL_SERVICE_NAME=${OTEL_SERVICE_NAME:-<name>}` (`$$` in a Makefile), so a value set in the environment is kept, unless the command already assigns it. A line wrapped before this rule gets only the prefix;
  - for any other start, `.neat/services.json` at the project root, one JSON object shared by every language's installer, maps each service's repo-relative directory (`.` for the root) to an object: `{ "<dir>": { "name": "<extracted name>" } }`. Other installers add their own optional fields (Node's `instrumentations` and `nxProject`), and a reader ignores fields it doesn't use. The apply adds `name` where a directory has none, keeps every other field, and never changes a `name` already there. When `OTEL_SERVICE_NAME`, a `service.name` in `OTEL_RESOURCE_ATTRIBUTES` and the launcher's `--service_name` are all unset, `neat-otel`'s discovery walks up from the working directory (at most 8 levels) to the nearest `.neat/services.json` and takes the name of the deepest key that contains the working directory.
- **Shown, then applied.** Each edit is in the plan with its file, line, before and after; the patch lists every unplaced start with its reason; `--apply` and the bare run print both. A second run plans no edit. Each start-path edit names its line, and the apply checks that line still reads `before`; if any file changed since the plan, the apply restores every file it touched and writes `neat-rollback.patch`. After a successful apply, the before and after lines are the reversal.
- **No endpoint or token.** None is written into a start-path edit. Locally, `neat-otel` finds the daemon: when `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` are unset, it walks up from the working directory, at most 8 levels, to the nearest `neat-out/daemon.json` and sets `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:<ports.otlp>/projects/<project>/v1/traces` with `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf`, the same rule as `@neat.is/otel-node`. `NEAT_OTEL_TOKEN` becomes `OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20<token>`, and the logs and metrics exporters default to `none`. This runs in the `opentelemetry-instrument` launcher, through the `opentelemetry_environment_variables` entry point, because the app's exporter is configured before any `opentelemetry_post_instrument` hook runs. A deployed service sets the endpoint and token in its environment.

### Go

Go has no preload, so the start path is the build. NEAT rewrites the `go build` that produces a service's binary to build with OpenTelemetry's compile-time instrumentation, `otelc` (open-telemetry/opentelemetry-go-compile-instrumentation), pinned at **v1.3.0**. otelc compiles net/http, database/sql, gRPC, the common routers and database, cache and messaging clients into the binary, sets up the SDK from the standard `OTEL_*` variables, and restores `go.mod` and `go.sum` after the build. No source file changes, no root is needed, and it runs on any OS the Go toolchain runs on. Grain is service, route and query: otelc stamps no `code.*`. NEAT's call-site rule (the stamper as an otelc rule file) is added once an otelc release carries `--extra-rules` (#2270).

- **Where.** In the module directory, and Dockerfiles in each `cmd/<name>` directory: `Dockerfile`, `Dockerfile.*` and `*.Dockerfile` `RUN` instructions (shell form); `Makefile`, `makefile` and `GNUmakefile` recipe lines; `*.sh` scripts at the module root and in `scripts/` and `script/`. A line with a `\` continuation counts as one command.
- **The rewrite.** Two edits per build, each listed with its file and line:
  - A line inserted just before the build installs the pinned otelc for the build host: `GOOS= GOARCH= GOBIN="$(go env GOPATH | cut -d: -f1)/bin" GOFLAGS=-mod=mod GOSUMDB=sum.golang.org go install go.opentelemetry.io/otelc/tool/cmd/otelc@v1.3.0`. A Dockerfile's copy is its own `RUN`, carrying the build's `RUN` flags (`--mount=...`); a Makefile's copy keeps the recipe's `@`/`-` prefix. Clearing `GOOS`/`GOARCH` builds otelc for the machine that runs the build even when the app cross-compiles. The Go checksum database verifies the module's SHA-256 (`h1:`) hash against the pinned version, so nothing unverified runs. otelc goes into the bin directory of the first `GOPATH` entry: where `go install` puts binaries by default and the module cache lives by default, so it is writable wherever modules already download (`/go` in the golang images, `~/go` on a dev machine), and taking the first entry keeps a list-valued `GOPATH` (`a:b`) working.
  - The build itself becomes `<its own VAR=value prefix> "$(go env GOPATH | cut -d: -f1)/bin/otelc" go build <its own arguments>`, the same path the install line wrote (`$$` in a Makefile).
- **`.otelc-build/` stays out of git.** otelc leaves its scratch directory in the module directory after a build. With a build placed or carried, the module's `.gitignore` gets `.otelc-build/` under a `# otelc build scratch (added by neat, ADR-322)` comment, listed in the plan like the other edits; the file is created when absent, and nothing is added when a line already covers it (as `neat-out/` is kept out, one-command-cli.md §6). `.dockerignore` is left alone: a build inside the image writes `.otelc-build/` in the container, not the context, and a host copy that rides in with `COPY . .` is replaced by otelc's next setup.
- **The service name.** A Dockerfile whose build NEAT rewrote also gets `ENV OTEL_SERVICE_NAME=<service>` in its final stage, under a `# Added by neat (ADR-322)` comment, unless the file already names `OTEL_SERVICE_NAME` or the service is ambiguous. The endpoint and token come from the environment at run time: locally from `.env.neat` as before, deployed from the platform. Nothing is compiled into the binary.
- **Unplaced, with the reason:**
  - a build chained with another command (`&&`, `||`, `;`, `|`, `&`) or behind anything but `VAR=value` assignments;
  - a `go` command taken from a variable (`$(GO) build`), a `go build` inside a make variable, an exec-form or heredoc `RUN`;
  - a build whose toolchain may be below Go 1.26. otelc needs the toolchain at 1.26, not go.mod's `go` line: a `go 1.13` module builds and runs under otelc on a Go 1.26 toolchain, while a Go 1.22 toolchain fails even when `GOTOOLCHAIN=auto` fetches 1.26 to install otelc (the build itself still runs on 1.22, which can't read the `tool` directive otelc writes). So:
    - a Dockerfile stage on a `golang` image reads the toolchain from the tag (directly, through an `ARG` default, or from an inherited stage). Below 1.26 is unplaced. A tag that pins no version (`golang`, `latest`, `alpine`, `alpine3.17`, an unresolved `ARG`) is unplaced as "the golang image tag doesn't pin a Go version", because a cached `golang:<tag>` can be any release. These images set `GOTOOLCHAIN=local`, so go.mod's `toolchain` line can't raise them;
    - any other image, a Makefile and a script run on a toolchain the repo doesn't name. They are placed only when go.mod's `go` or `toolchain` line is at 1.26 or later, which makes Go's default `GOTOOLCHAIN=auto` switch to such a toolchain (checked: Go 1.22 with `toolchain go1.26.5` builds under otelc);
    - a Makefile or script that a Dockerfile stage runs (`RUN make ...`, `RUN ./build.sh`) is unplaced too when that stage's golang image is below 1.26 or pins no version, with the stage named in the reason. That image's `GOTOOLCHAIN=local` ignores go.mod's `toolchain` line: a go 1.25 module with `toolchain go1.26.0` builds on `golang:1.25`, and otelc's install line would break that image build;
  - a module Dockerfile with no `go build` and no `make` or script in a `RUN`, so the binary is built elsewhere.
- **Never instrumented but silent.** otelc only sees what its rules cover, so the plan checks the module's libraries first. The data is `packages/core/src/installers/otelc-coverage.json`, pinned with otelc (v1.3.0, otelc-contrib v0.1.0): each covered package links the rule file that instruments it, read from otelc's instrumentation manifest, and each listed uncovered one says why. NEAT reads the packages the module's own non-test `.go` files import (whatever their build tags, so a package imported only under a tag the build doesn't set still counts), because go.mod names modules, not packages, and can't tell pgx through `database/sql` (`pgx/v5/stdlib`, covered) from native pgx (not covered), or show `net/http`. go.mod's require versions are checked against a rule's minimum version.
  - An uncovered HTTP server framework (fasthttp, Fiber v1 and v3, Hertz, Echo before v4, or Echo v4 below 4.2.0): every build of the module is unplaced, with the reason `otelc v1.3.0 doesn't instrument <pkg>, so this service would build instrumented but report nothing` (or, when other covered libraries are imported, `... so this service's requests through it would go unseen`), and eBPF attach stays the plan. The requests are what puts the service on the graph; without them a build would look instrumented and show at most stray client spans.
  - A covered server, or no HTTP server, with an uncovered client, driver or broker (native pgx, redigo, go-redis before v9, NATS, sarama): the build is placed, and the plan warns `otelc v1.3.0 doesn't instrument <pkg>, so this service's calls through it won't be seen`. The service still reports its requests and everything else otelc covers, and eBPF attach wouldn't see those libraries either.
  - Nothing covered imported at all: unplaced, `otelc v1.3.0 instruments none of the libraries this module imports, so this service would build instrumented but report nothing`.
- **eBPF stays** for what NEAT can't rebuild. When no build is placed or already carried, the plan is eBPF attach as before (ADR-290), and the unplaced builds are listed with it. `--source-edit` is unchanged and writes no start path.
- **Idempotent and reversible.** A build that already runs otelc is left alone. `restoreGoStartPath` (packages/core/src/installers/go-start-path.ts) removes the inserted lines, the `ENV` and the `.gitignore` entry and puts the `go build` back, and a failed apply restores every file it touched.

On main, no start path is written: `.env.neat` carries the preload in `NODE_OPTIONS`, and nothing loads it (packages/core/src/installers/templates.ts:648).

## Installer module interface

```ts
{
  language: 'javascript' | 'python' | ...,
  detect(serviceDir): boolean,
  plan(serviceDir): InstallPlan,
  apply(serviceDir, plan): ApplyResult,
}
```

`plan` and `apply` decoupled: patch can be saved, reviewed, re-applied later.

## In-scope language installers

| Language | Manifest edits | Generated files | Entrypoint edits | Service-name config |
|----------|----------------|-----------------|------------------|---------------------|
| Node | `@opentelemetry/api`, `sdk-node`, `auto-instrumentations-node`, `dotenv` → `package.json` deps (ADR-069 §5) | `otel-init.{js,ts}` adjacent to resolved entry, loads `.env.neat` via `dotenv`, registers `@opentelemetry/auto-instrumentations-node/register` (ADR-069 §1) | First non-shebang line of resolved entry becomes `require('./otel-init.js')` or `import './otel-init.js'` (ADR-069 §3) | `<package-dir>/.env.neat` carrying `OTEL_SERVICE_NAME=<pkg.name>` (scope-preserved) + `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318` (ADR-069 §4) |
| Python | `opentelemetry-distro`, `opentelemetry-exporter-otlp` → `requirements.txt` or `pyproject.toml` | `neat_otel.py`: the call-site span processor (ADR-151), stamping `code.file.path` / `code.line.number` / `code.function.name` on CLIENT/PRODUCER spans; degrades to a no-op when OpenTelemetry is absent | `import neat_otel` injected at the resolved entry point (after a shebang / `from __future__`), plus the `opentelemetry-instrument` prefix on the Procfile command | `OTEL_EXPORTER_OTLP_ENDPOINT` set in orchestration layer |
| Go | Default (eBPF): none. `--source-edit`: OTel API, SDK, OTLP/HTTP exporter, `otelhttp` and `otelsql` requirements → `go.mod`; `go.sum` is never written | Default: none. `--source-edit`: `neat_otel.go` beside each `cmd/*/main.go` and a root `main.go`; `sdktrace.SpanProcessor.OnStart` + `runtime.Callers` stamps stable `code.*` attributes on SERVER, CLIENT and PRODUCER spans | Default: none. `--source-edit` only: `net/http` handlers wrapped with `otelhttp` and `database/sql` opens with `otelsql`, each edit (and each import line added or removed) listed in the plan, idempotent, never on a name a local shadows, and restored by the rollback if the apply fails (ADR-290) | `.env.neat` carrying `OTEL_SERVICE_NAME=<service>` + `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` (the project's path on the daemon); optional `NEAT_SERVICE_ROOT` override |
| Ruby | `opentelemetry-sdk`, `opentelemetry-exporter-otlp`, `opentelemetry-instrumentation-all` → `Gemfile`; `Gemfile.lock` is never written (ADR-186) | `config/initializers/neat_otel.rb` for a Rails app: `OpenTelemetry::SDK.configure` with `use_all`, plus a `caller_locations` span processor stamping `code.file.path` / `code.line.number` / `code.function.name` on CLIENT/PRODUCER spans; degrades to a no-op when the gems are absent | None: Rails convention-loads `config/initializers/*` at boot | Project-scoped OTLP path baked in the initializer, overridable via the standard OTel env vars |
| PHP | `open-telemetry/sdk`, `open-telemetry/exporter-otlp`, `php-http/guzzle7-adapter`, and `open-telemetry/opentelemetry-auto-laravel` (Laravel) → `composer.json` `require`; `composer.lock` is never written (ADR-186) | `neat_otel.php` bootstrap: points the exporter at the project-scoped path and turns on `OTEL_PHP_AUTOLOAD_ENABLED`; degrades to a no-op when the `opentelemetry` extension is absent | None: wired via `auto_prepend_file` or a top-of-`index.php` require | Project-scoped OTLP path + service name baked in the bootstrap. **Requires the `opentelemetry` PECL extension**: a system install composer cannot do; the plan surfaces it as a required user step. File grain deferred (ADR-186) |

On main, the Node default is attachment: `planAttachment` adds `@neat.is/otel-node` (plus instrumentations outside the auto bundle) and writes `.env.neat` with `OTEL_SERVICE_NAME`, `NEAT_PROJECT` and `NODE_OPTIONS`, editing no source (packages/core/src/installers/javascript.ts:1381, packages/core/src/installers/templates.ts:648). Under `--source-edit` the dependency set is three packages, `dotenv` dropped in #369 (packages/core/src/installers/javascript.ts:78), and the generated file constructs a `NodeSDK` and reads `<project>/neat-out/daemon.json` at boot.

On main, the Python processor stamps CLIENT, PRODUCER and SERVER spans (packages/core/src/installers/python.ts:59), and attachment adds the `neat-otel` PyPI package instead of writing `neat_otel.py` (packages/core/src/installers/python.ts:43).

**Java, .NET, Rust**: out of MVP. Each requires a successor ADR. Ruby (Rails) and PHP (Laravel) joined the in-scope set in ADR-186: Ruby reaching file grain through its call-site processor, PHP landing route/table/service grain with the PECL requirement surfaced and file grain a documented follow-up. Python reaches apply-side parity with the Node generated-file pattern through the `neat_otel.py` call-site processor (ADR-151): the entry point is resolved from the Procfile run command (`uvicorn`/`gunicorn`/`python`/`fastapi run`) or the conventional entry-point names, the processor is written and its import injected idempotently, and the SERVER span stays route/service-grained (it is created before the handler runs) while CLIENT/PRODUCER DB and HTTP spans reach file grain.

## Node entry-point resolution (ADR-069 §2 + ADR-070)

The Node installer resolves a service's entry point in this order:

1. **`pkg.main`**: when present **and the file exists on disk**. A `main` pointing at a missing build output (e.g. `dist/index.js` pre-build) falls through to the next step rather than marking the package lib-only (ADR-070).
2. **`pkg.bin[<pkg.name>]`**: when `pkg.bin` is a string, treat as the entry; when `pkg.bin` is a map, prefer the entry keyed on the package name. Resolved when the path exists.
3. **Entry parsed from `pkg.scripts.start`** (ADR-070): tokenise the script, skip recognised launchers (`node`, `ts-node`, `tsx`, `ts-node-dev`, `nodemon`, `npx`, `pnpm`, `yarn`, `npm`, `cross-env`, `dotenv`, `--`) and flag tokens (start with `-`) and env-var assignments (`FOO=bar`), then return the first remaining token that names a file inside the package. Chained shells (`a && b`) or pipes cause the tokeniser to bail and the heuristic falls through.
4. **Entry parsed from `pkg.scripts.dev`** (ADR-070): same tokeniser. Captures `tsx watch src/index.ts`, `ts-node-dev src/server.ts`, etc.
5. **`src/index.{ts,tsx,js,mjs,cjs}`** (ADR-070): first match, in that extension order.
6. **`src/server.{...}` / `src/main.{...}` / `src/app.{...}` / `src/worker.{...}`** (ADR-070 + #570): each pattern probed in turn, same extension order. Covers conventional Node web-service and background-worker layouts.
7. **`server.{...}` / `app.{...}` / `main.{...}` / `worker.{...}`** at the package root (#545 + #570): a runnable app or queue worker commonly keeps its entry at the repo root under a conventional name with no `scripts.start` and a stale `pkg.main`. Probed just before the root-`index` fallback so it's the last resort after the manifest/script/src signals but still keeps the app from silently dropping out of instrumentation.
8. **`index.{ts,tsx,js,mjs,cjs}`** at the package root: the original ADR-069 §3 fallback.

Packages with no resolvable entry across all eight steps are **lib-only** and skipped. The apply summary logs each skip with reason `lib-only` so the user can see coverage. A lib-only package that nonetheless declares a web-framework or background-worker dependency (`appFrameworkDependencies`) is almost certainly a missed app entry, not a real library: the orchestrator names the matched dependency and the recovery path loudly (#545 #570) instead of folding it into the silent `lib-only N` tally.

## ESM/CJS + TS/JS dispatch (ADR-069 §1, §3)

- **ESM** when `pkg.type === 'module'` OR the entry extension is `.mjs`/`.ts`/`.tsx`. Inserted line is `import './otel-init.js'` (or extensionless form for TS).
- **CJS** otherwise. Inserted line is `require('./otel-init.js')`.
- **TS template** when the entry ends in `.ts`/`.tsx`. The generated `otel-init.ts` compiles through whatever TS pipeline the host package already uses.
  On main, `dispatchEntry` picks one of four flavors: `.mjs`, or `.js` with `pkg.type === 'module'`, generates `otel-init.mjs`; `.cjs`, or `.js` otherwise, generates `otel-init.cjs`; `.ts`/`.tsx` generate `otel-init.ts`, ESM or CJS by `pkg.type`, imported without the extension (packages/core/src/installers/javascript.ts:681).

The relative path is computed against the entry's directory so the injection works regardless of the entry's depth inside the package.

## Per-project `OTEL_SERVICE_NAME` (ADR-069 §4, amended v0.4.1 — refs #339)

`.env.neat` lives at the package root and carries `OTEL_SERVICE_NAME=<project>`: the registered project name the orchestrator just wrote to `~/.neat/projects.json`. Every package the installer touches in a single `neat init <path>` (or `neat <path>`) run shares the same value because the daemon routes spans by registered project name (see [`daemon.md`](./daemon.md) §routeSpanToProject). Threading the project through `plan(serviceDir, { project })` keeps the OTLP wire identity and the registry key aligned end-to-end; any divergence drops spans silently on nested-app / monorepo shapes where the inner package name doesn't equal the outer directory.

On main, `OTEL_SERVICE_NAME` is the package's own `pkg.name`, the ServiceNode name (packages/core/src/installers/javascript.ts:185). The project travels in the OTLP route instead: the advisory `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:4318/projects/<project>/v1/traces` under source-edit, `NEAT_PROJECT=<project>` under attachment (packages/core/src/installers/templates.ts:648), #367.

Ad-hoc / test callers may invoke `plan(serviceDir)` without threading a project: the installer falls back to the package's own `pkg.name` (scope-preserved) so the generated `.env.neat` stays well-formed and ad-hoc fixtures don't need to fabricate a registry entry. Production paths (`neat init`, the bare-`neat <path>` orchestrator, `neat sync`) always pass the project.

The generated `otel-init` file loads `.env.neat` via `dotenv` so the service name is in scope before the auto-instrumentation hook runs. This is why `dotenv` joins the Node dependency list as the fourth package.

On main, the generated `otel-init` no longer loads `.env.neat` and `dotenv` is not added (#369, packages/core/src/installers/javascript.ts:74).

## Patch shape

```ts
InstallPlan = {
  language: string,
  dependencyEdits: Array<{ file, kind: 'add'|'remove', name, version }>,
  entrypointEdits: Array<{ file, before, after }>,
  envEdits: Array<{ file, key, value }>,
  generatedFiles?: Array<{ file, contents }>,  // ADR-069 §1
}
```

On main, `InstallPlan` also carries `serviceDir`, `libOnly?`, `entryFile?` and `framework?`, and a dependency edit's `kind` includes `'upgrade'` (packages/core/src/installers/shared.ts:19, :52).

The plan is what `init` writes to `neat.patch`. The dry-run rendering names every file the apply phase would write, with the exact lines that would land: diff-shaped, reviewable byte-for-byte (ADR-069 §8).

## Lockfiles never touched

Installers update **manifests** only. NEAT never writes lockfile bytes directly: the `FORBIDDEN_LOCKFILES` set in `installers/index.ts` is the regression scan.

After `--apply` mutates `package.json`, the orchestrator runs the project's own package manager (`npm install` / `pnpm install` / `yarn install` / `bun install`) so the lockfile updates as a normal side effect of the package manager's own resolution pass (issue #381). Detection picks the manager by walking up from the service directory for the first matching lockfile (priority: `bun.lockb` → `pnpm-lock.yaml` → `yarn.lock` → `package-lock.json`); no lockfile anywhere defaults to `npm install` at the service root. Install failures surface in the orchestrator summary and the orchestrator exits non-zero so the operator never sees a `Cannot find module '@opentelemetry/sdk-node'` on first boot.

**The post-apply install is language-aware (ADR-186).** That automatic package-manager run fires only for a `package.json` edit. The orchestrator keys on the manifest basename of the dependency edits: `package.json` → the JS package manager above; `Gemfile` → `bundle install`; `composer.json` → `composer install`; `go.mod` → `go mod download`. For the non-JS manifests NEAT does **not** run the command: it can't guarantee bundler / composer / the Go toolchain is on PATH, and defaulting to `npm install` there would walk up to an unrelated ancestor `package.json` and resolve the wrong dependencies while the real ones stayed uninstalled. Instead NEAT stages the manifest edit and surfaces the native command in the apply summary (the `dependencyInstructions` tally) for the operator to run: the same instruct-don't-execute pattern the PHP PECL step uses.

Two cases spawn a process: the JavaScript install above, and the Python lock step (ADR-322). The Python lock step runs when a `pyproject.toml` edit is governed by a `uv.lock` or `poetry.lock` (in the manifest's directory or the nearest one above it), or when that lockfile doesn't list `neat-otel` yet. At plan time NEAT runs `uv --version` or `poetry --version` in the lockfile's directory as the PATH guard. If the tool answers, the Python apply runs it there after the manifest edit and before any start is wrapped: `uv lock`; `poetry lock` on Poetry 2; `poetry lock --no-update` on Poetry 1, chosen by the major version the guard printed. Only the project's own locker runs, found by that guard, with no network access beyond its own. NEAT then diffs the lockfile per package and accepts only additions plus a bump of at most one minor version for an OTel package. Otherwise it restores the lockfile and the manifest byte for byte and lists the starts as unplaced (see Locked projects, above). If the tool doesn't answer, or the lockfile is `pdm.lock`, nothing is spawned, and the lock command is named in each unplaced start's reason. The lock tool writes the lockfile; NEAT never writes its bytes. `pip`, `uv sync` and `poetry install` are never run: the summary names them for the operator.

On main, the Go follow-up command is `go mod tidy` (packages/core/src/installers/go.ts:330).

ADR-046's "lockfiles never touched" rule remains the binding contract: it forbids NEAT editing lockfile contents. The user's own package manager updating the lockfile as a side effect of installing the manifest edits is consistent with that rule.

## Allowed write paths (ADR-069 §7)

The Node installer's apply phase may write only to:

- `<package-dir>/package.json`: dependency additions, no version bumps on existing entries.
  On main, the Node installer emits a `kind: 'upgrade'` edit when an existing entry's range doesn't intersect the expected one (`needsVersionUpgrade`, packages/core/src/installers/javascript.ts:792), and source-edit writes `otel-init.{cjs,mjs,ts}`.
  On main, an added dependency lands in sorted position among the existing ones (before the first name that sorts after it, so an unsorted list keeps its order), and the file keeps its own indentation, line endings and trailing newline (`applyDependencyEdits`, packages/core/src/installers/javascript.ts; #1964).
- `<package-dir>/otel-init.{js,ts}`: generated SDK setup.
- `<package-dir>/.env.neat`: by attachment, `OTEL_SERVICE_NAME`, `NEAT_PROJECT`, `OTEL_EXPORTER_OTLP_PROTOCOL`, `NEAT_OTEL_INSTRUMENTATIONS` when the service needs instrumentations outside the auto bundle (`<package>#<export>`, comma-separated, loaded by the preload), and `NODE_OPTIONS`, with no endpoint (the preload resolves the project's daemon itself); under `--source-edit`, `OTEL_SERVICE_NAME`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` as an advisory default the generated `otel-init` overrides from `neat-out/daemon.json`, and `OTEL_EXPORTER_OTLP_PROTOCOL` (`renderEnvNeat`, `installers/templates.ts`).
  On main, the attachment `.env.neat` also carries, as comments only, what a deployed service needs for a hosted project: `NODE_OPTIONS` and a distinct `OTEL_SERVICE_NAME` on every deployed service or process, plus `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=<ingestEndpoint>/v1/traces` and `OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20<otelToken>` from the project's cli-credential, the lines the console prints (#1964). No endpoint or token is ever written as a value.

Any other write from an installer module is a contract violation. A Prisma schema is one of those other files: the installer never edits `schema.prisma`, even when runtime spans depend on it.
On main, when a service depends on `@prisma/client` at a version from 4.2.0 up to but not including 6.1.0, Prisma emits spans only if the schema's `generator` block lists `tracing` in `previewFeatures` (tracing was a preview feature from 4.2.0 and went GA in 6.1.0). The Node plan checks the schema it resolves the way static extraction does (static-extraction.md, `resolvePrismaSchema`) and, when the flag is missing, carries a warning that `neat init` and `neat <path>` print before writing anything: the schema file, the Prisma version, and the one-line fix (add `previewFeatures = ["tracing"]` to the generator, then run `prisma generate`). Below 4.2.0 the warning says Prisma has no tracing at all. When the schema is unresolved because `prisma.config.ts` computes it, the warning says the flag could not be checked and why, rather than reading another schema.
On main, `@prisma/instrumentation` is pinned to match the client, because Prisma publishes the two in lockstep (every `@prisma/client` release from 4.1.0 on has an `@prisma/instrumentation` release of the same version) and the interface the client calls on the instrumentation changed between releases, not only between majors (4.8.0's instrumentation hands the client a `middleware` flag; 4.16.2's hands it a tracing `helper`; 6.x adds a `V<major>_PRISMA_INSTRUMENTATION` key). Neither package declares a supported range for the other. `@prisma/instrumentation` exists on npm from 4.1.0 on (there is no 3.x and no 4.0.0). When the installed or locked client version is known, is 4.2.0 or later, and is not a prerelease, the instrumentation is pinned to that exact version; a prerelease client gets its major's caret range. Otherwise the client's major (`^4.0.0`, `^5.0.0`, `^6.0.0`, `^7.0.0`), and `^5.0.0` when the range names no major. A client below 4.2.0 (installed, locked, or a declared range that allows nothing newer) has no tracing, so no Prisma instrumentation is added at all, and the init warning says so (#2271). The version is the installed one (`node_modules/@prisma/client/package.json`, walking up for a hoisted install), then `package-lock.json`, then the declared range, which warns only when no version it allows is 6.1.0 or later. The plan never regenerates the client. The version and schema reads live beside the schema resolver (`installedPrismaClientVersion`, packages/core/src/extract/databases/prisma-schema.ts), so the installers name no lockfile; the warning itself is `prismaTracingWarning` (packages/core/src/installers/prisma-tracing.ts) (#2271). The lockfile list from `installers/index.ts` (`FORBIDDEN_LOCKFILES`) remains the regression scan.

## Idempotency

`plan(dir)` returns empty plan when the SDK is already installed end-to-end. Re-running `init --apply` produces no diff. No version-bump churn.

Per-write idempotency (ADR-069 §6):

- `otel-init.{js,ts}` already adjacent to the entry → log `already instrumented`, skip the file write **and** the entry-point injection.
- Entry's first non-shebang line already matches the injection pattern → skip the injection (covers cases where the user pre-instrumented).
- `.env.neat` already present → preserve it; never overwrite.
  On main, an existing `.env.neat` with no `NODE_OPTIONS` (the shape `--apply` wrote before attachment, typically pinning `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:4318/...`) is still preserved, and the attachment plan carries a warning that `neat init` and `neat <path>` print before writing anything: the file, the endpoint it pins, and the fix (delete or rename it and re-run, or add the `NODE_OPTIONS` line by hand). A file that has `NODE_OPTIONS` is never flagged, whatever else the user changed in it (`staleEnvNeatWarning`, packages/core/src/installers/javascript.ts; #1964). Replacing such a file automatically would amend this rule and is left to a decision.
- Dep already in `package.json` at any version → no-op.
  On main, see the `'upgrade'` edit above (packages/core/src/installers/javascript.ts:792).

## Patch is deterministic

Same input → same patch. Reviewable byte-for-byte across runs.

## Apply failure is recoverable

Partial success → emits `neat-rollback.patch`. NEAT does not silently leave broken state.

## Apply summary (ADR-069 §9)

The apply phase returns a per-package summary the CLI logs at the end of `neat init --apply`:

```
instrumented N, already-instrumented M, lib-only K
```

On main, the line reads `apply: instrumented N, already-instrumented M, lib-only K`, with `browser-bundle`, `react-native` and `go-attach` counts appended when non-zero (packages/core/src/cli.ts:808).

The structured shape lives in `installers/shared.ts` so successor language installers return the same.

## Composability

- `neat init --no-install`: graph + registry without SDK install. No manifest, start-path or service-name edit is planned or applied, and init says so.
- `neat install <path>`: alias for `init --skip-discovery --skip-registry`.
  On main, `cli.ts` has no `install` verb and no `--skip-discovery` or `--skip-registry` flag.

## Authority

`packages/core/src/installers/`. One file per language. Common patch-application in `installers/shared.ts`. Generated-file templates for the Node installer live in `installers/templates/` (or as inline constants in `javascript.ts`: the location is implementation, not contract; ADR-069 #1).

On main, the templates are `installers/templates.ts`, and Go spans `go.ts`, `go-source-edit.ts`, `go-ebpf.ts` and `go-attach.ts`.

## Enforcement

Existing `describe('SDK install contract (ADR-047)')` block in `packages/core/test/audits/contracts.test.ts`. New `describe('SDK install — apply-side (ADR-069)')` block covers entry resolution, ESM/CJS/TS dispatch, generated-file content, entry-point injection (shebang-aware), `.env.neat` shape, four-deps invariant, idempotency on a second `--apply`, lib-only-skip, allowed write-path restriction, and dry-run/apply path parity. `it.todo` entries flip live as the v0.3.6 implementation lands.

Full rationale: [ADR-047](../decisions.md#adr-047--sdk-install-contract) (interface + plan/apply split) and [ADR-069](../decisions.md#adr-069--neat-init---apply-produces-executable-changes) (apply-side specifics).
