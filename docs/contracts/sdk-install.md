---
name: sdk-install
description: Per-language installer modules. Plan/apply decoupled. Manifests touched, lockfiles never. Idempotent. Composable with init. Delivery is by attachment (ADR-232): NODE_OPTIONS/register for Node, PyPI bootstrap for Python, eBPF automatic instrumentation for Go (Linux, ADR-290), editing no source; source-edit injection (generated otel-init + entry-point require) is a --source-edit fallback.
governs:
  - "packages/core/src/installers/**"
  - "packages/core/src/cli.ts"
  - "packages/otel-node/src/env.ts"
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

For each Node service the installer finds the command that launches the app process and puts `--require @neat.is/otel-node/register` on it (`--import` for an ESM service: `pkg.type === 'module'`, or an `.mjs`/`.mts` entry). The rules, in order:

| Start | Edit | Verified against |
|---|---|---|
| `scripts.start`, else `scripts.dev`: `node <file>` | flag right after `node` | Node |
| `tsx` / `tsx watch`, `nodemon`, `ts-node`, `ts-node-dev` / `tsnd` | flag right after the launcher (after `watch` for `tsx watch`) | tsx 4.23, nodemon 3.1, ts-node 10.9, ts-node-dev 2.0: the preload runs in the app's own process |
| `npm run x`, `npm start`, `pnpm x`, `yarn x` | the rule applied to `scripts.x`, one level deep | |
| `Procfile` `web:` (and other process) lines: the same commands | the same edit on the Procfile line; `npm start` and the like are carried by the script edit | |
| `nx serve [proj]`, `nx run proj:serve` | `--require`/`--import` appended to the target's `options.runtimeArgs` in `project.json` (or `package.json` `nx.targets`), keeping existing entries and the file's layout | executors `@nx/js:node`, `@nrwl/js:node`, `@nx/node:node`, `@nrwl/node:node`, `@nrwl/node:execute`, whose schemas declare `runtimeArgs` |
| `nest start` | `--exec "node --require @neat.is/otel-node/register"` | @nestjs/cli 10 and 12 spawn the app with the `--exec` binary through a shell |
| `Dockerfile` final stage `CMD` / `ENTRYPOINT` running `node` (exec or shell form) | flag after `node` | |
| `Dockerfile` `CMD ["npm","start"]` and the like | carried by the script edit | |

- **Unplaced, with the reason:** a chained, piped or backgrounded script (`&&`, `||`, `;`, `|`, `&`); a launcher not in the table; a nested script indirection; `ts-node` on an ESM service (it takes no `--import`); `nodemon` with its own `exec`; an Nx target whose executor takes no `runtimeArgs`, that a plugin infers, or that sets `runtimeArgs` per configuration; `next`, `nuxt`/`nuxi`, `remix`, `react-router`, `astro` and `vite`, which own their server process; `nest start --no-shell` or with its own `--exec`; a Dockerfile whose final stage copies in no `package.json` or `node_modules` (the image might not carry `@neat.is/otel-node`, and a missing preload stops the app), or whose start is a multi-line instruction or something other than `node` or a package script.
- **Already carried:** a command or `runtimeArgs` that already names `@neat.is/otel-node/register` gets no edit.
- **Service name without `.env.neat`.** A start NEAT placed runs with nothing sourced, so the service name has to reach the app another way, and it must equal the name static extraction gives the service (its ServiceNode name), or the graph splits (#1707). The orchestrator and `neat init` pass that extracted name to the plan, which uses it for `.env.neat` too: the name the service's id is built from (`pkg.name`), so a service qualified by its directory carries `web@web`, not its display name "web (web/)". Per form, the most deterministic carrier:
  - **Dockerfile:** an `ENV OTEL_SERVICE_NAME="<extracted name>"` line just before the start instruction, in the stage that holds it, unless the stage chain already sets `OTEL_SERVICE_NAME` or a `service.name` resource attribute. The image may not contain the repo's `.neat/`, and `ENV` is part of the same reviewed edit.
  - **Package script, Procfile line, Nx target:** the repository's one service map, `<repo root>/.neat/services.json`, shared with the Python installer: `{ "<repo-relative service dir, '.' for the root>": { "name": "<extracted name>", "instrumentations"?: ["<package>#<export>", ...], "nxProject"?: "<Nx project name>" } }`. Keys are sorted; a plan merges only the fields it computed into its own entries and keeps every other entry; a file that isn't a JSON object is reported as unplaced, not rewritten. The repo root is the directory `neat init` and the bare run register (the one `.neat/project.json` lives in), passed to the plan; without it, the nearest directory above the service holding `.neat/project.json`, else the service's own. A service gets its entry whenever one of its starts is placed or already carries the preload. A script can't carry `OTEL_SERVICE_NAME=x cmd` portably, because npm runs scripts through `cmd.exe` on Windows.
  - **Nx target:** the Nx node executors take no env option (their schema.json has `runtimeArgs` and `args` only), and they run the app from the workspace root with `process.argv[1]` set to `@nx/js`'s own shim, so neither the working directory nor the main module points at the project. Nx does name the project: its task runner sets `NX_TASK_TARGET_PROJECT` (and `NX_WORKSPACE_ROOT`) in each task's environment (`nx/src/tasks-runner/task-env.js`, 17.2.6 and 22.0.0), and `@nx/js:node` forks the app with `...process.env` (`node.impl.js`), so the app inherits both. So each Nx project a start-path edit targets gets `nxProject` on the entry of the service that owns the project's directory (the discovered service whose directory is the project's or its nearest ancestor). This is chosen over mapping `NX_FILE_TO_RUN` back through the build target's `outputPath`, which depends on the build configuration in force. A project no discovered service owns has its naming listed as unplaced, and `.env.neat` keeps `NODE_OPTIONS` and `OTEL_SERVICE_NAME`.
  - **The preload** (`@neat.is/otel-node`, `applyNeatEnv`) sets `OTEL_SERVICE_NAME` only when it is unset and `OTEL_RESOURCE_ATTRIBUTES` has no `service.name`, so explicit env always wins. It finds `.neat/services.json` walking up from `NX_WORKSPACE_ROOT` (when set), the main module's directory (`process.argv[1]`, already resolved when the preload runs under `--require` and `--import`) and `process.cwd()`. With `NX_TASK_TARGET_PROJECT` set, the entry whose `nxProject` matches wins; otherwise the deepest key containing the main module's directory (unless the main module is inside `node_modules`, as a runner's shim is), then the deepest containing the working directory. With no entry it falls back to the `name` of the nearest `package.json` to `process.cwd()`, then to the main module (the directory's name when the file has none), as the installer names a service, but never a workspace root's (a `package.json` declaring `workspaces`, or a `pnpm-workspace.yaml` beside it); with neither, the name is left unset rather than guessed. Nothing inside `node_modules` is ever read for a name.
  - **Non-bundled instrumentations travel the same way.** The list the installer writes to `.env.neat` as `NEAT_OTEL_INSTRUMENTATIONS` (`<package>#<export>`, such as `@prisma/instrumentation#PrismaInstrumentation`) also goes, sorted, into the service's entry as `instrumentations` (left out when empty), and into a Dockerfile as an `ENV NEAT_OTEL_INSTRUMENTATIONS=...` line beside the `OTEL_SERVICE_NAME` one when the list is not empty and the stage chain doesn't already set it. The preload reads the list from the entry it took the name from, only when `NEAT_OTEL_INSTRUMENTATIONS` is unset; explicit env wins.
  - Launchers checked: `nx serve` (see the Nx bullet); `npm start -w <pkg>` runs the app in the package's directory; a Dockerfile runs it in `WORKDIR` with the `ENV` set.
  - **Committed.** `.neat/services.json` holds service names, instrumentation names and Nx project names, no secret, and a deploy needs it, so it is meant to be committed. `.neat/.gitignore` keeps only `binding.json` and `connectors.json` out.
- **`.env.neat`:** when the package script start is placed or already carried and no other start the service has (a Procfile line or the Dockerfile's) is unplaced, `.env.neat` carries no `NODE_OPTIONS` and its header says the start commands carry the preload. Otherwise it keeps `NODE_OPTIONS` as the fallback for the unplaced starts. An existing `.env.neat` that still sets `NODE_OPTIONS` once the start path carries the preload is left as it is and named in a warning.
- **Patch and apply:** the plan lists each edit as file, location, before and after, and each unplaced start with its reason; `--dry-run` writes them to `neat.patch` only. Apply checks each edit against the file it finds, writes only `package.json`, `project.json`, `Procfile` and `Dockerfile` inside the service directory, and the repo root's `.neat/services.json`, prints each edit, and restores every file it touched if any write fails (`neat-rollback.patch`). A start-path edit is a one-line, listed change, so reverting a successful apply is restoring the listed files from version control.

#### Tooling skip list (the fallback)

When the preload reaches a process through an inherited `NODE_OPTIONS` (the `.env.neat` fallback for a start NEAT can't rewrite), package managers and task runners inherit it too. The preload doesn't start the SDK in those (ADR-322 decision 2, #2271):

- **The list is data.** `packages/otel-node/src/tooling-processes.json` names each tooling process by the path its entry script ends with (`process.argv[1]`, symlinks resolved, `/` separators), with the tool's name and a source link to the published file that proves the path. A `*` matches within one path segment (`.yarn/releases/yarn-*.cjs`). Code reads the list; no tool name is written in code.
- **Entry scripts, never shims that host the app.** An entry is listed only when the process it names never runs the app's own code in-process. A runner that loads the app in the same process (`ts-node`, `tsx`, Nx's `node-with-require-overrides.js`, Nx's `run-executor.js`) is never listed, so the app under it still starts the SDK.
- **The variable stays.** A skipped process leaves `NODE_OPTIONS` as it is, so the app it launches as a child still loads the preload and starts.
- **Overrides.** `NEAT_OTEL_FORCE=1` starts the SDK in a listed process anyway. `NEAT_OTEL_DEBUG=1` prints one line naming the entry that was skipped. `NEAT_OTEL_DISABLED` still wins over both.

On main, the check runs first in both entries (`register.cjs`, `register.mjs`), before any OpenTelemetry module or ESM loader hook is loaded (packages/otel-node/src/tooling.ts).

### Python

Not yet built (#2270 step 1).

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

**The post-apply install is language-aware (ADR-186).** That automatic package-manager run fires only for a `package.json` edit. The orchestrator keys on the manifest basename of the dependency edits: `package.json` → the JS package manager above; `Gemfile` → `bundle install`; `composer.json` → `composer install`; `go.mod` → `go mod download`. For the non-JS manifests NEAT does **not** run the command: it can't guarantee bundler / composer / the Go toolchain is on PATH, and defaulting to `npm install` there would walk up to an unrelated ancestor `package.json` and resolve the wrong dependencies while the real ones stayed uninstalled. Instead NEAT stages the manifest edit and surfaces the native command in the apply summary (the `dependencyInstructions` tally) for the operator to run: the same instruct-don't-execute pattern the PHP PECL step uses. Only the JavaScript case spawns a process.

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

- `neat init --no-install`: graph + registry without SDK install.
- `neat install <path>`: alias for `init --skip-discovery --skip-registry`.
  On main, `cli.ts` has no `install` verb and no `--skip-discovery` or `--skip-registry` flag.

## Authority

`packages/core/src/installers/`. One file per language. Common patch-application in `installers/shared.ts`. Generated-file templates for the Node installer live in `installers/templates/` (or as inline constants in `javascript.ts`: the location is implementation, not contract; ADR-069 #1).

On main, the templates are `installers/templates.ts`, and Go spans `go.ts`, `go-source-edit.ts`, `go-ebpf.ts` and `go-attach.ts`.

## Enforcement

Existing `describe('SDK install contract (ADR-047)')` block in `packages/core/test/audits/contracts.test.ts`. New `describe('SDK install — apply-side (ADR-069)')` block covers entry resolution, ESM/CJS/TS dispatch, generated-file content, entry-point injection (shebang-aware), `.env.neat` shape, four-deps invariant, idempotency on a second `--apply`, lib-only-skip, allowed write-path restriction, and dry-run/apply path parity. `it.todo` entries flip live as the v0.3.6 implementation lands.

Full rationale: [ADR-047](../decisions.md#adr-047--sdk-install-contract) (interface + plan/apply split) and [ADR-069](../decisions.md#adr-069--neat-init---apply-produces-executable-changes) (apply-side specifics).
