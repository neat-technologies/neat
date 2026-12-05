---
name: divergence-query
description: The thesis surface. get_divergences as a first-class graph operation across REST, MCP, CLI. Edge-grain divergence types plus symbol/field-grain (ADR-215), read-only, derived (not persisted). Amends ADR-039 + ADR-050 locked allowlists.
governs:
  - "packages/types/src/divergence.ts"
  - "packages/core/src/divergences.ts"
  - "packages/core/src/config-drift.ts"
  - "packages/core/src/api.ts"
  - "packages/core/src/cli.ts"
  - "packages/core/src/cli-client.ts"
  - "packages/mcp/src/index.ts"
  - "packages/mcp/src/tools/navigation.ts"
adr: [ADR-060, ADR-066, ADR-115, ADR-119, ADR-125, ADR-029, ADR-039, ADR-050, ADR-027, ADR-061, ADR-095, ADR-213, ADR-215, ADR-216, ADR-220, ADR-236, ADR-242, ADR-265]
enforcement: [lint, breaker, review]
---

# Divergence query contract

The synthesis. Every layer in the v0.2.x sequence was building toward this query. The data layer locked. Static extraction locked. OTel ingest locked. The coexistence rule kept EXTRACTED and OBSERVED legible as separate edges. Traversal walked them. MCP, REST, and CLI surfaces exposed each piece. ADR-027 named the thesis: *"MVP success = closing a real PR on an open-source codebase, where the OBSERVED layer was load-bearing."*

This contract is the one query that says *"here is where what the code claims and what production observes don't match,"* sorted, recommended, ready for the operator to act on.

## Why this is its own contract

`get_divergences` could have been one more tool added to ADR-039's MCP surface and ADR-050's CLI surface as a sub-bullet. It isn't, because:

1. It amends two locked allowlists (ADR-039 nine→ten, ADR-050 nine→ten). The amendments are explicit.
2. It introduces a new schema (`Divergence`), a discriminated union whose growth warrants its own surface in `@neat.is/types`.
3. The compute logic (`packages/core/src/divergences.ts`) is its own module, with its own rules per divergence type.
4. The thesis-surface framing is itself binding: future contributors should know this query is what NEAT is *for*, not one read endpoint among many.

## The divergence types (locked)

Computed against the live graph at request time. No persistence; pure derivation. New types require a successor ADR. The closed set is `DivergenceTypeSchema` in `packages/types/src/divergence.ts`.

| Type | Detection | Confidence |
|---|---|---|
| `missing-observed` | EXTRACTED edge exists; no live OBSERVED edge for the same `(source, target, edgeType)` triple, **or** its only twin has gone STALE (the STALE-at-onset locus, ADR-271, §5j), reported with the `stale` twin so "went quiet" reads apart from "never ran" | weighted by the EXTRACTED edge's graded confidence (ADR-066) |
| `missing-extracted` | OBSERVED edge exists; no EXTRACTED edge for the same triple | cascaded from the OBSERVED edge's graded confidence (ADR-066) |
| `version-mismatch` | ServiceNode has declared dependency version; OBSERVED edge to a DatabaseNode (or similar) with incompatible engineVersion per compat.json | `1.0` (compat rule definitive) |
| `host-mismatch` | EXTRACTED CONFIGURED_BY edge points at a config declaring host X; OBSERVED CONNECTS_TO target's host is Y | cascaded from CONNECTS_TO confidence |
| `compat-violation` | Any compat.json rule fires against an OBSERVED edge (broader than version mismatch) | rule-determined |
| `observed-symbol-mismatch` | An OBSERVED incident whose error content names a missing member (field/attribute/method/column), fused to the EXTRACTED code location declaring the access (ADR-215). A symbol/field-grain disagreement that never appears as a missing edge | `0.6` (INFERRED stitch) |
| `observed-failing` | A declared dependency production *observes failing* (ADR-220): a declared+observed edge whose observed error rate is over the threshold, or a declared external call whose incident shows a transport/5xx failure fused to the declaring code. Declared and observed but broken, which is neither a missing edge nor a member mismatch | `0.6` (INFERRED join) |
| `deploy-mismatch` | A k8s workload's manifest declares an image the running pods do not report (ADR-225): `declaredImage` (EXTRACTED, from `extract/infra/k8s.ts`) ≠ `observedImage` (OBSERVED, stamped by the k8s reader) on one `service:<name>` node. Direction-aware (ADR-246), read from the tags: running image **older** than declared is the *stuck rollout* (the deploy did not take, the service is up on the old image, no incident fires); running image **newer** than declared is the cluster *ahead of the manifest* (a stale checkout or out-of-band change, real but benign, dampened); non-comparable tags leave the direction undetermined. `kind: 'image'` today; `kind: 'replicas'` is reserved | `0.9` stuck rollout · `0.1` running-ahead (dampened, §5e) · `0.6` undetermined |
| `flag-mismatch` | A feature flag running in a state nobody committed (ADR-242, §5h): on a `flag-store` InfraNode's flag grain, the committed definition (EXTRACTED, from the flag file) differs from the one the store is serving (OBSERVED, from its sync reader), or, with no served definition, an untargeted evaluation resolved a variant other than the committed default. Lands on each service whose code reads the key, so that service's incident card names the flag | `0.9` (both sides exact facts) |
| `config-mismatch` | Two configuration values that have to agree and don't (ADR-265, §5i): a Service selector covering more than one workload or none while workloads run, a caller's address config naming a port its callee does not expose, a Service targetPort no selected container declares. No verdict: every side is listed as evidence with its location and provenance | `0.8` address-port · `0.7` selector · `0.6` target-port |

The five edge-grain types were the original locked set. `observed-symbol-mismatch` is the sixth, added at symbol/field grain by its successor ADR-215 (§5f). `observed-failing` is the seventh, added by ADR-220 (§5g) for a declared dependency observed failing. `deploy-mismatch` is the eighth, added by ADR-225 for the k8s deployment substrate: a node-local declared-vs-observed image compare on the service node, the stuck rollout an outage reader can't see, direction-aware per ADR-246 so it narrates a stuck rollout only when the running image is older than the manifest and dampens the cluster-ahead-of-manifest case. `flag-mismatch` is the ninth, added by ADR-242 at the flag grain (§5h). `config-mismatch` is the tenth, added by ADR-265 for two configuration values that have to agree (§5i).

The taxonomy does not grow a new type for schema-grain drift (ADR-157 §4). `missing-observed` and `missing-extracted` gain a **column-grain locus** beside their edge locus: for a `sql-table` node carrying both declared and observed columns, a declared-only column is `missing-observed` and an observed-only column is `missing-extracted`, reported at column grain (`orders.total`) through the same `get_divergences`. A column present on both sides is fused. A node with only one side present emits nothing: no drift claim without both a declared and an observed column on the table (the ADR-141 fusion discipline). These are the same semantics the edge-triple detectors run, computed over the declared and observed column sets on one node, so every surface that already renders these two reasons renders column drift with no new type.

`missing-observed` also gains a **STALE-at-onset locus** (ADR-271, §5j). A declared edge whose only twin has gone quiet keeps its OBSERVED-format id, so it never reads as a missing edge, yet "declared, was running, stopped" is a real declared-vs-observed divergence. It is reported as `missing-observed` carrying the `stale` twin beside the `extracted` edge, again no new type.

## Result shape

```ts
DivergenceResult = {
  divergences: Divergence[]      // sorted by confidence desc
  totalAffected: number          // === divergences.length
  computedAt: string             // ISO8601
  observedEdges?: number         // OBSERVED edges in the graph when computed (#1528)
}

Divergence = (one of ten variants, discriminated by `type`)
```

Each `Divergence` carries `source`, `target`, `confidence`, `reason` (human-readable), and `recommendation` (human-readable, what to do about it). The type-specific variants carry more fields (`extracted` edge, `observed` edge, `extractedVersion`, etc.).

- **Column grain** (ADR-157 §4): the two `missing-*` variants carry `table` + `column` in place of the edge fields, with `source` and `target` both the `sql-table` node id so node scoping still resolves them. Consumers branch on which locus is present (`'column' in d`).
- **Symbol/field grain** (ADR-215 §5f): `observed-symbol-mismatch` carries `mismatchKind`, the accessed `symbol`, the declaring `location` (`file:line`), a `provenance`, and the fused `incidentId` + `errorMessage`, with `source` and `target` both the code node.
- **`observed-failing`** (ADR-220 §5g) carries a `failureKind`, a `provenance`, and one of two loci: the **edge locus** (`edgeType` + the `observed` edge + `spanCount`/`errorCount`/`errorRate`, `source`/`target` the edge endpoints) or the **incident locus** (`location`, `incidentId`, `errorMessage`, `incidentCount`, `httpStatusCode`, `source`/`target` both the code node). Consumers branch on which is present (`'observed' in d`, or the presence of `edgeType`).
- **STALE-at-onset locus** (ADR-271 §5j): `missing-observed` also carries the `stale` twin (the transitioned OBSERVED→STALE edge, keeping its `lastObserved`) beside the `extracted` edge. Its presence distinguishes a went-quiet dependency from a never-run one (`'stale' in d`).

## Three surfaces, one query

### REST

```
GET /graph/divergences
GET /projects/:project/graph/divergences
```

Query params: `type=missing-observed,missing-extracted`, `minConfidence=0.6`, `node=service:checkout`.

Returns `DivergenceResult`. JSON error envelope per ADR-040.

### MCP tool

`get_divergences`: the **tenth tool**, amending ADR-039's locked allowlist of nine. It is registered through the `@neat.is/types` manifest (ADR-091) and defined in `packages/mcp/src/tools/navigation.ts`. Tool description (binding documentation per ADR-039):

> *"Returns places where what the code declares (EXTRACTED) doesn't match what production observed (OBSERVED). The single most NEAT-shaped query — the one that justifies the whole graph. Use when the user asks 'is anything weird?' or 'what does production do that the code doesn't?' or 'find me a bug' on an unfamiliar codebase. Returns divergences ranked by confidence × severity. Prefer this over `get_root_cause` when no specific node is failing."*

On main, the tool's description reads: "Where do the code and what's actually running disagree? Return ranked divergences between declared code/config and observed behavior: missing edges, version or host mismatches, compatibility violations, symbol/field mismatches, and observed failures. Each carries confidence and severity; use it for a broad audit before choosing a specific failing node." (`packages/mcp/src/tools/navigation.ts:870`).

Inputs: `type` (one or more divergence types), `minConfidence` (0.0 to 1.0), `node`, `project`.

Three-part response per ADR-039: NL summary + structured `DivergenceResult` + footer (`confidence: <max> · provenance: composite (EXTRACTED + OBSERVED)`).

### CLI verb

`neat divergences`: the **tenth verb**, amending ADR-050's locked allowlist of nine. Flags:

- `--type <type[,type]>`: filter by type
- `--min-confidence <float>`: filter by minimum confidence (0.0 to 1.0)
- `--node <id>`: scope to divergences involving a specific node
- `--json`: machine-readable output per ADR-050 rule 3
- `--project <name>`: project scoping per ADR-026

Default human output: prose summary + plain-text table of divergences sorted by confidence + provenance footer.

## Binding rules

### 1. Read-only

`get_divergences` observes; it does not mutate. No "acknowledge", "dismiss", "snooze". Divergences are derived from the graph; fix the graph (close the EXTRACTED gap, etc.) and they disappear.

### 2. Derived, not persisted

No `divergences.ndjson` sidecar. Each query computes fresh against the live graph. If the user wants history, they diff snapshots (the ADR-041 mechanism handles this).

### 3. Schema lives in `@neat.is/types`

`DivergenceSchema` (the discriminated union) and `DivergenceResultSchema` are exported from `@neat.is/types`. Consumers validate query results at the boundary. Schema growth per ADR-031: `schema-snapshot.test.ts` catches the addition.

### 4. Computation is pure

`packages/core/src/divergences.ts` exports `computeDivergences(graph: NeatGraph, opts?: DivergenceQueryOpts): DivergenceResult`. Pure function: no I/O, no mutation, no async. It operates on the in-memory graph reference and, for symbol/field-grain divergence (§5f, ADR-215), on an in-memory `opts.incidents` array the caller supplies. The array is data, not a side effect: the read of the append-only incident sidecar stays at the call site (the REST handler, the CLI summary, `neat ask`, the incident card), so the function stays pure and synchronous. Omitting `incidents` (or passing an empty array) leaves the edge-grain result byte-identical; the symbol/field pass contributes nothing.

### 5. Sorted by confidence; OBSERVED-led ties

Default order is `confidence` descending. When confidence ties, `missing-extracted` orders ahead of `missing-observed` so the OBSERVED-led finding leads at the same confidence (ADR-066 §4). Consumer can re-sort.

### 5a. Weighting (ADR-066)

The five edge-grain types are not symmetric peers. `missing-extracted` is the headline finding type: OBSERVED found an edge that static analysis missed, and that gap is exactly what NEAT's thesis surface exists to surface. `missing-observed` is weighted by the EXTRACTED edge's graded confidence. Sub-floor heuristic candidates never enter the graph in the first place (per the static-extraction contract's precision floor), so what surfaces is backed by structural, verified-call-site, or url-literal-service-target evidence. The last is a scheme-qualified URL literal that resolves to a registered service, the declared-HTTP-dependency case (§5 of the static-extraction contract, [ADR-115](../decisions.md#adr-115--url-literal-service-target-grade--infra-connects_to-extraction-amends-adr-066--adr-032)) that lets a declared-but-never-driven upstream surface. `version-mismatch`, `host-mismatch`, and `compat-violation` keep their weighting because both sides are specific about a versioned or hostname-identified entity.

`missing-observed` only compares edge types production can emit as OBSERVED traffic (`OBSERVABLE_EDGE_TYPES`: `CALLS`, `CONNECTS_TO`, `PUBLISHES_TO`, `CONSUMES_FROM`). Structural edge types (`IMPORTS`, `CONFIGURED_BY`, `CONTAINS`, `DEPENDS_ON`, `RUNS_ON`) have no runtime span behind them and stay out.

### 5b. Envelope (ADR-061)

`/graph/divergences` is a structured-result endpoint per ADR-061 §2 b. It returns the documented `DivergenceResultSchema` shape (`{ divergences, totalAffected, computedAt, observedEdges }`) on snapshot-load, zero-result, and live-state paths at both mount points (default + project-scoped). No `null`, no bare values. The contract scan asserts the shape end-to-end.

**No telemetry is said out loud (#1528).** `observedEdges` is the count of OBSERVED edges in the graph when the result was computed. At 0, NEAT has received no runtime telemetry for the project, so every `missing-observed` means "not seen yet", never "production never runs it". The CLI verb and the MCP tool then lead with that sentence, drop the "between code and production" framing, and give the footer provenance as `EXTRACTED only (0 OBSERVED edges)` instead of `composite (EXTRACTED + OBSERVED)`. An empty result at 0 says only the declared view was checked. A result from an older daemon (no `observedEdges`) reads as before.

### 5c. Route-grained comparison (ADR-119)

Static extraction reaches route grain: the HTTP client↔route matcher mints a `file ──CALLS──▶ route` EXTRACTED edge whose target is a `RouteNode` at `(method, path-template)` grain (see [`static-extraction.md`](./static-extraction.md), ADR-119). Because that RouteNode is the same node an OBSERVED server-span edge lands on (issue #576), the `missing-observed` / `missing-extracted` pair compares a declared client↔route call against its observed twin at route grain, sharper than the service-grained comparison a host-only edge allows. This is the file-awareness §7 "shared grain" principle applied one level finer: same triple `(source, target, type)`, with a route as the target. The edge-grain types and their weighting (§5a) are unchanged. A route-grained edge is an ordinary EXTRACTED CALLS edge to the query; what changes is how precisely the target names the thing both sides are talking about.

### 5d. OBSERVED-only nodes are excluded from `missing-extracted` (ADR-125)

`missing-extracted` fires when an OBSERVED edge has no EXTRACTED twin on the same `(source, target, type)`. That is the right signal for a CALLS-family edge whose target is a durably-declared artifact (a service, a route, a database), where a static twin *could* exist and its absence is the finding. It is the wrong signal when the **target node is OBSERVED-only by design**: a node minted from a span with no static producer can never have an EXTRACTED twin, so flagging its edge as `missing-extracted` reports a gap no code change could close. That is noise, not signal.

`computeDivergences` therefore suppresses the finding in three cases, each keyed so the intent is legible at the point of decision:

- **`CONTAINS` edge type.** Structural ownership (service → file / operation / method), never a declared-vs-observed relationship (file-awareness.md §2).
- **`WebSocketChannelNode` target.** A WebSocket channel is minted OBSERVED-only from the HTTP upgrade span (ADR-125, [otel-ingest.md](./otel-ingest.md)). Its edge reuses `CONNECTS_TO`, which is in the observable allowlist, so without this exclusion an OBSERVED-only `service ──CONNECTS_TO──▶ ws-channel` would flag a spurious `missing-extracted`.
- **`SymbolNode` endpoint.** A symbol-grained *edge* (static heritage, or a symbol→symbol EXTRACTED `CALLS` from ADR-158 §3) lives one grain below the file/service grain this query compares (file-awareness.md §7: compare at the shared grain), and a static intra-process symbol call has no boundary-observed twin by construction (observed CALLS are boundary-grained, ADR-158 §5). Comparing them here would report every declared heritage link and every static call as a spurious `missing-observed`. This edge-bucket exclusion stands independently of §5f: symbol/field-grain divergence (ADR-215) is surfaced from the incident store, not by comparing symbol edge buckets, so it does not reopen this exclusion. A symbol→symbol edge with no observed twin still stays out of this surface.

`missing-observed` has its own target exclusions on the same footing: a `FrontierNode` target (an unresolved span peer, not a real entity) and a `ServerActionNode` target (minted EXTRACTED-only from a `"use server"` directive, ADR-168; runtime names the action only by an opaque hash, so the OBSERVED twin cannot exist).

All of these are **signal-preserving, not signal-hiding**: there is no static edge that *should* exist (or the comparison belongs at a grain this pass does not cover), so suppressing the finding removes a false positive without hiding a real gap. Adding a future OBSERVED-only node type, or wiring symbol-grain divergence, is the moment to revisit these exclusions; the allowlist stays deliberate.

### 5e. Dead-code / flag-gated datastore probes are dampened, not surfaced (ADR-213)

A hardcoded fault-injection or flag-gated datastore declaration (the otel-demo cart's `new ValkeyCartStore(..., "badhost:1234")` beside its real env-configured `valkey-cart`) is dead code that never connects. Its EXTRACTED `CONNECTS_TO` has no OBSERVED twin, so without this rule it fires a **confident `missing-observed`**: NEAT claims "cart declares a connection production never makes," which is by design, not a declared-vs-observed gap. On a code/config RCA that false positive steers the agent wrong, and the otel-demo / ITBench SRE scenarios lean on exactly this flag-gated fault-probe shape.

The hard part is that a dead-code probe and a **genuinely-broken real dependency** look identical at a glance (both declared, both unobserved), and the second is the signal this surface exists for (`cart ──▶ valkey-cart` when Valkey breaks: code declares it, runtime stops making it). `computeDivergences` separates them by a **three-part signature, all parts required**, and when it matches it **dampens** the finding rather than deleting it. A `missing-observed` on a `CONNECTS_TO` edge whose target is a `DatabaseNode` is a probe when:

1. **The host came from a hardcoded string literal**, not an env var or config key, read off `edge.evidence.hostSource === 'literal'`, the marker the recogniser stamps (ADR-205/207, [`provenance.md`](./provenance.md) §Required fields). A config/env-driven host (the deployment's real target) never matches.
2. **Production has never observed the host**, now or before. The target `DatabaseNode` carries no `discoveredVia` of `otel`/`merged` (which survives even after an OBSERVED edge is culled) and has no inbound OBSERVED/STALE edge. A host that was observed and went dark reads as ever-observed and is excluded.
3. **The same service is or was observed talking to another datastore of the same engine.** A real store of that kind stands in for it, so the extra literal is a dead alternate.

A matched probe keeps its divergence, but its `confidence` is clamped to `0.1` (`DEAD_CODE_PROBE_CONFIDENCE`) and its `reason`/`recommendation` are rewritten to name the dead-code / fault-probe reading. It sorts to the bottom and drops below any `minConfidence` filter, while a genuinely-suspicious dead declaration is still findable at low confidence (**dampen, don't delete**). The three parts are **conjunctive by design**: dropping any one would risk dampening a real never-observed dependency (a config-driven secondary store not exercised in the window, which part 1 protects; a literal observed then gone dark, part 2; the sole declared store with no observed sibling, part 3). This is a **signal-preserving refinement**, not a taxonomy change. The locked types and their weighting (§5a) are unchanged; a real broken-dependency `missing-observed` never matches the signature and keeps its full confidence.

### 5f. Symbol/field-grain divergence (ADR-215)

The five edge-grain types answer *"does a declared edge have an observed twin?"*. A whole class of code↔runtime disagreement never appears as a missing edge: the code declares access to a **field, attribute, method, or column the runtime object does not have**. The call the member sits behind is made and observed (the edge is present), but the access fails at runtime, recorded as an incident localized to the declaring `code.filepath`/`code.lineno`. The `products_list` case from the live PRAXIS bench is the exemplar: `recommendation` reads `cat_response.products_list` where the proto has `products`, so runtime raises `'ListProductsResponse' object has no attribute 'products_list'`. A textbook declared-vs-observed disagreement that the edge sets cannot surface, because no edge is missing.

`observed-symbol-mismatch` is the sixth type. It fuses an OBSERVED incident whose error content indicates a member mismatch with the EXTRACTED code location that declares the access, surfaced through `get_divergences` at the exact `file:line`. Its rules:

- **Sourced from the incident store, not the edge sets.** The signal lives in the OBSERVED error content, so `computeDivergences` reads it from `opts.incidents` (§4). Absent incidents ⇒ no symbol/field findings and an unchanged edge-grain result.
- **Classified on generic error *semantics*, never a language/framework/provider/field name** (the ADR-158 §6 invariant; `divergences.ts` is under the mechanical agnosticity scan). A closed, neutral set of categories (`SymbolMismatchKindSchema`) keys the detector: `missing-attribute`, `missing-field`, `missing-property`, `missing-column`, `undefined-method`. A new phrasing joins a category; a new language never gets a branch.
- **Located at the finest code node the incident fused to**: a `SymbolNode`, else a `FileNode`, else the owning service, with `source` and `target` both that node (mirroring the column locus), the accessed `symbol` when the message names it, and `location` the declaring `file:line`. It carries the fused `incidentId` + `errorMessage` and an `incidentCount` (repeated incidents of one mismatch collapse to one finding).
- **Provenance INFERRED, confidence `0.6`**: the stitch grade between the OBSERVED error and the EXTRACTED location. It ranks below the definitive (`1.0`) and structural edge divergences and above a dampened dead-code probe (§5e, `0.1`); the type-leadership tiebreak places it last so a same-confidence edge finding leads.

This is schema growth by successor ADR (§"The divergence types"), not a re-reading of the five: it adds one deliberate type at a grain the edge detectors do not reach. The categories are generic and closed, so it never becomes a per-language or per-error catalogue.

### 5g. Behavioral-failure divergence (ADR-220)

The five edge-triple types ask *"does a declared edge have an observed twin?"* and the symbol type (§5f) asks *"does the runtime shape match the declared access?"*. Neither reaches the case where a dependency the code declares **and** production observes has calls that **predominantly fail**. The edge is present (so not `missing-observed`, not `missing-extracted`), the access is fine (so not `observed-symbol-mismatch`), yet "the code declares this dependency and in production it fails every call" is the truest declared-intent-vs-observed-reality divergence there is. `observed-failing` is the seventh type. It surfaces at two loci and, like §5f, is graded INFERRED (`0.6`), the cross-layer join between the declared call and the observed failure.

- **Edge locus.** A declared+observed dependency edge whose observed error rate is over the threshold. Both provenances must be present: an observed-only failing edge is already the headline `missing-extracted` finding (and has no declared intent to diverge against), and a declared-only edge has no observed calls to fail, so neither is re-flagged. "Predominantly failing" is `errorCount / spanCount >= 0.5` over an edge with `spanCount >= 5` (`OBSERVED_FAILING_ERROR_RATE`, `OBSERVED_FAILING_MIN_SPANS`). Half is the defensible line between *degraded* (a working dependency erroring on a minority of calls, an SLO/alerting concern, not a divergence) and *broken* (the declared intent is not realized for most calls); the 5-span floor keeps a one-off or low-volume blip off the surface. `spanCount`/`errorCount`/`errorRate` ride on the finding as evidence, plus the edge's bounded last-error **`lastError`** exemplar when the edge recorded one (ADR-236): the rate says how much is failing, the exemplar says *what* (a timeout vs a deadlock vs a connection-refused), the first question a root-cause reading asks. It is read straight off `signal.lastError` on the observed edge, with no new computation, and is absent when the edge carried no exemplar. This holds the false-positive discipline: a healthy or flaky-but-working edge never trips 50%.

- **Incident locus.** A declared external call whose recorded incident indicates a transport/5xx failure, fused to the declaring `file:line` through the same locus machinery §5f uses (`symbolLocus`, ADR-215; recoverable from a stacktrace by ADR-216). This covers the wrong-host / connection-refused and deadline cases where the failing call mints no successful observed edge, so the signal lives only in the incident store. It is read from `opts.incidents` (§4), never re-fetched, so the function stays pure. Repeated incidents of one `(locus, family)` collapse to a single finding carrying the `incidentCount`.

**Classified on generic failure *semantics*, never a provider/framework/host/language name** (the ADR-158 §6 invariant, scanned). The failure kinds are a closed, neutral set (`ObservedFailureKindSchema`): `error-rate` (the edge locus), and the incident-locus transport families `connection-refused`, `deadline-exceeded`, `timeout`, `unavailable`, `server-error`. The transport families match cross-language semantics from the error text (a gRPC/status name such as `DEADLINE_EXCEEDED` or `UNAVAILABLE`, a POSIX errno such as `ECONNREFUSED`, `ETIMEDOUT` or `ECONNRESET`, and their plain-English equivalents), so a new phrasing joins a family and a new language never gets a branch. A 5xx is classified structurally off the incident's `httpStatusCode` (500 to 599), never a message substring; a 4xx is a client-side concern and is left out.

**Ranked below the definitive structural and symbol divergences.** At `0.6` it sorts beneath `version-mismatch`/`compat-violation` (1.0) and structural `missing-extracted`, and above a dampened dead-code probe (§5e, 0.1); the type-leadership tiebreak places it last, so at equal confidence a structural or symbol finding leads. The edge and incident loci are complementary readings (the failing edge as the caller sees it, and the declaring call site with the runtime's own reason), and each de-duplicates within itself. Schema growth by successor ADR, not a re-reading of the six; nothing on the other types changes.

### 5h. Flag-grain divergence (ADR-242)

A feature-flag store is a dependency the services call, and its flags are its grain the way columns are a table's: a `flag-store` InfraNode carrying a provenanced `flags` list ([`flag-grain.md`](./flag-grain.md)). `flag-mismatch` is the ninth type, the column-drift idea applied to flags, with one difference that earns it a type of its own: the fault is not a missing or extra member but a member whose *value* differs between declared and running. A flagged fault flips a flag and nothing else. The code, the edges and the deploy are unchanged, so every other detector is silent and the incident reads only as its symptom.

- **Both sides exact, node-local.** It compares the committed definition with the served one in canonical form, so a targeting-only change fires too. With no served definition, it compares an evaluation's variant, and only when the resolution was untargeted (`static`/`default`). Confidence `0.9`, like a stuck-rollout `deploy-mismatch`.
- **Lands where the symptom is.** One finding per service whose code holds the key as a literal (`source` = the service, `target` = the store), carrying that service's `readers` (`file:line`). A flag no code reads lands on the store alone.
- **Provider-neutral.** `divergences.ts` reads the grain; provider names live in `compat.json` and the reader table, never here (the ADR-158 §6 scan).
- **Rendered once.** `flagMismatchPhrase` (`incidents-render.ts`) is the line on the card, `neat divergences`, MCP `get_divergences` and the monitor stream.

### 5i. Config drift (ADR-265)

A fault can sit in one configuration value that has to agree with another on a different object: a Service selector widened onto a second workload's pods, a caller's `*_ADDR` pointing at a port its callee does not serve. Some never raise an incident (a caller stuck Pending never dials), so the check is graph-only and runs on every query. `config-mismatch` is the tenth type.

- **Kinds, closed** (`ConfigMismatchKindSchema`). `selector-overlap` (a selector covers more than one workload), `selector-empty` (it covers none while workloads run), `address-port` (a caller's address config names a port the callee does not expose: the Service `port` when the callee is reached through a Service, else its container ports and code-declared listen ports), `target-port` (a Service targetPort, defaulting to `port`, that no container of a selected workload declares; a named targetPort resolves against named container ports only).
- **No verdict.** The finding carries `field` and `evidence[]` (`role`, `value`, `location`, `provenance`), at least two sides. It never says which side is wrong; the reason and recommendation name both sides and leave the call to the reader. A policy-stated intent as a tiebreak is out of scope here.
- **Both sides or nothing.** Every comparison needs both values on the graph. A node without the field, a workload with no known ports, an address whose host resolves to no service, a loopback or IP host, a reference descriptor and a redacted value all stay silent.
- **Fields read.** The k8s substrate's `observedSpec` under the names in [`connectors.md`](./connectors.md) §10: `selector`, `selectsWorkloads` and `ports` on a `k8s-service` node, `containerPorts` on a workload node. Read where present: a workload's `observedSpec.containerEnv` (`NAME=value` descriptors, redacted like ADR-237's), a faulted workload's `observedDeployContext.containerEnv`, and on the ServiceNode `listenPorts` and `declaredEnv` (EXTRACTED, `file:line`).
- **Generic.** Address config is recognised by name convention (`*_ADDR`, `*_ADDRESS`, `*_HOST`, `*_HOSTNAME`, `*_URL`, `*_URI`, `*_ENDPOINT`, `*_PORT`), and a host resolves to a service by its first DNS label or an alias. The detector lives in `config-drift.ts`, pure like this module, and is under the ADR-158 §6 scan.
- **Locus.** `address-port`: `source` the caller, `target` the callee. Selector kinds: `source` the `k8s-service` node, `target` the service of the same name when there is one. `target-port`: `source` the Service, `target` the selected workload. Node scoping, and so the incident card's divergence field, resolves it from either end.
- **Rendered once.** `configMismatchPhrase` (`incidents-render.ts`) is the line on the card, `neat divergences`, MCP `get_divergences` and the monitor stream.

### 5j. STALE-at-onset locus and the silent-cause candidate (ADR-271)

The edge-triple detectors read a present twin as fused, so a declared dependency that **was** observed and **went quiet** would fall through: a STALE twin keeps its OBSERVED-format id, so plain `missing-observed` does not fire (the twin exists) and `observed-failing` ignores it (not live OBSERVED). "Declared, was running, stopped" is a real divergence. This does not grow a new type: `missing-observed` gains a **STALE-at-onset locus** beside its edge and column loci.

- **The finding.** A declared edge (EXTRACTED) whose only twin is STALE is reported as `missing-observed` carrying both the declared `extracted` edge and the `stale` twin. The `stale` twin is what tells a reader "went quiet" (its `lastObserved` is when the edge last served) from "never ran" (the plain edge locus, no `stale`). Confidence is the EXTRACTED edge's graded confidence, as on the never-observed locus, and it is not dampened. FrontierNode / ServerActionNode targets are excluded, as there.
- **Windowless, day-scale.** This surface has no incident window, so "went quiet" is the daemon's own STALE marking (ADR-033's staleness sweep). A severed path, a blocked network/DNS/policy change, or a dependency that stopped all surface here as a declared edge that quietly lost its traffic.

**The silent-cause candidate (`incidentLead`, ADR-264's lead).** The lead ranks only nodes that *emit* incidents, so a cause that emits nothing at itself (blocked traffic, a dependency that went down) would be absent from the candidate set and the card would lead with a downstream victim. `incidentLead` gains a candidate source: a declared node that emits no incident of its own, on which the failing victims depend through declared `CALLS`/`CONNECTS_TO` topology, and whose runtime signal went quiet **at onset**. An `IncidentLeadRow` for such a node carries `silent: true` and `dependents` (how many ranked victims declare a path to it), with `count`/`windowCount` 0.

- **Incident-grain clock.** The lead has a window, so "went quiet at onset" is the edge's `lastObserved` against that window, **not** the day-scale STALE marking. An edge blocked minutes ago during an incident is still OBSERVED with an old `lastObserved`, well short of the staleness threshold. A candidate has no live OBSERVED traffic in the window and last served within one window before it; a chronically-dead declared dependency does not lead.
- **The precision gate.** A silent node is a candidate only when a failing victim declares a path to it: "expected X, saw nothing, and everything failing depends on X." A quiet-but-unreached node (a scaled-to-zero job, a healthy idle service) is never surfaced; the gate is structural declared reachability, never a name list.
- **Ranked by the volume it explains.** Within ADR-264's onset classes, a silent candidate ranks by the summed in-window incident volume of the victims that depend on it, so it leads the symptoms it explains without leapfrogging unrelated faults. It interleaves by onset; it does not override the ranking.
- **Scope.** Ships the went-quiet signal on service nodes. A never-observed declared node (too noisy on a partly-instrumented system), a database-dependency silence, and a k8s replica/pod shortfall are deferred to a successor.
- **The number is the gate.** ADR-271 is Accepted only once the fix-set recall@3 / precision lift on the ABSENCE subset is reproduced; until then it stands Proposed, and this clause describes the shipped detector, not a settled verdict.

### 6. Allowlist amendments are explicit

This contract amends ADR-039 (nine→ten MCP tools) and ADR-050 (nine→ten CLI verbs). The amendments are recorded in ADR-060's "Amendments to prior contracts" section. The original ADRs stay frozen; the contract test scans include `get_divergences` / `neat divergences` in the allowlist.

### 7. Frontend integration is out of scope here

NEAT has no local dashboard (ADR-289). A UI that renders divergences reads them through the REST surface above; this contract does not bind it.

## Divergence is a built-in policy bundle (ADR-095)

Under the governance kernel, the divergence engine is expressed as a **standard, built-in policy bundle** — the five types shipped by default — rather than a separate primitive. `missing-observed` ("an EXTRACTED edge with no OBSERVED twin on the same `(source, target, type)`") is a `provenance` policy; `version-mismatch` / `compat-violation` are `compatibility` policies; structural cases are `structural` policies — all on the policy overlay ([`policy-overlay.md`](./policy-overlay.md), ADR-105). The policy engine is the general form; divergence is a bundle over it.

**The consumer surface is unchanged.** `get_divergences` (REST + MCP + CLI) stays a convenience view over the bundle's violations on *settled* provenance — the flag path — with the same shape, the same five types, the same weighting (§5a). What unifies underneath is the implementation: one evaluator ([`policy-evaluation.md`](./policy-evaluation.md), ADR-043) with a built-in bundle, not two engines. `computeDivergences` (`divergences.ts`) remains the read path and the bundle's view; the unification is that its checks become standard policies evaluated by the same machinery the gate uses.

This is re-expression, not new mechanism: the kernel's flag path (ADR-093) already makes "a settled edge violating a policy" the divergence output, so divergence-as-bundle is the same checks spoken in the policy vocabulary. New divergence types still require a successor ADR; they now arrive as bundle policies.

On main, divergences are computed only by `computeDivergences` (`packages/core/src/divergences.ts:1367`, with `config-drift.ts`); `packages/core/src/policy.ts` holds no built-in divergence bundle, and the policy evaluator does not produce divergence types.

## Authority

- **Schema:** `packages/types/src/divergence.ts`
- **Computation:** `packages/core/src/divergences.ts`, pure; the config-drift pass (§5i) in `packages/core/src/config-drift.ts`, same purity
- **REST surface:** `packages/core/src/api.ts`, `GET /graph/divergences`, dual-mounted per ADR-026
- **MCP surface:** `packages/mcp/src/tools/navigation.ts` (`get_divergences`), routed through the REST client
- **CLI surface:** `packages/core/src/cli.ts` + `packages/core/src/cli-client.ts`

## Enforcement (ADR-066 additions)

Live assertions in the `Divergence query (ADR-060)` describe block of `contracts.test.ts`:

- `missing-extracted` orders ahead of `missing-observed` at the same confidence grade.
- `missing-observed` rows whose EXTRACTED edge graded below the precision floor never enter the graph, and therefore never appear in `computeDivergences` output.
- `/graph/divergences` returns `DivergenceResultSchema` on snapshot-load (graph reconstructed from `graph.json`), zero-result (no divergences detected), and live-state paths, at both mount points.

## Enforcement (ADR-060 baseline)

Live assertions in the same block:

- `DivergenceSchema` exists in `@neat.is/types` as a discriminated union over ten variants; each variant parses cleanly with valid fixture data.
- `DivergenceResultSchema` exists and validates the wrapped result shape.
- `GET /graph/divergences` is registered and dual-mounted per ADR-026 (both `/graph/divergences` and `/projects/:project/graph/divergences`).
- `get_divergences` is registered through the `@neat.is/types` manifest (amends the ADR-039 allowlist scan; manifest-driven per ADR-091).
- `neat divergences` is registered as the tenth CLI verb (amends the ADR-050 allowlist scan).
- For each divergence type: a fixture graph triggers the type; the query returns the expected divergence with correct discriminator + schema fields.
- Read-only: `divergences.ts` contains no graph mutation calls (mutation-authority scan extended to cover this file).
- Filtering: `?type=`, `?minConfidence=`, `?node=` each narrow the result correctly.
- Default sort: results returned in `confidence` descending.

Full rationale: [ADR-060](../decisions.md#adr-060--get_divergences---the-thesis-surface).
