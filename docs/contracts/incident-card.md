---
name: incident-card
description: The incident card — one self-sufficient work order composed on every incident. A pure assembler fuses the ErrorEvent with the root-cause chain, blast radius, governing policies, and node divergence, each claim provenance-stamped. One composed REST read (GET /graph/incident-card/:nodeId) backs both the get_incident_card pull tool and the monitor's push; for a node with no recorded incident the same read composes the card from the graph alone, with the incident-only fields null and a reason (ADR-244). A ninth SSE event type (incident) triggers the push; its payload is a lean trigger, the card is the read.
governs:
  - "packages/core/src/goodybag.ts"
  - "packages/types/src/incident-card.ts"
  - "packages/core/src/recon-split.ts"
adr: [ADR-221, ADR-189, ADR-038, ADR-108, ADR-060, ADR-215, ADR-216, ADR-051, ADR-159, ADR-238, ADR-244, ADR-264, ADR-268, ADR-270, ADR-306, ADR-310, ADR-312]
enforcement: [lint, review]
---

# Incident-card contract

The card is the agent's work order for one incident: where the cause is, what a fix reaches, what governs the file, and how much each claim can be trusted, assembled once so the agent reads instead of grepping (ADR-221).

## 1. The card is pure composition — it computes nothing new

`buildIncidentCard` in `goodybag.ts` composes surface that already ships. It calls, and only calls, the governed queries:

- `getRootCause(graph, affectedNode, errorEvent, incidents)`: the causal chain (traversal.md, ADR-189/190).
- `getBlastRadius(graph, affectedNode)`: what a fix reaches (get-blast-radius.md, ADR-038).
- `getScreenBackendCalls(graph, screenNode)`: what the screen calls, when a mobile error was placed on one (get-blast-radius.md, neat#2337).
- `selectApplicablePolicies(graph, policies, affectedNode)`: the rules that govern the node (policy overlay, ADR-108). When the node is a file or a symbol, the card also carries the policies of the service that owns it (Deniz, 2026-12-07, #1936), each as a `region` match whose message names the service, with no policy listed twice.
- `computeDivergences(graph, { node: affectedNode, incidents })`: code↔runtime disagreement at the node (divergence-query.md, ADR-060/215). This includes a `config-mismatch` touching the node (ADR-265, divergence-query.md §5i), such as a caller's address naming a port this service doesn't expose. Its summary is `configMismatchPhrase`, which lists every side with its source and does not say which side is wrong.
- the recovered locus, read off `errorEvent.attributes['code.filepath']` / `['code.lineno']` (ADR-215/216), never re-derived; and, on a victim-surfaced incident that carries none, promoted from the resolved root cause's own declared file:line (§2, #1111).

`composeNodeCard(graph, nodeId, incidents, policies)` is the same composition with no `ErrorEvent` (ADR-244): one internal composer serves both, so the two entry points cannot drift. With no event, `getRootCause` runs on the node alone and the locus comes only from the root-cause promotion below.

On main, `buildIncidentCard` and `composeNodeCard` both take an optional last argument, `changes` (the changed-since-healthy result), and both call `composeCard` (`packages/core/src/goodybag.ts:261-285`).

It is a **pure function** over the graph and the incident set: no I/O, no mutation, no async of its own. The read of the append-only incident sidecar stays at the REST call site (the same discipline `computeDivergences` keeps), so the assembler never touches disk. It introduces no new graph computation and no driver-specific logic: if a claim isn't already computable by a governed query, it isn't on the card.

**One derived field (ADR-238).** The card carries `grade`, computed by `gradeIncidentCard` in `goodybag.ts` from the card's own fields and nothing else. It's the only computed field, and it is held to the same purity rule. Each policy entry carries the `onViolation` the policy overlay already resolves, which the grade's policy gate reads.

## 2. Zero fabrication, calibrated provenance — never "100% fact"

The card's trust model is the graph's: every claim is stamped, nothing is invented.

- **`locus` is `null`, never a guessed `file:line`.** Present as **OBSERVED** when the incident carried `code.filepath`/`code.lineno` or a stacktrace frame resolved to a real FileNode (ADR-216). When a victim-surfaced incident carries none but the resolved root cause does, the cause's locus is **promoted onto the card as `INFERRED`**, it names the cause, not the observed surface (#1111), and only ever a locus the root-cause node, or a native incident recorded at it, actually carries. Otherwise the card lands at the coarsest grain it can stand behind (service).
- **Each chain hop carries its own `provenance` and `carriesSignal`.** An OBSERVED link and an INFERRED stitch are never flattened into one number. The agent sees which links to trust and which to verify.

  On main, `composeCard` sets `node`, `grain` and `provenance` on each hop and never sets `carriesSignal` (`packages/core/src/goodybag.ts:376-382`).
- **`rootCause` is `null` when no cause is reachable** (e.g. a STALE-only upstream); the incident still ships, the diagnosis is absent, not fabricated.
- **A card composed without an incident invents no failure (ADR-244).** `id`, `at`, `incidentKind` and `message` are `null`, `noIncident.reason` says why, and the event-only optional fields (`detail`, `exceptionType`, `httpStatusCode`, `count`, `window`, `traceId`, `spanId`, `deployContext` while it is read off the event) are absent. `service` is the node's owning service, or `null` when the graph records none. The locus is the root cause's promoted locus or `null`, never the node's own file posed as a failure site. The grade's `kind` and `recur` factors are `null` with a reason, so with no locus the card grades `out` rather than fix-ready.

  On main, a card composed without an incident carries `deployContext` whenever the node has an `observedDeployContext`, because `deployContextOf` skips the incident match when there is no incident id (`packages/core/src/goodybag.ts:53-66`, called at `:457`).
- **A saturated downstream victim is classified `symptom-only`,** not dressed as a cause (ADR-189). The card degrades honestly: a recall bound, never a false claim.

## 3. The ninth event is a lean trigger; the card is a REST read

Incidents earn a bus type because they are append-only, point-in-time facts, not reconstructable from current graph state, so no structural trigger stands in for them (ADR-221, contrast divergence's re-derivable query, ADR-060). The `incident` SSE payload is a trigger only:

```
IncidentEventPayload = { incidentId, affectedNode, service, incidentKind, at }
```

The full card is fetched over REST, keeping the monitor's "trigger thin, context fat" shape (ADR-159). The producer emits the event from the incident write path (`ingest.ts`, where the `ErrorEvent` is appended) via `emitNeatEvent`, the same way `stale-transition` is emitted, not through the graph-mutation re-emitter.

On main, the producer is `emitIncidentEvent` in `packages/core/src/ingest/error-events.ts:98-111`, fired from the OTel incident writes and from connector incidents through `appendConnectorIncident`.

## 4. One composed read backs both surfaces

`GET /graph/incident-card/:nodeId` (dual-mounted per ADR-026; optional `?errorId=` pins one incident, default is the node's most recent, picked by the same membership `get_incident_history` uses, so a dependency's card leads with a failing call that was reaching it, ADR-306) returns exactly one `IncidentCard`. A node with no recorded incident gets the card composed from the graph (`noIncident` set), not a 404 (ADR-244): the card is the shape of the answer, and a pull ("compose the incident for this node") and a push (on detection) return the same composed incident. An unknown node and an unknown `?errorId` still 404. There is no mode parameter; `noIncident` tells the caller which card it got. The default "now" selection, and the incident lead (ADR-264) that ranks what is failing now, skip a connector-sourced incident whose workload the connector observes Ready again (#1488, `isRecoveredK8sIncident`): it is over, so it leads neither the card nor the lead, while `get_incident_history` keeps it. An explicit `?errorId=` is exact and never filtered. It backs:

- the **pull path**: the `get_incident_card` MCP tool (mcp-tools.md), read-only over this REST route like every tool;
- the **push path**: the monitor's `incident` fact kind reads this route for the id its `incident` event carried (cli-surface.md).

The endpoint's incident read is **bounded** the same way `get_incident_history` is (a busy node accumulates far more incidents than a card needs, never serialize the whole store).

## 5. The card shape (the build spec)

`IncidentCardSchema` in `packages/types/src/incident-card.ts`: added as growth (schema.md, ADR-031); ADR-244 loosens `id`, `at`, `incidentKind`, `service` and `message` to nullable, a shape change with no persisted data to migrate (the card is composed on every read):

On main, `IncidentCardSchema` also carries optional `changedSinceHealthy`, `grade` and `ref` fields, `policies[]` carries `onViolation`, and a ranked candidate's `classification` is one of `cause`, `failing` or `on-path` (`packages/types/src/incident-card.ts:187-224`, `packages/core/src/goodybag.ts:346`).

```ts
IncidentKind = 'exception' | '5xx' | '4xx-burst' | 'status-error' | 'connector'

IncidentChainHop = {
  node: string
  grain: string                 // 'service' | 'file' | 'symbol' | 'table' | 'column' | …
  edgeType?: string             // the edge INTO this hop from the previous one
  provenance: Provenance
  carriesSignal?: boolean
}

IncidentLocus = {
  file: string
  lineStart?: number
  lineEnd?: number
  symbol?: string
  service?: string
  provenance: Provenance
}

IncidentCard = {
  kind: 'incident'
  id: string | null             // null only when composed without an incident (ADR-244)
  at: string | null             // ISO8601 — the incident's own time; null as id
  incidentKind: IncidentKind | null   // null as id
  service: string | null        // null only when composed without an incident and no service owns the node
  affectedNode: string
  message: string | null        // null as id
  detail?: string               // what the failing system itself said, when `message` is a connector's generic one (ErrorEvent.errorDetail)
  noIncident?: { reason: string }     // present iff composed for a node with no recorded incident
  exceptionType?: string
  httpStatusCode?: number
  count?: number                // coalesced burst size (ErrorEvent.incidentCount)
  window?: { first: string; last: string }
  traceId?: string
  spanId?: string
  locus: IncidentLocus | null
  rootCause: {
    node: string
    classification?: string     // 'cause' | 'symptom-only' | …
    reason: string
    confidence: number          // 0..1
    fix?: string | null
    chain: IncidentChainHop[]
  } | null
  rankedCandidates?: {            // ADR-268 — failing-path candidates, ranked onset+change, each with mechanism evidence. A CARD-LEVEL field, distinct from rootCause.candidates (ADR-189). Present when the card leads with candidates (verdict grade band is not 'full'); see §6.
    node: string
    classification?: string       // 'cause' | 'symptom-only' | 'unreachable' | …
    onset?: string                // the ADR-264 onset bucket
    confidence?: number
    evidence: string[]            // the mechanism lines — deploy-context fault, config/version divergence, STALE/saturation, errors-here vs from-callers, fused log; never empty (a candidate with no mechanism is dropped)
  }[]
  screen?: IncidentScreen        // where a mobile error happened, or why that is unknown (neat#2337)
  blastRadius?: {
    totalAffected: number; nearest: { node: string; distance: number; provenance: Provenance }[]
    backendCalls?: { total: number; nearest: { node: string; distance: number; provenance: Provenance }[] }   // what the screen calls (neat#2337)
  }
  policies?: { policyName: string; severity: string; message?: string }[]
  divergence?: { type: string; summary: string }[]
  deployContext?: {              // the OBSERVED deploy/process/config "why" of a pre-span failure (ADR-237/239 ingest, ADR-240 surface), read off the workload node's `observedDeployContext` (ADR-243); present only on the k8s deploy-fault incident it was observed with
    fault?: string; waitingReason?: string; image?: string
    restartCount?: number; terminatedReason?: string; exitCode?: number
    containerEnv?: string[]      // redacted NAME=value descriptors (secret-keyed masked, valueFrom = reference)
    containerArgs?: string[]
    processLog?: string          // the last-terminated (or current) stdout tail, redacted
  }
  externalChecks?: { failing: IncidentExternalCheck[]; more?: number }  // §5, External checks: an outside runner's claims, never graph evidence
  headline: string              // the rendered sentence
}

IncidentEventPayload = { incidentId: string; affectedNode: string; service: string; incidentKind: IncidentKind; at: string }
```

The `headline` renders the one-line sentence, e.g. `SYMBOL validateSession at LINES 42-58 in auth.ts (SERVICE api) raised TypeError at 14:03Z → caused 500 in getUser (SERVICE web) reading SUPABASE users`: a human/loose-LLM read over the structured body, never the wire format.

### Changed since healthy leads the card (ADR-270)

`changedSinceHealthy?: ChangesSinceHealthy` (`packages/types/src/results.ts`) is what changed since the system was last healthy:

```ts
ChangesSinceHealthy = {
  at: string                       // the failure's onset the base was chosen against
  base: { takenAt: string } | null // the healthy baseline diffed against
  from?: string                    // the card's affectedNode, for the ranking
  changes: HealthyChange[]         // nearest first
  provenance: 'OBSERVED'
}
HealthyChange = {
  id: string                       // `k8s:<kind>/<namespace>/<name>`, `flag:<store>/<key>`, or an edge id
  kind: 'object' | 'flag' | 'edge'
  node: string                     // the object's InfraNode, the flag store, the edge's source
  change: 'added' | 'removed' | 'modified' | 'started-erroring'
  fields: { path: string; before?: unknown; after?: unknown }[]   // named lists by name: /containers/frontend/env/CART_ADDR
  distance?: number                // undirected hops from affectedNode
  hashBefore?: string; hashAfter?: string
}
```

- **Where it comes from.** The card route reads `GET /graph/changes?at=<onset>&from=<affectedNode>` and passes the result into the composer, which stays pure. `at` is the onset of the affected node's current run of incidents (its earliest incident with no gap over two minutes since). The base is the latest healthy baseline written before `at`, so a baseline written after the failure began is never the base.

  On main, the card route calls `changesSinceHealthy` directly rather than reading `GET /graph/changes`; both use the same function (`packages/core/src/api.ts:1143-1148`). `ChangesSinceHealthy.provenance` is typed as `Provenance` (`packages/types/src/results.ts:431-438`).
- **When it is present.** Only when a base exists and at least one change is found; otherwise the field is absent and the card is exactly as it would be without a baseline.
- **Order.** When present, the card leads with it: renderers show it first, before the verdict or candidates, and the rest of this contract's order follows unchanged. The verdict slot after it is defined elsewhere in this contract.
- **Headline.** The headline gains ` — changed since healthy: <nearest change>`, one phrase from `healthyChangePhrase` (`incidents-render.ts`), for example `k8s-deployment frontend: containers/frontend/env/CART_ADDR removed`. A reader that rewrites the headline's verdict part keeps this suffix.
- **No verdict.** A change is a fact about the declared system, OBSERVED; the card does not say the change caused the failure. Changes are ranked by distance to the failing node, then modified/removed before added before newly erroring edges.
- **What it cannot see.** A fault that changes no declared object (state inside a process, a database, a node; a Chaos Mesh delay) leaves this section empty. That is about a quarter of SREGym's problems; the rest of the card covers them.

### The grade (ADR-238)

```ts
IncidentGradeFactor = { value: number | null; weight: number; evidence: string[]; reason?: string }
IncidentGrade = {
  G: number                     // Γ · C
  gamma: 0 | 1
  gates: { policyNotBlock, notSymptomOnly, locusResolves: { passed: boolean; evidence: string[] } }
  C: number                     // weighted mean of the non-null factors
  factors: { evidence, locus, tests, reach, kind, chain, recur, div: IncidentGradeFactor }
  band: 'full' | 'diagnose-only' | 'out'   // ≥0.75 · 0.5–0.75 · <0.5 or Γ = 0
  urgency: { value: number | null; reason?: string }   // orders within a band, never gates
  priorsVersion: string
}
IncidentCard.grade?: IncidentGrade
IncidentCard.policies[].onViolation?: 'log' | 'alert' | 'block'
```

Every factor names the card fields it read. A factor the card can't support is `null` with a `reason` and drops out of `C`; it is never estimated. The grade rides on the card's REST read, the MCP tool and the monitor line, never on the lean `incident` SSE payload. It informs; Sniper's gates and Jev decide (SNIPER-ADR-003).

**Staged proposals (ADR-310).** The card carries an optional `staged` list: the Sniper and Recon proposals (FRONTIER edges with a `proposal`, [`provenance.md`](./provenance.md)) that touch the card's subject or a node on its chain. Each item gives the edge id, type, source, target, `proposer`, `runId`, `candidateId` and `pr`. It is read from the same graph the card is composed on, so it keeps §1's purity rule: it computes nothing, and it sits apart from the settled chain, never in it. Absent when nothing is staged.

**Screens (neat#2337).** A card from a mobile error carries `screen`, copied from the incident ([`otel-ingest.md`](./otel-ingest.md) §Mobile errors land on their screen).

- **Placed:** the headline names the screen, and `affectedNode` is the screen's file or a symbol in it. `locus` is the stack's `file:line` when it resolved. When it didn't, `locus` is the screen's file with no line, `INFERRED`.
- **Unknown:** the reason is on the card and every renderer prints it.
- **`blastRadius.backendCalls`** is what the screen calls, from `getScreenBackendCalls` ([`get-blast-radius.md`](./get-blast-radius.md)). It is present only for a placed screen that reaches at least one backend. `totalAffected` and `nearest` stay the dependents and don't count it, and the grade doesn't read it.

**Unverified routes (#2286).** The card carries an optional `unverifiedRoutes` list: the route nodes among its subject and its root-cause chain whose service CONTAINS edge is marked `routeUnverified` ([`otel-ingest.md`](./otel-ingest.md)), meaning their traffic was joined by the request path because the span's own route template could not produce that path. The MCP card names each one in a plain line, so an agent knows the route is the one the path matched, not one the instrumentation named, before it fixes that route's handler. Like `staged`, it is read from the same graph and computes nothing. Absent when no such route is on the card.

**External checks (#2336).** The card carries an optional `externalChecks`: `{ failing: [...], more? }`, the checks a QA runner outside NEAT posted that are failing now and placed on the card's subject, on its root-cause chain, or on a node the subject service owns ([`recon-external-runs.md`](./recon-external-runs.md) section 5). At most five, newest first, with `more` for the rest. Each names its `source`, `runId`, `check`, the `build` it tested, `ranAt`, the `node`, and its `note`, `log` and `screenshot` when it has them. It is a claim made outside NEAT, so it carries the runner's name where a graph claim carries a provenance, and nothing else on the card is derived from it: not the locus, the cause, the candidates, the headline or the grade. The ledger is read at the REST call site and handed in, like the incidents (§1). The MCP card quotes the note as the runner's words. Absent when nothing is failing.

## 6. Ranked candidates lead when the verdict is weak (ADR-268)

The single root-cause verdict is right on a minority of real faults: on the SREGym pass-0 set it named the true node 5/20, while the true node sat in the card's prose 10/20 and `rootCause`'s own navigation (ADR-189) returned a single candidate (the verdict) on 20/20. Retrieval reaches the node; the one verdict fails to select it. So the card carries a **card-level** `rankedCandidates` list and, when its own grade says the verdict is weak, leads with that list instead of the single verdict: the model selects from complete evidence, which is what it is good at.

- **`rankedCandidates`** is the nodes on the failing path, the `rootCause.chain` hops, the onset-ranked incident nodes (ADR-264), and the `blastRadius` neighbours, deduped and ranked by onset + change, never by count or traffic volume. It is computed pure in `goodybag.ts` from the graph like every other card field (§1), and is **distinct from `rootCause.candidates`** (the ADR-189 navigation set): `rootCause.candidates` is the verdict's own reading, `rankedCandidates` is the card's offer to the model.

  On main, `buildRankedCandidates` orders the onset-ranked incident nodes first, then the chain hops, then the nearest blast neighbours, keeps the first occurrence and caps the list at five; there is no change-based ranking (`packages/core/src/goodybag.ts:300-352`).
- **Each candidate carries mechanism evidence, never a bare name.** Its `evidence` lines are the deploy-context fault (ADR-243/247), the config/version divergence (ADR-265), STALE/saturation, errors-emitted-here vs errors-from-callers, and the fused process-log line (#1477) where one exists. A candidate with no mechanism evidence is **dropped**, not listed bare: the judge fails right-node answers that carry no why (pass-0: 3/20 judge pass < 5/20 verdict-named).

  On main, the evidence lines are the deploy-context hint lines (which carry the process log), up to two divergences at the node, and the node's own incident count with the latest message. No STALE/saturation line and no errors-here-vs-callers line is built (`packages/core/src/goodybag.ts:328-342`).
- **The ADR-238 band is the gate: no second scale.** When `grade.band` is `full`, the single verdict leads as the rest of this contract defines it. When it is `diagnose-only` or `out`, the card leads with `rankedCandidates` and demotes the verdict to the top candidate. (On the SREGym fault set every verdict graded `out`, so the card leads with candidates throughout; the `full` path is untested there.)

  On main, `rankedCandidates` is only computed when the band is not `full`, so a `full` card carries none (`packages/core/src/goodybag.ts:478`).
- **Order (shared with ADR-270).** `changedSinceHealthy` leads when a baseline precedes the onset and its changes are non-empty (ADR-270); then this gate's lead (`rankedCandidates` when weak, else the verdict); then the rest of the card. The `headline` keeps ADR-270's " — changed since healthy: `<nearest>`" suffix even when this gate rewrites the verdict part.

This stays a recall bound, never a false claim (§2): the card offers ranked candidates with their evidence and names the top one, it does not assert a cause it cannot stand behind.

## 7. Fix or directive: who acts on a failure (ADR-312)

Recon D9, ruled by Deniz on 2026-12-13 (https://github.com/NEAT-Technologies/neat-infra/issues/509#issuecomment-7663103159). A failure a Recon run finds goes one of three ways. Sniper fixes it; the user is handed a directive for what only they can change; or it is NEAT's own sandbox gap, which goes to neither. `classifyFailure(card, graph, run?)` (`packages/core/src/recon-split.ts`, queries layer) decides. It reads only the card's own fields, the node types of the graph the card was composed on, and, inside a Recon run, the run's stub facts. Like the card (section 1), it is pure, and computes nothing new.

**The run's facts** (`run`, present only inside a Recon run) come from the run's boot plan and the stub's plan and log ([`sandbox-qa.md`](./sandbox-qa.md) sections 7 to 9, neat#2015):
- the hosts the stub serves;
- the booted services' network aliases, and each booted service's own unknown reason when it didn't come up or exited (`service-exited`, `build-failed` or `capacity`, section 7 there);
- each answer the stub log records with a fault served (host, method, path template, fault).

A card from production has no `run`, and step 0 never applies to it.

**The rule, in order.** The first that applies decides.

0. **Inside a Recon run only:**
   - **a. The failing call was answered by an injected fault.** The stub log shows it served a fault (`401`, `500`, `429`, `timeout`, `slow-once`) to this call's host and method, on the path template the stub matched. The case was testing how the app handles that fault, so the failure is the app's: **a fix**, with the card's locus (null when the card has none; a `GateFinding`'s locus may be null and is never guessed). Steps 1 to 8 don't apply.
   - **b. The failing call went to a booted service that isn't up.** The host is one of a booted service's aliases, and that service exited or never came up. This is the repo's: the failure takes that service's own unknown reason (`service-exited`, `build-failed` or `capacity`), and steps 1 to 8 don't apply.
   - **c. The failing call went to a host that is neither stubbed nor booted.** `ENOTFOUND` or `EAI_AGAIN` for such a host, or a refused connection to one. The run's `--internal` network resolves only the stub's and the booted services' aliases, so this is NEAT's gap, not the user's DNS: **a sandbox gap**, neither a fix nor a directive. The condition that recorded the failure can't count it against the change, and the run reports it as `unknown` with the NEAT-side reason `stub-missed-host` ([`no-regression-gate.md`](./no-regression-gate.md) section 5, neat#2029).
1. **The card has a deploy fault** (`deployContext.fault`): a directive, `deploy-fault`.
2. **The incident is a connector's** (`incidentKind: 'connector'`): a directive, `connector-failing`.
3. **The failure names a host that didn't resolve** (`ENOTFOUND` or `EAI_AGAIN` in the message, the `error.type` ingest renders, [`otel-ingest.md`](./otel-ingest.md) Exception data): a directive, `dns`. Inside a Recon run, step 0c catches an unresolved host that is neither stubbed nor booted first, so this step applies to production cards and to a host the run was meant to resolve.
4. **The call came back 401 or 403, or 402, from a dependency the repo doesn't own** (the root cause is a `DatabaseNode`, `InfraNode` or `FrontierNode`): a directive, `auth` or `billing`.
5. **The card has a `config-mismatch` divergence:** a directive, `config-mismatch`.
6. **The root cause is a dependency outside the repo** (a `DatabaseNode`, `InfraNode`, `ConfigNode` or `FrontierNode`: the user's own database or infrastructure, or a vendor the user calls on their own account): a directive, `dependency-unreachable`, naming that node. This is ADR-306's "evidence, not a verdict": a failing call to a dependency is evidence the dependency is down, not a fault in the caller (D9 decision 2). The exception is a divergence that implicates the caller's own code. Only `version-mismatch`, `compat-violation` and `observed-symbol-mismatch` do, because each says the code the repo holds disagrees with what runs. With one of those the rule goes on to step 7, where the implicated caller's code counts as the code cause. The other divergence types say what static analysis missed (`missing-extracted`), what didn't run (`missing-observed`), what failed (`observed-failing`), or state the user holds (`host-mismatch`, `deploy-mismatch`, `flag-mismatch`, `config-mismatch`). They don't implicate the code.
7. **The card has a locus in the repo, and the root cause is code** (a `FileNode`, `SymbolNode` or `ServiceNode`, or no root cause with an OBSERVED locus): a fix. It becomes a `GateFinding` with that locus for Sniper, as every Sniper work order already is (ADR-277), never with a locus it guessed (section 2).
8. **Anything else:** a directive, `no-locus`.

D9 decision 1 is steps 7 and 8: a fix needs both a locus in the repo and a code cause. Steps 1 to 6 come first so that a user-owned cause is never sent to Sniper because its caller had a file.

**The sandbox gap.** It is neither routed to Sniper nor handed to the user, because directives are only for what the user can fix. The run reports it as `unknown` with `stub-missed-host`.

On recon-wip, `stub-missed-host` joins the reason list with neat#2029.

**The directive.** `ReconDirective { code, nodes, locus }` in `@neat.is/types` (`recon.ts`). `code` is from `ReconDirectiveCodeSchema`. `nodes` is the graph ids the user should look at: the deploy-faulted workload, the dependency, or the affected node. `locus` is the card's, or null. This is the shape neat-infra `recon-runs.md` rule 11 already stores, `{ code, graph ids, locus }`. Core owns the code set, and the control plane renders a fixed template per code, so a directive carries no prose of its own (D9 decision 4).

**The codes**, a closed set: `deploy-fault`, `connector-failing`, `dns`, `auth`, `billing`, `config-mismatch`, `dependency-unreachable`, `no-locus`. Each one fires only on a signal the graph already holds (D9 decision 3). There are no new node kinds for secrets, domains or billing. A code joins the set with its signal, never before it. `secret-missing` is the next one: the k8s connector doesn't yet classify a container that can't start because a secret it references is missing (`CreateContainerConfigError`), so nothing could fire it today.

**Limits, said plainly.**

- A code bug that surfaces at a dependency, such as a malformed SQL query the database rejects, has no implicating divergence, so step 6 sends it to the user as `dependency-unreachable`. Telling a rejected query from an unreachable server needs the driver's error class on the span. That's a signal to add, not a guess to make.
- A fix's locus is the card's, so its grain is the card's: a file, or a file and line when the span carried one.
- **Steps 3 and 4 (`dns`, `auth`, `billing`) have no fixture yet and are unverified** (ADR-312 Evidence). Step 0 is unverified too: it needs the stub and the compose boot (neat#2015) and waits on their plan and log.

`classifyFailure` and `failingCallOf` are in `packages/core/src/recon-split.ts`. `failingCallOf(event)` reads the failing call's host (lowercased), method and request path off the incident's span attributes, through ingest's own `peerAddressFromAttrs`, `pickAttrFrom` and `requestPathFromAttrs`, for the run's `call` fact. Step 0a applies only to a call whose method and path are known, and matches the stub row's template with ingest's `templateMatchesPath` (ADR-253's segment rule). Hosts compare case-insensitively. A served-fault row is matched on its concrete request path (`sandbox-qa.md` section 8, neat#2043), else on the template it matched; one with no method, or with neither path nor template, is incomplete and excuses nothing. A fix carries the card's line only when the card's locus names the finding's file: the same path, or a path ending in it when the card names the node's own service. A fix is `observedBreakFinding` (`pr-verdict.ts`) with `nodeLocus` (`findings-ledger.ts`), so it shares the gate's finding id and locus rules. Nothing calls `classifyFailure` yet: the run workflow (neat-infra#504) does.

## Enforcement

`enforcement: [lint, review]`. **Lint:** a `contracts.test.ts` assertion holds the assembler's purity (§1) statically, `goodybag.ts` does no disk I/O and `buildIncidentCard` is synchronous. **Review:** the zero-fabrication rules (§2) are asserted behaviorally by unit tests over `buildIncidentCard`, a missing-locus incident yields `locus: null`, an affected node absent from the graph yields `rootCause: null` and no blast radius, a node with no incident yields the incident-only fields `null` with `noIncident.reason` (`incident-card-node.test.ts`), and the pillar-matching judgement is a human call. The event/tool/monitor wiring is covered by the frontend-api, mcp-tools, and cli-surface contracts respectively.
