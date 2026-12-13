---
name: sandbox-qa
description: The sandboxed checks `neat gate --sandbox` runs in Docker (ADR-286): the repo's own tests, a call to every extracted route, the QA steps in `.neat/qa.json`, a replay of `.neat/traffic.json`, and a run of the checkout's n8n workflows against a stub (ADR-294). Each is a gate condition provider. Governs the container rules (network only during the image build, nothing mounted, nothing published, everything removed afterwards), the two repo files, what each check passes, fails and reports unknown on, and what may appear in a verdict.
governs:
  - "packages/core/src/sandbox/**"
  - "packages/core/test/sandbox-*.test.ts"
  - "packages/types/src/sandbox.ts"
adr: [ADR-286, ADR-282, ADR-277, ADR-294, ADR-297, ADR-310]
enforcement: [review]
---

# Sandbox QA contract

`neat gate --sandbox` runs four checks against a change in Docker, plus `n8n-workflows` when the change holds n8n workflows (ADR-294), and files each as a condition on the gate verdict (ADR-286). They are condition providers ([`no-regression-gate.md`](./no-regression-gate.md) section 5), all required unless the repo's `.neat/recon.yml` sets one other than `tests` to `warn` ([`recon-suite.md`](./recon-suite.md) section 3), all in the `sandbox` evidence section. The code is `packages/core/src/sandbox/`, in the tooling layer. The two repo files' schemas are in `@neat.is/types` (`sandbox.ts`).

## 1. The container rules

These hold for every container the sandbox starts. A change to any of them is a change to this contract.

- **Network only while the image builds.** The image build may reach the network, because installing dependencies needs it. Install scripts run by default, in that build only. Everything that runs afterwards has no route out: the test run uses `--network none`, and a booted app sits on a Docker network created `--internal`. An n8n run (section 5) sits on its own `--internal` network whose only other peer is a stub container NEAT builds, serving fixed responses under aliases for the workflows' outbound hosts. The stub is capped, unprivileged and removed like any other sandbox container, and has no route out either.
- **Nothing from the host.** No volume, bind mount or env file. The host's environment is never passed in. The only variables an app container gets are `PORT` and the literal `app.env` values from `.neat/qa.json`. An n8n container gets only variables NEAT sets: the stub CA path (`NODE_EXTRA_CA_CERTS`), the encryption-key setting that lets credentials import offline, and its timeouts. Its credentials are fakes NEAT writes from the workflows' `{ type, id }` references, with placeholder values; a real secret or a credentials export never enters.
- **Nothing published.** No port is published to the host. Requests to a booted app come from a second container on the same internal network.
- **Capped.** Every container runs with a memory limit (and the same swap limit), a CPU limit, a process limit, all capabilities dropped and `no-new-privileges`. The image build and the run each have a time limit that NEAT enforces itself by killing the client and removing the container. The defaults are 2048 MB, 2 CPUs, 512 processes and 10 minutes each.
- **Not root.** Planned images run as an unprivileged user. A repo's own Dockerfile keeps its user only when the image declares a numeric, non-zero uid. Otherwise (no user, uid 0, or a user by name, which the image could map to uid 0) its container is started as `65534:65534`. The container that sends requests runs unprivileged too.
- **A build reads a filtered copy, never the checkout.** Every image build, for a planned Dockerfile and for the repo's own, gets a copy of the checkout made in a temporary directory, with the Dockerfile outside it. Left out of the copy, at any depth: `.git`, `node_modules`, `.venv`, `venv`, `__pycache__`, `.env` and `.env.*`, and every path git ignores. In a git checkout git itself is asked (`git ls-files --others --ignored --exclude-standard`), so `.git/info/exclude` and the user's global excludes file count the same as a `.gitignore`. The `.gitignore` chain extraction uses is read as well, and is the whole answer for a directory git does not know. Inside a git checkout, when git cannot answer (dubious ownership, a damaged `.git`, no git on the machine), no copy is made and nothing is built: every sandbox condition that needed the build is `unknown`, with git's error in its detail. The rule does not depend on the Docker builder, and the repo's own `.dockerignore` can only remove more. Symbolic links are copied as links and not followed. A file git does not ignore is part of the change being checked, tracked or not, as it is everywhere else in the gate.
  On main, the git call also passes `--directory -z` (packages/core/src/sandbox/context.ts:58).
- **Removed afterwards.** Each check removes its containers, its network, its image and its temporary directory when it ends, on every path including a failure and a timeout. A check that failed keeps its image until its one re-run (section 5, Flakes) has finished, and then removes it the same way. Dockerfiles and build copies are written outside the checkout, so the checkout is never modified. Every build is labelled `neat-sandbox=<run id>`, by a `LABEL` line after each `FROM` in the Dockerfile the sandbox builds from and by `--label`, and removal goes by that label as well as by name, so the untagged layers and the build container of a build that never finished are found too. A Dockerfile the sandbox can't parse safely is never changed (Deniz, 2026-12-07, #1890 and #1891): one with an `escape` directive, any `<<` (here-documents, `<<<`, a shift), or a backslash continuation that runs into a blank line, a comment or the end of the file is built exactly as written, labelled by `--label` only, and the check's detail says "stages not labelled". The `LABEL` line leaves later steps' cache alone under BuildKit; the older builder misses the cache for the steps after it. The same holds when the run is stopped by SIGTERM or SIGINT: each docker client in flight is killed along with its process group, nothing new is started, everything the run made is removed, and the process then ends on that signal. Under the scan supervisor the worker does this, and the supervisor waits up to 20 seconds for it before going itself. SIGKILL cannot be caught, so a killed run can leave objects behind; they carry the label.
- **Never a live system.** There is no URL to configure. Every request goes to the app inside the sandbox.

## 2. What may appear in a verdict

A verdict is posted on public pull requests. A check's detail and evidence carry outcomes, counts, timings, HTTP statuses, methods, route templates, step names, where a step was declared, and the path of a replayed request. They never carry test output, a response body, a request body, a request header, or an error message. For `n8n-workflows` they carry workflow keys and names, step names, per-workflow and per-node outcomes and item counts, and never node output or a credential value.

## 3. The image and the start command

- **Runtime.** Node and Python are planned (`runtime.ts`). Node: the major from `.nvmrc` or `engines.node`, the package manager from the lockfile. Python: the version from `.python-version`, dependencies from `requirements*.txt` and an installable project. Anything else has no plan.
- **Tests.** The package's `test` script for Node. For Python, pytest when the project names it, otherwise `unittest` discovery.
- **Starting the app.** In order: `app.start` in `.neat/qa.json`, the package's `start` script, the repo's own `Dockerfile` (its command, and its `EXPOSE` port). With none of those there is nothing to boot.
- **Port and readiness.** The port is `app.port`, else the Dockerfile's `EXPOSE`, else 3000, and is passed as `PORT`. The app is ready when `app.ready.path` (default `/`) answers with any HTTP status within `app.ready.timeoutSeconds` (default 60). An app container that exits first has failed to start.
- **One app.** The checkout's root is the app. A repo with several services is not booted service by service.

## 4. The repo files

`.neat/qa.json`, every field optional:

```
{
  "app":    { "start": "…", "port": 3000, "ready": { "path": "/", "timeoutSeconds": 60 }, "env": { "KEY": "value" } },
  "routes": { "methods": ["GET", "HEAD", "POST"] },
  "steps":  [ { "name": "…",
                "request": { "method": "POST", "path": "/users", "headers": { … }, "body": … },
                "expect":  { "status": 201, "bodyContains": "…" } } ]
}
```

`.neat/traffic.json`:

```
{ "requests": [ { "method": "GET", "path": "/users/1", "headers": { … }, "body": "…", "status": 200 } ] }
```

- A missing file is an empty one. A file that is not valid JSON or does not match the shape makes the check that reads it `unknown`. Unknown fields inside `app`, `routes`, a step or a recorded request are rejected.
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
| `replay` | head answers every recorded request with the status base does | head answers one with a different status | either side could not be booted, the requests could not be sent, or a file is malformed |

- **`tests`** replaces the built-in tests condition, so `--tests` cannot be given with `--sandbox`. A run made this way is `testsSource: 'provider'`.
- **`routes`** calls each distinct method and path among the head graph's RouteNodes, for GET and HEAD unless `routes.methods` in the base checkout names more. A route whose template matches the destructive-GET deny list ([`recon-flows.md`](./recon-flows.md) §4, Recon v0's list) is skipped, never called, and the evidence counts it with the reason `destructive-get`. Path parameters are filled with stand-in values, and the evidence says which calls used them. An error is a 5xx or no answer. A 4xx is an answer. Base is booted only when head has an erroring route, and is asked only those calls. A route that errors on both sides is counted and does not fail the check.
- **`routes` with no route to call** passes with the coverage note `{ note: 'none extracted, not applicable' }` and boots nothing ([`no-regression-gate.md`](./no-regression-gate.md) section 5).

  On recon-wip, the routes provider still puts that text in `detail` and sets no `coverage` (`packages/core/src/sandbox/routes-provider.ts`). Moving it is a code PR after this contract.
- **`steps`** runs against one booted head app, in order, so a later step can read what an earlier one wrote. It is added to a run only when a checkout's QA file declares steps or is malformed, or the caller hands some in.
- **`n8n-workflows`** (ADR-294) imports the checkout's workflows with `n8n import:workflow --separate` into an image planned from `n8nio/n8n` (the repo's exact version when it pins one, else NEAT's default pinned by digest), and runs each with `n8n execute --id` from base and from head, each side from an empty instance. It reads each workflow's completed or errored status and each node's ran-or-not and output item count, and never compares output bodies. It fails when a workflow that completed on base errors on head, or a covered node ran on base and doesn't on head or changes its item count. A node the index says the stub can't serve (no alias for its host, a non-HTTP protocol, a Python Code node) and a workflow `n8n execute` can't start are unknown, counted in the detail, and never a fail; the check passes when nothing covered regressed. It is unknown as a whole when it couldn't run (no Docker, no image, no instance, a timeout). Pinned data plays no part: `n8n execute` ignores it. It is added to a run only when the base or head graph holds an n8n `WorkflowNode`.
- **Flakes** (Recon D5, ADR-310). A required check that comes back `fail` is run once more, at once, against the same subject and the same built image, with nothing rebuilt (D5 decision 5). Only a `fail` is re-run; `unknown` is not.
  - Fails again: the check is `fail`.
  - Passes on the re-run: it flipped, so it is flaky. The condition is `unknown` with reason `quarantined` ([`no-regression-gate.md`](./no-regression-gate.md) section 5), so a required one still blocks, and its detail says it failed and then passed (D5 decision 3).
  - The control plane records the check as quarantined for the project, shown on the run page and the pull request check, never hidden. The record holds only the check's name, when it first flipped and how many runs it has flipped in (neat-infra `recon-runs.md` rule 10, source-free).
  - **The re-run must fit the run's budget.** A re-run of a sandbox check reuses its image and is cheap. A re-run of one of Recon's own conditions boots the services and sends the traffic again, inside the same 30 minutes (neat#1932 point 3). A re-run that wouldn't fit in the run's remaining time isn't started: the condition is `unknown` with reason `budget`, never `quarantined` and never a pass, so a budget squeeze can't pass for a flake.
  - The verdict effect is the run's own: a later run in which the check passes on its first try passes it. The record is what stays.
  - An owner can move a flaky check to `warn` in a reviewed `.neat/recon.yml` change. That works for every check but `tests`, which stays blocking ([`recon-suite.md`](./recon-suite.md) section 3).

  On recon-wip, no check is re-run and no record exists.
- **`replay`** boots base and head, sends both the same requests in the same order from the same empty state, and compares status only. It is added to a run only when a checkout has recorded traffic or a malformed traffic file. NEAT has no recorder: the file is one the repo's owners commit.
- **`openapi`** (ADR-297, lands with the #1920 code PRs) is added to a run when the head's `policy.json` has an `openapi` rule whose checks include `violated`. For each operation of a spec the rule names it sends a request built from the spec's parameters and examples, filling the rest with stand-in values as `routes` does, for GET and HEAD unless `routes.methods` in the base checkout names more, and validates the response's status and body against the operation's declared response. It passes when no operation violates its spec on head that didn't on base, fails when one does, and is `unknown` under the same conditions as `routes`. Its evidence names the operation, the status and the schema path that failed, never body content (section 2). It is the only place body shapes are checked: runtime judges method, path and status code only ([`divergence-query.md`](./divergence-query.md) §5k). Bodies are validated with a proven JSON Schema dependency that reads OpenAPI 3.0 and 3.1 (Ajv or equivalent), named with its reason in the code PR (Deniz, ADR-297, 2026-12-07). The sandbox that runs it is Recon (neat#1932), and a hosted pull request gets a Recon run.

## 6. Not built

- QA steps submitted over MCP. `--steps <file>` is the path for an agent today.
- A traffic recorder. Recording real requests means handling credentials and personal data, and needs its own ruling on scrubbing and consent before it is built.
- Fixture responses for the n8n stub supplied by the repo, pinned data used as stub responses, and the n8n QA pass against a hosted server (ADR-294, open for Deniz).
- Per-service boot for a repo with several services, and a start command for Python outside `.neat/qa.json`.
