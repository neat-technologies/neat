---
name: rest-api
description: Routes serve at /X, the daemon's own project (ADR-096); the /projects/:project/X mount still ships but is legacy per ADR-229. JSON errors. Live graphology only — no graph.json reads at request time. Inbound bodies are Zod-validated. Outbound responses are always JSON objects (never bare arrays) per ADR-061's envelope rule.
governs:
  - "packages/core/src/api.ts"
adr: [ADR-040, ADR-026, ADR-061, ADR-110, ADR-116, ADR-132, ADR-136, ADR-189, ADR-190, ADR-261, ADR-297, ADR-309, ADR-310, ADR-349]
enforcement: [lint, review]
---

# REST API contract

Governs `packages/core/src/api.ts`. Amended 2026-05-11 by ADR-061 (path canonicalization + response envelope rule); paths and shapes in this doc are the canonical source of truth.

## Mounting — root is the model, `/projects/:project` is legacy (ADR-229 supersedes ADR-026)

A daemon serves its project at the root of its REST surface: `/X` needs no project name, because the daemon is the project (`project-daemon.md` §4, ADR-096). That is the model new work targets.

The `/projects/:project/X` mount still ships. `registerRoutes(scope, ctx)` is called twice with different scope prefixes, so every route answers at both shapes, and new routes go through the helper so the two stay in step for as long as both exist. ADR-229 marks the prefixed mount legacy and slates it for removal; it is not the shape to build against, and a consumer reaching a project should select that project's daemon, by the ports in its `neat-out/daemon.json`, rather than name the project in a URL.

On the legacy mount, a missing `:project` resolves to the literal `'default'`. A daemon scoped by `NEAT_PROJECT` instead reads a missing or `default` param as its own one project, per ADR-096. Where neither holds (a registry daemon hosting no project named `default`), ADR-229 §4 governs: an unprefixed request resolves to the sole hosted project when there is exactly one, and when there are several the 404's `hint` names the hosted projects the caller could have meant. A project registered as `default` still takes the unprefixed routes ahead of the sole-project rule, and a request that did name a project keeps the `hostedHere` hint pointing at `GET /projects`.

## Response envelope rule (ADR-061)

Every GET response is a JSON object. Never a bare array, never a bare value. The object's top-level keys describe the resource:

- **List endpoints** wrap in plural-noun fields plus a count: `{ count, total, events: [...] }`, `{ violations: [...] }`. `count` is the length of the returned array; `total` is the size of the underlying collection before filtering / limiting.
- **Single-item endpoints** wrap the item in a singular field: `{ node }`, `{ edge }`.
- **Structured-result endpoints** (root cause, blast radius, divergences, diff) return their result type as the top-level object: already objects by virtue of their schema.

Bare arrays from REST endpoints are a contract violation. Why: an object can grow new top-level fields without breaking parsers; a bare array can't.

## Read-side endpoints (canonical paths + shapes)

| Path | Returns | Response shape |
|------|---------|----------------|
| `GET /health` | receiver health + project name, and the incident sink's held and lost counts (#1678, `otel-ingest.md` §When an incident can't be stored) | `{ ok, project, uptimeMs, incidentSink: { pending, dropped, failing } }` |
| `GET /graph` | full snapshot, every environment's runtime edges unless `?env=` names one ([env-dimension.md](./env-dimension.md) §7), plus process-local hosted source evidence, one entry per bound repository ([source-baseline.md](./source-baseline.md)) | `{ nodes, edges, sourceBaselines }` |
| `GET /source-baselines` | the source evidence alone, the same entries `GET /graph` carries, for a reader that needs only the commit ([source-baseline.md](./source-baseline.md)). Takes `?ref=<key>` like `/graph` | `{ sourceBaselines }` |
| `GET /graph/node/:id` | single node by id | `{ node: GraphNode }` |
| `GET /graph/evidence` | the evidence line ([evidence-line.md](./evidence-line.md)): production edges in scope, runtime edges of other environments left out, runtime edges the ref hides, an incomplete layer's counts, `staticOnly`. Takes `?env=` and `?ref=`; 409 with the environment refusal | `EvidenceLine` (+ `ref` on a view) |
| `GET /graph/production-routes` | the routes and pages production used in the last 30 days ([production-comparison.md](./production-comparison.md) section 1), for the environment the project names as production and no other. Service, method, template, call count and last use; never a host, a concrete path or an id. Takes neither `?env=` nor `?ref=` (400) | `ProductionRoutes` |
| `GET /graph/coverage` | per-service coverage ([service-coverage.md](./service-coverage.md)): files static extraction read and skipped, and per service whether a production edge in the answered environment touches it or a node it owns, whether that is caller-side only, and when it was last observed. Takes `?env=` (409 with the environment refusal); `?ref=` is a 400, since it answers for the live graph only. Backs the hosted omniscience score (neat-infra#257) | `ServiceCoverageResult`: `{ static, count, total, services, env?, otherEnvEdges }` |
| `GET /graph/edges/:id` | inbound + outbound edges from a node | `{ inbound: GraphEdge[], outbound: GraphEdge[] }` |
| `GET /graph/file-sessions/:nodeId` | which recorded agent sessions touched a file and what they did to it, most recent first ([`agent-sessions.md`](./agent-sessions.md) §8). Skip-layer read; 404 for a node not in the graph, an empty list for a file no session touched. With recording off (`NEAT_RECORD_SESSIONS` unset) or on a public-read daemon it answers `{ count: 0, sessions: [] }` without looking the node up. Backs `get_file_sessions` | `{ count, sessions: SessionTouchSummary[] }` (FileSessionsResponse) |
| `GET /graph/session-files/:nodeId` | the files one recorded agent session touched and what it did to each, the inverse of the above, under the same 404 and empty-answer rules | `{ count, files: SessionFileTouch[] }` (SessionFilesResponse) |
| `GET /graph/dependencies/:nodeId?depth=N` | transitive outbound walk (default 3, max 10) | `TransitiveDependenciesResult` |
| `GET /graph/observed-dependencies/:nodeId` | OBSERVED-only runtime deps, file-grained: for a ServiceNode, the OBSERVED edges of the files it owns too (the call-site processor lands them on files, not the service). Each dependency carries its full per-edge `signal` (`errorCount`, `lastObserved`, `latencyMs`, `anomalous`: the navigation's classification inputs, ADR-190); a node-level **inbound block** `{ inboundVolume, window, inboundLastObserved }` states how hard and how recently production hits *this* node (ADR-190). Names REST parity for the MCP `get_observed_dependencies` tool (ADR-116). Answered for the project's default environment ([`env-dimension.md`](./env-dimension.md) §7), with `env` naming it (absent for `unknown`); several environments with none of them production answers `409` `{ code: 'environment_required', environments }` | `ObservedDependenciesResult` |
| `GET /graph/blast-radius/:nodeId?depth=N` | BFS inbound: the origin's dependents (default 10, max 20), per [`get-blast-radius.md`](./get-blast-radius.md) / ADR-110 | `BlastRadiusResult` |
| `GET /graph/root-cause/:nodeId` | getRootCause result (navigation: ranked candidates + per-node classification, ADR-189) | `RootCauseResult` |
| `GET /graph/incident-card/:nodeId` | the composed incident work order (ADR-221): the incident fused with its root-cause chain, blast radius, applicable policies, and node divergence, each claim provenance-stamped. `?errorId=` pins one incident; default is the node's most-recent. Backs `get_incident_card` and the monitor `incident` fact | `IncidentCard` |
| `GET /graph/security/reachable-cves?service=&ref=` | known vulnerabilities in the project's dependencies as security cards (security-card.md §5, §6): `findings` ranked by reachability level, then severity, then direct before transitive; `present` cards apart as `context`. Reads the advisory snapshot through the advisory cache; `advisories: 'disabled'` when NEAT_ADVISORIES=off. Backs `get_reachable_cves`. With `?ref=<key>` it answers for that ref's view and carries the `ref` block ([`ref-views.md`](./ref-views.md) §6) | `SecurityScanResult` |
| `GET /graph/security/scan-diff?base=&head=&service=` | the known vulnerabilities a change introduced, removed and left in place (security-card.md §6): `base` (a ref or commit) against `head` (a ref or commit, or the working tree when omitted), each extracted into a scratch graph and judged against one advisory snapshot. Findings (`imported` and above) are compared by advisory, package and service across versions; lockfile-only matches move under `context`. 400 without `base`, 422 when a ref doesn't resolve, 429 while another diff runs. Backs `scan_diff` | `SecurityDiff` |
| `GET /graph/security/is-reachable?package=&version=&ecosystem=&service=&ref=` | one package's security cards, the highest reachability `level` they reach (null when no advisory matches it), and `reachable` at dependency grain: true when a known-vulnerable version is imported by first-party code. `package` is required (400 without it). With `symbol=`, the answer is at symbol grain: `reachable` when an EXTRACTED call path runs from the service's code to that function, with the `path`, and `limits` when it can't be answered. Backs `is_reachable`. With `?ref=<key>` it answers for that ref's view and carries the `ref` block ([`ref-views.md`](./ref-views.md) §6) | `ReachabilityAnswer` |
| `GET /graph/security/fix-plan?service=&ref=` | the structured security fix plan (security-card.md, ADR-274 fix loop): per dependency, the one upgrade that clears all its findings (`fixable`: `{dependency, to, advisories}`) or why it cannot be auto-fixed (`skipped`: `{dependency, reason, breakingTo?}`, where `breakingTo` is the breaking major release that would clear it when one exists, absent when no fixed release clears it), read off the reconciled card.fix.action. Read-only, it never applies anything; `advisories: 'disabled'` with empty lists when NEAT_ADVISORIES=off. Backs `security_fix_plan`. With `?ref=<key>` it answers for that ref's view and carries the `ref` block ([`ref-views.md`](./ref-views.md) §6) | `{ advisories, fixable, skipped }` (FixPlan) |
| `GET /graph/expand/:nodeId?direction=up\|down` | one bidirectional navigation step (ADR-189): up = callers/dependents, down = callees/dependencies, with per-node classification | `ExpandResult` |
| `GET /graph/relate?a=X&b=Y&maxDepth=N` | pairwise directed link-confirmation (ADR-189): does a path run between a and b, which way, and does it carry the failure | `RelateResult` |
| `GET /graph/diff?against=path` | snapshot diff | `GraphDiffResult` |
| `GET /graph/divergences` | EXTRACTED-vs-OBSERVED divergences (ADR-060) | `DivergenceResult` |
| `GET /graph/ask?q=...` | plain-language door (ADR-198): resolves the question to nodes (token/label + the search embedder, no LLM) and routes it to the existing traversals, answering with one compact, provenance-tagged payload. A question that names no entity but is inherently graph-wide (overview / divergences / incidents, or a subject-less failure question like "what is failing?") is answered across the whole graph; the result carries an optional `scope` (`'node'` \| `'global'`) | `AskResult` |
| `GET /search?q=...&limit=N` | semantic search via ADR-025 embedder chain | `{ query, provider, matches: SearchMatch[] }` |
| `GET /incidents?limit=N&since=<ISO8601>` | recent ErrorEvents, newest first (bounded, see note); `since` keeps those stamped at or after it, before the limit applies (ADR-261) | `{ count, total, events: ErrorEvent[], omitted? }` |
| `GET /graph/changes?at=<ISO8601>&from=<nodeId>` | what changed since the system was last healthy (ADR-270): object specs, served flags and newly erroring edges against the latest healthy baseline written before `at`; `at` defaults to the onset of the incident lead's top node; `from` ranks by undirected graph distance. Reads this project's own baseline only, never a caller-supplied path (#693). 400 on an unparseable `at`, 404 on an unknown `from` | `ChangesSinceHealthy` (`{ at, base, from?, changes, provenance }`) |
| `GET /usage/spans` | the span meter (ADR-316, `otel-ingest.md` §Span meter): OBSERVED spans ingested per UTC day. `days` sums the boots, oldest first. `boots` is each daemon boot's own days, current first, so a reader keeps the highest count per (day, bootId) and a restart never lowers a day. Counts only. 503 when the daemon runs no meter | `SpanMeterRead` (`{ days: [{ day, spans }], boots: [{ bootId, current, days }] }`) |
| `GET /incidents/episodes` | incident episodes with their mitigation state (ADR-317, `incident-mitigation.md`): ledger rows grouped by shared trace or failure key within 60 minutes, newest first, each `open`, `mitigated` or `unconfirmed` with a reason and side, and the evidence (quiet time, each failing edge's healthy spans since its last failure). `?limit=` (default 100, at most 500). Pure: never written, and carries no mitigation time | `IncidentEpisodes` (`{ thresholds, total, episodes }`) |
| `GET /incidents/lead` | the incident lead (ADR-264): culprit candidates ranked by onset (new / rising, then steady, then quiet), then incidents in the window, then recency; traffic sources listed apart with the callees whose calls failed. A ranked row may be a **silent cause candidate** (ADR-271): a declared node emitting no incident of its own that the failing victims depend on through declared topology and whose signal went quiet at onset, carried with `silent: true` + `dependents` and ranked by the in-window volume it explains. The one ranking `ask`, the MCP session lead, the search hook and `investigate`'s fallback read | `IncidentLead` (`{ window, total, ranked, trafficSources }`) |
| `GET /incidents/:nodeId?limit=N` | recent ErrorEvents filtered to a node, newest first (bounded, see note). An incident belongs to a node when it was recorded there (its `affectedNode`, the node's service, a finer node it owns, or for a route the incidents its service recorded while serving it, by `http.route` and method) or when its `dependencyNode` is the node (ADR-306): a database's history lists the failing calls that were reaching it, each still attributed to its caller | `{ count, total, events: ErrorEvent[], omitted? }` |
| `GET /graph/incident-history/:nodeId?limit=N` | same handler as `/incidents/:nodeId`, under the graph-query name that mirrors the MCP `get_incident_history` tool (ADR-116) | `{ count, total, events: ErrorEvent[], omitted? }` |
| `GET /feed?limit=N&before=<cursor>` | the project feed: one newest-first page across the incident ledger (`errors.ndjson`), the findings ledger (`findings.ndjson`), the extractions ledger (`extractions.ndjson`) and the gate-runs ledger (`gate-runs.ndjson`, one `gate-verdict` item per stored `neat gate` run with a `computedAt`, keyed to its head sha, or its base sha for a working-tree run), for the hosted News page through the control plane's GET-only proxy. Items carry identifiers, kinds and counts only, never a message, snippet or source. `limit` is 1 to 200 (default 50). `before` is the opaque `next` of the previous page; items strictly older than it are returned, ordered by time then id, descending. Incidents and gate runs come from the newest 4 MiB of their ledgers, read from the tail, so a busy project's feed still shows its latest incidents. Older incidents are past the feed's reach, and `GET /incidents` serves them. A missing ledger is empty. A ledger that can't be read (a corrupt row, or an oversized findings or extractions ledger) is listed in `unavailable` and its items are left out, so one bad source never fails the page. A malformed `limit` or cursor is a 400 | `FeedPage`: `{ items: FeedItem[], next?: string, unavailable?: FeedItemType[] }`, `FeedItem` = `{ id, type: 'incident' \| 'finding' \| 'gate-verdict' \| 'extraction', at, summary, ref }` |
| `GET /recon/flows/proposal` | the Recon flow proposal for the project, mined from its sequence ledger (the flow proposal read below); never writes `recon.yml` or `qa.json`. 403 on a public-read daemon, 409 with no scan path, no production environment, or a malformed `recon.yml` or `qa.json` | `FlowProposal` |
| `GET /recon/runs/current` | the local Recon run in flight, else the newest stored gate run, as a Recon run (the Recon run routes below). 403 on a public-read daemon, 404 when there's none, 409 with no scan path | `ReconRunView` |
| `GET /recon/verdict` | one subject's Recon verdict, exact on `owner`, `name`, `commit`, `digest` and `scope` (the Recon run routes below). 400 on a malformed query, 403 on a public-read daemon, 409 with no scan path | `ReconVerdictAnswer` |
| `GET /recon/subject` | the checkout's Recon subject: repository, `HEAD`, `clean`, `pushed` and `subjectDigest`, never a path (the Recon run routes below). 403 on a public-read daemon, 409 with no scan path or outside a git checkout | `ReconSubject` |
| `GET /recon/explore/:sessionId` | one explore session: its state, times, action counts and, for a boot that failed, the reason ([`recon-explore.md`](./recon-explore.md)). 403 on a public-read daemon, 404 for an unknown session, 409 with no scan path | `ReconExploreSessionView` |
| `GET /recon/suite` | the checkout's `.neat/recon.yml` as read, with `reconFileHash` (the Recon run routes below). 403 on a public-read daemon, 409 with no scan path | `ReconSuiteReadAnswer` |
| `GET /recon/external-runs?limit=N` | QA runs made outside NEAT and posted to it, newest first (default 20, at most 50), each check placed on the live graph or saying why not ([`recon-external-runs.md`](./recon-external-runs.md)). 400 on a malformed limit, 403 on a public-read daemon, 503 when the ledger can't be read | `ExternalQaRunsAnswer` (`{ project, count, total, runs, unreadable? }`) |
| `GET /gate/verdict` | the latest stored `neat gate` run (ADR-282 decision 8): the newest row of the project's `gate-runs.ndjson`, read from its tail. 404 `{ error: 'no gate has run' }` when none is stored; 503 when the ledger can't be read | `GateRunRecord`: `{ verdict, baseSha?, headSha?, computedAt?, sandbox?, proofs?, sessions?, testsSource? }` |
| `GET /stale-events?limit=N&edgeType=X` | recent STALE transitions | `{ count, total, events: StaleEvent[] }` |
| `GET /logs?source=X&service=Y&limit=N&since=Z` | recent `LogEntry` records from the bounded per-`(project, source)` store: `source` repeatable, defaults to all (ADR-132) | `{ count, total, logs: LogEntry[] }` |
| `GET /policies` | parsed `policy.json` and the policy sources beside it (ADR-297): each OpenAPI spec, discovered or named by an `openapi` rule, whether it loaded, and the load errors and skipped parts ([`policy-tools.md`](./policy-tools.md)). A discovered spec no rule names is listed with `policies: []` and evaluated nowhere. A `policy.json` that fails to parse is a `400`; a spec that fails to load is reported in `sources.errors`. On a hosted project every file is `owner/name:path`, the bound repos' named and discovered specs in one list, and the answer adds `repos` | `{ version, policies: Policy[], sources: { specs: PolicySpecSource[], errors, skipped }, repos? }` |
| `GET /policies/violations?severity=X&policyId=X` | current violations, filterable, computed on the live graph (ADR-297). `?history=1` returns the `policy-violations.ndjson` ledger instead ([`policy-tools.md`](./policy-tools.md)). A `policy.json` that fails to parse is a `400` | `{ violations: PolicyViolation[], evaluatedAt? }`, with `evaluatedAt` absent on the ledger read |
| `GET /policies/status` | one row per policy (ADR-297): its pass or fail status on the live graph, violation count, when it was evaluated, and the proof status from the latest stored gate run ([`policy-tools.md`](./policy-tools.md)). A `policy.json` that fails to parse is a `400` | `{ evaluatedAt, policies: PolicyStatusRow[] }` |
| `GET /policies/applicable?node=X` | soft guardrail (ADR-108): policies that govern a node, matched by direct subject/region. Informs, never blocks | `{ node, applicable: ApplicablePolicy[] }` |
| `GET /connectors` | the project's configured connectors from `~/.neat/connectors.json` (ADR-130), credentials redacted to the env-ref pointer (never resolved), each with its live poll health from the in-process status tracker (ADR-136, `connectors.md` §8); on a hosted daemon, `hosted` lists the connectors its brokered connections drive, with the same status (`connectors.md` §8.2, #2105) | `ConnectorsStatusResponse`: `{ connectors: ConnectorStatusEntry[], hosted?: HostedConnectorStatusEntry[] }` (always sent, empty on a local daemon) |
| `POST /connectors/:id/poll` | run one poll of the named connector on demand and return the outcome (#871, `connectors.md` §8.1); a tick of the running loop when one runs (#2637), else a fresh registration; records the tick in the same status tracker | `{ id, outcome: 'ok', signalsLastPoll, status }`; `404` unknown id, `409` push provider, `400` broken entry, `502 { id, outcome: 'error', error, status }` |
| `GET /instrumentation` | whether tracking is in, per service, decided from the files on disk by the installers' own readers (sdk-install.md, **What counts as wired**; #823, #2663). `services` lists each service that has a start, with `wired: true`, `false`, or `null` for can't tell, and a `reason` for the last two; a library with no start is left out. `engaged` is `false` when any service is known not to be wired, and the diagnosis names it with `neat init --apply`; otherwise `null` when any can't be told or none is listed; otherwise `true`. A wired project with a library NEAT doesn't trace yet: with a NEAT-generated SDK hook in that service it is `engaged: false` with `neat extend`, which can edit that hook; with none, `engaged` is left as it is and the diagnosis names the library, with `neat init --apply` when a re-run would add it and no `fixCommand` otherwise, since `neat extend` has nothing to edit. A library already listed under `instrumentations` in `.neat/services.json`, or named in the service's hook, is not a gap. No scan path answers `engaged: null` alone. The check makes no network call, starts no process and writes no file | `{ engaged: boolean \| null, diagnosis?: { reason, fixCommand?, detail }, services?: { service, wired: boolean \| null, reason? }[] }` |
| `GET /projects` | the project(s) this daemon serves (single-mount; not dual-mounted). A per-project daemon (ADR-096 §4) returns only its own project; the legacy multi-project daemon returns the machine-wide registry | `Array<RegistryEntry>` *(the one bare-array exception: its consumers (the dashboard's project pin, the CLI's bare-verb resolver) treat it as a list primitive)* |
| `GET /projects/:project` | singular project lookup | `{ project: RegistryEntry }` |
| `GET /api/config` | daemon auth-mode negotiation (ADR-073 §3a); always unauthenticated | `{ publicRead: boolean, authProxy: boolean }` |

On main, the root `/health` returns `{ ok, uptimeMs, project?, projects: [{ name, nodeCount, edgeCount, status?, elapsedMs? }], incidentSink, otlpLimits }`, with `project` only on a per-project daemon (packages/core/src/api.ts:2086). `otlpLimits` is `{ fieldsCut, charactersLeftOut, exceptionEventsDropped, spansRefused }` (`otel-ingest.md` §Ingest caps the size of a text field and the exception events on a span). The `/projects/:project/health` mount returns `{ ok, project, uptimeMs, uptime, nodeCount, edgeCount, lastUpdated, coverage?, incidentSink }` (packages/core/src/api.ts:545).

**Graph size, one breakdown (#2327).** Every place NEAT reports a graph's size (the first-run summary, `ask`'s overview, `neat doctor`, and both `/health` mounts) reports the same three parts from one helper (`graph-size.ts`), so the same project gives the same numbers on every surface. **Your code** is every node that isn't in the dependency layer (`isDependencyNodeId`), the agent-session layer, or seen only at runtime. **Dependency code** is the dependency layer: the packages from the lockfiles and the code the dependency-code loop reads from the advisory-matched ones, marked *still reading* until that loop's first pass for the project finishes. **Seen at runtime** is a node every edge of which is runtime evidence (OBSERVED, INFERRED or STALE), none of it EXTRACTED. Each `/health` project carries it as an optional `size: { yourCode, dependencyCode, runtime, dependencyCodeReading }` beside the unchanged `nodeCount` and `edgeCount`, which stay the whole graph (ADR-031, additive).

The hosted News page named in the `/feed` row: Superseded by ADR-289.

The web ObservedOverlay named in the `/instrumentation` row: Superseded by ADR-289 (the local web UI was removed in #1838). On main, the route still answers `{ engaged, diagnosis? }` (packages/core/src/api.ts:1770).

The dashboard's project pin named in the `/projects` row: Superseded by ADR-289. On main, each entry is a `ProjectListEntry`, a `RegistryEntry` plus `hostedHere` (packages/core/src/api.ts:2126).

On main, `/projects/:project` returns `{ project: { ...entry, hostedHere }, servedBy? }`, with `servedBy` naming the owning daemon when this one doesn't host the project (packages/core/src/api.ts:2163).

On main, `/api/config` also returns `requiresAuth` (packages/core/src/api.ts:2018).

On main, `GET /policies` lists the discovered specs beside the named ones, locally from the set under the project root and on a hosted project from each bound repo's set, through `readAuthoredPolicies` (packages/core/src/api.ts:2252, packages/core/src/policy-status.ts:118) and `hostedAuthoredPolicies` (packages/core/src/policy-status.ts:167) (#2290). `repos` is not in `PoliciesResponseSchema`; only the hosted answer carries it.

The `observed-dependencies` and `incident-history` graph-query routes mirror their MCP tools so REST and MCP expose the same query surface, and `resolveDaemonUrl` reaches any project's daemon rather than only the default port: query-surface parity per [ADR-116](../decisions.md#adr-116--query-surface-parity-observed-dependencies-rest-route-incident-history-rest-route-registry-daemon-resolution-amends-adr-039--adr-040--adr-050).

### Bounded incident reads (#1083)

`errors.ndjson` is append-only and unbounded, so on a long-running daemon a busy erroring service accumulates an incident history large enough that reading the whole file into one string, or serializing the whole set into one response, crosses V8's ~2^29-char ceiling and 500s (`Invalid string length`). The incident-backed reads are therefore bounded on both sides:

- The store read (`readErrorEvents`) never pulls more than a fixed byte budget into a string; past it, it tail-reads the most-recent slice (newest incidents sit at the file's tail) and caps the parsed result. Root-cause and ask consume this bounded window, not the full history.
- `/incidents`, `/incidents/:nodeId`, and `/graph/incident-history/:nodeId` slice before serializing: `?limit=N` bounds the page (default 50, hard cap 200). All three sort newest first by `timestamp` before they cut, so the page always holds the newest incidents and `omitted` counts older ones. Of two incidents with the same timestamp, the one recorded later comes first; one whose timestamp can't be read comes last. Every reader that says "most recent" shows the page in this order. When records are held back the envelope carries an `omitted` count (the "N more incidents" marker); `omitted` is absent when nothing was dropped. On a store larger than the read window, `total` reflects that most-recent window rather than the full on-disk count.

A store-side retention cap / ring buffer on `errors.ndjson` is a follow-up (see #1083): this note governs the read + serialization bound only.

### The `observed-dependencies` inbound block (ADR-190)

`ObservedDependenciesResult` carries, alongside the per-dependency `signal`, a node-level view of the traffic *into* the node: the "how hard and how recently did production hit this node" story the navigation reads and neat-action's verdict renders:

- `inboundVolume`: aggregate production call volume *into* the node (summed inbound OBSERVED-edge count). Distinct from `inboundObservedCount` (the number of inbound edges) and from any outbound count.
- `window`: labels `inboundVolume` (`"7d"` | `"lifetime"`). The signal is cumulative today, so the honest label is `"lifetime"`; a rolling window ships when the ingest supplies one cheaply. A consumer renders a window only when this field names it: a lifetime count must never be rendered as a 7-day rate.
- `inboundLastObserved`: when production last *called* this node, raw ISO8601. Distinct from a dependency's (outbound) `lastObserved`. Absent when the node has no inbound observation; **never pre-formatted**: the consumer formats "14m ago", the API emits the timestamp.

All recency is emitted raw; no "N× in 7d" / "last seen 14m ago" string is ever built API-side. This pins the neat-action honesty rule ([`action-hosted-seam.md`](./action-hosted-seam.md)): render when present, degrade to counts when absent, never fabricate a window or a timestamp.

## Write-side endpoints

| Path | Effect | Response shape |
|------|--------|----------------|
| `POST /graph/scan` | re-runs static-extraction pass | `{ nodesAdded, edgesAdded, durationMs }` |
| `POST /graph/proposals` | stages a Sniper or Recon proposal as FRONTIER (the proposal routes below) | `201 { staged, notStaged }` |
| `POST /graph/proposals/refuse` | refuses a candidate, dropping its staged proposals | `{ dropped }` |
| `POST /graph/proposals/cull` | culls a closed PR's staged proposals | `{ dropped }` |
| `POST /graph/sessions` | an agent submits its own session ([`agent-sessions.md`](./agent-sessions.md) §8): the body is a `SubmittedSession`, validated against `SubmittedSessionSchema` (`@neat.is/types`; ISO 8601 timestamps with a zone, bounded strings and touch list), scrubbed, and ingested into the local agent-session layer as the `mcp` agent. Touches to files not in the graph are counted, never minted. 403 with recording off or on a public-read daemon, 400 on a body the schema rejects, 413 past 8 MiB. Backs `submit_session` | `201 { project, sessionNodeId, agent, sessionId, filesLinked, touchesOutsideGraph }` (SubmitSessionResult) |
| `POST /gate/conditions/check` | the daemon half of `check_conditions` (ADR-281 target 4, [`mcp-tools.md`](./mcp-tools.md)): body `{ conditions, dir? }`, 1 to 50 conditions in the `--conditions` shape, each validated against `StatedConditionSchema` (`@neat.is/types`; node and edge types must be schema types). Node references resolve to ids (an id to itself, a name only when exactly one node has it), and each condition is previewed over the live graph without Lean: `no-path` and `keeps-edge` hold or fail with a witness (the shortest path, or the missing edge), the base-relative kinds say `gate` with how many matching edges or nodes the graph has now. With `dir`, `dirInProject` says whether it lies inside this project. Writes nothing. 400 on a body that isn't 1 to 50 entries | `{ project, resolved?, previews, problems, dirInProject? }` (ConditionsCheckResponse); `resolved` only when `problems` is empty |
| `POST /gate/runs` | stores one `neat gate` run (ADR-282 decision 8): the body is a `GateRunRecord`, validated, appended to the project's `gate-runs.ndjson`. Writes the ledger only, never the graph. 400 on a body the schema rejects, 413 past 256 KiB | `201 { stored: true, project }` |
| `POST /recon/runs` | starts a local Recon run, `neat gate --sandbox --json` in the project's checkout, spawned from fixed arguments with no shell; the body is `{ scope? }` only (the Recon run routes below). One run per project at a time. 400 on any other body, 403 on a public-read daemon, 409 with no scan path, outside a git checkout, or with a run in flight (answering that run), 503 when the daemon can't find its CLI | `202` `ReconRunView` |
| `POST /recon/external-runs` | stores one QA run made outside NEAT ([`recon-external-runs.md`](./recon-external-runs.md)): the build it tested and 1 to 200 checks with their links. Writes the ledger only, never the graph, and fetches no link. 400 with one plain sentence on a run it refuses (no build id, no checks, a link that isn't plain https), 403 on a public-read daemon, 409 when the run id is stored with other content, 413 past 256 KiB, 503 when it couldn't be kept | `201 { stored: true, project, runId, placed, unplaced }`, or `200` with `stored: false` for the same run again |
| `POST /recon/explore` | starts an explore session for the user's coding agent ([`recon-explore.md`](./recon-explore.md)): the checkout's app booted in the local sandbox with the stub and no route out, for a bounded time; the body is `{ minutes? }` (1 to 30) only. One session per project. 400 on any other body, 403 on a public-read daemon, 409 with no scan path or a malformed `recon.yml` | `202 { started: true, session }`, or `200 { started: false, session }` with the live one (`ReconExploreSessionView`) |
| `POST /recon/explore/:sessionId/actions` | carries out one typed action (`ReconExploreActionSchema`) from the session's one action container on the app's network, and returns what the app answered without keeping it ([`recon-explore.md`](./recon-explore.md) section 3). 400 on a malformed action, 404 for an unknown session, 409 while booting or once ended, 422 for a destructive GET under the deny list, 429 past the action cap, 501 for a browser action, 502 when the container couldn't carry it out | `{ result: ReconExploreHttpResult, session }` |
| `POST /recon/explore/:sessionId/end` | ends the session, tearing down everything it booted, and keeps its findings (`{ findings }` in `ReconAgentPassSchema`'s shape and nothing else) in the project's findings file beside the gate ledger ([`recon-explore.md`](./recon-explore.md) section 4). 400 on any other body, 404 for an unknown session, 409 when the findings file is there and malformed | `ReconExploreEndAnswer` |
| `POST /policies/check` | dry-run policy evaluation; body `{ hypotheticalAction? }`. With `?ref=<key>` it evaluates on that ref's view ([`ref-views.md`](./ref-views.md) §6) and the answer carries the `ref` block | `{ allowed, violations: PolicyViolation[], env? }`. Evaluated for the project's default environment ([`env-dimension.md`](./env-dimension.md) §7) and `env` says which (absent for `unknown`); several environments with none of them production answers `409` `{ code: 'environment_required', environments }` |
| `POST /snapshot` | merges an incoming snapshot from `neat sync` (ADR-074 §1); body `{ snapshot: <persisted graph> }` at any `schemaVersion` the daemon can migrate forward (`persistence.md` §Forward-only migrations): newer than the daemon answers 400. The body may be gzipped (`Content-Encoding: gzip`) or plain; other encodings answer 415, a broken gzip body 400. 413 past 30 MiB on the wire or 64 MiB of JSON after inflation ([`sync.md`](./sync.md) §3, #1963) | `{ project, nodesAdded, edgesAdded, nodeCount, edgeCount }` |
| `POST /pr-verdict` | the hosted PR verdict (ADR-235): clones a PR's base and head commits, extracts each into a scratch graph, diffs them, reads OBSERVED from this project's graph, renders with neat-action's renderer. Body `{ owner, name, baseSha, headSha, cloneUrl, changedFiles?, tone?, gate? }`, where `gate` is `{ blastRadius: { maxFiles?, maxServices? } }`, the project's own ceilings, each sent only when set (ADR-325, no-regression-gate.md section 3a). `400` bad body, `422` + `stage` clone/extract failed, `429` one already running, `504` over the limit. The live graph is only read | `{ project, marker, body, base: { sha, nodes, edges }, head: { … }, changedFiles, observedBreaks, divergences, durationMs }` |
| `POST /repo-sync` | hosted only: starts a bound-repo sync pass now, or queues one behind the pass in flight ([`connectors.md`](./connectors.md) §3a). No body. `202`; `404` on a daemon with no repo-sync | `{ project, status: 'started' \| 'queued', lastPass?: { listed, synced, failed, startedAt, finishedAt } }` |
| `POST /refs` | ref views ([`ref-views.md`](./ref-views.md) §6, ADR-278): asks for the static layer of one commit of one repository. Body `{ repository, sha, cloneUrl? }`; with a `cloneUrl` the commit is cloned, without one it is read from git at the project's scan path. Answers at once and builds behind the entry; a second request for the same key shares the build. Layers are memory only | `{ ref, status: 'building' \| 'ready' \| 'incomplete' \| 'failed' }` |
| `GET /refs` | the retained static layers with key, status and age. No graph content. The read routes ref-views.md §6 lists take `?ref=<key>` and answer from that layer's view with a `ref` block in the body; an unknown, evicted, building or failed ref is a `404` or `409` with a fixed `code`, never the live graph | `{ refs: [...] }` |
| `POST /v1/traces` | OTLP/HTTP trace ingest, relayed to the OTLP receiver ([`otel-ingest.md`](./otel-ingest.md) §One receiver, two doors). Gated by the ingest token (`NEAT_OTEL_TOKEN`), not the REST bearer | the receiver's own reply: OTLP `{ partialSuccess }`, JSON or protobuf to match the request |
| `POST /projects/:project/v1/traces` | the project-scoped form of the same ingest; `404` for a project this daemon does not host | as above |
| `POST /cpu-hold` | the daemon's own request to itself, held open while it has work between requests ([`daemon.md`](./daemon.md) §Work between requests, ADR-309). Mounted once, for the process, and only doing anything when `NEAT_CPU_HOLD_URL` is set. Gated by a key this process made at start, not the REST bearer; `404` without it, `410` for a hold that is not open. Reads and writes no graph | `200` with headers and no body, ended by the daemon when the work is done |
| `POST /cpu-hold/helper` | holds CPU for as long as a helper on the same instance keeps the request open, for at most 5 minutes (same section). Gated by `NEAT_INCIDENT_DURABLE_TOKEN`; `404` without it or with the hold off | `200` with headers once the CPU is held, no body |

On a durable hosted tenant, `POST /snapshot`, `POST /graph/scan`, `POST /recon/external-runs` and the three proposal routes below answer only after the snapshot sidecar has committed the graph they produced, and answer `503` with `Retry-After` when it hasn't ([`persistence.md`](./persistence.md) §Durable hosted tenants, ADR-302).

On main, the `/graph/scan` route returns `{ project, scanned, nodesAdded, edgesAdded, nodeCount, edgeCount }`, with `refusedFiles` naming each file that holds something NEAT could not read (YAML nested past the limit, or a pattern it doesn't read) when there is one, and answers `409` when the project has no scan path (packages/core/src/api.ts:1544).

## `/extend` endpoints (ADR-081, ADR-086)

Six surgical instrumentation tools. Three read-only, three operative (file-scope-restricted, idempotent, reversible).

| Path | Description | Response shape |
|------|-------------|----------------|
| `GET /extend/list-uninstrumented` | Libraries needing instrumentation beyond the bundle (first-party, third-party, gap), read from each known service's `package.json` (ServiceNode `repoPath`) and the project root's; a library from a service's manifest carries `service`. 404 naming where it looked when no `package.json` exists at the root or in any service directory (#1972) | `{ libraries: LibraryCoverageResult[] }` |
| `GET /extend/lookup?library=X&version=Y` | Registry entry for a specific library | `LibraryCoverageResult` or 404 |
| `GET /extend/describe` | Current OTel hook state: hook files, .env.neat, installed OTel deps, read from the same manifests as `/extend/list-uninstrumented`, with `byService` for each service that has its own `package.json` and `services`, the same wiring answers as `GET /instrumentation`. Same 404 when there is none (#1972) | `ProjectInstrumentationState` |
| `POST /extend/apply` | Install the instrumentation NEAT's registry lists for `library` and splice its registration into the hook file. Body `{ library }`; any of `instrumentation_package`, `version`, `registration_snippet` sent must equal the registry's, else `422`. A library the project doesn't declare, or the registry has no package for, is `422`. Installs only that package, at the registry's exact version, with install scripts off, in the member that declares the library. `409` when the project's packages aren't installed yet; `502` when the install fails, with every file NEAT touched put back | `ExtensionApplyResult` |
| `POST /extend/dry-run` | Preview what apply would do; same body as apply | `ExtensionDiff` |
| `POST /extend/rollback` | Undo last apply for a library; body `{ library }` | `{ undone: boolean, message: string }` |

Dual-mounted at `/extend/...` (default project) and `/projects/:project/extend/...` (named project). File-scope constraint: apply writes only to `instrumentation*.ts`, `otel-init*.ts`, and `package.json`.

The OTLP receiver lives on its own port (`:4318`): not part of the REST API.

On main, the REST surface also relays OTLP/HTTP to the receiver through the `/v1/traces` routes in the write-side table (packages/core/src/api.ts:1942).

## SSE endpoint

`GET /events`: Server-Sent Events stream per ADR-051 (frontend-facing API contract). The taxonomy includes ten types after ADR-221 added `incident` and ADR-279 added `finding`; see [`frontend-api.md`](./frontend-api.md).

An `extraction-complete` frame on `/events` carries `{ project, fileCount, nodesAdded, edgesAdded, nodesRemoved, edgesRemoved }`. The removal counts are the nodes and edges the pass dropped, counted from the graph's own drop events, for the full extract and the watch re-extract alike.

`GET /incident-triggers`: incident-only stream for the hosted Sniper bridge, also available on the legacy `/projects/:project/incident-triggers` mount. It requires a dedicated stream bearer distinct from the general daemon bearer, carries bounded source-free `IncidentEventPayload` fields, and attests stream scope, resolved project, and replay completeness only when the durable incident ledger is enabled. It never carries the other `/events` types; see [`incident-trigger-stream.md`](./incident-trigger-stream.md).

`GET /finding-triggers`: finding-only stream beside the incident one (ADR-279), also available on the `/projects/:project/finding-triggers` mount. It requires the same dedicated stream bearer and the same durability assertion, replays `findings.ndjson` after the exact `Last-Event-ID`, and carries `event: finding` frames with `id: <findingId>:<sha>` and the source-free ledger row as data, under `X-NEAT-Event-Scope: finding-only-v1`. It never carries an incident or any other `/events` type; see [`finding-triggers.md`](./finding-triggers.md).

## Checking the token before the body

Every route checks its caller before it reads, unzips or parses the body, so a request without the token is `401` whatever it carries: a body over the route's limit or one that isn't JSON is told apart only for a caller who holds the token. `mountBearerAuth` runs in `onRequest`. No route sends CORS headers ([`one-command-cli.md`](./one-command-cli.md) §3b), so a preflight gets no grant and a `401` carries none. The probes (`/health`, `/healthz`, `/readyz`, `/api/config`) are open to `GET` and `HEAD` only. A route that stands aside from the REST bearer and takes a `POST` (`/v1/traces`, `/cpu-hold`) makes its own check in `onRequest` too.

## Error responses

JSON shape: `{ error: string, status: number, details?: unknown }`. `400` for bad input / Zod failure, `404` for missing resource, `500` for schema violation. No HTML pages.

On main, error replies send `{ error }`, sometimes with `details` or the project name, and carry no `status` field (for example packages/core/src/api.ts:1356 and :2169).

## Schema validation

Every `app.post` body parses via Zod schemas from `@neat.is/types`. Failure → 400 with the Zod error in `details`.

On main, the `/extend/apply`, `/extend/dry-run` and `/extend/rollback` handlers check body fields by hand (packages/core/src/api.ts:1824, :1848, :1872), and `/snapshot` checks its envelope by hand (packages/core/src/api.ts:1356), validating nodes and edges inside `mergeSnapshot`.

Every GET response also parses through its declared schema (per ADR-061's enforcement). Schemas added in this contract:

- `IncidentsResponseSchema`
- `StaleEventsResponseSchema`
- `PoliciesViolationsResponseSchema`
- `GraphNodeResponseSchema`
- `GraphEdgesResponseSchema`
- `HealthResponseSchema`
- `SingleProjectResponseSchema`

Existing typed results (`RootCauseResult`, `BlastRadiusResult`, `TransitiveDependenciesResult`, `DivergenceResult`, `Policy`) already serve as their endpoint's response schemas.

## Live graphology, never `graph.json`

Every read endpoint reads `proj.graph` (live in-memory). Already enforced by Rule 6.

## Path canonicalization (ADR-061 amendment)

Four paths were renamed from drifted backend variants to match the canonical table above:

- `/traverse/root-cause/:nodeId` → `/graph/root-cause/:nodeId`
- `/traverse/blast-radius/:nodeId` → `/graph/blast-radius/:nodeId`
- `/incidents/stale` → `/stale-events`
- `/graph/node/:id/dependencies` → `/graph/dependencies/:nodeId`

No backward-compat aliases. The drifted paths were never on the contract; no non-test consumer called them.

## Debug recording

While debug mode is on (`neat debug on`, [`cli-surface.md`](./cli-surface.md) §neat debug), an `onSend` hook appends one row per answered query to `~/.neat/debug/events.ndjson`: route, status, time, caller and a few counts read from the answer. It never changes a response, and off it is a cached flag check.

## Authority

Mostly read-only. Two write-side endpoints (`/graph/scan`, `/policies/check`) trigger producers but don't mutate the graph directly.

On main, `/snapshot` replaces the project's static layer with the incoming snapshot through `replaceStaticLayer` (ADR-300, [`sync.md`](./sync.md) §1), and the other write routes write ledgers, files or scratch graphs.

**The proposal routes (ADR-310, neat#1988).** Registered in `api.ts` and listed in the endpoint table above. Their bodies are `StageProposalRequestSchema`, `RefuseProposalRequestSchema` and `CullProposalsRequestSchema` (`@neat.is/types`).
- **A `POST` to `/graph/proposals`** stages a Sniper or Recon proposal as FRONTIER ([`provenance.md`](./provenance.md)) through `stageProposal`. Body `{ proposer, runId, candidateId, commit, pr?, edges: [{ source, target, type }] }`, validated against `FrontierProposalSchema`'s fields. At most 500 edges: more is a 400, never a truncation. An edge that isn't staged comes back in `notStaged` with its reason: `unknown-node` (the graph doesn't hold an endpoint), `already-observed`, or `already-staged` (another owner's FRONTIER edge, which keeps its own context). Answers `201 { staged: string[], notStaged: [{ source, target, type, reason }] }`.
- **A `POST` to `/graph/proposals/refuse`** refuses a candidate (`refuseCandidate`). Body `{ candidateId }`. Drops every proposal staged under it. Answers `200 { dropped: number }`. The caller decides refusal with `refusesCandidate` (ADR-310): a NEAT-side `unknown` never calls this route.
- **A `POST` to `/graph/proposals/cull`** culls a closed PR's proposals (`cullProposals`). Body `{ pr: { repo, number } }`. Expiry is culled by the reconcile sweep, not here. Answers `200 { dropped: number }`.
- **Status codes, all three:** 401 without the REST bearer, 403 on a public-read daemon, 400 on a body the schema rejects (more than 500 edges included), and on a durable hosted tenant 503 with `Retry-After` until the sidecar has committed (above).
- **Idempotent, so a retry is safe.** A 503 asks the caller to retry, and the change may already be in memory. So staging the same `(candidateId, edge)` again stages it once and returns the same id in `staged`. Refusing or culling again drops 0 and answers 200.

They change the graph only through `ingest/frontier.ts`, the FRONTIER writer, and only proposal-bearing FRONTIER edges: a settled edge, a node, or a hang-sensor FRONTIER edge is never written or dropped through them.
- **The caller** is the hosted control plane (neat-infra K1, #497), on a Sniper or Recon run's staging, refusal and PR-closed events, through three new `DaemonClient` methods in neat-infra that use its existing direct-POST pattern (`triggerRepoSync`, `prVerdict`, `requestGraphRef`).
- **Mounting and auth.** They are registered through `registerRoutes` like every route, so they answer at the root and on the legacy `/projects/:project` mount (ADR-229). They sit behind the daemon's REST bearer like every write route.
- **Bodies** carry ids and the proposal context only: never source, a diff, a body, or anything from the change beyond node ids.

**The flow proposal read (Recon D3, neat#1984).** Registered in `api.ts` and listed in the endpoint table above.
- **A `GET` to `/recon/flows/proposal`** answers `200` with a `FlowProposal` ([`recon-flows.md`](./recon-flows.md) §5) for the project. It's the daemon's half of J1's `recon_suite_propose` (neat#1991): it proposes and never writes `.neat/recon.yml` or `.neat/qa.json`.
- **What it reads:**
  - the project's sequence ledger, through `readSessionSteps`, for the production environment (`environmentFor`, recon-flows.md §2);
  - the project checkout's `.neat/recon.yml`, read once, with `flows.deny` and `testData` from it as base's (recon-suite.md §5);
  - the current `.neat/qa.json` step count;
  - the ledger's refused-session counts.

  It mines with `mineFlows` and builds the answer with `proposeFlows`. The same ledger and files give the same answer. The answer's `basis` (`{ qaSteps, reconFileHash }`) and `sessions` are recon-flows.md §5's: a consumer applies nothing when the basis no longer matches the files.
- **Status codes:**
  - `401` without the REST bearer, like every route;
  - `403` on a public-read daemon. Mined journeys come from real sessions, so they're withheld from anonymous readers, as the session layer is;
  - `409` when the project has no scan path, when runtime evidence sits in several environments and none is production (nothing is mined, recon-flows.md §2), or when `.neat/recon.yml` or `.neat/qa.json` is malformed. The body names the reason and, for a malformed file, the file and key path, never a value.
- **It holds only what recon-flows.md §6 allows:** flow ids, methods, route templates, status classes and session counts. Never a session hash, a concrete path, a parameter value, a body or a header.

**The Recon run, suite and subject routes (J1, neat#1991).** Registered in `api.ts` and listed in the endpoint table above. They are the daemon's half of the Recon MCP tools ([`mcp-tools.md`](./mcp-tools.md), Recon tools). All four sit behind the REST bearer, answer `403` on a public-read daemon (Recon is the project owner's), and answer `409` when the project has no scan path.

- **A `POST` to `/recon/runs`** starts a local Recon run: `neat gate --sandbox --json` in the project's checkout, in the user's Docker (Deniz, #1991, 2026-12-13).
  - **Findings from explore sessions** (draft, [`recon-explore.md`](./recon-explore.md) section 4). When the project's findings file exists beside the gate ledger (`recon-findings.<project>.json`), the fixed arguments end with `--findings <that file>`, so the run adds `recon-agent` and `recon-repro` ([`recon-findings.md`](./recon-findings.md)). The path is the daemon's own and never comes from a request.
  - **The body** is `{ scope?: 'blast-radius' | 'full' }`, with extra fields refused (`400`).
  - **No caller input reaches a shell.** The daemon spawns its own Node (`process.execPath`) on its own CLI entry, with fixed arguments (`gate --sandbox --json`), in the project's scan path, with no shell. Nothing from the body or the request goes into the arguments, the environment or the working directory. The only variable the daemon adds is the run id it generated, `NEAT_RECON_RUN_ID`.
  - **One at a time per project.** While a run is in flight, a second `POST` gets `409` with that run.
  - **Scope.** `neat gate --sandbox` checks the whole suite until D4's selection reaches it, so a local run is recorded as `full` whatever was asked; a `full` pass answers a `blast-radius` question (neat-infra recon-runs.md rule 3).
  - **The deadline** is the resolved suite's `budgets.minutes` (recon-suite.md §5), capped at 30. At the deadline the daemon ends the process group, and the run is `unknown` with reason `budget`.
  - **The record.** The CLI posts its `GateRunRecord` to the gate-runs route as every `neat gate` does, carrying `reconRunId`. A run whose process exits without a record carrying its id is `unknown` with reason `worker-lost`. Docker missing is the sandbox condition's own `sandbox-unavailable`. None of these is ever a pass.
  - **A daemon restart** forgets the run in flight; its record still lands in the ledger when the process finishes.
  - It answers `202` with the run as a `ReconRunView` (`where: 'local'`, `status: 'running'`).
- **A `GET` to `/recon/runs/current`** answers the run in flight, else the newest stored gate run, as a `ReconRunView`, with the verdict computed as neat-infra recon-runs.md rule 7 computes it. `404` when neither exists.
- **A `GET` to `/recon/verdict`**, with `owner`, `name`, `commit`, `digest` and `scope` in the query (`owner` and `name` left out for a checkout without a GitHub origin, matching a run that has none), answers this subject's verdict, the local twin of the control plane's verdict read (neat-infra `recon-api.md`):
  - it answers `{ verdict, blocks, runId?, scope?, completedAt? }`, where `verdict` is `passed`, `failed`, `unknown`, `in-flight`, `cancelled` or `none`, and `blocks` is false only for `passed` (recon-runs.md rule 8: a cancelled run blocks, and the subject keeps no verdict from it);
  - the lookup is exact on repository, commit, digest and scope, against the run in flight and the stored runs whose `subject` carries them. The newest finished run on that subject decides. A `full` run answers a `blast-radius` question, and never the reverse (recon-runs.md rules 2, 3 and 5);
  - a run on any other subject is never the answer;
  - `400` on a short SHA, a malformed digest or an unknown scope.
- **`GateRunRecord` gains three optional fields:**
  - `reconRunId`, the id the daemon handed in (`^[0-9a-f]{16}$`), absent on a run nobody started through the route;
  - `subject: { owner, name, commit, subjectDigest, scope }`, of the checkout the gate ran on, as the subject read gives it, with the run's scope;
  - `directives: ReconDirective[]` (incident-card.md §7, D9).

  A record without them reads as before.
- **A `GET` to `/recon/subject`** answers `{ owner, name, commit, clean, pushed, subjectDigest }` for the checkout:
  - `owner` and `name` come from the `origin` remote, and are `null` when it isn't a GitHub repository;
  - `commit` is `HEAD`'s full SHA, in lowercase hex;
  - `clean` is true exactly when the file set below is empty;
  - `pushed` says a remote branch contains `HEAD`.

  **`subjectDigest`** is neat-infra recon-runs.md rule 1's file-hash set, in one byte encoding, so every implementation gives the same digest for the same tree. Only the digest leaves the daemon, never a path or a file hash. `409` when the scan path isn't inside a git checkout.
  - **The set.** It is taken over the whole repository the scan path sits in, not the scan path alone. Git decides which paths are in it, so eol attributes, clean filters, symbolic links and submodules are judged as git judges them:
    - **changed or deleted:** the paths `git -c core.fileMode=false diff HEAD --name-only -z --no-renames --ignore-submodules=dirty` names. That compares the working tree with `HEAD` itself, not the index, so an edit staged and then reverted is out. A chmod alone is out. A symbolic link counts when its target string changed, and a submodule when its checked-out commit changed, never for edits inside it. A rename is its old path (deleted) plus its new one;
    - **untracked:** the paths `git ls-files -z --others --exclude-standard` names, files git doesn't ignore.

    `git status --porcelain=v2` isn't used for membership, because it also reports index-versus-`HEAD` changes: a tree whose files all equal `HEAD`, with an edit staged and then reverted, would read as dirty.
  - **A path** is spelled as git spells it under `-z` (`git status -z`, `git ls-files -z`): relative to the repository root, `/`-separated, with no `./` and no C-quoting, whatever `core.quotepath` says.
  - **Each path's hash** is lowercase hex sha256:
    - of the file's raw working-tree bytes, for a regular file;
    - of the link's target string as git stores it, for a symbolic link, never the file it points to;
    - of the checked-out commit's 40-character lowercase SHA as text, for a submodule;
    - or the literal `deleted`, for a path gone from the working tree.
  - **The digest** is lowercase hex sha256 over the lines `<path>\0<hash>\n`, one per path, sorted bytewise over the path's UTF-8 bytes (not by UTF-16 code units). An empty set gives sha256 of the empty string (`e3b0c442...b855`), which the control plane reads as a clean commit.
  - **Untracked files are machine-local.** Which untracked files count depends on the repository's `.gitignore`, `.git/info/exclude` and the user's global `core.excludesFile`, so a dirty tree's digest belongs to the machine that computed it. A hosted run always checks out a clean commit, whose digest is the empty set's, so a local dirty-tree pass never answers for the hosted check.
- **A `GET` to `/recon/suite`** answers `{ present, suite?, malformed?, reconFileHash }` for the checkout's `.neat/recon.yml`:
  - `suite` is the file's keys, parsed (recon-suite.md §3);
  - `malformed` is the reason when the file is malformed, naming the file and key path, never a value;
  - `reconFileHash` is sha256 over the bytes read, as the flow proposal's basis takes it.
  - with `?dir=<absolute path>`, `dirInProject` says whether that path is inside the daemon's project (as the conditions check judges it) and in the same git working tree as the scan path, whose root is where `recon.yml` and `qa.json` are read. A nested repository's root is never that. `recon_suite_propose` writes only when it is.

  Keys the file leaves out come from the default preset (recon-suite.md §4), which a run resolves.

**`?env=` on the graph reads (neat-infra#529).** The evidence read is in the endpoint table above.
- **`?env=` on every view-capable read.** Every read that takes `?ref=` also takes `?env=`, resolved once where the read picks its graph ([`env-dimension.md`](./env-dimension.md) §7). With no `env`, the derived reads and the evidence read use the default environment and say which, and the raw reads (`/graph`, `/graph/node/:id`, `/source-baselines`, the agent-session reads and the security reads) stay every environment's. A value given twice is a 400. A narrowed answer carries `otherEnvEdges`. `/graph/edges/:id` takes neither parameter.

Full rationale: [ADR-040](../decisions.md#adr-040--rest-api-contract). Amendment rationale: [ADR-061](../decisions.md#adr-061--rest-api-path-canonicalization--response-envelope-rule).
