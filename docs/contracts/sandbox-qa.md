---
name: sandbox-qa
description: The sandboxed checks `neat gate --sandbox` runs in Docker (ADR-286): the repo's own tests, a call to every extracted route, the QA steps in `.neat/qa.json`, a replay of `.neat/traffic.json`, and a run of the checkout's n8n workflows against a stub (ADR-294). Each is a gate condition provider. Recon (neat#1987) adds booting a compose topology, one stub for every external host, and a `cases` condition with injected faults and side-effect counts. Governs the container rules (network only during the image build, nothing mounted, nothing published, everything removed afterwards), the two repo files, what each check passes, fails and reports unknown on, and what may appear in a verdict.
governs:
  - "packages/core/src/sandbox/**"
  - "packages/core/test/sandbox-*.test.ts"
  - "packages/types/src/sandbox.ts"
adr: [ADR-286, ADR-282, ADR-277, ADR-294, ADR-297, ADR-310, ADR-311]
enforcement: [review]
---

# Sandbox QA contract

`neat gate --sandbox` runs four checks against a change in Docker, plus `n8n-workflows` when the change holds n8n workflows (ADR-294), and files each as a condition on the gate verdict (ADR-286). They are condition providers ([`no-regression-gate.md`](./no-regression-gate.md) section 5), all required unless the repo's `.neat/recon.yml` sets one other than `tests` to `warn` ([`recon-suite.md`](./recon-suite.md) section 3), all in the `sandbox` evidence section. The code is `packages/core/src/sandbox/`, in the tooling layer. The two repo files' schemas are in `@neat.is/types` (`sandbox.ts`).

## 1. The container rules

These hold for every container the sandbox starts. A change to any of them is a change to this contract.

- **Network only while the image builds.** The image build may reach the network, because installing dependencies needs it. Install scripts run by default, in that build only. Everything that runs afterwards has no route out: the test run uses `--network none`, and a booted app sits on a Docker network created `--internal`. Any run that reaches an external host, an n8n run (section 5) or a booted topology (section 7), has one stub container NEAT builds on the run's `--internal` network, under one alias per outbound host (section 8). There is one stub for both: n8n and apps use the same image and the same answer rules. The stub is capped, unprivileged and removed like any other sandbox container, and has no route out either.
- **Nothing from the host.** No volume, bind mount or env file. The host's environment is never passed in. The only variables an app container gets are `PORT` and the literal `app.env` values from `.neat/qa.json`. A service booted from a compose file (section 7) also gets the literal values of its `environment` key, and never `env_file`, a value with `${...}` interpolation, or a bare key that would read the host's environment. A container that reaches the stub also gets the variables that make its runtime trust the stub's CA (section 8). An n8n container gets only variables NEAT sets: the stub CA path (`NODE_EXTRA_CA_CERTS`), the encryption-key setting that lets credentials import offline, and its timeouts. Its credentials are fakes NEAT writes from the workflows' `{ type, id }` references, with placeholder values; a real secret or a credentials export never enters.
- **Nothing published.** No port is published to the host. Requests to a booted app come from a second container on the same internal network.
- **Capped.** Every container runs with a memory limit (and the same swap limit), a CPU limit, a process limit, all capabilities dropped and `no-new-privileges`. The image build and the run each have a time limit that NEAT enforces itself by killing the client and removing the container. The defaults are 2048 MB, 2 CPUs, 512 processes and 10 minutes each. The 10 minutes are per image: each build or pull, and each run. On Recon every build, pull and run of one Recon run comes out of that run's 30 minutes (neat#1932, ruling 3). One image past its own 10 minutes is `repo-timeout`. A run whose 30 minutes run out first is `budget`.
- **Not root.** Planned images run as an unprivileged user. A repo's own Dockerfile keeps its user only when the image declares a numeric, non-zero uid. Otherwise (no user, uid 0, or a user by name, which the image could map to uid 0) its container is started as `65534:65534`. A pulled image (a compose `image:`, section 7) follows the same rule as a repo's own Dockerfile. When it is started as `65534:65534`, every path the image declares under `Config.Volumes` (`docker image inspect`) gets a `--tmpfs` owned by `65534:65534`, so an image whose entrypoint would take ownership of its data directory as root (the official Postgres image's `PGDATA`) can write it without root. A tmpfs is memory inside the container: nothing comes from the host, so it is not a volume in this section's sense, and it counts against the container's memory limit. Nothing else changes: no container runs as root, and no capability is added. Experiment 4 (section 10) measures this on Postgres and Redis before the code lands. The container that sends requests runs unprivileged too.
- **A build reads a filtered copy, never the checkout.** Every image build, for a planned Dockerfile and for the repo's own, gets a copy of the checkout made in a temporary directory, with the Dockerfile outside it. Left out of the copy, at any depth: `.git`, `node_modules`, `.venv`, `venv`, `__pycache__`, `.env` and `.env.*`, and every path git ignores. In a git checkout git itself is asked (`git ls-files --others --ignored --exclude-standard`), so `.git/info/exclude` and the user's global excludes file count the same as a `.gitignore`. The `.gitignore` chain extraction uses is read as well, and is the whole answer for a directory git does not know. Inside a git checkout, when git cannot answer (dubious ownership, a damaged `.git`, no git on the machine), no copy is made and nothing is built: every sandbox condition that needed the build is `unknown`, with git's error in its detail. The rule does not depend on the Docker builder, and the repo's own `.dockerignore` can only remove more. Symbolic links are copied as links and not followed. A file git does not ignore is part of the change being checked, tracked or not, as it is everywhere else in the gate.
  On main, the git call also passes `--directory -z` (packages/core/src/sandbox/context.ts:58).
- **Removed afterwards.** Each check removes its containers, its network, its image and its temporary directory when it ends, on every path including a failure and a timeout. A check that failed keeps its image until its one re-run (section 5, Flakes) has finished, and then removes it the same way. Dockerfiles and build copies are written outside the checkout, so the checkout is never modified. Every build is labelled `neat-sandbox=<run id>`, by a `LABEL` line after each `FROM` in the Dockerfile the sandbox builds from and by `--label`, and removal goes by that label as well as by name, so the untagged layers and the build container of a build that never finished are found too. A Dockerfile the sandbox can't parse safely is never changed (Deniz, 2026-12-07, #1890 and #1891): one with an `escape` directive, any `<<` (here-documents, `<<<`, a shift), or a backslash continuation that runs into a blank line, a comment or the end of the file is built exactly as written, labelled by `--label` only, and the check's detail says "stages not labelled". The `LABEL` line leaves later steps' cache alone under BuildKit; the older builder misses the cache for the steps after it. The same holds when the run is stopped by SIGTERM or SIGINT: each docker client in flight is killed along with its process group, nothing new is started, everything the run made is removed, and the process then ends on that signal. Under the scan supervisor the worker does this, and the supervisor waits up to 20 seconds for it before going itself. SIGKILL cannot be caught, so a killed run can leave objects behind; they carry the label.
- **NEAT's UI driver image may be kept** (ruled by the orchestrator, 2026-12-13). The UI driver image ([`recon-ui.md`](./recon-ui.md) §2) holds no checkout content: the pinned Playwright base, the exact `playwright` npm version and NEAT's static driver file. So it may be kept between runs, and a web repo's run doesn't rebuild the multi-GB image every time. Its tag is a sha256 digest of every input that goes into its build (the Dockerfile, each file copied in, and the pinned base), so a changed input is a new image, never a stale one. It carries the label `neat-sandbox-cache`, never the run's own label, so the run's removal leaves it. A run that would use it first removes `neat-sandbox-cache` images created more than 14 days earlier, with a plain `docker rmi`, never forced, so an image another run is using is refused rather than untagged. An unused cached image stays until a later run that uses the cache sweeps it. The stub image is not cached: its plan carries base's fixtures and the run's hosts, and its CA is made for the run (section 8). Anything built from the repo (a planned or repo Dockerfile, a compose `build`, a trust layer `FROM` a repo image) is still removed after every run.
- **Never a live system.** There is no URL to configure. Every request goes to the app inside the sandbox.
- **Recon's telemetry** (neat#1982). On a Recon run each booted service also gets the OTLP variables [`recon-oracles.md`](./recon-oracles.md) §2 lists, and the run adds one more container, the `neat-sink`, on the same internal network with the stub's budget. Its file is read back like the stub log and removed with everything else.

## 2. What may appear in a verdict

A verdict is posted on public pull requests. A check's detail and evidence carry outcomes, counts, timings, HTTP statuses, methods, route templates, step names, where a step was declared, and the path of a replayed request. They never carry test output, a response body, a request body, a request header, or an error message. For `n8n-workflows` they carry workflow keys and names, step names, per-workflow and per-node outcomes and item counts, and never node output or a credential value. For `cases` (section 9) they carry case names, the fault and whether the stub served it, and per host, method and path template a call count and a count of distinct recipients. They never carry a recipient, a recipient hash, a query string or a stub fixture body.

A verdict may carry the number of edges a change's proposal has staged (`stagedCount`, ADR-310). It never carries a staged edge, a Sniper or Recon run id, or a PR reference.

## 3. The image and the start command

- **Runtime.** Node and Python are planned (`runtime.ts`). Node: the major from `.nvmrc` or `engines.node`, the package manager from the lockfile. Python: the version from `.python-version`, dependencies from `requirements*.txt` and an installable project. Anything else has no plan.
- **Tests.** The package's `test` script for Node. For Python, pytest when the project names it, otherwise `unittest` discovery.
- **Starting the app.** In order: `app.start` in `.neat/qa.json`, the package's `start` script, the repo's own `Dockerfile` (its command, and its `EXPOSE` port). With none of those there is nothing to boot.
- **Port and readiness.** The port is `app.port`, else the Dockerfile's `EXPOSE`, else 3000, and is passed as `PORT`. The app is ready when `app.ready.path` (default `/`) answers with any HTTP status within `app.ready.timeoutSeconds` (default 60). An app container that exits first has failed to start.
- **One app, or the compose topology.** Without a compose file the checkout's root is the app, as above. With one, the run boots the compose services as section 7 says, and this section's image and start rules apply to each service that has no `image` and no Dockerfile of its own.

## 4. The repo files

`.neat/qa.json`, every field optional:

```
{
  "app":    { "start": "…", "port": 3000, "ready": { "path": "/", "timeoutSeconds": 60 }, "env": { "KEY": "value" } },
  "routes": { "methods": ["GET", "HEAD", "POST"] },
  "steps":  [ { "name": "…", "service": "api",
                "request": { "method": "POST", "path": "/users", "headers": { … }, "body": … },
                "expect":  { "status": 201, "bodyContains": "…" } } ],
  "cases":  [ { "name": "…", "service": "web", "profiles": ["seed"],
                "request": { … as a step … }, "expect": { … as a step … },
                "faults": [ { "host": "api.vendor.test", "method": "POST", "path": "/v1/send", "fault": "429" } ],
                "effects": [ { "host": "api.vendor.test", "method": "POST", "path": "/v1/send",
                               "exactly": 1, "recipients": { "fields": ["to"], "distinct": 1, "values": ["…"] } } ] } ]
}
```

`.neat/stubs.json`:

```
{ "fixtures": [ { "host": "api.vendor.test", "method": "GET", "path": "/v1/items/{id}", "status": 200, "body": … } ] }
```

A case's `request` and `expect` have exactly a step's shape and rules, including whichever of `expect.status` or `expect.class` the step shape allows (neat#2021 adds `class`), so cases and steps never diverge. A case's `service` is a compose service name, and without it the case goes to the root app. A step may name a `service` the same way, with the same meaning (ruled by the orchestrator, 2026-12-13): on a compose topology the step goes to that service, else to the root service. Without a compose file `service` is ignored, since there is only the one app. `profiles` boots profiled services for that case (section 7). An effect has `exactly` or `atMost`, not both. Sections 8 and 9 give the rules.

`.neat/traffic.json`:

```
{ "requests": [ { "method": "GET", "path": "/users/1", "headers": { … }, "body": "…", "status": 200 } ] }
```

- A missing file is an empty one. A file that is not valid JSON or does not match the shape makes the check that reads it `unknown`. Unknown fields inside `app`, `routes`, a step, a case, a fixture or a recorded request are rejected.
- A step's `expect.status` is one status or a list. Or `expect.class` is a list of status classes (`2xx`, `3xx`, `4xx`, `5xx`); a step gives one or the other, never both. It is what a mined Recon flow's steps use ([`recon-flows.md`](./recon-flows.md) §4). Without either, any status below 400 passes. A step body that is not a string is sent as JSON. A step body is limited to 8000 characters, and a GET or HEAD step carries none. At most 100 steps and 500 recorded requests.
- A recorded request's `status` is for the reader. The replay never compares against it.
- **A change cannot weaken its own QA.** Steps and recorded requests are read from the base checkout and the head checkout, base's first, and an entry head kept unchanged runs once. A base entry that head removed or loosened still runs. `routes.methods` is read from the base checkout only. On the change that first adds a file, base has none and head's entries are what run.
- **Steps from the caller** (`--steps <file>`, a JSON array of steps) are added after the checkouts' own and never replace them.
- **`.neat/recon.yml`** sets Recon's suite policy and refers to these steps by name (`step:<name>`). It never repeats them. Its own base-and-head rule extends this section's ([`recon-suite.md`](./recon-suite.md) section 5).

## 5. The four checks

| Condition | Passes | Fails | Unknown |
|---|---|---|---|
| `tests` | the test command exits 0 | it exits non-zero | no Docker, no plan for the runtime, no test command, the image did not build, the run timed out or ran out of memory, a Python run collected no tests |
| `routes` | no route errors on head that did not on base | a route errors on head and answered on base | head or base could not be booted, or the calls could not be made |
| `steps` | every step passes | a step fails | the app could not be booted, the steps could not be sent, or a file is malformed |
| `n8n-workflows` | no covered workflow or node regressed between base and head | a workflow that completed on base errors on head, or a covered node stops running or changes its item count | no Docker, the image did not build, the instance did not start, or the run timed out |
| `cases` | every case passes: its expectation holds, each fault it names was served, and each side-effect count matches | a case's expectation or a side-effect count does not hold, with every fault it names served | a fault the stub log doesn't show as served, a service on the case's flow did not become ready, the stub log could not be read, or a file is malformed |
| `replay` | head answers every recorded request with the status base does | head answers one with a different status | either side could not be booted, the requests could not be sent, or a file is malformed |
| `ui` | no page that loaded on base breaks on head ([`recon-ui.md`](./recon-ui.md) §6) | a page that loaded on base breaks on head | no Docker, the image or the app or the browser didn't start, out of budget, or a file is malformed. Reserved platforms are noted, never judged |
| `visual` | every page compared is within the threshold ([`recon-ui.md`](./recon-ui.md) §5) | a page's screenshot differs past it; warns unless `recon.yml` says `checks: { visual: block }` and the determinism experiment has passed | a page couldn't be captured, the determinism experiment hasn't passed, or any reason `ui` gives |

- **`tests`** replaces the built-in tests condition, so `--tests` cannot be given with `--sandbox`. A run made this way is `testsSource: 'provider'`.
- **`routes`** calls each distinct method and path among the head graph's RouteNodes, for GET and HEAD unless `routes.methods` in the base checkout names more. A route whose template matches the destructive-GET deny list ([`recon-flows.md`](./recon-flows.md) §4, Recon v0's list) is skipped, never called, and the evidence counts it with the reason `destructive-get`. Path parameters are filled with stand-in values, and the evidence says which calls used them. An error is a 5xx or no answer. A 4xx is an answer. Base is booted only when head has an erroring route, and is asked only those calls. A route that errors on both sides is counted and does not fail the check.
- **`routes` with no route to call** passes with the coverage note `{ note: 'none extracted, not applicable' }` and boots nothing ([`no-regression-gate.md`](./no-regression-gate.md) section 5).

  On recon-wip, the routes provider still puts that text in `detail` and sets no `coverage` (`packages/core/src/sandbox/routes-provider.ts`). Moving it is a code PR after this contract.
- **`steps`** runs against one booted head app, in order, so a later step can read what an earlier one wrote. It is added to a run only when a checkout's QA file declares steps or is malformed, or the caller hands some in. A step named `flow:<12 hex> n/k ...` belongs to an accepted Recon flow, and runs only when its flow is in the run's selected set: D4's selection on a PR, every accepted flow on a merge, publish or deploy, and every accepted flow when the run has no selection, such as a local `neat gate --sandbox` ([`recon-flows.md`](./recon-flows.md) §5). Every other step runs. Either kind is skipped when its GET or HEAD path is a destructive GET under base's deny list at run time, a flow whole and a plain step alone; a skipped step is counted with the reason `destructive-get` and never fails the check, and a check with every step skipped passes with a note (recon-flows.md §5).
- **`n8n-workflows`** (ADR-294) imports the checkout's workflows with `n8n import:workflow --separate` into an image planned from `n8nio/n8n` (the repo's exact version when it pins one, else NEAT's default pinned by digest), and runs each with `n8n execute --id` from base and from head, each side from an empty instance. It reads each workflow's completed or errored status and each node's ran-or-not and output item count, and never compares output bodies. It fails when a workflow that completed on base errors on head, or a covered node ran on base and doesn't on head or changes its item count. A node the index says the stub can't serve (no alias for its host, a non-HTTP protocol, a Python Code node) and a workflow `n8n execute` can't start are unknown, counted in the detail, and never a fail; the check passes when nothing covered regressed. It is unknown as a whole when it couldn't run (no Docker, no image, no instance, a timeout). Pinned data plays no part: `n8n execute` ignores it. It is added to a run only when the base or head graph holds an n8n `WorkflowNode`.
- **`cases`** (section 9) is added to a run only when a checkout's `.neat/qa.json` declares cases or is malformed. Cases are read from base and head the way steps are, so a change cannot drop or loosen a base case. Its `coverage` (`GateCoverageNoteSchema`) is `{ note: 'external hosts stubbed', covered, total }`, where `total` is the external hosts the cases reached and `covered` the ones the stub could serve (section 8). A fault the stub log doesn't show as served makes the case `unknown` with the reason `fault-unproven` (NEAT's side: the stub is NEAT's), and the detail names the fault and host. `fault-unproven`, `capacity` and `service-exited` are added to `GateUnknownReasonSchema` and `GATE_UNKNOWN_REASON_SIDE` by neat#2028 on `recon-wip`, which lands before this section is built. A malformed `.neat/qa.json` or `.neat/stubs.json` is `unknown` with no reason, as it is for `steps` and `replay`.
- **Flakes** (Recon D5, ADR-311). A required check that comes back `fail` is run once more, at once, against the same subject and the same built image, with nothing rebuilt (D5 decision 5). Only a `fail` is re-run; `unknown` is not.
  - Fails again: the check is `fail`.
  - Passes on the re-run: it flipped, so it is flaky. The condition is `unknown` with reason `quarantined` ([`no-regression-gate.md`](./no-regression-gate.md) section 5), so a required one still blocks, and its detail says it failed and then passed (D5 decision 3).
  - The control plane records the check as quarantined for the project, shown on the run page and the pull request check, never hidden. The record holds only the check's name, when it first flipped and how many runs it has flipped in (neat-infra `recon-runs.md` rule 10, source-free).
  - **The re-run must fit the run's budget.** A re-run of a sandbox check reuses its image and is cheap. A re-run of one of Recon's own conditions boots the services and sends the traffic again, inside the same 30 minutes (neat#1932 point 3). A re-run that wouldn't fit in the run's remaining time isn't started: the condition is `unknown` with reason `budget`, never `quarantined` and never a pass, so a budget squeeze can't pass for a flake.
  - The verdict effect is the run's own: a later run in which the check passes on its first try passes it. The record is what stays.
  - An owner can move a flaky check to `warn` in a reviewed `.neat/recon.yml` change. That works for every check but `tests`, which stays blocking ([`recon-suite.md`](./recon-suite.md) section 3).

  On recon-wip, no check is re-run and no record exists.
- **`steps` and `replay` on a compose topology** (ruled by the orchestrator, 2026-12-13). With a compose file, `steps` and `replay` boot the topology as section 7 says (through `bootCompose`, the planned-image rule included), not the checkout's root as one app. The stub isn't booted for them: that stays the `cases` condition's. A step goes to its `service`, else to the root service (the one built from the checkout's root, else the last in start order), and a recorded request goes to the root service. If a service a step or request targets isn't ready, the check is `unknown` with that service's reason: `build-failed`, `repo-timeout` or `service-exited`. Services nothing targets are noted and change nothing. Two targets can't be judged, and each makes the check `unknown` with no reason, naming the step, while every other step still runs and a fail elsewhere still fails:
  - a `service` the topology doesn't have, which is malformed as a case's uncomputable flow is (section 7);
  - a service that runs only under a compose profile. Steps boot no profiles, since that stays a case's, so the detail names the profile, and the repo isn't blamed for a service that was never started.

  Without the stub, a call to an external host fails as it does for one app today (section 8 is `cases`'s). The rest of each check's rules are unchanged. `QaStepSchema` gains the optional `service`, read from base and head like every step field.
- **`replay`** boots base and head, sends both the same requests in the same order from the same empty state, and compares status only. It is added to a run only when a checkout has recorded traffic or a malformed traffic file. NEAT has no recorder: the file is one the repo's owners commit.
- **`openapi`** (ADR-297, lands with the #1920 code PRs) is added to a run when the head's `policy.json` has an `openapi` rule whose checks include `violated`. For each operation of a spec the rule names it sends a request built from the spec's parameters and examples, filling the rest with stand-in values as `routes` does, for GET and HEAD unless `routes.methods` in the base checkout names more, and validates the response's status and body against the operation's declared response. It passes when no operation violates its spec on head that didn't on base, fails when one does, and is `unknown` under the same conditions as `routes`. Its evidence names the operation, the status and the schema path that failed, never body content (section 2). It is the only place body shapes are checked: runtime judges method, path and status code only ([`divergence-query.md`](./divergence-query.md) §5k). Bodies are validated with a proven JSON Schema dependency that reads OpenAPI 3.0 and 3.1 (Ajv or equivalent), named with its reason in the code PR (Deniz, ADR-297, 2026-12-07). The sandbox that runs it is Recon (neat#1932), and a hosted pull request gets a Recon run.

## 6. Not built

- QA steps submitted over MCP. `--steps <file>` is the path for an agent today.
- A traffic recorder. Recording real requests means handling credentials and personal data, and needs its own ruling on scrubbing and consent before it is built. A response-shape recorder in otel-node for the stub is tracked on neat#2013, with its consent ruling open (Deniz, 2026-12-13).
- Pinned data used as stub responses, and the n8n QA pass against a hosted server (ADR-294). Repo-supplied fixtures for n8n are ruled (ADR-313, section 10) and not built yet.
- A start command for Python outside `.neat/qa.json`.
- Booting a topology from Dockerfiles or Kubernetes manifests alone, without a compose file.
- Stateful simulators for write-then-read flows (neat-infra#487).
- Stub protocols other than HTTP and HTTPS: a database, mail or queue host that isn't a booted service is unknown.

## 7. Booting a compose topology

Sections 7 to 9 are ruled (Deniz, 2026-12-13, [neat-infra#509](https://github.com/NEAT-Technologies/neat-infra/issues/509#issuecomment-7663103159)) and not built yet. The code lands under neat#1987, with the stub shared with neat#1911.

- **Which file, and one reader.** The file `findComposeFile` (`extract/shared.ts`, neat#2016) picks at the checkout's root, in the Compose spec's lookup order. With none, the run boots one app as section 3 says. The boot reads the file through the same compose module extraction uses, never a third parser. The compose parse that `extract/infra/docker-compose.ts` and `extract/databases/docker-compose.ts` each do today is lifted into `extract/shared.ts` beside `findComposeFile`, extended with the keys below. That lift lands on `main` first, as its own change, and is where neat#2017's double read is settled.
- **NEAT never runs `docker compose` on the repo's file.** It reads the file and starts each service itself, with one `docker run` under section 1's rules, so a mount, a published port or the host's environment can't come in through the file.
- **Which services.** Every service without `profiles`. A profiled service runs only when a case names its profile.
- **Keys honoured:** `image`, `build` (`context`, `dockerfile`, `target`), `command`, `entrypoint`, `environment` (literal values only, section 1), `expose`, and `depends_on` for start order. Every `depends_on` condition is read as "ready" (below).
- **Keys dropped:** `volumes`, `ports`, `env_file`, `networks`, `network_mode`, `privileged`, `cap_add`, `devices`, `extra_hosts`, `secrets`, `configs` and `healthcheck`. Any other key is ignored. The verdict's detail counts the dropped and ignored keys, never their values.
- **Images.** A service's `image` is pulled, and its `build` is built from the filtered copy (section 1), both in the build phase, the only phase with network. The stub's CA (section 8) is added in a thin layer built `FROM` each service's image, so nothing is mounted at run time.
- **Network and names.** Every service and the stub sit on one `--internal` network. Each service gets a network alias for its compose name and for the names `extract/aliases.ts` records for it. A service's container runs as section 1's user rule says.
- **Readiness.** A compose `healthcheck` is dropped because it can depend on a mounted script. A service is ready when its port accepts a TCP connection from the driver container. The port is the service's `expose`, else the first port of its image's `Config.ExposedPorts` (`docker image inspect`, the same for a pulled image and a built one, so a Dockerfile's `EXPOSE` is read the same way). There is no table of known ports. A service with no port is ready once it has run for 5 seconds without exiting. Each service has section 3's readiness timeout.
- **Budget.** All containers of a run share one budget: on Recon the 8 vCPU and 8 GB machine (neat#1932, ruling 4). The stub and the driver get 256 MB and half a CPU each. The rest is split evenly among the booted services, capped at section 1's per-container defaults. A topology that would leave a service under 256 MB is `unknown` with the reason `capacity` (the repo's side: its topology doesn't fit the run's machine), and the detail says the memory split didn't fit. `budget` is the run's time, not its memory (no-regression-gate.md section 5). The tmpfs of a pulled image's declared volumes (section 1) counts inside its service's share. These numbers are proposed until experiment 1 (section 10) measures them.
- **A case's flow.** The services a case depends on: its `service` (the root app when it names none), plus every compose service the head graph says that service reaches, by `DEPENDS_ON` and by EXTRACTED or OBSERVED outbound edges, through `getTransitiveDependencies` (`traverse.ts`), which already steps through a service's own files. No new traversal. A graph node is matched to a compose service by compose name or alias (`extract/aliases.ts`).
- **A service that doesn't start.** This rule is the `cases` condition's own. `steps` and `replay` judge only the services they target (section 5). `tests`, `routes` and `n8n-workflows` keep their section 5 rules.
  - A service on a case's flow that doesn't become ready makes that case `unknown`. The reason is `build-failed` if its image didn't build, `repo-timeout` if it ran past its readiness timeout, and `service-exited` (the repo's side) if its own command exited.
  - A service off every case's flow is noted in the detail and changes no case.
  - A case whose flow can't be computed, because its service isn't in the head graph, is `unknown`. Only that case is.

## 8. The stub

One NEAT-built image serves every external host of a run, for apps and for n8n (ADR-294 decision 3 is this section's first case).

- **Which hosts.** Hosts with an OBSERVED edge from a booted service to a `frontier:<host>` node, hosts EXTRACTED as outbound calls of a booted service, the n8n workflow index's hosts (ADR-294), and hosts the fixture file names. A host that is a booted service's alias is never stubbed. A fixture whose host a booted service answers could never apply, so it makes `.neat/stubs.json` malformed, with a reason naming the host (a host may appear in a verdict, section 2). A host the stub can't carry as an alias, an IP literal or a name that isn't a hostname, is unservable whether it was observed or a fixture names it: a case that needs it is `unknown`.

  **Not built: the EXTRACTED clause.** Extraction records an outbound call only when its URL names a known service's host (`buildServiceHostIndex`, `extract/calls/http.ts`), so an external host is never a node from static analysis today. Until a static outbound-host extractor exists, the hosts come from the OBSERVED `frontier:<host>` targets of the booted services' scope (`nodeScope`), plus the hosts the fixture file names. The n8n index's hosts come with neat#1911.
- **HTTP and HTTPS.** HTTPS uses a CA made for the run, with `openssl` in the stub's image build, and no npm dependency. A booted container trusts it through `NODE_EXTRA_CA_CERTS` for Node and `SSL_CERT_FILE` and `REQUESTS_CA_BUNDLE` for Python. A runtime NEAT can't point at the CA, a cert-pinned client and a host reached by IP literal are `unknown` for any case that needs that host. They are never a pass and never a fail.
- **A host with no alias.** A call to a host the stub doesn't serve fails name resolution inside the run's network. A case whose expectation or side effect fails on such a call is `unknown` with the reason `stub-missed-host` (NEAT's side, neat#2029), never `fail`: it is NEAT's gap in the host list, not the repo's or the user's DNS. NEAT knows it from the attempt's scratch graph ([`recon-oracles.md`](./recon-oracles.md)): an OBSERVED edge with errors from the caller to `frontier:<host>`, and no stub-log row for that host. A caller that isn't attached leaves no span, so NEAT can't claim `stub-missed-host` there: the case keeps its own outcome, and the attach gap shows in the run's `coverage.note`. The detail names the host. An IP literal and a cert-pinned client keep the rule above.
- **No proxy.** The stub answers under network aliases. Nothing sets `HTTP_PROXY`, and no traffic is intercepted.
- **What it answers.**
  - A request matching a fixture gets the fixture's status and body.
  - Any other request gets status 200 and the empty JSON object `{}` (ADR-294 decision 3).
  - The graph keeps, per external host, only span and error counts and the last error's status (`ingest/edges.ts`), not a distribution. That mix is not replayed at random, because a run must answer the same way on base and head. The last error status OBSERVED for a host is offered to cases as the fault `observed` (section 9).
- **Fixtures.** A repo may commit stub fixtures in `.neat/stubs.json`, the sandbox's own file beside `qa.json` and `traffic.json` (`.neat/recon.yml` has no stub key, neat#1989). Its schema is in `@neat.is/types` (`sandbox.ts`), strict like the other two. Each fixture gives a host, a method, a path template, a status and an optional body. Fixtures are read from the base checkout only, so a change cannot make its own cases pass by editing them; on the change that first adds the file, head's are read. A malformed file makes every check that reads it `unknown` (section 4's rule): `cases`, and the `recon-*` conditions, whose run traffic the stub answers. At most 200 fixtures, each body at most 8000 characters.
- **Which fixture answers.** A request can match more than one fixture: `/v1/items/{id}` and `/v1/items/special` both match `GET /v1/items/special`. The fixture with more literal segments answers, so a specific fixture overrides a general one. Two fixtures are tied when they have the same host and method, templates that could match one path (compared as in section 9), and the same number of literal segments. A tie makes `.neat/stubs.json` malformed, with the result above. It is found when the file is read, so it never depends on which requests a run happens to send. Faults stay refused when they overlap (section 9): an ambiguous fault changes what a case proves, while a fixture only shapes a reply.
- **The stub log.** The stub appends one row per answer, and it saw the request, so every row carries:
  - the host;
  - the request's method;
  - its concrete path, with no query string or fragment;
  - the path template of the fixture or case that matched, when one did;
  - the status;
  - the fault served, if any;
  - the timing;
  - for side-effect matches, the recipient hashes.

  A fault with no method or path narrowing (section 9) still leaves a row naming the method and path it answered, so a later step that must match a served fault by host, method and path has them (Recon D9, neat#2038). The log stays inside the stub container and is read back before the container is removed. It is internal evidence for sections 9 and 2 and never goes into a verdict itself. Concrete paths stay in the run, because one can carry a reset token or an email address. A verdict names only the template when there is one, and the method and host otherwise (section 2). A concrete path also never reaches a run artifact (K5 storage, neat-infra#501), a log line or an error message. Only the in-memory classifier reads it.
- **Bodies and recipients stay in the run.** The stub never stores a request body. It reads only the recipient fields a case names (section 9), hashes them with a salt made for the run and held in memory, and drops the values.

## 9. Cases

A case is one unit: what is sent, which faults the stub injects, and what must hold afterwards (neat-infra#485's case register). Cases are declared under `cases` in `.neat/qa.json` (section 4), beside `steps`: a case's request is a step's request, and the case adds faults and side effects. `.neat/recon.yml` has no case key. It sets whether `cases` blocks or warns through `checks.cases`, and a case's accounts and seeds come from its `testData` (neat#1989, neat-infra#517). At most 100 cases.

- **Faults.** A case may give a host, optionally narrowed to a method and path template, one of these:
  - `429`, with `Retry-After: 1`;
  - `500`;
  - `401`;
  - `timeout`, where the stub accepts the connection and answers nothing until the case's time limit;
  - `slow-once`, where the first matching request waits 5 seconds and then gets the normal answer;
  - `observed`, the host's last OBSERVED error status (section 8).
- **Faults in one case don't overlap.** Two faults of one case overlap when one request could match both:
  - the same host, compared without case;
  - the same method, or either names none;
  - path templates that could match one path, or either names none. Two templates match one path when they have the same number of segments, and each pair of segments is equal compared without case, or one of them is a `{name}`. That is the comparison `templateMatchesPath` (`ingest/route.ts`, neat#2038) makes between a template and a path, with a `{name}` allowed on either side. The stub's own matching and this check share that one matcher, so `/V1/send` and `/v1/send` are the same path to both.

  Cases run one at a time. Only the running case's faults are active in the stub, and the stub log is read per case, so a served fault always belongs to the case that ran. Faults of different cases therefore never overlap one another.

  A case with overlapping faults is malformed, because which fault a request gets would be a guess. `cases` is then `unknown` with the case named in the detail. The check belongs to `cases`, not the `.neat/qa.json` schema, so `steps` and the other conditions reading the file are unaffected.
- **A fault must be proven served.** It counts as served only when the stub log shows it answered with that fault. A case whose fault was never served is `unknown`, never a pass.
- **The log is read once it is quiet** (ruled by the orchestrator, 2026-12-13). A case with side effects waits at least 2 seconds after the app answers its request, then until the stub log has gone 500 ms without a new row, at most 5 seconds after the answer, so a call the app makes after responding (a queued email, a webhook, a short-delayed job) still counts. A case with only faults reads the log at once, since a fault is served before the answer. **A side effect sent more than 5 seconds after the answer isn't counted**: a repo whose job queue is slower sees that call as never made. If rows are still arriving at 5 seconds, the case is `unknown`, never `fail`: `fault-unproven` when it names a fault, otherwise with the detail "side effects still arriving". The run's time budget bounds it all. A case whose stub log was truncated (the stub's row cap, section 8) is `unknown` too, with the detail "the stub log was truncated": the rows it dropped could hold the fault or the call that decides the case, so it is never a pass or a fail.
- **Side effects.** A case may expect, per host, method and path template:
  - a call count: `exactly` N or `atMost` N;
  - a number of distinct recipients, read from named request-body fields (for example `to`).

  Effects are counted independently: a request that matches two effects of a case counts toward both, and effects never take a request from each other.

  Expected recipient values may be given in the case. They are compared as salted hashes inside the run, and neither a value nor a hash leaves it (section 2).

  Recipient values are compared exactly after trimming, with no case folding: folding would be wrong for some fields, such as tokens or phone formats. An effect whose recipients the stub couldn't read (an empty body, one over 1 MB, or one neither JSON nor form-encoded) can't be judged, so the case is `unknown`, never `fail`, with the reason `stub-unread-body` (NEAT's side: the stub's read limit and formats are NEAT's). Its call count still counts.
- **Outcome.** A case passes when its expectation and every side-effect count hold and every fault was served. It fails when one doesn't hold and every fault was served. Otherwise it is `unknown`, per the table in section 5.
- **A Flakes re-run is a fresh attempt.**
  - **`cases` and the stub.** A Flakes re-run of `cases` (section 5) starts from a fresh stub container and an empty stub log; side-effect counts and served faults are per attempt, never summed. Otherwise a slow-once fault wouldn't fire again and an exactly-once case that is correct would count two calls.
  - **The four `recon-*` conditions and the sink.** A Flakes re-run of `recon-errors`, `recon-divergences`, `recon-observed-breaks` or `recon-connectors` ([`recon-oracles.md`](./recon-oracles.md) §2, neat#2019) boots base and head again. Each side gets a fresh `neat-sink` container and an empty sink file with its own 64 MB cap, and each side's scratch graph and its errors file are built from that attempt's file only. So a first attempt's errors can't fail the re-run, the attempts never share the cap, and an attempt's head is only ever compared with the same attempt's base.

## 10. Evidence and pending experiments

**Done, extraction only, on 132bea36.** Extracted: a public multi-service sample, the dockersamples voting app at 63e9150, with five compose services across Python, Node and C#, plus Redis and Postgres.
- The graph holds the topology section 7 needs:
  - three ServiceNodes matched to compose services;
  - `redis` and `db` as InfraNodes;
  - DEPENDS_ON edges from `depends_on`, the long form with `condition` included;
  - k8s DNS aliases from the repo's manifests.
- It does not hold `build.target`, `entrypoint`, `environment`, `healthcheck` or `profiles`, so the boot reads them from the compose file through the shared compose module (section 7) and uses the graph for hosts, aliases and a case's flow.
- The sample's Redis and Postgres healthchecks run scripts from a bind mount, which is why section 7 drops `healthcheck`.
- Its profiled `seed` service was extracted as a plain container InfraNode, which is why section 7 reads `profiles` from the file.
- Postgres is in the graph twice, as `database:postgresql:db` and `infra:postgres:db`. The boot keys services by compose name, not by node id.
- The extractors read only `docker-compose.yml` and `docker-compose.yaml`, so a repo with `compose.yaml` gets no compose topology (neat#2016). The Postgres duplication is neat#2017. Both are extraction fixes outside this contract.

**Before the code PRs:**
1. **Boot on the Recon runner.** The voting sample booted under section 7 on the hosted runner, with boot time and memory per service measured against section 7's budget. It waits on neat-infra#499 (K3) and runs on neat-is-stg.
2. **Real outbound spans.** Capture otel-node OTLP from a real app calling two or three vendor APIs on test accounts, on neat-is-stg, to confirm the attributes section 8's host list reads.
3. **CA trust per client: done** (local, 2026-12-13, [#1987](https://github.com/neat-technologies/neat/issues/1987#issuecomment-7672970524)). `NODE_EXTRA_CA_CERTS` alone makes Node `fetch`, axios and `pg` over TLS trust the run CA, and each fails without it. **Python needs both variables:** `requests` reads only `REQUESTS_CA_BUNDLE`, and `httpx` (0.28.1) reads only `SSL_CERT_FILE`, so neither can be dropped.
4. **Fault proof and pulled images: done** (local, 2026-12-13, [#1987](https://github.com/neat-technologies/neat/issues/1987#issuecomment-7673042342)). Every section 9 fault, served by core's own stub to a two-service app traced with `@neat.is/otel-node`, shows in the stub log with its fault and on the caller's OBSERVED edge (8 calls, 5 errors, matching the log). An unaliased host reads differently: no stub-log row, its own `frontier:<host>` node, and a name-resolution error with no peer address. Official Postgres and Redis run as `65534:65534` with a `--tmpfs` owned by `65534:65534` on each declared volume. Without that ownership, Postgres's initdb fails, so it is load-bearing. The stub image's key must be readable by `65534`.

## 10. Programmatic flows (ADR-313)

Ruled by Deniz on 2026-12-13. Each rule is built in its own contract and code PRs; until then it is not built.

- **Fixtures for n8n** come from `.neat/stubs.json`, as for apps (section 8), read from base only.
- **Two triggers.** A webhook case runs n8n as a server (`n8n start`) on the run's internal network and sends its request to `/webhook/<path>`. Only webhook-triggered workflows are activated in server mode, so a schedule, cron or polling trigger never fires on its own and the stub log holds only what the case caused. A case may name `workflow: <key>` instead of a request, run with `n8n execute`, for schedule, polling and manual triggers. Faults, side effects and the quiet window are section 9's.
- **Vendor answer packs.** NEAT keeps small, versioned answer packs for known vendor hosts. A pack answer is NEAT's stand-in shape, never production data. The coverage note names the hosts and nodes a pack answered, and a pass that rests on pack answers never reads as tested against the real vendor. A repo fixture wins over a pack. **The seam:** a pack is fixtures in section 8's shape (host, method, path template, answer) plus its name and version, so the stub takes it the way it takes `.neat/stubs.json`, ranked below the repo's fixtures. Section 8's matching, the stub log and section 2's verdict limits are unchanged. Packs are built on their own (neat-infra#559).
- **Postgres** is a real container in the run, seeded from the repo's test data (neat#1989), with cases like any other service. No production data enters. **The seam:** it boots as a service of the run (section 7) and is reached by its alias, so a case's flow, readiness and outcomes are section 7's and 9's unchanged. It is never a stub host. Built on its own (neat-infra#559).

