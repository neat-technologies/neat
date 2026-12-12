---
name: get-root-cause
description: getRootCause walks incoming edges to depth 5, dispatches by origin node type to a shape-specific compat check, returns a human-readable reason and a derived fix recommendation, validates the result before returning.
governs:
  - "packages/core/src/traverse.ts"
  - "packages/core/src/compat.ts"
  - "packages/types/src/results.ts"
adr: [ADR-037, ADR-114, ADR-014, ADR-029, ADR-031, ADR-158, ADR-189, ADR-190, ADR-191, ADR-209, ADR-214, ADR-220, ADR-222, ADR-223, ADR-226, ADR-243, ADR-247, ADR-262, ADR-264]
enforcement: [lint, review]
---

# `getRootCause` contract

`getRootCause` walks incoming edges from an error-surfacing node looking for an upstream incompatibility that explains the failure. Sibling contracts: [`traversal.md`](./traversal.md) (shared mechanics), [`get-blast-radius.md`](./get-blast-radius.md).

## Origin generality

`getRootCause` accepts any origin node and dispatches by `node.type`:

| Origin type     | Shape                                                              |
|-----------------|--------------------------------------------------------------------|
| DatabaseNode    | driver/engine compat (today's behavior; unchanged)                 |
| ServiceNode     | node-engine + package-conflict shapes from `compat.ts`             |
| FileNode        | resolves the file to its owning service, then the service shape    |
| SymbolNode      | resolves the symbol to its owning service, then the service shape  |
| InfraNode       | returns null (no matrix shape today)                               |
| ConfigNode      | returns null (no matrix shape today)                               |
| FrontierNode    | returns null (excluded from traversal anyway per ADR-036)          |

The dispatch lives in a `rootCauseShapes` table keyed by `NodeType`. Adding a new shape is one entry, not a code restructure.

On main, the dispatch is `rootCauseShapeFor(type)`, a switch (`packages/core/src/traverse.ts:495`).

The `SymbolNode` shape (ADR-158 §7) is the file shape one grain finer: a failure can surface on a symbol (the function that holds the failing edge), but the incompatibility, if any, is still a property of the service that owns the symbol's declared dependencies. The shape resolves the origin up the inbound CONTAINS chain — `symbol ◀─CONTAINS─ file ◀─CONTAINS─ service` (`file-awareness.md §3`) — and runs the service shape against the resolved carrier. The symbol stays the origin on `traversalPath`; the service is only the named carrier, exactly as a `FileNode` origin resolves through one CONTAINS hop.

Issue #123.

## Walk

`longestIncomingWalk` — DFS backward from origin to depth 5. `ROOT_CAUSE_MAX_DEPTH = 5` is a hardcoded contract value.

The longest path produced becomes the candidate; the first incompatibility found along it is the root cause. If no incompatibility is found, the walk yields no shape match and `getRootCause` moves to the localization steps below.

The incoming walk is generic over edge type, so data-axis edges join it without a branch. A `REFERENCES` foreign key (`infra:sql-table:<child> ──▶ infra:sql-table:<parent>`, ADR-161) is walked inbound like any other edge — a table origin's incoming walk reaches the child tables that reference it. No new root-cause *shape* is added for it here (an `InfraNode` table origin has no compat shape and falls through to localization, as before); the edge simply widens what the shared walk can traverse, keeping the reasoning core agnostic (ADR-158 §6).

## Cross-service localization — follow the failing CALLS chain (#589)

An entry service surfaces a failure that actually originates downstream. Nothing calls the entry service, so `longestIncomingWalk` is empty and the incoming shapes find nothing — yet the service's own OBSERVED CALLS edge to the callee carries the failure (`signal.errorCount > 0`). Naive incident matching would self-attribute the caller's CLIENT-side 500 to the entry service and even name a route the entry service never serves.

So for a `ServiceNode` origin, before consulting the incident store against the origin itself, `getRootCause` follows the **outbound** failing CALLS chain to the real culprit:

- A CALLS edge counts as failing when `signal.errorCount > 0`. The chain steps to the callee at the other end of the dominant failing edge (most recorded errors, then highest `PROV_RANK`, then target id — deterministic).
- The caller's CALLS edge may be anchored on a FileNode the service `CONTAINS` (file-awareness §4), or one grain finer on a SymbolNode that file CONTAINS (ADR-158 §4 lands the OBSERVED call on the calling function) — not the service node itself. So the service, the files it owns, and the symbols those files own are all considered as edge sources; the callee at the far end resolves back to its owning service through the same inbound CONTAINS chain, whichever grain it lands on.
- The chain walks at most `ROOT_CAUSE_MAX_DEPTH` hops, skipping FrontierNode callees and already-visited services. The deepest still-failing callee — the service whose own downstream calls are clean — is the culprit whose handler actually threw.
- The culprit is then localized through the incident store exactly like the in-process case below (its handler `file:line` / `http.route`), and the failing CALLS edges become the leading hops of `traversalPath` (origin → … → culprit → handler file). Each hop's `provenance` enters `edgeProvenances` in order; the localizing incident hop is `OBSERVED`.
- When the culprit has no recorded incident, the result still names the culprit service (never the caller) with a reason derived from the failing edge that reached it.

Cross-service confidence cascades over the failing CALLS edges and the incident hop, so it sits below an edge-walked compat result. When no outbound call is failing the failure is in-process here and `getRootCause` falls through to the incident store against the origin (#584). Cross-service localization per [ADR-114](../decisions.md#adr-114--root-cause-follows-the-failing-calls-chain-across-services-amends-adr-037).

## The dependency a failure was reaching is the final hop (ADR-306)

When the incident that localizes a failure carries a `dependencyNode` (otel-ingest.md, a calling span's failure stamps the node it was reaching) and the failing service, a file it owns, or the incident's own node holds an OBSERVED edge to that node with `signal.errorCount > 0`, the chain takes one more hop onto it. This holds both at the end of the cross-service CALLS chain above (the culprit's own failing call) and in the in-process case below (a service whose failure is its own outbound call). The dependency becomes `rootCauseNode`, the failing edge is the last entry of `traversalPath` with its provenance, and confidence cascades over that edge too.

The verdict is worded as evidence, not as a claim that the dependency is broken (Deniz, 2026-12-11: "neat should just enrich the story so the agent or the card provider can give all the evidence as to the culprit"). The reason names the failing calls, the edge's error count and its last error, and says the dependency itself was not observed failing. `fixRecommendation` keeps the `file:line` where the failure surfaced as the fix locus and asks whether the dependency is running and reachable from there. Without a stamped dependency, or without a failing observed edge to it, the result is unchanged.

When the localizing incident carries no `dependencyNode` (a handler's own 5xx, or a raw transport connect recorded before the edge it names existed), a failing call the same service made in the same request (same trace) names the dependency instead: one trace is one request, and its failing outbound call is what the request was waiting on. The reason's `file:line` is that call's.

**A route, file or symbol origin walks out of its own call sources (#1969).** The cross-service walk above runs for a `RouteNode`, `FileNode` or `SymbolNode` origin as well as a service: it starts at the owning service but takes its first hop only from the origin's own call sources (a route's handler file, a file and its symbols, a symbol alone), so a route answering 5xx because its handler's call to another service fails is that service's failure, and a file that throws in process is never blamed on a sibling file's call. `traversalPath` starts at the origin.

**A cause that has recovered says so (ADR-308).** Root cause still answers after a recovery, and the reason ends by saying the cause has recovered: "It has since recovered: the last failing call was 4 min ago, and the calls observed since are healthy." It is read off the edge that carries the evidence (the dependency hop, or the chain's last failing call): its `lastObserved` later than its last failure means every call since was healthy, because a later failure would have moved the last failure. The last failure is the edge's `signal.lastError.at`; a failure with no detail writes no exemplar (ADR-236), so for such an edge it is the newest incident stamped with the dependency the edge reaches, recorded on the same span clock. No new tracker; the history stays visible.

## Agent-driven navigation — candidates, classification, the two-way walk (ADR-189)

The single verdict above is the **seed**, not the last word. `getRootCause` classifies that seed and its neighbourhood and returns a **ranked candidate set** — `candidates: Array<{ node, classification, reason, context, confidence, provenance }>`, `candidates[0]` the top cause with the legacy `rootCauseNode` tracking it. This is NEAT's adaptation of PRAXIS's four-move traversal: `Expand` and `Relate` are explicit calls (below); the per-node classification realises *complete* (`primary-failure`) and *discard* (`unrelated`). It composes the traversal primitives above — no new engine.

**Per-node context — the classification inputs, pre-separated.** `nodeContext(node)` returns, from real edge + incident signal only (never synthesized, file-awareness.md §6): `errorsEmittedHere` (incidents localized here + the node's own failing outbound CALLS), `errorsFromCallers` (inbound edges' `errorCount`), `callCount` (inbound volume), `outboundVolume` (how hard the node drives its own dependencies), `lastObservedAgeMs` (staleness), `latencyP95Ms` (saturation, ADR-190), and `stale` (fed by STALE edges). A service's signals are read over the files it owns (file-awareness.md §4), the scope `getObservedDependencies` walks.

**Symbol grain (ADR-191).** `errorsEmittedHere` reads incidents at whatever grain they localized. An in-process throw localizes to the **symbol** the failing span named (`incidentAffectedNode` descends by span-containment, otel-ingest.md §What-records-an-incident), so `getRootCause(symbol)` names the function `primary-failure` rather than returning null, and `classifyNode(symbol)` reads its own emitted error. `incidentMatchesNode` is grain-aware — a `symbol:` incident also matches its owning file and service — so a query at any grain still hits, and `localizeFromIncidents` descends a coarser query (service / file) down to the symbol the incident named. Symbol-grain *divergence* stays deferred (ADR-158 §7); this is the failure-attribution half.

**Classification.** `primary-failure` — the node emits errors of its own and is not merely drowning in load. `symptom-only` — errors arrive from callers but none originate here, or the node is stale/saturated and absorbs at least as much failure as it emits. `unrelated` — no failure signal touches it.

On main, `NodeClassificationSchema` also has `unreachable` (`packages/types/src/results.ts:57`).

**The victim → load-origin move.** When the seed is a **saturated/stale victim** — errors arrive, it emits no more than it receives, and it has gone STALE or crossed the absolute saturation p95 (`SATURATION_P95_MS`, a hardcoded contract constant like `ROOT_CAUSE_MAX_DEPTH`) — navigation does **not** name it. It classifies the seed `symptom-only` and walks **up** (the `get_blast_radius` inbound direction, ADR-110) to the **load origin**: the pure source (nothing observed drives it) that itself drives the most outbound volume, selected by graph shape and never by a provider/service name (traversal.md agnosticity). That origin becomes `candidates[0]` and `rootCauseNode`, and `traversalPath` retraces up to it so the invariant (path ends at `rootCauseNode`) holds. A live-throwing culprit — an incident of its own, not stale, not saturated — is **not** a victim and stays the named cause, so the cross-service (#589) and in-process (#584) verdicts are unchanged.

**A traffic source is never the load origin (ADR-264).** The candidate set for the origin excludes a traffic source: a service no runtime edge calls, that consumes from no queue, and whose errors are all on its own outbound calls (at least as many outbound errors as incidents of its own). That is a load generator, a synthetic client, or an entry point whose callers are not instrumented. The predicate is `traffic-source.ts`, the same one the incident lead reads, so the two never disagree on what a client is. A pure source that is a service still wins as before. When no such service exists but a client drives the subgraph, the services between the client and the victim are relaying its traffic, so none of them is the origin either. The verdict then says the load comes from a client and points at what its failing calls hit: the seed when the client calls it, else the callee it fails against most. That node is `candidates[0]`, `primary-failure`, OBSERVED, with confidence at most 0.4. Its reason names the client, its outbound volume, the error count on that edge and the edge's last error. Its fix asks why that node fails the client's calls, and never says to throttle the client. With no source of either kind, the highest-volume feeder stands as before.

**A failing outbound dependency outranks the load-origin move (ADR-214).** The saturated/stale reading above is drawn from the seed's **inbound** signal alone; it does not by itself prove the seed is a load victim, because a service can be saturated on the way in while failing because of its own **outbound** dependency. So the victim → load-origin promotion fires only when the seed has **no failing outbound of its own**. A seed has a failing outbound when any of its outbound edges — across **all** edge types, `CALLS` **and** `CONNECTS_TO` (a datastore connection/auth failure rides a `CONNECTS_TO` edge; the `CALLS`-only `isFailingCallEdge` filter must not be reused here), scanned over the node's own scope — recorded `signal.errorCount > 0`, or when an `'incident'`-sourced seed carries error text that reads as an outbound connection failure (a name-resolution failure, a refused/reset connection, an "unable to connect" — connection *semantics*, never a provider or datastore name, per traversal.md agnosticity). When the seed fails outbound, its own verdict stands — the real outbound dependency, or the seed's incident-localized cause, is the answer — and the load-origin verdict is suppressed. The check is on the **seed**, not the queried node: in a genuine cross-service overload the queried entry relays load down a failing `CALLS` chain to the starved callee, so its own outbound is failing by design; it is the victim seed at the end of that chain that must have no downstream fault for the load-origin move to be right. Genuine overloads (a starved victim with no outbound fault) still promote the load origin.

**A deploy fault of the seed's own outranks the load-origin move too (ADR-247).** A workload that dies at startup on a bad config (a wrong host in its env, a missing file) exits before it opens a single connection. It leaves no failing outbound edge and no outbound-failure text: the connection-refused is on its callers, and by its inbound signal alone it reads as a starved victim. The only place its own failure shows is its OBSERVED deploy context on the node (`observedDeployContext`, ADR-243). So the same guard reads it: the seed fails on its own, and the load-origin move is suppressed, when its deploy context says the image never pulled (`fault: 'image-pull'`) or the process exited non-zero on its own (`exitCode` 1..127, or a `crash-loop` with no exit code). A process killed by a signal (exit 128+: out of memory, a failed liveness probe, an eviction) may have been killed by the load, so it is left to the victim gate, as is a deploy fault with no pod-level cause (`no-ready-replicas`, `scaled-to-zero`). The context counts only while the incident it was observed with is on record for the node. The seed then stands as `primary-failure` with `provenance: OBSERVED`, and its `reason` names the fault (`crash-loop (CrashLoopBackOff, restarts 35, last exit 1, Error)`) and points at the deploy context for the why. The fault values are NEAT's own classification, never a provider name (traversal.md agnosticity).

**A callee that its callers time out on while it serves fast is unreachable in part, not a load victim (ADR-264).** "Errors arrive from callers, none originate here" reads as a downstream victim of load. But a node that traffic can't reach emits no errors either. The node context carries `servedLatencyP95Ms`, the worst p95 over the node's OBSERVED `CONTAINS` edges to the methods and routes it serves, read off its own server spans. `latencyP95Ms` is the callers' view, timeouts included. When the callers' p95 is at the saturation bar and their calls fail, while the node's own served p95 is below it and the node emits no error of its own, the time is lost before its handler. That points at a Service routing traffic nowhere, a traffic or network policy, or a delayed or partitioned network path. Such a node is not a victim (`isVictimSeed` is false), so the load-origin move does not fire. It classifies `unreachable`, and as the seed it is `candidates[0]`, OBSERVED, with a reason that gives both latencies. The fix recommendation sends the agent to how traffic reaches the node, never to its code or the traffic source. A node with no served spans of its own is judged by the inbound view as before. Every `unreachable` top, the #1123 never-served case included, gets its own recommendation and never the load-victim one.

**The seed's process log names the why, and the dependency it failed on (ADR-262).** When the seed's own deploy fault is the verdict and its deploy context carries a `processLog`, the reason quotes the log's first error line. The line is found by log level (a `FTL` / `ERROR` / `PANIC` token, `level=error`, a JSON record's level field) or by exception shape (`panic:`, `SomeError:`, the exception that closes a traceback). Colour escapes and a leading timestamp are stripped, and the line is capped at 300 characters. The verdict then looks for a dependency that line names. It checks the error line first; if that names none, it takes the nearest line before it that does. A dependency is named when its name, host or alias occurs as a whole token. Matching is bounded to the seed's own outbound dependencies, the `CALLS` / `CONNECTS_TO` / `PUBLISHES_TO` / `CONSUMES_FROM` / `DEPENDS_ON` targets of the seed and the files it owns, minus any name the seed itself goes by. A line can therefore only point at a node the graph already has the seed reaching. When the log names one:
- that node is `candidates[0]` and `rootCauseNode`: `primary-failure`, `provenance: OBSERVED`, with a reason quoting the error line (and the earlier line, when that is what named it);
- the seed follows as `symptom-only` with its deploy fault;
- `traversalPath` ends `seed → dependency`, with OBSERVED on that hop.
When the log names none of them, the seed stays `primary-failure` and its reason quotes the error line in place of the pointer to the deploy context. The reader lives in `process-log.ts`, a pure module with no provider knowledge.

**The promoted origin has to persuade (#1010).** A correct verdict earns nothing if the consuming agent reads it as a weak guess and overrides it, so the promoted origin ships with a confidence and a reason that carry the evidence:

- **Confidence graded to the separated evidence.** The `primary-failure` origin's `confidence` reflects the strength of the signals the navigation already computed — the clean cause/symptom split (`errorsFromCallers` with no `errorsEmittedHere` at the victim), the victim gone STALE under load, its saturated inbound `latencyP95Ms` (ADR-190), and the outbound volume the origin drives — each corroborating signal lifting it toward an OBSERVED-grade ceiling (`LOAD_ORIGIN_CONFIDENCE_CEILING`), never a flat floor and never a claimed certainty. A weaker shape (fewer corroborating signals) grades lower; strong separated evidence grades high.
- **A causal reason, not a volume number.** The origin's `reason` — the headline `rootCauseReason` — states the **causal relation**: the named origin is the fault *because* it overloads the failing subgraph, and the alerting node is its downstream **symptom/victim** (errors arrive from its callers, none originate there, it has gone STALE/saturated under load). The driven-call volume trails as corroborating evidence, never the lead — a bare "highest-volume source" reads as ranking-by-traffic, not fault attribution.

**`Expand(node, up | down)`**: one bidirectional neighbourhood step. `up` walks inbound (callers/dependents, `bestEdgeBySource`), `down` walks outbound (callees/dependencies, `bestEdgeByTarget`), over the depth-bounded PROV_RANK-best primitives `traversal.md` governs. Returns the stepped node's own classification + context and its immediate runtime neighbours' (CONTAINS ownership excluded). A service steps through the files it owns (file-awareness §2): its neighbours include those its files' edges reach, each reported at its own grain with the file it leaves (down) or lands on (up) as `via`, never rolled up onto the service (#1971).

On main, the functions are `expandNode` and `relate` (`packages/core/src/traverse.ts:1730`, `packages/core/src/traverse.ts:1777`).

**`Relate(a, b)`**: pairwise directed link-confirmation. Searches both ways, labels the direction found (`a->b` / `b->a`, preferring cause→symptom), and returns each path with per-hop `provenance` + `grain` and a first-class **`carriesSignal`**: whether `errorCount` / `latencyMs` / `anomalous` runs end to end over the runtime hops, i.e. whether the path carries the failure it is hypothesised to explain. A `CONTAINS` hop is ownership and carries no signal of its own, so it neither breaks nor makes the run; a path of only `CONTAINS` hops carries none. Each direction first looks for a path whose runtime hops all carry signal and falls back to the shortest path, so a declared hop never hides the observed failing edge of the same length (#1971). It returns the finest path the real edges give and **flags `grainGap`** when only a coarser link is in evidence rather than synthesising a finer one (file-awareness.md §6). No path within `maxDepth` → `related: false` labelled **"no path within N hops,"** never "unrelated"; a depth-bounded absence is not proven independence.

**Non-breaking rollout.** The navigation shape is additive schema growth (ADR-031): the legacy verdict fields stay populated for one deprecation cycle, so every audited consumer (the MCP `get_root_cause` tool, the REST route, the web Inspector, the CLI) keeps working unchanged. `NEAT_RCA_NAVIGATION=0` (or `opts.navigation === false`) returns the pre-navigation single verdict verbatim — the escape hatch for the cycle. The verdict fields are removed only in a later change once consumers have moved.

Superseded by ADR-289 for the web Inspector: there is no local dashboard.

## Stale-only causal chains — navigate, don't dead-end (ADR-209)

A stale snapshot is the case where the whole causal chain has transitioned to STALE (ADR-024) and lost the error signal the #589 failing-CALLS walk reads (`signal.errorCount`). The topology (`frontend → checkout → cart`) is still in the graph, but every hop reads as non-failing, so the failing chain walks nothing and the failure is known only through the incident store — which localizes it to the queried node. Naming that node with "no edges traversed" hands the agent the **symptom**. STALE is a *ranked* provenance (`PROV_RANK` 0, confidence ceiling ≤ 0.3, [provenance.md](./provenance.md)), not an absent one: a node whose only causal chain is stale still has a knowable last-observed origin.

So the single-verdict walk is **tagged** by which branch produced it — `'compat' | 'cross-service' | 'incident'`. When, and only when, the seed is an `'incident'`-sourced dead-end (the queried node itself, `traversalPath.length === 1`, no causal edge walked) **and** is not a load victim (`isVictimSeed` takes precedence), navigation follows the **STALE-only** outbound CALLS chain from the queried node:

- Each hop takes the dominant STALE CALLS edge, where "STALE-only" is a `PROV_RANK` gate: the best-provenance edge per callee is computed first, and a callee still reachable by any fresher (OBSERVED/INFERRED/EXTRACTED) edge is **never** walked stalely. That gate is what makes stale the *fallback* — nothing fresher is reachable — rather than a replacement. With no error signal to rank on (that is what went quiet), hops break ties on last-observed call volume, then id — deterministic like the failing chain.
- The deepest stale-only callee leads `candidates` as a `primary-failure` with `provenance: STALE` and a confidence from `confidenceFromMix` over the stale edges — the STALE ceiling caps it low, no hand-set floor. Its `reason` says outright that the live signal went quiet and this is a stale-topology hypothesis to confirm, not a signal-backed verdict. `traversalPath` is the walked chain with each hop's STALE provenance on `edgeProvenances`, so the path-ends-at-`rootCauseNode` invariant holds. The queried node stays in the set, demoted to `symptom-only`. `fixRecommendation` names the stale-derived cause as a recovery step (restore instrumentation / re-run with live traces), never the overload "throttle the load" wording.

Stale is the fallback, never a replacement: a `'compat'` or `'cross-service'` seed is never second-guessed; a fresh OBSERVED failing chain still names its culprit OBSERVED-preferred; a dead-end whose first reachable hop is a fresh healthy edge preserves the named-node behavior; and a genuinely isolated node (an incident but no outbound causal edge of any provenance) stays `primary-failure` — nothing to walk, nothing fabricated. The fix is read-side only; `ingest.ts` is untouched. Full rationale: [ADR-209](../decisions.md#adr-209--getrootcause-navigates-a-stale-only-causal-chain-instead-of-dead-ending-on-the-symptom).

## Boundary timeouts — a symptom, not the fault (ADR-222)

A **hang** is the one fault where the culprit exports nothing: a downstream that blocks with no timeout of its own never ends its span, so neither does the client call waiting on it. The only span that exports is the one at a boundary with its *own* request timeout (an ingress/proxy 504). Naming that boundary `primary-failure` — which its self-emitted error would otherwise earn — points the agent at the gateway, not the fault.

A node is reclassified `symptom-only` when its own error is **gateway/timeout-class** (a 504, a gRPC `DEADLINE_EXCEEDED`, an `ETIMEDOUT`/timeout — the ADR-220 `deadline-exceeded`/`timeout` families, deliberately **excluding** the fast-fails `UNAVAILABLE`/`ECONNREFUSED`/other 5xx), it **fronts a downstream** (`hasOutboundDeps`), **no caller errors into it** (`errorsFromCallers === 0`), and — the load-bearing guard — **no observed outbound edge is erroring** (`observedErroringDownstream === false`). That last clause keeps this off the cases NEAT already sees: a fast-fail (a scaled-to-0 `UNAVAILABLE`, an `ECONNREFUSED`) exports an erroring edge, so the existing walk keeps root-causing the real culprit; a hang exports none. The signals ride on `NodeContext` (`boundaryTimeout` / `observedErroringDownstream` / `hasOutboundDeps`), so `classifyNode` stays a pure function of its context.

Because the culprit is unobservable, the cause is not named from a settled cause but **read back from a staged FRONTIER surface** (ADR-226). A hang culprit walked from declared topology is a *guess about a thing NEAT cannot see*, so it must not be laundered as an INFERRED settled stitch. Instead the **hang sensor** stages a FRONTIER edge on the unobservable hop (a post-ingest analysis pass; route-driven, crossing one observed hop to reach a culprit behind an infra proxy), and `getRootCause` reads that surface: the settled verdict **leads** — the boundary is `candidates[0]` and the `rootCauseNode`, classified `symptom-only` — and **below** it, when a surface is staged, the proposed culprit is surfaced at **FRONTIER** provenance, a FRONTIER-ceiling confidence (0.2, below STALE), ranked beneath every settled cause, its reason stating it is proposed from a staged surface, graduates to OBSERVED when the service recovers, and is a hypothesis to confirm or cull. `getRootCause` **reads** the surface (a `FRONTIER` edge in the graph); it stages nothing and traverses no FRONTIER edge — the sensor is the only writer. When no surface is staged — the sensor hasn't seen the hang, an infra boundary with no declared serving path, or a route that can't be narrowed — the verdict stays **honest-coarse**: the boundary is `symptom-only` and *no* cause is proposed, the reason saying the cause is downstream and unobserved. Never a fabricated callee, never a guess dressed as a settled cause — the coverage bound is inherent (a span that never exports cannot be observed), a recall bound made honest. Full rationale: [ADR-222](../decisions.md#adr-222--a-boundary-timeout-is-a-symptom-not-the-fault-classify-it-symptom-only-and-point-structurally-upstream-when-the-culprit-is-unobservable), revised by [ADR-226](../decisions.md#adr-226--frontier-is-the-graphs-edge-a-promotable-surface-for-what-sits-outside-the-settled-graph-kernel-step-1-the-hang-as-first-user).

## Unreachable services — never served, cause not in the trace (ADR-223)

The complement of the hang. Where a boundary timeout is the observable shadow of an *unobservable* culprit, an **unreachable** service *is* observed as a first-class node — its callers' calls all fail (connection-refused / `UNAVAILABLE`) so its inbound OBSERVED edges are all erroring — but it produced **no telemetry of its own**: no incidents, no outbound calls. It never served (a startup failure, a crash before the first span, an unschedulable / unhealthy pod). The failing-CALLS walk (#589) already lands the seed on it, but naming it a generic `primary-failure` reads as "its code is at fault," so a weak agent hunts and hallucinates a code cause.

So a node with **predominantly-erroring inbound over a real call volume** and **zero telemetry of its own** (`errorsEmittedHere === 0 && outboundVolume === 0`) classifies **`unreachable`** and leads `candidates` — a node that actually ran leaves a trace (an own incident, or an outbound call of its own), so zero-own-telemetry is what separates "never served" from "served and failed." The verdict is OBSERVED (the erroring inbound edges are real), and its `reason` says outright that the cause is **not in the trace** — inspect the target's deploy state and logs, not its code. The WHY (bad image / OOM / scaled-to-0 / unschedulable) is deploy state a trace can't carry, deferred to the k8s connector (#1124), never guessed. Full rationale: [ADR-223](../decisions.md#adr-223--a-service-that-received-calls-but-produced-no-telemetry-of-its-own-is-unreachable-not-a-primary-failure).

The rule reads only for a node that would leave a trace if it ran. A database, infrastructure or config node never emits telemetry of its own, only its callers' spans reach NEAT, so its silence says nothing about whether it served. The node context marks such a node `unobservedKind` (read off `node.type`), and it never classifies `unreachable`; the dependency hop above carries its evidence instead (ADR-306).

## Reason

`reason` is human-readable, built from the compat result's `reason` field. Example: `pg 7.4.0 cannot reach PostgreSQL 15 — driver does not support SCRAM-SHA-256 auth`.

On main, the `compat.json` reasons read like `PostgreSQL 14+ requires scram-sha-256 auth by default; pg < 8.0.0 only speaks md5.` (`packages/core/compat.json:9`).

When an `errorEvent` is provided, the observed error message is appended in parentheses:

```
${reason} (observed error: ${errorEvent.errorMessage})
```

Never a raw `compat.json` entry; always a sentence.

## Fix recommendation

Derived from the compat result. Today's pattern:

```
Upgrade ${svc.name} ${pair.driver} driver to >= ${result.minDriverVersion}
```

Each compat shape produces its own fix-recommendation string. The shape-specific check is the only place that knows what the fix is; the dispatcher just propagates it. Optional in the result.

**Tracks `rootCauseNode`.** Whatever navigation names as `rootCauseNode` (`candidates[0]`, the top cause) is the node `fixRecommendation` points at — the two halves of the result never contradict each other. When the seed is itself the primary failure, the seed's own recommendation carries through unchanged. When the victim → load-origin move promotes an upstream source, the recommendation is rebuilt to name that source (throttle or scale the load it drives), not the starved downstream victim the single-verdict walk targeted. When the load comes from a client (ADR-264), the recommendation names what the client's calls fail against and never the client. A `symptom-only` node is never the fix site: if no load origin is found and the victim is all navigation can name, the recommendation points at that node's inbound load and upstream callers rather than its own handler.

## Result shape

```ts
{
  rootCauseNode:    string
  rootCauseReason:  string
  traversalPath:    string[]    // origin → ... → rootCauseNode
  edgeProvenances:  Provenance[]  // length = traversalPath.length - 1
  confidence:       number       // confidenceFromMix(walk.edges)
  fixRecommendation?: string
  // Agent-driven navigation (ADR-189). Additive optional growth; present by
  // default, absent under the NEAT_RCA_NAVIGATION=0 escape hatch. candidates[0]
  // is the top cause and rootCauseNode tracks it.
  candidates?: Array<{
    node:            string
    classification:  'primary-failure' | 'symptom-only' | 'unrelated'
    reason:          string
    context:         NodeContext   // the separated classification inputs above
    confidence:      number
    provenance?:     Provenance
  }>
}
```

On main, `classification` also allows `unreachable`, and the result carries an optional `ref` (`packages/types/src/results.ts:57`, `packages/types/src/results.ts:90`).

`traversalPath[0]` is the origin. The last entry is `rootCauseNode`. `edgeProvenances` is one entry per edge along the path, in order. When navigation promotes a load origin over a starved victim, `rootCauseNode` is that origin and `traversalPath` retraces up to it, so the invariant holds either way.

## Schema validation

`RootCauseResultSchema.parse(result)` runs before return. Throws on violation; the API handler converts to 500. Issue #139.

## Returns null cleanly

When the origin doesn't exist, when no incompatibility is found, when the origin's node type has no registered shape — `getRootCause` returns `null`. Never throws.

## Compat ownership

`getRootCause` calls into `compat.ts` for the actual incompatibility checks; never duplicates that logic. Compat shape additions land in `compat.json` data, not in `traverse.ts` code.

## Enforcement

`contracts.test.ts` adds:

- A live test that `getRootCause` returns null cleanly when called with an origin whose `node.type` has no registered shape (e.g. ConfigNode).
- A live test that ServiceNode origins produce a result when an upstream service has a node-engine violation (the #123 generalization in action).
- A live test that a SymbolNode origin resolves up the CONTAINS chain to its owning service and produces that service's shape result, with the symbol still at `traversalPath[0]` (ADR-158 §7).
- A live test asserting `edgeProvenances.length === traversalPath.length - 1`.
- A live test asserting `RootCauseResultSchema.parse(result)` succeeds for every valid return.
- A live test that `traversalPath[0]` is the origin and the last entry is `rootCauseNode`.
- Navigation (ADR-189): a live test that an overload seed (a stale/saturated node with inbound errors but none emitted) classifies `symptom-only` and the result names the upstream load origin, not the victim; that a live-throwing culprit stays `primary-failure` (no false demotion); that `NEAT_RCA_NAVIGATION=0` returns the pre-navigation single verdict verbatim; and a `Relate` test (a directed signal-carrying path returns `carriesSignal`, a cross-grain pair flags `grainGap`, an unreachable pair returns the "no path within N hops" label).
- Persuasion (#1010): a live test that the promoted origin's `confidence` on a strong separated-evidence overload lands well above the old flat floor and stays below certainty, that a shape with one fewer corroborating signal grades lower, and that `rootCauseReason` names both the upstream cause and the downstream symptom/victim rather than only a call-volume number.

`root-cause-outbound-guard.test.ts` (ADR-214) pins the outbound-dependency precedence: a `CONNECTS_TO` datastore failure under an inbound-saturated seed does not return the load origin (the seed's cause wins); a self-config failure localized only by incident connection-failure text does not return the load origin; and a genuine starved victim with no outbound fault still promotes the load origin.

`root-cause-traffic-source.test.ts` (ADR-264) pins SREGym valkey_auth_disruption's shape. load-generator's calls to flagd's OFREP port fail 48 of 80 at a 4992 ms p95, and flagd reads as a saturated victim. The verdict is flagd, with the load coming from a client, load-generator, and the edge's name-resolution error quoted. The fix says to check why flagd fails those calls. load-generator is in no candidate, and frontend-proxy, which only relays it, is not named either. The lead and root cause agree that load-generator is a traffic source. Once a service calls load-generator, it is a service again and the origin as before.

`root-cause-path-fault.test.ts` (ADR-264) pins the #1481 shape: frontend's calls to product-catalog fail (81 of 300) at a 5 s p95 while product-catalog serves `GetProduct` at 12 ms. The verdict is product-catalog, `unreachable`, OBSERVED, with no mention of load-generator. With product-catalog's own p95 at 4.8 s, or with no served spans, load-generator stays the load origin as before.

`root-cause-process-log.test.ts` (ADR-262) pins the process-log reading on SREGym revoke_auth_mongodb-1's real geo log (colour escapes included). The first error line is the zerolog `FTL … not authorized on geo-db …`; it names no dependency, so the earlier `Read database URL: mongodb-geo:27017` points at `database:mongodb-geo`, which becomes the OBSERVED `primary-failure`, with geo as `symptom-only`. Other cases: an error line that names the dependency itself is the only evidence quoted; a line naming nothing geo reaches, a node in the graph geo does not reach, or a dependency that goes by geo's own name keeps geo; no process log leaves the ADR-247 wording unchanged. The reader's own cases cover JSON levels, a Python traceback, a Go panic, `level=error`, and a clean log.

`root-cause-own-deploy-fault.test.ts` (ADR-247) pins the deploy-fault precedence on the PRAXIS 414 shape: a crash-looping seed with no outbound-failure signal is named whether the query starts at the symptom entry or at the seed, with an OBSERVED reason that names the fault; the same graph without the deploy context still takes the victim move; a signal kill (exit 137) and a deploy context whose incident is no longer on record leave that move in place. In that graph frontend-proxy has no observed caller and fails only on its own calls, so since ADR-264's amendment the move ends in the client verdict (the load comes from frontend-proxy, a client) rather than naming it as origin.

`root-cause-stale-navigation.test.ts` (ADR-209) pins the STALE-only fallback: a stale-snapshot chain surfaces a STALE-provenanced, ≤ 0.3-confidence deepest-callee cause with the full walked path instead of the queried symptom; the middle-node query reaches the same cause; `NEAT_RCA_NAVIGATION=0` returns the pre-navigation dead-end verbatim; a fresh OBSERVED cross-service verdict stays OBSERVED-preferred; a dead-end with a fresh first hop preserves the named node; and a genuinely isolated node stays `primary-failure` with no fabricated upstream.

## Rationale

Driver/engine mismatch is the demo's shape but not the only shape. Real codebases have node-version skew, peer-dependency conflicts, deprecated APIs that compile but fail at runtime. Generalizing the dispatcher means `getRootCause` stays useful as the compat matrix grows.

Full rationale: [ADR-037](../decisions.md#adr-037--getrootcause-contract).
