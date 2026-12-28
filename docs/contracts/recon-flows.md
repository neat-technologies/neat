---
name: recon-flows
description: Recon's user flows mined from OBSERVED request sequences (neat#1984). Journeys are tied by the OTel `session.id` attribute only, and no session id means no flow. Ingest keeps a bounded sequence ledger of method, route template, status class and time per session, never a concrete path, body or user id. A deterministic miner turns frequent ordered sequences into flows with stable `flow:<id>` ids, emitted as steps, safe methods only, and proposed into `.neat/recon.yml` `flows.add` for a person or agent to accept.
governs:
  - "packages/core/src/ingest/session-sequence*.ts"
  - "packages/core/src/recon-flows.ts"
  - "packages/core/test/recon-flows*.test.ts"
  - "packages/otel-node/src/session*.ts"
adr: [ADR-280, ADR-253, ADR-286, ADR-297]
enforcement: [review]
---

# Recon flows contract

A Recon run walks the journeys real users take through the app (login, then cart, then checkout) without a person writing them down. They come from production's own traffic.

**Ruled by Deniz on 2026-12-13.** Every recommended option on the D3 scope was accepted ([neat-infra#509](https://github.com/NEAT-Technologies/neat-infra/issues/509#issuecomment-7663103159); scope: [neat#1984](https://github.com/NEAT-Technologies/neat/issues/1984#issuecomment-7663052748)). He named this one explicitly: "journeys are tied by the OTel `session.id` attribute only, and no session id means no flow. Kept: method, route template, status class and time. No concrete paths, bodies or user ids."

None of the code exists yet; this contract comes first.

## What already exists

Reused, not rebuilt:

- **Path to route.** `findRouteNodeByRequestPath` and `serverRequestPath` (`ingest/route.ts`, ADR-253) turn a served request into its route template. A route node's OBSERVED `CONTAINS` edge already counts what it served.
- **The step shape and its runners.** `.neat/qa.json` steps ([`sandbox-qa.md`](./sandbox-qa.md) §4), run by the `steps` provider. Path parameters are filled with stand-in values as the `routes` check does.
- **Ledgers.** The ledger writer and the credential scrub (`ledger-write.ts`, `credential-scrub.ts`), the same path the errors ledger takes ([`lifecycle.md`](./lifecycle.md): `ingest/` is the writer).
- **Environments.** Environment keying (ADR-280, [`env-dimension.md`](./env-dimension.md)) and `environmentFor` (`runtime-env.ts`).
- **The suite file.** `.neat/recon.yml` `flows { add, skip }` with `FlowRef = "flow:<id>"` ([D8, neat#1989](https://github.com/NEAT-Technologies/neat/issues/1989)).
- **otel-node's processor seam.** `wire.ts` already registers NEAT's span processors (call site, query strip).
- **Recon v0** (`NEAT-Technologies/recon`, private, last pushed 2026-11-15 at `d8792f6`). It drove a live app's routes and compared run records. The sandbox model replaces running against a live app (neat#1932), so its runner isn't reused. Two pieces are reused:
  - **Its destructive-GET deny list and matcher** (`src/policy.ts`, `DEFAULT_DENY` and `matchesDeny`): `logout`, `delete`, `remove`, `destroy`, `reset`, `restart`, `shutdown`, `purge`, `revoke`, `unsubscribe`, matched case-insensitively as a whole word in the route template. Brought into core once (§4) as the one list, not written again.
  - **Its rule that a skipped route stays in the record with its reason**, so coverage is never overstated (§4).

**What is not there** (verified on `recon-wip` 132bea36):
- The trace stitcher produces no journeys. It writes INFERRED edges on error spans ([`trace-stitcher.md`](./trace-stitcher.md)).
- Nothing persists span sequences.
- Nothing reads `session.id`.
- otel-node copies no baggage onto spans.

## 1. The session key

- **The key.** The span attribute `session.id` on a SERVER span (a served request), exactly that name. Nothing else ties requests together: no user id, no cookie, no client address, no `enduser.id`.
- **No key, no flow.** A served request without `session.id` adds nothing to the ledger.
- **otel-node copies one baggage key.** An app may carry `session.id` in W3C baggage rather than on the span, as the OpenTelemetry Astronomy Shop's load generator does. So `@neat.is/otel-node` adds a span processor that copies `session.id`, and only that key, from the active baggage onto each span it starts. Every other baggage entry, `enduser.id` included, is left where it is.
- **Hashed, not kept.** The session id is stored as a salted hash, never verbatim. The salt is per project and held in the project's NEAT home. The hash groups a session's requests and says nothing else.

## 2. The sequence ledger

- **One row per served request with a session key.** Fields:
  - `session` (the hash);
  - `method`;
  - `route`: the route node id that `findRouteNodeByRequestPath` matched;
  - `statusClass`: `2xx`, `3xx`, `4xx` or `5xx`;
  - `time`;
  - `env`.
- **Never kept:** the concrete path, the query string, a parameter value, a header, a body, a user id, or any other attribute.
- **No route, no row.** A served request whose path matches no route template is dropped rather than stored as a path.
- **Bounded.** At most 200 rows per session, 10,000 sessions per environment, and 7 days of age; past the age cap the oldest goes first. At the session cap a new session is refused, never a held one evicted; age alone frees a place. A session at 200 rows adds no more. The ledger lives next to the errors ledger and is written through the same writer, so the credential scrub runs on it.
- **Not flushable from outside.** `session.id` can arrive in W3C baggage, which a client sets in a request header. So a burst of made-up session ids must not push real sessions out of the window. At most 60 **new** sessions are admitted per minute per environment. A request starting a session past that rate adds no row, and the dropped count is kept and shown with the mined flows. A flood can cost the ledger new sessions for a minute, never the sessions it already holds.
- **Per environment.** Rows carry `env`. The miner reads only the production environment, `environmentFor(graph)` (`runtime-env.ts`): `productionEnv` from `.neat/environments.json`, else `production`, else the only environment present. With runtime evidence in several environments and none of them production, nothing is mined, the same rule [`recon-coverage.md`](./recon-coverage.md) §1 uses.

## 3. The miner

- **The input.** Each session's rows in time order, with consecutive repeats of the same `(method, route)` collapsed.
- **Frequent ordered sequences.** A prefix tree over those sequences. A sequence is a flow when at least 3 distinct sessions and at least 1% of the environment's sessions walked it, in order and without gaps. Lengths run from 2 to 8 steps.
- **Deterministic.** Flows are ranked by session count, then by length (longer first), then by their step list as text. The same ledger always gives the same flows in the same order. At most 20 flows are proposed.
- **The flow id.** `flow:` plus the first 12 hex characters of the sha256 of the flow's ordered `(method, route)` steps. The same journey gets the same id on every mining run, which is what lets `recon.yml` reference it.
- **No dependency.** Plain counting.

## 4. From flow to steps

- **The step shape.** A flow becomes an ordered list of steps ([`sandbox-qa.md`](./sandbox-qa.md) §4). Each step is the route's method and its template with stand-in path values, the same stand-ins the `routes` check uses.
- **What a step expects.** Production's status class can't be the expectation on an empty sandbox. Path parameters get stand-in values, so `GET /users/{id}` answers 404 there however it answered in production, and every flow past its first parameterised step would fail on the stand-in, not on the change. So:
  - **No seeded test data** (the default, until `testData` seeds exist, neat-infra#517): a mined step expects what the `routes` check accepts, an answer that isn't 5xx. Written as `expect: { class: ["2xx", "3xx", "4xx"] }`.
  - **On seeded data** (`.neat/recon.yml` `testData.database: seeded`): the step expects the class production most often saw there, written as `expect: { class: ["2xx"] }`, for example.
  - **The schema.** `expect.class` is the optional list of status classes this contract adds to the step shape ([`sandbox-qa.md`](./sandbox-qa.md) §4). It is used instead of, never alongside, `expect.status`.
- **Safe steps only.** Until a body source is ruled (decision 4, recommended (a)), a step is safe when its method is `GET` or `HEAD` **and** its route template doesn't match the destructive-GET deny list. A GET can write too (`GET /logout`, `GET /cache/purge`).
  - **The list.** Recon v0's list, brought into core as one exported constant and matcher in the sandbox code, which the `routes` check and the flow emitter both read. The match is case-insensitive and whole-word on the template. `.neat/recon.yml` can extend the list (D8, neat#1989) but never shrink it.
  - **Cutting.** A mined sequence is cut at its first unsafe step, and the safe prefix is the flow if it still has two or more steps.
  - **Visible gaps.** The number of sequences cut is reported with the proposal, and each cut gives its reason (`method` or `destructive-get`), as Recon v0 kept skipped routes in its record.

## 5. Where flows live

- **Proposed, then committed.** Mined flows are proposed for a person or an agent to accept (S5 proposes suite changes). A run executes committed flows, so a verdict is bound to inputs in the commit. A flow is declined by listing it under `flows.skip`.
- **Accepting a flow commits two things** ([`recon-suite.md`](./recon-suite.md) section 2, D8 decision 1: `recon.yml` is policy only, and QA steps live in `qa.json`):
  - its steps go into `.neat/qa.json` `steps` as named steps carrying the flow id. Step *n* of *k* is named `flow:<id> n/k METHOD template`, cut to the step name's 100 characters;
  - `flow:<id>` goes into `.neat/recon.yml` `flows.add`.
- **Resolved from the commit only.** A run resolves `flow:<id>` to the committed `qa.json` steps whose names start with `flow:<id> `, in their `n/k` order. It reads them from [`sandbox-qa.md`](./sandbox-qa.md) §4's base-then-head step set, so a head can't loosen or drop a base flow's steps. A flow ref with no committed steps, or with a missing or repeated step, is malformed: the suite is unknown. Nothing is mined at run time.
- **The name prefix is reserved.** A step name starting `flow:<12 hex> n/k ` belongs to an accepted flow. A step with that prefix whose `flow:<id>` is not in the resolved `flows.add`, or that doesn't complete its flow's `1/k` to `k/k`, makes the QA file malformed.
- **Walked once, by `steps`.** An accepted flow's steps run as part of sandbox-qa.md §5's `steps` condition, and only for the flows in the run's selected set:
  - on a PR, D4's selection ([`recon-selection.md`](./recon-selection.md));
  - on a merge, publish or deploy, every accepted flow;
  - with no D4 selection (a local `neat gate --sandbox`, say), every accepted flow, as on a merge.
- **Other steps are unchanged.** A step not named after a flow runs as before, unless the deny list below skips it. One deterministic runner walks each flow once, and selection decides which.
- **The deny list applies at run time** (ruled by the orchestrator, 2026-12-13). Every GET or HEAD step a run sends is checked against base's deny list (core's words plus `flows.deny`, §4) when the run starts, committed flow steps included, so an older acceptance never exempts a destructive GET. The string matched is the step's `request.path` without its query or fragment (for a flow step, its route template with the `routes` check's stand-in values), through `isDestructiveGet`, never the step's name, which can be cut at 100 characters. A flow with a step that matches is skipped whole, never cut partway; a step not named after a flow is skipped alone. `isDestructiveGet` reads the path the way a URL parser does before it sends a request, and percent-decodes it, repeatedly until it stops changing (at most three passes), judging the result in every form a request could carry, so an encoded or double-encoded word still matches, the browser driver's own check reads a path the same way, and neither lets through anything a stricter reading refuses, and a path that won't decode, or is still changing after three passes, counts as destructive, a literal `%` or an encoded one (`%25`, which decodes to a bare `%` the next pass can't read) included: what can't be read fails closed, and that's safe because a destructive route or step is only skipped and counted, never failed. Each is reported with the reason `destructive-get` in the `steps` evidence and in the UI page plan ([`recon-ui.md`](./recon-ui.md) §3), and neither makes the file malformed. A skipped step is counted and never fails the check, as a skipped route doesn't; a `steps` check with every step skipped passes and says so, its coverage counting steps (a skipped flow counts its every step).
- **Never auto-committed.** NEAT never commits a proposal itself.
- **The proposal's shape.** Core builds the proposal and never writes `.neat/recon.yml`. One pure function, `proposeFlows` (`packages/core/src/recon-flows.ts`), takes the mined flows, the resolved suite ([`recon-suite.md`](./recon-suite.md) §5), the ledger's refused-session counts and the current `qa.json` step count, and returns `FlowProposal` (`@neat.is/types`). J1's `recon_suite_propose` (neat#1991) and S5 (neat-infra#506) consume this shape and nothing else:
  - `env`: the environment the flows were mined from.
  - `add`: the flows to propose, in mined rank. Each has:
    - `ref`: `flow:<id>` of the safe steps (§3's id, over the steps after any cut);
    - `steps`: each step's `method`, route `template` and `statusClass`;
    - `sessions`;
    - `qaSteps`: the §4 steps, named as above, with `expect.class` from the suite's `testData.database`.
  - `patch`: both files' changes for accepting every proposed flow. It's empty when there's nothing new.
    - `qa.steps`: the steps to append to `.neat/qa.json` `steps`, named as above;
    - `recon.flows.add`: the refs to append to `.neat/recon.yml` `flows.add`.
  - `listed`: refs not proposed because `flows.add` or `flows.skip` already names them, so a declined flow is never proposed again.
  - `deferred`: flows left out so `qa.json` stays within its 100 steps ([`sandbox-qa.md`](./sandbox-qa.md) §4), each `{ ref, reason: "qa-steps-cap" }`. The proposal takes the current `qa.json` step count and fills the room left in rank order, never splitting a flow. A flow that doesn't fit is deferred, and a later, shorter one that fits still goes in.
  - `cut`: one row per mined flow that §4 cut, `{ ref, at, reason, kept }`. `ref` is the mined flow's id before the cut, and `kept` says whether its safe prefix was still proposed. `cutCounts` gives the rows by reason.
  - `refusedSessions`: `{ rate, cap }`, the new sessions §2's bounds refused.
  - `sessions`: how many sessions the mined rows held. An empty `add` with few sessions reads as "too few sessions yet", not as "no journeys".
  - `basis`: `{ qaSteps, reconFileHash }`, what the proposal was built against. `qaSteps` is the `qa.json` step count it fitted under the cap. `reconFileHash` is the sha256 of `.neat/recon.yml` as read (of the empty string when absent). A consumer re-reads the proposal, and applies nothing, when either no longer matches the files it is about to change. So a stale proposal is never applied past the 100-step cap or against a changed suite.
  - Nothing else: it holds only what §6 allows.
- **In the run's evidence.** A run records the flow ids it walked and the commit they came from.

## 6. What may appear in a verdict or a proposal

- **Allowed:** flow ids, methods, route templates, status classes and session counts.
- **Never:** a session hash, a concrete path, a parameter value, a body or a header. The same rule as [`sandbox-qa.md`](./sandbox-qa.md) §2.

## 7. Evidence

**Done, by reading source** (no run). The OpenTelemetry Astronomy Shop (`open-telemetry/opentelemetry-demo` at `bc82e79f`) is a public app NEAT was not engineered against. From its source:
- the load generator gives each simulated user a `session.id` in W3C baggage (`src/load-generator/locustfile.py:239-247`);
- the frontend's Node SDK copies the baggage keys `session.id` and `enduser.id` onto every span with a baggage span processor (`src/frontend/utils/telemetry/Instrumentation.js:19-25`);
- `session.id` is in its telemetry schema (`telemetry-schema/services/frontend.yaml`).

So a real app does tie its requests together this way. It also sends `enduser.id` right beside the session key, which is why §1 names the one key kept. Verified separately: NEAT's otel-node has no baggage processor and ingest reads no `session.id` (`recon-wip` 132bea36). That is why §1's otel-node processor is part of the delta.

**Pending (on `neat-is-stg`, asked for before it runs):**
1. Run the Astronomy Shop with NEAT attached for a fixed window, and measure the share of served requests carrying `session.id`, the sessions captured, and the ledger's size per hour.
2. Mine two windows of the same load and compare the top flows. The same load should give the same flows; record how far they differ.
3. Once D1 and the hosted runner (neat-infra#499) exist, run the mined flows as steps in the sandbox and check the scratch graph shows the same route sequence.

## 8. Not built

- **All of it.** The otel-node session processor, the ledger and its new-session rate, the miner, the step emission, the proposal, and `expect.class` in the step schema (`packages/types/src/sandbox.ts`).
- **Flows with writes.** Waiting for a body source (D3 decision 4: OpenAPI examples, or recorded bodies under their own consent ruling).
- **Browser-driven flows.** UI drivers are J4's.
