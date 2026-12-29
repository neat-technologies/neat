---
name: recon-oracles
description: Recon's scratch graph and graph oracles (neat#1982). A Recon run attaches NEAT's instrumentation inside the sandbox, the app's spans go to a sink container on the run's internal network, and NEAT ingests them into an in-memory scratch graph per side (base and head). Four deterministic oracles read the two scratch graphs and the production graph, each a separate required gate condition: recon-errors, recon-divergences, recon-observed-breaks and recon-connectors. Nothing from the scratch graph is persisted or merged into the project graph.
governs:
  - "packages/core/src/sandbox/recon-*.ts"
  - "packages/core/src/sandbox/sink*.ts"
  - "packages/core/test/recon-oracles*.test.ts"
adr: [ADR-277, ADR-286, ADR-297, ADR-280, ADR-306]
enforcement: [review]
---

# Recon oracles contract

A Recon run (neat#1932: Recon is the one sandbox system) watches what the app under test does, in the graph's own terms, and gates on it. This is the part of Recon only NEAT can do: the run's spans become a graph, and that graph is compared with the base run's and with production's.

**Ruled by Deniz on 2026-12-13.** Every recommended option on the D1 scope was accepted ([neat-infra#509](https://github.com/NEAT-Technologies/neat-infra/issues/509#issuecomment-7663103159); scope: [neat#1982](https://github.com/NEAT-Technologies/neat/issues/1982#issuecomment-7663052418)):
- spans go to a sink container on the run's internal network, and NEAT reads its file after the run;
- the error oracle compares head against base, so both sides boot;
- the production-edge oracle with no production graph is a `coverage` note, not `unknown`;
- the oracles are four separate required conditions;
- the connector oracle compares stub state, never live connectors.

The code is in `packages/core/src/sandbox/`, in the tooling layer.

## What already exists

Recon reuses all of it; none of it is rebuilt.

- **Booting the app.** `withSandboxedApp` and `sendAll` (`sandbox/app.ts`) boot the app on an `--internal` Docker network and drive it from a second container ([`sandbox-qa.md`](./sandbox-qa.md) §1, §3). A compose topology and the stub are [`sandbox-qa.md`](./sandbox-qa.md) §7 and §8 (neat#1987).
- **Traffic.** The `routes`, `steps` and `replay` checks ([`sandbox-qa.md`](./sandbox-qa.md) §5), and the flows D3 and D4 choose ([`recon-flows.md`](./recon-flows.md), [`recon-selection.md`](./recon-selection.md)).
- **Spans to graph.** `parseOtlpRequest` (`otel.ts`) and `handleSpan(ctx, span)` (`ingest.ts`) write into whatever graph and errors file the `IngestContext` names. So a scratch graph is an ordinary graph and needs no new ingest code ([`otel-ingest.md`](./otel-ingest.md)).
- **Incidents.** Each error span becomes an `ErrorEvent` with its `affectedNode` and `dependencyNode` (ADR-306).
- **The divergence delta.** `newDivergences(base, head)` over `computeDivergences` (`divergences.ts`, ADR-277).
- **The production set.** `environmentFor` (`runtime-env.ts`) and `isTrafficEdge` (`traffic-source.ts`), as [`recon-coverage.md`](./recon-coverage.md) §1 uses them.
- **Verdict plumbing.** The condition-provider seam (`gate-providers.ts`, [`no-regression-gate.md`](./no-regression-gate.md) §5): fail closed, and `unknown` never passes.
- **Recon v0** (`NEAT-Technologies/recon`, private, last pushed 2026-11-15 at `d8792f6`). It drove a live app's routes, read fresh OBSERVED evidence back from a daemon, and compared two run records.
  - **Not reused:** running against a live app, which the sandbox model replaced (neat#1932); its fixed passes and settle wait (the sink read-back replaces them); and its daemon reads over HTTP (the scratch graph is in process).
  - **Reused as design:**
    - **Went dark.** A route observed at baseline with no fresh OBSERVED evidence after, judged only when other routes in the same run were observed. This is `recon-observed-breaks`' "base exercised it and head didn't", with the same guard (§3): a side whose sink received nothing calls no edge dark and is `unknown` with `no-run-spans`.
    - **New divergence.** A divergence present after and absent before is `recon-divergences`.
    - **The record hash.** v0 hashed its config canonically (`policyHash`, `src/policy.ts`) and refused to compare two records taken under different hashes. Here both sides run in one run, under one resolved suite, and the run records that suite's hash (§5).
  - **Left to other checks:** v0's status-class-change and became-unstable checks. A 5xx a route didn't give on base is the sandbox `routes` check's ([`sandbox-qa.md`](./sandbox-qa.md) §5), and the status a recorded request gets is `replay`'s.

## 1. The scratch graph

- **One per side.** Base and head each get their own: a `copy()` of that side's extracted graph (the `baseGraph` and `headGraph` the gate already extracts) with the side's run spans ingested into it through `parseOtlpRequest` and `handleSpan`. Each side has a scratch `IngestContext`: a temporary errors file, and `scanPath` set to that side's checkout.
- **The run environment.** Every booted service is given `deployment.environment.name=recon` (§2), so ingest keys the run's runtime edges apart from production's ([`env-dimension.md`](./env-dimension.md)).
- **What D2 gets.** The run set [`recon-coverage.md`](./recon-coverage.md) §1 reads is the head scratch graph itself and its runtime edges, OBSERVED and INFERRED, and **only OBSERVED ones cover**. D2 judges a production edge exercised the way §3 does for `recon-observed-breaks`: `nodeScope` of the source's owning service, exact target. An INFERRED edge is the stitcher bridging a hop, not something the run exercised. Any OBSERVED or INFERRED id still shows the run produced spans. The oracles below may use INFERRED edges.
- **Shared node ids.** The run's node ids are production's: services are fused by name as ingest always does (`resolveFusedServiceId`), and files are keyed by repo-relative path, so a run edge and its production twin share a key.
- **Calls show only from attached services.** A call reaches the run graph only when the services on both ends are attached. A loopback call to an unattached service resolves no peer and produces no edge, so it reads as uncovered.
- **In memory only.** A scratch graph and its errors file are dropped when the run ends. Nothing in them is written to the project graph or a ledger. What a run may stage as FRONTIER is [`provenance.md`](./provenance.md)'s and ADR-310's (neat#1988), and it goes through the proposal path, never from here.

## 2. Telemetry: attach and sink

**Attach, only in images NEAT plans.** A booted service whose image NEAT plans ([`sandbox-qa.md`](./sandbox-qa.md) §3, Node and Python) gets NEAT's instrumentation:
- **Node.** `@neat.is/otel-node` is installed in the image build, the only phase with network, in a layer `FROM` the planned image, as that image's unprivileged user, never root: the image already holds the repo's code (sandbox-qa.md section 1). It goes into a directory of its own that must not exist yet, `/home/node/.neat-otel`, never the app's `node_modules`: an install into the app's tree would re-resolve the app's own dependencies with npm, which a pnpm or Yarn workspace does not survive (neat#2375). It is fetched with sandbox-qa.md section 1's fetch flags, and loaded with `NODE_OPTIONS=--import /home/node/.neat-otel/node_modules/@neat.is/otel-node/register.mjs`, the same register module `neat init` wires (ADR-069, ADR-232), by path instead of by name. `--import` installs the ESM loader hook before the app loads, so an ES-module app's own imports are traced too. `--require` alone traces only what loads through `require` (neat#2397). On an ESM Express app with `pg`, `--require` gave no `pg.query` spans (so no query and no database error) and server spans with no route. `--import` gave every query, the failing one as an error, and routed server spans. A CommonJS app gave the same spans under both. The version is pinned (`OTEL_NODE_VERSION`, 0.14.0, the OpenTelemetry 2.x line). 0.14.0 carries the one-copy check (sdk-install.md, One copy per process), so if the sandbox's copy and a second copy both load, the first starts tracing and the other steps aside. Measured by neat-c7: an app that imports its own 0.13.10 from its source, beside the sandbox's `--import` of either 0.13.10 or 0.14.0, boots and exports each span once. Only two preloads from before the check crash an ES-module app at boot. The sandbox's own copy always carries it, so it attaches to an app with its own preload too ("An app that loads its own otel-node", below). On 0.14.0 the database spans carry the stable names (`db.system.name`, `db.namespace`, `db.query.text`, `server.address`), which ingest reads alongside the older `db.system`, `db.name` and `db.statement`. Measured on the pin, in real Docker: the layer installs 0.14.0; `pg.connect` and `pg.query` spans carry those names; and the old-versus-new gate gives the same counts as on 0.13.10 (3 server spans, all routed, and 7 database calls on an unchanged head), with a swallowed database error still failing `recon-errors` while routes and steps pass. 0.13.10 and 0.12.6 had given the same spans on both apps. Both 0.13.10 and 0.14.0 redact database error text and mask literals in statements before export, which changes nothing the oracles read: an error's key never includes its message (section 3), and statements still name their tables and columns. A layer that fails to build makes the side `unknown` with `sandbox-unavailable` (NEAT's side), since the layer is NEAT's, and its detail says "the tracing layer could not be built". A receiver (the sink) that can't be started is the same reason and side, with "the trace receiver could not be started". The two are never reported in one shared sentence (neat#2448). In a compose topology, a planned Node service whose layer didn't build is `layer-failed`, NEAT's side (`sandbox-unavailable`), never the repo's `build-failed`, and a root service in that state says "the tracing layer could not be built". A layer build that failed fetching from the registry (its only network step) is built once more, and only the second build's result counts; any other failure stands.
- **An app that loads its own otel-node** (neat#2397, neat#2448). An app NEAT set up already loads otel-node from its own start: `neat init` writes `--require` or `--import` of `@neat.is/otel-node/register` into it. The sandbox attaches to it anyway, as to every planned Node app and every planned Node service in a compose topology: the layer, and its `--import` in `NODE_OPTIONS`, which loads before the app's own. Whether the start loads one is never read to decide that. Before neat#2448 the sandbox added nothing when any script in the package, or in any workspace member, named the register module. A workspace whose root start runs a member with no preload, while another member carried one, then ran with no tracing at all, and every runtime condition read `unknown` with `no-run-spans`. Measured in real Docker through `runReconOracles` on a pnpm workspace like that, with the worker traced on head only and on both sides: the web member is attached and judged, and all three pass (control: the old rule gave `no-run-spans` on the same workspace). The trade-off, measured by neat-c7 on real processes (ESM Express with `pg`, the sandbox's 0.14.0 by `NODE_OPTIONS`, the app's own copy by `--import`): an own copy from 0.14.0 on, the first with the one-copy check, shares one claim with the sandbox's (sdk-install.md, One copy per process), and the app boots, answers and exports each request once, with its routes. An older copy may not: with 0.12.6, 0.13.8 and 0.13.10 (measured) the app still boots, with the same server, database and error spans as alone and nothing doubled, but its server spans carry neither `http.route` nor a call site (`code.file.path`), because the old copy's `--import` registers a second loader hook. Every request's error then lands on the service, so a new error in one handler reads as an old one in another. The oracles guard that. A side is blind when the checkout may load its own otel-node, AND some service (the span's `service.name`) has server spans, none of them naming a route or a call site, AND the extracted graph holds routes for that service (for a span service the graph doesn't know, any extracted routes at all). A declared page doesn't count as a route here. It is counted per service, so a routed service in a compose topology can't hide a blind one beside it. On a blind side, `recon-errors`, `recon-divergences` and `recon-observed-breaks` can't pass. Each is `unknown` with `no-run-spans`, and its detail says "this app's own @neat.is/otel-node is loaded beside Recon's and its requests can't be told apart; update it to 0.14 or later". A failure they do find still fails. "May load its own" means any `package.json` in the checkout outside `node_modules` (the root, members, nested apps, compose build contexts) declares `@neat.is/otel-node`, by name or by an `npm:@neat.is/otel-node@` alias under any name, or one of its scripts names the register module, or the start that runs or its `NODE_OPTIONS` does (a vendored copy). The walk never follows a symlink, and one past its bounds (5,000 directories, 500 manifests, 1 MB a manifest) counts as declared. A plain `node:http` app names no route or call site even with the sandbox's copy alone (measured by neat-c7), and NEAT extracts no routes from it (measured), so it is still judged as before, whether or not it declares otel-node. One gap is left: an old copy pulled in by an in-house wrapper package that the checkout's manifests don't name is not seen, and such a run is judged as if its requests could be told apart. A marker the run itself carries, stamped by otel-node when a second copy registers, would close it (neat#2449). compose's `env_file` isn't read (compose-plan drops it). An image built from the repo's own Dockerfile is never attached. An app whose own preload exports nothing, or can't reach the sink, leaves its side with no spans, which is `unknown` with `no-run-spans`, never a pass.
- **Python** (neat#2139). `neat-otel` is installed in the image build too, with a JSON exporter for the sink and the instrumentation for each library the image has. The layer runs as the image's unprivileged user, and fetches from the public index only, with no pip config file or `PIP_*` variable to steer it ([`sandbox-qa.md`](./sandbox-qa.md) §1). The start command then runs under `opentelemetry-instrument`, where the start-path plan `neat init` uses puts it (ADR-322).
  - **The app's own packages never change.** What the image already has is a constraint on the install, so the layer only adds. When the two can't both be met (an app that installs an OpenTelemetry release the pinned instrumentation can't share, newer or older, or a Python it doesn't support), the layer doesn't build, and the service runs without it.
  - **An app that doesn't start under the wrapper is started without it.** When a service with the layer exits before it's ready, or never gets ready, that boot is thrown away and made again, with a fresh network, stub, sink and services, and the layer left out of that service. With `app.start` beside a compose file, the app and the services are two boots, and only the one that failed is made again. If it then starts, it ran unattached, and the note says "it did not start with neat-otel attached". If it still doesn't, the failure is the repo's, seen without anything of NEAT's in it. So `service-exited` and `repo-timeout` never describe an app that only failed under the wrapper. Each round leaves the layer out of at least one more service, so it ends. When only one side ends up attached, the conditions that compare spans are `unknown` (section 3).
  - **A command NEAT can't place runs unattached.** One launcher is placed, bare or as `sh -c "<one command>"` (which is how `app.start` runs). A chained shell command, a script, a launcher the plan doesn't know, and one in an environment of its own (a path, `uv run`) are not rewritten or guessed at.
- **Not attached.** A Python service the rules above leave out runs unattached. A service booted from the repo's own Dockerfile or a compose `image` runs unattached: NEAT never edits a Dockerfile it didn't write ([`sandbox-qa.md`](./sandbox-qa.md) §1). A service of any other runtime runs unattached too. Each unattached service is named in the verdict's `coverage.note` with why, never with its command's text, and its calls are missing from the run graph rather than counted as broken.
- **Attached on both sides, or not compared.** A service attached on one side only (head changed its start command, or its layer didn't build) would read as calls that broke or errors that are new. So the three conditions that read spans are then `unknown`, and the detail names the service. The second run `recon-errors` asks for is held to the first the same way: if a service was attached in one and not in the other, the second run doesn't count, because an error it couldn't see isn't one that went away.

**Variables.** NEAT sets only these on a booted service, in addition to [`sandbox-qa.md`](./sandbox-qa.md) §1's list:

| Variable | Value |
|---|---|
| `NODE_OPTIONS` (Node) | `--import /home/node/.neat-otel/node_modules/@neat.is/otel-node/register.mjs` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://neat-sink:4318` |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/json` |
| `OTEL_SERVICE_NAME` | the graph's service name for that service (the compose name's service, [`sandbox-qa.md`](./sandbox-qa.md) §7) |
| `OTEL_RESOURCE_ATTRIBUTES` | `deployment.environment.name=recon` |
| `OTEL_BSP_SCHEDULE_DELAY` | `200` |
| `OTEL_TRACES_EXPORTER` (Python) | `otlp_json_http`: the Python SDK has no exporter of its own behind `http/json`, and the sink reads JSON |
| `OTEL_METRICS_EXPORTER`, `OTEL_LOGS_EXPORTER` (Python) | `none`: the Python distro turns both on by default, and the sink takes traces only |

**The sink.**
- **What it is.** A container NEAT builds, on the run's `--internal` network under the alias `neat-sink`. It answers `POST /v1/traces` and appends each OTLP/JSON body to a file inside the container. Anything else gets a 404.
- **Budget and cap.** It gets the stub's budget (256 MB, half a CPU, [`sandbox-qa.md`](./sandbox-qa.md) §7). It caps what it stores at 64 MB; past that it stops storing and records that it truncated.
- **The truncation flag is out of band** (ruled by the orchestrator, 2026-12-13, neat-infra#509 D1b). The sink records it in its own file beside the span file, never as a line of the span file. Only the sink writes that file, and nothing a body carries can set or clear it, so an app can't fake a truncation or hide one.
- **A sink that died isn't read.** A single body over 16 MB isn't held, so one huge export can't exhaust the sink's memory: it's dropped and the truncation flag is set. Before reading, NEAT checks that the sink is still running and wasn't killed for memory. A sink that stopped mid-run lost spans without setting its flag, so it's unreadable, never read as complete.
- **On a compose topology** ([`sandbox-qa.md`](./sandbox-qa.md) §7), each side gets one network with its sink on it, and the services boot beside it. A service whose image NEAT planned (a build context with no Dockerfile) gets the attach layer and the variables above, under the same rules as one app, with `OTEL_SERVICE_NAME` set to its compose service name. Every other service, its own Dockerfile or a pulled `image`, runs unattached and is named in the coverage note. The traffic goes to the root service (the one built from the checkout's root, else the last in start order), as a case's does.
- **With `app.start`** ([`sandbox-qa.md`](./sandbox-qa.md) §3, neat#2548), each side starts that app, even when there is a compose file. The steps that name a compose `service` go to the compose services, booted after the app on a network, sink and stub of their own. Both runs' spans go into the side's one scratch graph, and both stubs' logs are read as the side's one log. No compose service has to be ready but the ones a step names, and one that isn't gets nothing, as above.
- **Fresh per attempt.** Each side, and each attempt of a side, gets its own sink container and an empty span file ([`sandbox-qa.md`](./sandbox-qa.md) §9). Spans from one boot never reach another's scratch graph.
- **Reading it back.** The file is read back with `docker cp` before the container is removed, the same way as the stub log. Nothing is published and nothing reaches the host network. It is the pattern used to capture the real spans in neat#2008, about 15 lines of Node, with no new dependency.
- **After the boots end.** NEAT waits 2 seconds after the last request so the batch processors flush, then stops the services and reads the sink.

**The stub beside the run** (neat#2140). Each side also boots the stub ([`sandbox-qa.md`](./sandbox-qa.md) §8), on its network before any service starts, so a call made while booting reaches it too.
- **Hosts, planned once for both sides.** The hosts [`sandbox-qa.md`](./sandbox-qa.md) §8 names, read from base's graph, head's graph and the project's live graph when the run has one, for the services base and head extract. A host either side boots as a service is never stubbed on either side. Both sides get the same hosts and the same fixtures, so a difference between the two logs is the change's.
- **Trust.** Every booted service gets the CA trust layer, built on top of its attach layer when it has one. A trust layer changes only what the service trusts, so a service from the repo's own Dockerfile gets it too and is still unattached.
- **Fresh per attempt,** like the sink: its own container, CA and empty log per side.
- **No host to serve, no stub.** When nothing names an external host the stub would answer for nobody, so none is built.
- **A stub that failed is the run's failure.** If it couldn't be started, or its log can't be read back at the end (it died, and later calls failed for NEAT's reason), that side can't be judged and all four conditions are `unknown` with `sandbox-unavailable`. A malformed `.neat/stubs.json` leaves all four `unknown` with `no-runtime-plan` ([`sandbox-qa.md`](./sandbox-qa.md) §8).
- **Reading it back.** Once, after the 2 second wait above and before the sink.

**What stays in the run.** Span attributes can hold anything the app put there. The scratch graph applies ingest's own scrubbing, and nothing from the spans reaches a verdict except what §4 allows.

## 3. The four conditions

Each is a required condition provider ([`no-regression-gate.md`](./no-regression-gate.md) §5) in the `sandbox` evidence section. Each runs only after both sides have booted and the traffic has been sent. They join a `neat gate --sandbox` run when it has traffic to send (a declared route the `routes` check would call, or a QA step), and are left out otherwise. The traffic is the `routes` check's calls on head's graph and the QA steps `planQaSteps` runs, the same requests in the same order on both sides. Handlers that serve every method (`ALL`) are not in it: only the `routes` check calls them (sandbox-qa.md section 5; ruled by the orchestrator, 2026-12-28, neat#2527). An error without a code location is counted per service, so one such handler that errors on both sides would hide a declared route's new error. Declared pages (`RouteNode.page`, neat#2452) are not in it either, because the `routes` check doesn't call them, so an app that declares only pages joins a run on its QA steps alone, as before.

- **Unknowns.** An `unknown` carries `GateCondition.reason` from the closed `GateUnknownReason` set (`packages/types/src/gate.ts`, neat#2018), each with a repo or NEAT side (neat#1932, ruling 7):

| Cause | Reason |
|---|---|
| a booted service has no planned runtime, so it can't be attached | `no-runtime-plan` (repo) |
| an image didn't build | `build-failed` (repo) |
| a service built but exited before it was ready | `service-exited` (repo) |
| the booted services don't fit the run's 8 GB | `capacity` (repo) |
| the app's own steps ran past their time | `repo-timeout` (repo) |
| the run's 30 minutes ran out | `budget` (NEAT) |
| the sandbox or the sink container couldn't start | `sandbox-unavailable` (NEAT) |
| a newer push replaced the run | `superseded` (NEAT) |
| the runner was lost mid-run | `worker-lost` (NEAT) |
| the condition is quarantined as flaky (D5) | `quarantined` (repo) |
| a side's sink received no spans although its services were attached | `no-run-spans` (NEAT) |
| a service both sides booted ran attached on one of them only (not `recon-connectors`, which reads no span) | `no-run-spans` (NEAT) |
| the sink hit its 64 MB cap | `sink-truncated` (NEAT) |
| the stub couldn't start, or its log couldn't be read | `sandbox-unavailable` (NEAT) |
| the stub dropped log rows past its cap (`recon-connectors` only) | `sink-truncated` (NEAT) |
| which service made a call to a new host can't be told, and head's code declares that host from some service (`recon-connectors` only) | `sandbox-unavailable` (NEAT) |
| `.neat/stubs.json` is malformed | `no-runtime-plan` (repo) |

  `capacity`, `service-exited`, `no-run-spans` and `sink-truncated` join the set in neat#2028 (decided by the orchestrator, 2026-12-13).
- **Warn instead of block.** `.neat/recon.yml` can set any of the four to `warn` under `checks` (neat#1989). That is the only way one stops blocking.

| Condition | Passes | Fails | Unknown |
|---|---|---|---|
| `recon-errors` | the head run raised no error that the base run didn't | the head run raised an error the base run didn't | either side failed to boot; the run timed out; either side's sink received no spans; the sink truncated |
| `recon-divergences` | the head scratch graph introduces no divergence over the base scratch graph | it introduces one of the types the built-in divergence condition counts (ADR-277, G3) | as `recon-errors` |
| `recon-observed-breaks` | no production edge the run exercised broke on head, other than one the change removed on purpose | a production edge whose base twin had no errors has a head twin with errors, or the base run exercised it and the head run didn't, and the change didn't remove it on purpose (below) | as `recon-errors`. With no production graph it passes, with `coverage.note` "no production graph: production edges not checked" |
| `recon-connectors` | the head run's stub log shows no write to a host beyond base's, and no call to a new host other than one head's code declares | the head run made more writes than base to a host both runs called (always a fail), or called a stubbed host the base run never called and head's extracted graph declares no call from that service to that host | the stub log could not be read or was cut at its cap, the stub didn't start, or the caller of a declared new host can't be told |

- **A pass says what the run saw** (neat#2397). An oracle that found nothing could have seen little. So `recon-errors` and `recon-divergences` never pass with a bare "nothing new": their detail counts what each side's spans showed, by kind. That's server spans and how many of them carried a route, outbound calls, database calls, and messaging spans. Their evidence carries the same counts as `observed: { base, head }`. A side that saw no database calls, or no routed server span, says so in those words, so a pass on an app the attach couldn't fully see reads as what it is.
- **What counts as an error** (`recon-errors`). An incident in the head scratch errors file, keyed by `(affectedNode, incident kind, dependencyNode)` (`incidentKindOf`, ADR-306), with no matching key in the base scratch errors file. The message is never part of the key: a message carrying a changing value (an id, a time) would make every head error new, and it never appears in a verdict anyway. One request's failure usually records several keys (the caller's 5xx, the callee's 5xx, the failing call). They count as distinct, and the detail gives the count and the affected node ids.
- **An error is known by its route too** (`recon-errors`, neat#2543). The key alone can't tell two routes apart when the error names only its service, or a file that holds both, so an old error on one route hid a new one on the other. Each run span is given the route of its nearest server span with an `http.route` (method and template, parameter names dropped), itself included.
  - **An error whose key base raised, but never on that route, is judged on its own.** It fails only when the second run confirms it: head raised it on that route in both of its runs, and base in neither of its own, and each side raised it on the same routes both times. Otherwise the check passes, with a note that names the route: "head raised an error on GET /orders that base raised only elsewhere, not confirmed". What was seen is never dropped.
  - **What is left.** An error that comes and goes on one route only, beside one of the same key that is always there on another, can by chance come in both of head's runs and neither of base's. Then it fails a change that did nothing, in a small share of runs.
  - **A failure to reach a dependency that base failed to reach too is only said**, never failed: "head failed to reach on GET /orders what base failed to reach elsewhere". The sandbox doesn't have that dependency, so a second route that calls it says nothing of the change. It's the same dependency when the address is the same, host and port. A call didn't reach it when the span says so (no such host, connection refused, no route, no connection in time), or when no connection to its address was made in the whole run, which is what tells for a database call, whose own words are redacted. A failed query on a database that answers is judged as any other error.
  - **Only on a route base served.** On a route base's run has no server span for, a new or renamed one, the key alone decides, as before: an old error reached by a new way isn't new.
  - **When base's own error has no route**, it may have been on any of them, so the key alone decides.
  - **The note fits the 200 characters a hosted run keeps**, so it names as many routes as fit and counts the rest. The evidence names them all, as `unconfirmed` and `unreached`.
  - The detail and the evidence name the method and the route template. An error whose key base raised nowhere needs no route, and is judged as before.
- **The divergence delta** (`recon-divergences`). `newDivergences` over `computeDivergences(base scratch, { incidents: base incidents })` and the same for head. The type set is the built-in divergence condition's, so the two conditions agree on what counts.
- **The production set** (`recon-observed-breaks`). The production set of [`recon-coverage.md`](./recon-coverage.md) §1, read once when the run starts:
  - OBSERVED edges in the production environment that are traffic edges or served operations;
  - matched to the scratch graphs by `(type, source, target)`, with the environment segment dropped;
  - each break listed by edge key.
  - **Judged at service grain on the source side.** A run exercises a production edge `(type, source, target)` when any node in `nodeScope(owning service of source)` (`nodeScope` in `graph.ts`: the service and the files it owns; the owning service from `owningService` in `traffic-source.ts`, read on the project graph) has an OBSERVED edge of that type to the target in that run's scratch graph. Its errors are the sum over those edges. So moving or renaming the calling file within the service changes nothing, and a moved file that silently stops making the call is still a break.
  - **Removed on purpose, so not a break,** only when:
    - base's extracted graph declared the **target** and head's no longer does (a deleted route, say); or
    - the **whole source service** is gone from head's extracted graph.

    It's a lookup into the `baseGraph` and `headGraph` the gate already extracts, with no new mechanism. A deleted or moved caller file never excuses a break, and a node neither extracted graph holds (a database known only from spans) never excuses one either. Whether the code agrees with production is the built-in divergence condition's question, not this one's.
  - **A stubbed peer: only the unexercised half.** A stub serves each external host under the host's real name ([`sandbox-qa.md`](./sandbox-qa.md) §8), so a run's call to it lands on production's own target and reads as exercised. Its errors are whatever the stub answered, including a case's injected fault ([`sandbox-qa.md`](./sandbox-qa.md) §9), which tests the app's handling and is judged by the case. So for a production edge whose target is a stubbed peer (the run's `stubbedPeers`, the same set [`recon-coverage.md`](./recon-coverage.md) excludes), only "the base run exercised it and the head run didn't" is a break. Its error counts are never read.
  - The production graph is the project's live graph. The hosted `POST /pr-verdict` holds it (`ctx.liveGraph`). It reaches providers through an optional `liveGraph` field on `GateContext` ([`no-regression-gate.md`](./no-regression-gate.md) §5). A local run has none.
- **Stub state** (`recon-connectors`). The base and head stub logs ([`sandbox-qa.md`](./sandbox-qa.md) §8). This condition doesn't repeat a case's own side-effect checks ([`sandbox-qa.md`](./sandbox-qa.md) §9): it catches what no case declared.
  - **Added on purpose, so not new.** A call to a host the base run never called, which head's code declares (an EXTRACTED call from that booted service to the stubbed host's node in head's extracted graph), is an intended addition and doesn't fail the condition.
  - **More writes is never excused.** More writes than base to a host both runs called always fails, declared or not: a duplicate charge or a second email is the failure this oracle exists for.
  - **A write** is any request whose method isn't GET, HEAD, OPTIONS or TRACE. Counted per host, over every path.
  - **Which service called.** In a single-app run, the app. On a compose topology, the stub logs the address each request came from and NEAT matches it to the booted container's ([`sandbox-qa.md`](./sandbox-qa.md) §8). A new host no service in head's graph declares fails whoever called it.
  - **Not judged is said.** The condition's coverage is `external hosts stubbed`, with how many of the external hosts it knows the stub served. A host either run's spans show called, and the stub didn't serve, is named there. Its call failed name resolution, so `recon-errors` judges it: a failing call only head makes is a new error. With no external host to serve, the condition passes with the note "no external host known, so none was stubbed".

## 4. What may appear in a verdict

The same rule as [`sandbox-qa.md`](./sandbox-qa.md) §2, because the verdict is posted on public pull requests.
- **Allowed:** counts, node ids, edge keys, divergence types, incident kinds, the method and template of a route, and external hosts (`recon-connectors`).
- **Never:** an error message, a span attribute value, a request or response body, a header, a URL with its query, or a screenshot.

`recon-errors` names the affected nodes and the kind of each new incident (`5xx`, `exception`, `grpc-failure`, `transport`), never its message.

## 5. Determinism

The same commit, checkouts, traffic and stub fixtures give the same four outcomes.
- **Bound to its suite.** The run records the hash of the resolved `.neat/recon.yml` suite it ran under (canonical JSON, sha256, as Recon v0's `policyHash`). Two runs are compared only when the hashes match.
- **Flakes.** Flakes and quarantine are D5's (neat#1986), with the `quarantined` reason on the condition.
- **No judgement.** An oracle never weighs an agent's judgement (the epic's principle: deterministic oracles gate).

## 6. Evidence

**Done, light and local, on real `@neat.is/otel-node` spans.** Inputs:
- the #1961 shop's captured OTLP from neat#2008 (`packages/core/test/fixtures/otel-node-shop`);
- one more capture of a head variant, made the same way with Postgres down and no Docker.

The oracle logic was prototyped against scratch graphs built exactly as §1 says (extracted graph `copy()`, plus the run's spans through `parseOtlpRequest` and `handleSpan`):

| Run | `recon-errors` | `recon-divergences` | `recon-observed-breaks` |
|---|---|---|---|
| base healthy, head with Postgres stopped | 4 new keys by `(affectedNode, kind, dependencyNode)`: service-b's database call (`exception`, the database) and raw connect, service-a's call (`5xx`, service-b) and its own 5xx | none: an outage is not a code-versus-production disagreement | 4 production edges, the two calls and the two served routes, none excused because base and head declare the same nodes |
| base healthy, head renames service-b's `index.js` to `db.js` and still queries | (not measured) | (not measured) | none: the run's `file:service-b:db.js -> database` edge exercises production's `index.js` edge at service grain |
| base healthy, head renames it and silently drops the query | (not measured) | (not measured) | exactly 1: `CONNECTS_TO` service-b to `database:postgresql:localhost`. A moved caller doesn't excuse it |
| base healthy, head healthy | none | none | none |
| base Postgres stopped, head adds a runtime-built call to `payments.internal` | (not measured) | none counted. The delta holds exactly one divergence, `missing-extracted file:service-b:index.js -> frontier:payments.internal`, a type the built-in condition doesn't count (`UNCOUNTED_DIVERGENCE_TYPES`, `pr-verdict.ts`), so the oracle passes and the finding is listed | (not measured) |
| base healthy, head declares service-a's call with a literal URL and the run sees it fail (the Postgres-stopped capture) | (not measured) | 2 counted: `observed-failing` on the declared `file:service-a:index.js -> service:service-b` call (edge locus), and its incident locus on `file:service-a:index.js` | (not measured) |

Running the stopped-Postgres case twice gave byte-identical outcomes. `recon-divergences` counts the types the built-in condition counts (§3), so `missing-observed` and `missing-extracted` are listed, never failing: in a scratch graph a runtime-built call to a new host is a `missing-extracted`, and counting it would block any intended addition made through one. The counted positive above is `observed-failing`: a call the code declares that the run sees failing. The first column and the last were re-run under the key and the removed-on-purpose rule above. The rule was first tried as "both endpoints declared in head", which wrongly excused the database break, because the database exists only in spans; the rule now compares base's extracted graph with head's. The service-grain rule was then measured on the same spans. The two rename rows use the real healthy capture with service-b's paths rewritten to `db.js`, and for the dropped-query row its `pg.*` and `tcp.connect` spans removed: a transformation of real spans, not a new capture. A removed target, a removed service and the `recon-connectors` rules aren't measured on a real change yet, and the code PR's tests cover them.

**`recon-connectors` in real containers** (neat#2140, one run each, on a developer box with Docker, not the hosted runner). A small Node app calls a vendor host that only `.neat/stubs.json` names, a `.test` name nothing real answers to:

| Run | `recon-connectors` |
|---|---|
| head the same as base | passes, one write a side |
| head repeats the write | fails: 1 more write than base |
| head also calls a second stubbed host | fails: a call to a new host head's code doesn't declare |
| head also calls a host nothing stubs | passes, and the coverage note names the host as not stubbed. `recon-errors` fails on the failing call |
| compose, `web` calls `mailer`, head's `mailer` calls a second stubbed host | fails, naming `service:mailer` as the caller |

**The Python attach in real containers** (neat#2139, one run each, same box). A Flask app started by `flask run`, and a compose topology with a gunicorn service calling a second Flask service:
- Both the app and the gunicorn service ran attached, and each side's scratch graph held 4 OBSERVED edges. For the one app they include the call from `main.py`'s `charge` to the vendor host.
- The second compose service pinned `opentelemetry-api==1.20.0`. Its layer didn't build, it booted without it, and the coverage note named it.
- A repeated write on head failed `recon-connectors` in both.

**Pending (needs the hosted runner, K3 / neat-infra#499, or Docker; asked for before it runs):**
1. Attach and sink inside the real sandbox. otel-node in a planned image on the `--internal` network, spans reaching `neat-sink`, and a scratch graph matching the replayed one.
2. Each oracle firing on a real regression inside the sandbox, three repeats each, with the flake rate recorded.
3. Time and cost against neat#1932's limits (30 minutes, 8 vCPU and 8 GB) for both boots plus the sink.
4. `recon-connectors` on the hosted runner. The stub part is measured below.

## 7. Not built

- **Python starts beyond one launcher.** A chained start command (migrations, then the server) runs unattached (§2). So does a Python app whose own OpenTelemetry pins conflict with the layer's.
- **An excused new host.** Static extraction records no external host for application code ([`sandbox-qa.md`](./sandbox-qa.md) §8), so until it does, `recon-connectors`' "added on purpose" rule excuses nothing: a new call to a stubbed host fails.
- **Attach for other runtimes.** Only Node and Python are planned, matching [`sandbox-qa.md`](./sandbox-qa.md) §3.
- **Spans from a browser.** UI drivers (J4) and their browser spans are out of scope here.
