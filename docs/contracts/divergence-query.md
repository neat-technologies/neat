---
name: divergence-query
description: The thesis surface. get_divergences as a first-class graph operation across REST, MCP, CLI. Edge-grain divergence types plus symbol/field-grain (ADR-215), read-only, derived (not persisted). Amends ADR-039 + ADR-050 locked allowlists.
governs:
  - "packages/types/src/divergence.ts"
  - "packages/core/src/divergences.ts"
  - "packages/core/src/config-drift.ts"
  - "packages/core/src/declared-use.ts"
  - "packages/core/src/api.ts"
  - "packages/core/src/cli.ts"
  - "packages/core/src/cli-client.ts"
  - "packages/mcp/src/index.ts"
adr: [ADR-060, ADR-066, ADR-115, ADR-119, ADR-125, ADR-029, ADR-039, ADR-050, ADR-027, ADR-061, ADR-095, ADR-213, ADR-215, ADR-216, ADR-220, ADR-236, ADR-242, ADR-265, ADR-297, ADR-301, ADR-304, ADR-310]
enforcement: [lint, breaker, review]
---

# Divergence query contract

The synthesis. Every layer in the v0.2.x sequence was building toward this query, and we waited until the end to string it all together. The data layer locked. Static extraction locked. OTel ingest locked. The coexistence rule kept EXTRACTED and OBSERVED legible as separate edges. Traversal walked them. MCP, REST, and CLI surfaces exposed each piece. ADR-027 named the thesis — *"MVP success = closing a real PR on an open-source codebase, where the OBSERVED layer was load-bearing."*

This contract is the one query that says *"here is where what the code claims and what production observes don't match,"* sorted, recommended, ready for the operator to act on.

## Why this is its own contract

`get_divergences` could have been one more tool added to ADR-039's MCP surface and ADR-050's CLI surface as a quiet sub-bullet. It isn't, because:

1. It amends two locked allowlists (ADR-039 nine→ten, ADR-050 nine→ten). The amendments are explicit, not quiet drift.
2. It introduces a new schema (`Divergence`) with five variants — schema growth that warrants its own surface in `@neat.is/types`.
3. The compute logic (`packages/core/src/divergences.ts`) is its own module, with its own rules per divergence type.
4. The thesis-surface framing is itself binding: future contributors should know this query is what NEAT is *for*, not just one read endpoint among many.

## The divergence types (locked)

Computed against the live graph at request time. No persistence; pure derivation. New types require a successor ADR.

| Type | Detection | Confidence |
|---|---|---|
| `missing-observed` | EXTRACTED edge exists; no live OBSERVED edge for the same `(source, target, edgeType)` triple — **or** its only twin has gone STALE (the STALE-at-onset locus, ADR-271, §5j), reported with the `stale` twin so "went quiet" reads apart from "never ran" | weighted by the EXTRACTED edge's graded confidence (ADR-066) |
| `missing-extracted` | OBSERVED edge exists; no EXTRACTED edge for the same triple | cascaded from the OBSERVED edge's graded confidence (ADR-066) |
| `version-mismatch` | ServiceNode has declared dependency version; OBSERVED edge, from the service or a file it `CONTAINS`, to a DatabaseNode (or similar) with incompatible engineVersion per compat.json (§5l) | `1.0` (compat rule definitive) |
| `host-mismatch` | EXTRACTED CONFIGURED_BY edge points at a config declaring host X; OBSERVED CONNECTS_TO target's host is Y | cascaded from CONNECTS_TO confidence |
| `compat-violation` | Any compat.json rule fires against an OBSERVED edge, from the service or a file it `CONTAINS` (broader than version mismatch, §5l) | rule-determined |
| `observed-symbol-mismatch` | An OBSERVED incident whose error content names a missing member (field/attribute/method/column), fused to the EXTRACTED code location declaring the access (ADR-215) — a symbol/field-grain disagreement that never appears as a missing edge | `0.6` (INFERRED stitch) |
| `observed-failing` | A declared dependency production *observes failing* (ADR-220): a declared+observed edge whose observed error rate is over the threshold, or a declared external call whose incident shows a transport/5xx failure fused to the declaring code — declared-and-observed-but-broken, which is neither a missing edge nor a member mismatch | `0.6` (INFERRED join) |
| `deploy-mismatch` | A k8s workload's manifest declares an image the running pods do not report (ADR-225): `declaredImage` (EXTRACTED, from `extract/infra/k8s.ts`) ≠ `observedImage` (OBSERVED, stamped by the k8s reader) on one `service:<name>` node. Direction-aware (ADR-246), read from the tags: running image **older** than declared is the *stuck rollout* (the deploy did not take, the service is up on the old image, no incident fires); running image **newer** than declared is the cluster *ahead of the manifest* (a stale checkout / out-of-band change — a real but benign drift, dampened); non-comparable tags leave the direction undetermined. `kind: 'image'` today; `kind: 'replicas'` is reserved | `0.9` stuck rollout · `0.1` running-ahead (dampened, §5e) · `0.6` undetermined |
| `flag-mismatch` | A feature flag running in a state nobody committed (ADR-242, §5h): on a `flag-store` InfraNode's flag grain, the committed definition (EXTRACTED, from the flag file) differs from the one the store is serving (OBSERVED, from its sync reader), or, with no served definition, an untargeted evaluation resolved a variant other than the committed default. Lands on each service whose code reads the key, so that service's incident card names the flag | `0.9` (both sides exact facts) |
| `config-mismatch` | Two configuration values that have to agree and don't (ADR-265, §5i): a Service selector covering more than one workload or none while workloads run, a caller's address config naming a port its callee does not expose, a Service targetPort no selected container declares. No verdict: every side is listed as evidence with its location and provenance | `0.8` address-port · `0.7` selector · `0.6` target-port |
| `spec-unimplemented` | An OpenAPI operation (ADR-297, §5k) that no RouteNode, EXTRACTED or OBSERVED, matches | `0.8` when the service has an EXTRACTED RouteNode · `0.3` when it has none |
| `spec-undeclared` | A RouteNode, in a service whose spec an `openapi` policy rule names, that matches no operation (§5k) | `0.9` when the route is OBSERVED · `0.7` EXTRACTED only |
| `spec-violated` | An OBSERVED route edge carrying a response status code below 500 that the matched operation doesn't declare by exact code, range or `default` (§5k) | `0.9` (both sides exact facts) |

The five edge-grain types were the original locked set; `observed-symbol-mismatch` is the sixth, added at symbol/field grain by its successor ADR-215 (§5f); `observed-failing` is the seventh, added by ADR-220 (§5g) for a declared dependency observed failing; `deploy-mismatch` is the eighth, added by ADR-225 for the k8s deployment substrate: a node-local declared-vs-observed image compare on the service node, the stuck rollout an outage reader can't see, direction-aware per ADR-246 so it narrates a stuck rollout only when the running image is older than the manifest and dampens the cluster-ahead-of-manifest case; `flag-mismatch` is the ninth, added by ADR-242 at the flag grain (§5h); `config-mismatch` is the tenth, added by ADR-265 for two configuration values that have to agree (§5i). `spec-unimplemented`, `spec-undeclared` and `spec-violated` are the eleventh to thirteenth, added by ADR-297 for an OpenAPI spec checked against the routes the code declares and production serves (§5k); they landed with the first #1920 code PR, and `DivergenceTypeSchema` on main has thirteen values (packages/types/src/divergence.ts:412). The taxonomy does not grow a new type for schema-grain drift (ADR-157 §4). `missing-observed` and `missing-extracted` gain a **column-grain locus** alongside their edge locus: for a `sql-table` node carrying both declared and observed columns, a declared-only column is `missing-observed` and an observed-only column is `missing-extracted`, reported at column grain (`orders.total`) through the same `get_divergences`. A column present on both sides is fused, not drift; a node with only one side present emits nothing: no drift claim without both a declared and an observed column on the table (the ADR-141 fusion discipline). This is the same semantics the edge-triple detectors run, computed over the declared and observed column sets on one node, so every surface that already renders these two reasons renders column drift with no new type. `missing-observed` also gains a **STALE-at-onset locus** (ADR-271, §5j): a declared edge whose only twin has gone quiet keeps its OBSERVED-format id, so it never read as a missing edge, yet "declared, was running, stopped" is a real declared-vs-observed divergence that was falling through, reported as `missing-observed` carrying the `stale` twin beside the `extracted` edge, again no new type.

## Result shape

```ts
DivergenceResult = {
  divergences: Divergence[]      // sorted by confidence desc
  totalAffected: number          // === divergences.length
  computedAt: string             // ISO8601
  observedEdges?: number         // OBSERVED edges in the graph when computed (#1528)
}

Divergence = (one of seven variants, discriminated by `type`)
```

On main, `DivergenceSchema` is a union of thirteen variants (`packages/types/src/divergence.ts:372`).

Each `Divergence` carries `source`, `target`, `confidence`, `reason` (human-readable), `recommendation` (human-readable, what to do about it). The type-specific variants carry additional fields (`extracted` edge, `observed` edge, `extractedVersion`, etc.); at column grain (ADR-157 §4) the two `missing-*` variants carry `table` + `column` in place of the edge fields, with `source` and `target` both the `sql-table` node id so node scoping still resolves them, and consumers branch on which locus is present (`'column' in d`). At symbol/field grain (ADR-215 §5f) the `observed-symbol-mismatch` variant carries `mismatchKind`, the accessed `symbol`, the declaring `location` (`file:line`), a `provenance`, and the fused `incidentId` + `errorMessage`, with `source` and `target` both the code node. The `observed-failing` variant (ADR-220 §5g) carries a `failureKind`, a `provenance`, and one of two loci: the **edge locus** (`edgeType` + the `observed` edge + `spanCount`/`errorCount`/`errorRate`, `source`/`target` the edge endpoints) or the **incident locus** (`location`, `incidentId`, `errorMessage`, `incidentCount`, `httpStatusCode`, `source`/`target` both the code node); consumers branch on which is present (`'observed' in d`, or the presence of `edgeType`). On the STALE-at-onset locus (ADR-271 §5j) the `missing-observed` variant additionally carries the `stale` twin — the transitioned OBSERVED→STALE edge, keeping its `lastObserved` — beside the `extracted` edge; its presence distinguishes a went-quiet dependency from a never-run one (`'stale' in d`).

### Staged proposals (ADR-310)

`DivergenceResultSchema` gains an optional `staged` list: the Sniper and Recon proposals (FRONTIER edges with a `proposal`, [`provenance.md`](./provenance.md)) that touch a node a returned divergence names. Each item gives the edge id, type, source, target, `proposer`, `runId`, `candidateId` and `pr`. A staged edge never creates, removes or changes a divergence. FRONTIER is outside the settled graph the detectors compare, and the list sits beside the divergences, not among them. Absent when nothing is staged.

## Three surfaces, one query

### REST

```
GET /graph/divergences
GET /projects/:project/graph/divergences
```

Query params: `type=missing-observed,missing-extracted`, `minConfidence=0.6`, `node=service:checkout`.

Returns `DivergenceResult`. JSON error envelope per ADR-040.

### MCP tool

`get_divergences` — **tenth tool**, amends ADR-039's locked allowlist of nine. Tool description (binding documentation per ADR-039):

> *"Returns places where what the code declares (EXTRACTED) doesn't match what production observed (OBSERVED). The single most NEAT-shaped query — the one that justifies the whole graph. Use when the user asks 'is anything weird?' or 'what does production do that the code doesn't?' or 'find me a bug' on an unfamiliar codebase. Returns divergences ranked by confidence × severity. Prefer this over `get_root_cause` when no specific node is failing."*

On main, the tool is defined in `packages/mcp/src/tools/navigation.ts:868` with a different description: "Where do the code and what's actually running disagree? Return ranked divergences between declared code/config and observed behavior: missing edges, version or host mismatches, compatibility violations, symbol/field mismatches, and observed failures. Each carries confidence and severity; use it for a broad audit before choosing a specific failing node."

Three-part response per ADR-039: NL summary + structured `DivergenceResult` + footer (`confidence: <max> · provenance: composite (EXTRACTED + OBSERVED)`).

### CLI verb

`neat divergences` — **tenth verb**, amends ADR-050's locked allowlist of nine. Flags:

- `--type <type[,type]>` — filter by type
- `--min-confidence <float>` — filter by minimum confidence (0.0-1.0)
- `--node <id>`: scope to divergences involving a specific node; a service scope also covers the files it owns (file-awareness §2), so `service:svc` returns the divergences on `file:svc:*` too (#1971)
- `--json` — machine-readable output per ADR-050 rule 3
- `--project <name>` — project scoping per ADR-026

Default human output: prose summary + plain-text table of divergences sorted by confidence + provenance footer.

## Binding rules

### 1. Read-only

`get_divergences` observes; it does not mutate. No "acknowledge", "dismiss", "snooze" — divergences are derived from the graph; fix the graph (close the EXTRACTED gap, etc.) and they disappear.

### 2. Derived, not persisted

No `divergences.ndjson` sidecar. Each query computes fresh against the live graph. If the user wants history, they diff snapshots (the existing ADR-041 mechanism handles this).

### 3. Schema lives in `@neat.is/types`

`DivergenceSchema` (the discriminated union) and `DivergenceResultSchema` are exported from `@neat.is/types`. Consumers validate query results at the boundary. Schema growth per ADR-031 — `schema-snapshot.test.ts` catches the addition.

### 4. Computation is pure

`packages/core/src/divergences.ts` exports `computeDivergences(graph: NeatGraph, opts?: DivergenceQueryOpts): DivergenceResult`. Pure function: no I/O, no mutation, no async. Operates on the in-memory graph reference and, for symbol/field-grain divergence (§5f, ADR-215), on an in-memory `opts.incidents` array the caller supplies. The array is data, not a side effect: the read of the append-only incident sidecar stays at the call site (the REST handler, the CLI summary, `neat ask`), so the function stays pure and synchronous. Omitting `incidents` (or passing an empty array) leaves the edge-grain result byte-identical: the symbol/field pass simply contributes nothing. The OpenAPI pass (§5k, ADR-297) reads the parsed operations the same way, from an in-memory `opts.specs` the caller supplies from the project's policy sources; omitting it leaves the result byte-identical.

On main, `opts.specs` is a `SpecCoverage[]`: each named spec's parsed operations, the rule's `service` if it names one, and the rule's `checks` (packages/core/src/spec-divergences.ts:36, packages/core/src/divergences.ts:83). `GET /graph/divergences` passes it (packages/core/src/api.ts:1067, from `specCoverageFor`, packages/core/src/api.ts:2810); on a hosted project each entry also names its `repo` (packages/core/src/spec-divergences.ts:45); the CLI summary, `neat ask`, the incident card, the findings ledger and the gate pass none.

### 5. Sorted by confidence; OBSERVED-led ties

Default order is `confidence` descending. When confidence ties, `missing-extracted` orders ahead of `missing-observed` so the OBSERVED-led finding leads at the same confidence (ADR-066 §4). Consumer can re-sort.

### 5a. Weighting (ADR-066)

The five divergence types are not symmetric peers. `missing-extracted` is the headline finding type — OBSERVED found an edge that static analysis missed, and that gap is exactly what NEAT's thesis surface exists to surface. `missing-observed` is weighted by the EXTRACTED edge's graded confidence; sub-floor heuristic candidates never enter the graph in the first place (per the static-extraction contract's precision floor), so what surfaces is backed by structural, verified-call-site, or url-literal-service-target evidence — the last being a scheme-qualified URL literal that resolves to a registered service, the declared-HTTP-dependency case (§5 of the static-extraction contract, [ADR-115](../decisions.md#adr-115--url-literal-service-target-grade--infra-connects_to-extraction-amends-adr-066--adr-032)) that lets a declared-but-never-driven upstream surface. `version-mismatch`, `host-mismatch`, and `compat-violation` retain their existing weighting because both sides are specific about a versioned or hostname-identified entity.

### 5b. Envelope (ADR-061)

`/graph/divergences` is a structured-result endpoint per ADR-061 §2 b — it returns the documented `DivergenceResultSchema` shape (`{ divergences, totalAffected, computedAt, observedEdges }`) on snapshot-load, zero-result, and live-state paths at both mount points (default + project-scoped). No `null`, no bare values. The contract scan asserts the shape end-to-end.

**No telemetry is said out loud (#1528).** `observedEdges` is the count of OBSERVED edges in the graph when the result was computed. At 0, NEAT has received no runtime telemetry for the project, so every `missing-observed` means "not seen yet", never "production never runs it". The CLI verb and the MCP tool then lead with that sentence, drop the "between code and production" framing, and give the footer provenance as `EXTRACTED only (0 OBSERVED edges)` instead of `composite (EXTRACTED + OBSERVED)`. An empty result at 0 says only the declared view was checked. A result from an older daemon (no `observedEdges`) reads as before.

### 5c. Route-grained comparison (ADR-119)

Static extraction now reaches route grain: the HTTP client↔route matcher mints a `file ──CALLS──▶ route` EXTRACTED edge whose target is a `RouteNode` at `(method, path-template)` grain (see [`static-extraction.md`](./static-extraction.md), ADR-119). Because that RouteNode is the same node an OBSERVED server-span edge lands on (issue #576), the `missing-observed` / `missing-extracted` pair compares a declared client↔route call against its observed twin at route grain — sharper than the service-grained comparison a host-only edge allows. This is the file-awareness §7 "shared grain" principle applied one level finer: same triple `(source, target, type)`, now with a route as the target. The five divergence types and their weighting (§5a) are unchanged — a route-grained edge is an ordinary EXTRACTED CALLS edge to the query; what changes is how precisely the target names the thing both sides are talking about.

### 5c-1. A table is compared at the service (#2684)

A SQL table is named in one file and read from another: a query module holds the SQL, and production's call site may be a third file, or unknown. A query through a connection pool starts once the pool hands out a connection, so its span often carries no call site and its OBSERVED edge starts at the service. Compared file by file, one access is then two findings: `missing-observed` on the file and `missing-extracted` on the service.

So the two are one access when the service's running code reaches the place that names the table, in its own files as in a package's (section 5c-2). A table that only a script or a seed file of the service names is not explained by it, and both findings stay.

**A statement confirms; it doesn't accuse (#2684).** A `sql-table` edge read from SQL text handed to a Node client carries `evidence.confirmsOnly`. Such an edge answers "does the code use this table", so it settles a `missing-extracted` when the running code reaches it. It isn't reported as `missing-observed` while no service that reaches it has been seen calling the table: a code base names many more statements than one day's traffic runs, and each would outrank the findings that matter. Once one has, and that traffic goes STALE, it is reported as any declared edge is.

**Its columns confirm too (#2716).** A query names the columns it uses, which isn't the table's schema, so a column only statements name is never `missing-observed`. The edge keeps them as `evidence.namedColumns`, and they answer one question: does the code use this column. So for a column production touched and no schema declares:

- **A statement that names it settles it**, when the code of a service seen calling the table reaches that statement. A script's statement doesn't.
- **No statement names it: `missing-extracted`.** An old deployment may still use it, or another program. NEAT speaks only for the statements it can follow, and the finding says so.
- **NEAT can't tell, and says so** (`cannotTell: true`, with the reason), when one of those statements reads every column (`SELECT *`, an `INSERT` with no column list), when one can't be read in full (`evidence.columnsUnread`: part of the text is put together as it runs), when code uses the table in a way that names no columns to NEAT (a query builder), or when the only statement naming it is in code NEAT can't tell is what runs (`evidence.perhapsReachedFrom`).
- **A word of SQL is a name only when it's written as one.** `date`, `interval` and `first` are columns in some tables and part of the language everywhere. Quoted, or with its table or alias in front (`o.date`), such a word names the column and settles it. Standing bare it does neither: the edge keeps it as `evidence.perhapsColumns`, and the finding says NEAT can't tell, with or without a schema. The same goes for any bare word that doesn't stand where a column can, so a word missing from the list isn't read as a name.

Where a schema does declare the table's columns, a column it lacks is reported as before unless a statement names it. An unread statement doesn't soften that finding, since the schema still says what the table has.

With no schema and no statement known to run, the table says nothing about columns; when NEAT can't tell whether any of that code runs, the finding on the table says it once (section 5c-1a).

**A column the code stopped naming (#2743).** An observed column keeps when production last used it (`lastObserved`), and when a code read stopped naming it (`unnamedSince`). Renaming a column in the code isn't a finding once production has moved on too. A deploy comes after its commit, so one of these holds for a column nothing names any more:

- **Settled**, when every service seen calling the table has gone on calling it for a day past both dates, and none of that traffic used the column. A day, so a daily job is seen.
- **NEAT can't tell yet** (`cannotTell: true`), when production hasn't used the column since the code stopped naming it, and that day of traffic isn't there yet. Silence from a service isn't evidence, so a service that's down, or that seldom reads the table, settles nothing however long it takes. The finding names the services it's waiting for.
- **`missing-extracted`**, when production used it after the code stopped naming it. The finding says since when.

A name the code only had as a bare word of SQL (`SELECT date`) counts as named here: once the word is gone and production has stopped too, nothing is left to report. A warning that comes back whenever the column is really used is better than one that never goes away.

Production going quiet settles nothing by itself: a column NEAT never saw the code name stays reported. A column recorded before these dates existed has no `lastObserved`, so NEAT says it can't tell until production uses it again. If a settled column is used again, it's reported again.

**The limit.** A file whose query never runs isn't reported while another part of the same service reads the same table.

### 5c-1a. When a warning goes away

A `missing-extracted` or `missing-observed` finding goes away only when NEAT can show that the running service's own code explains it. When it can't tell, it keeps the finding, or reports one that says it can't tell. It never drops a finding because an explanation is possible.

For a `sql-table`, NEAT can't tell when code of the service names the table and nothing in the repo says where the service starts (`evidence.perhapsReachedFrom`, static-extraction.md, "Which services reach a table"). Production's call is then reported as `missing-extracted` with `cannotTell: true` and that reason, and the declared side isn't reported beside it: one finding says it. No reader words it as missing from the code.

### 5c-2. A table declared in a package the service imports (#2691)

An app often keeps its tables and queries in a shared workspace package. The query runs inside the app, so its OBSERVED edge starts at the app, while the declared edge starts at the package's file. Compared by source, one access is then two findings: `missing-extracted` on the app and `missing-observed` on the package.

So when a service is observed calling a `sql-table`, and the declared edge says the service's running code reaches the place that names the table (`evidence.reachedFrom`, static-extraction.md, "Which services reach a table"), neither is reported. Only the comparison changes: the edges keep their own sources.

- **By name, not by file.** An app that imports `users` from a package doesn't explain a call to `orders`, whether the two tables share an index file or a file. Both findings on `orders` stay.
- **From where the service starts.** A table only a script, a seed or a test names is not explained by it.
- **Each environment on its own.** A live call speaks for one that went quiet only in the same environment. When production stopped calling the table and staging still does, the declared side is reported. A quiet call that names no environment is settled by a live one in a named environment only when that one took over from it, by §5j's rule (`settlesQuietCall`).
- **Traffic that went quiet.** A STALE edge still isn't `missing-extracted` when the code reaches the table: the code holds it, whether or not production calls it today. The declared side is reported, as it isn't called any more.

### 5d. OBSERVED-only nodes are excluded from `missing-extracted` (ADR-125)

`missing-extracted` fires when an OBSERVED edge has no EXTRACTED twin on the same `(source, target, type)`. That is the right signal for a CALLS-family edge whose target is a durably-declared artifact — a service, a route, a database — where a static twin *could* exist and its absence is the finding. It is the wrong signal when the **target node is OBSERVED-only by design**: a node that is minted from a span and has no static producer at all can never have an EXTRACTED twin, so flagging its edge as `missing-extracted` reports a gap that no code change could ever close — noise, not signal.

`computeDivergences` therefore suppresses `missing-extracted` when the target is such a node. Two exclusions exist, both keyed on the target so the intent is legible at the point of decision:

Beyond the three listed below, one more is keyed on the source (ADR-301): `missing-extracted` is suppressed when the edge's source is a **platform-sourced `WorkflowNode`**, one with no `file` (a HubSpot workflow read from its API). Its edges, such as `workflow ──DEPENDS_ON──▶ hubspot-object`, have no static producer, so an EXTRACTED twin can never exist.

On main, the three cases listed below are all applied (`packages/core/src/divergences.ts:276`, `:280`, `:338`). `missing-observed` also skips FrontierNode and ServerActionNode targets and compares only `CALLS`, `CONNECTS_TO`, `PUBLISHES_TO` and `CONSUMES_FROM` edges (`packages/core/src/divergences.ts:259`).

- **`CONTAINS` edge type** — structural ownership (service → file / operation / method), never a declared-vs-observed relationship (file-awareness.md §2).
- **`WebSocketChannelNode` target** — a WebSocket channel is minted OBSERVED-only from the HTTP upgrade span (ADR-125, [otel-ingest.md](./otel-ingest.md)); its edge reuses `CONNECTS_TO`, which is in the observable allowlist, so without this exclusion an OBSERVED-only `service ──CONNECTS_TO──▶ ws-channel` would flag a spurious `missing-extracted`.
- **`SymbolNode` endpoint** — a symbol-grained *edge* (static heritage, or a symbol→symbol EXTRACTED `CALLS` from ADR-158 §3) lives one grain below the file/service grain this query compares (file-awareness.md §7 — compare at the shared grain), and a static intra-process symbol call has no boundary-observed twin by construction (observed CALLS are boundary-grained, ADR-158 §5). Comparing them here would report every declared heritage link and every static call as a spurious `missing-observed`. This edge-bucket exclusion stands independently of §5f: symbol/field-grain divergence (ADR-215) is surfaced from the incident store, not by comparing symbol edge buckets, so it does not reopen this exclusion — a symbol→symbol edge with no observed twin still stays out of this surface.

  **A call production makes from a named function is compared at its file (#2701).** A span whose call site resolves to a function gives an OBSERVED edge that starts at the function's `SymbolNode`. When such an edge, live or STALE, ends at anything but a `SymbolNode`, `missing-extracted` and `missing-observed` read it as starting at the function's file, or at the service for a database or flag store, as for any file. So a table, a provider or a database that production calls and the code doesn't name is reported whether or not the span names the function. Calls to one target from several functions of a file are one finding, and a live call speaks for those that went quiet in the same environment (§5j). `observed-failing` (§5g) still reads each function's edge on its own, and the edges in the graph don't move.

  The one symbol source this exclusion doesn't cover is a `workflow-step` that carries `crmAccess` (ADR-304), on its edge to a node that isn't a symbol: a HubSpot step's `CALLS` to the object it reads or writes. That call leaves the workflow, and the n8n connector observes it per run (connectors.md section 15), so its OBSERVED twin can exist and both `missing-*` types compare it. Step-to-step edges stay excluded.

All three are **signal-preserving, not signal-hiding**: there is no static edge that *should* exist (or the comparison belongs at a grain this pass does not yet cover), so suppressing the finding removes a false positive without hiding a real gap. Adding a future OBSERVED-only node type — or wiring symbol-grain divergence — is the moment to revisit these exclusions; the allowlist stays deliberate.

### 5d-1. What the code can't tell is not a divergence (#2670)

Section 5c-1a holds here: a finding goes away only when the service's own code explains it, and otherwise stays or says that NEAT can't tell.

Every rule above compares a declared fact with an observed one. An address read from the environment, or held inside a provider's SDK, is not a declared fact: the code says the service uses the database or the provider, and not where it is. Production then supplies the address. While there is one such address, it completes what the code said and contradicts nothing, so no divergence is reported. From the second on, the code can't explain them all. The OBSERVED edge stays in the graph, where every other query reads it.

What a service uses is read from its own manifest (`ServiceNode.dependencies`, production dependencies only), and from the manifests of the workspace packages it depends on.

- **A database.** `missing-extracted` on a `DatabaseNode` is not reported when the service has a client for that engine and the code gives no address for that engine. Which package is a client of which engine is data: `dataClients` and the driver `pairs` in `compat.json`. A Prisma schema, Drizzle config or Knex config that names the engine counts the same way.
- **More than one.** The code explains one database of an engine, not two. Once a service has reached a second address of that engine in the same environment, `missing-extracted` is reported on every one of them, with `cannotTell: true` and a reason that lists the addresses and says that NEAT can't tell which one the code means. A read replica and a pooled address of the same database look like a second one, and the reason says so. No reader words such a finding as missing from the code.
  - Each environment the address was reached in is checked. One that is alone in staging and the second in production is reported, for production.
  - An address reached before and quiet now (STALE) counts: a service that moved to the wrong database has one of each.
  - Two addresses a provider gives the same customer, such as its direct and its pooled one (`tenantHosts` in `compat.json`), are one. Evidence that names no environment counts in every one.
  - The same holds for a provider's customer addresses, when the code names none.
- **A provider.** `missing-extracted` on a `FrontierNode` is not reported when the service depends on an SDK that owns that host. Which SDK owns which hosts is data: `providerHosts` and `dataClientCalls` in `compat.json`, matched on whole host labels.
- **A provider that gives each customer an address of its own** (`abcdefgh.supabase.co`, `acme.eu.auth0.com`). The code may say which one. When any code in the project names such an address of the provider, production calling another one is reported, from whichever service it calls: one part of the system says where the provider is, and another part went elsewhere. It is silent when the code names no address of that provider and production calls one, and when production calls one the code names. Which domains give each customer an address, and which hosts an SDK derives from it, is data: `tenantHosts` in `compat.json`.
  - Extraction records the addresses on the file that names them (`FileNode.providerHosts`). Only a whole string literal counts, or a URL's literal start. A test file, a link in a page, and the fallback beside an environment variable (`process.env.URL ?? 'https://…'`) don't count: the last says the address comes from the environment.
  - Only the host is kept, never the rest of a connection string.
  - A client the code builds on such an address and the host production called are one provider under two nodes, so `missing-observed` isn't reported on the first once the same service called the second.
- **A stand-in host is not an address.** When a schema or config names an engine but its url is an unresolved environment variable, extraction keys the database on a stand-in such as `postgresql-prisma`. No rule reads that as an address the code gave: `host-mismatch` never compares it with a real host, and `missing-observed` isn't reported on it once production reaches a database of that engine from the same service. Before that, `missing-observed` stands.

**What is still reported:**

- a database whose engine the service has no client for;
- a host no SDK of the service owns, known provider or not (the withdrawn #981 stands: an undeclared peer is the finding);
- a database at a different address from the one the code gives for that engine;
- a provider's customer address other than the ones the code names;
- a client that is only a development dependency, which production isn't expected to use.

**The limit.** A client in the manifest counts as one the service uses, its own or through a workspace package it depends on, even where no running code loads it. And when the address isn't in the code, a service pointed at the wrong database of the right engine looks the same as one pointed at the right one. NEAT can't tell them apart from the code, so it doesn't claim to. The same holds where the host doesn't say which customer is called: Neon's HTTP driver calls `api.<region>.aws.neon.tech` for every project in a region, so two projects in one region look the same and two regions don't.

**When such a call fails.** An outage is not a disagreement between the code and production (recon-oracles.md), so an undeclared address adds no finding to the edge locus of §5g, which still needs both provenances. The failure is in the incident store, where `investigate` and the incident card read it. An incident with no `missing-extracted` to ride is read by the incident locus of §5g, as it already is for a call made from a named function.

### 5e. Dead-code / flag-gated datastore probes are dampened, not surfaced (ADR-213)

A hardcoded fault-injection or flag-gated datastore declaration — the otel-demo cart's `new ValkeyCartStore(..., "badhost:1234")` beside its real env-configured `valkey-cart` — is dead code that never connects. Its EXTRACTED `CONNECTS_TO` has no OBSERVED twin, so without this rule it fires a **confident `missing-observed`**: NEAT claims "cart declares a connection production never makes," which is by design, not a declared-vs-observed gap. On a code/config RCA that false positive steers the agent wrong, and the otel-demo / ITBench SRE scenarios lean on exactly this flag-gated fault-probe shape.

The hard part is that a dead-code probe and a **genuinely-broken real dependency** look identical at a glance — both are declared and both are unobserved — and the second is the signal this surface exists for (`cart ──▶ valkey-cart` when Valkey breaks: code declares it, runtime stops making it). `computeDivergences` separates them by a **three-part signature, all parts required**, and when it matches it **dampens** the finding rather than deleting it. A `missing-observed` on a `CONNECTS_TO` edge whose target is a `DatabaseNode` is a probe when:

1. **The host came from a hardcoded string literal**, not an env var / config key — read off `edge.evidence.hostSource === 'literal'`, the marker the recogniser stamps (ADR-205/207, [`provenance.md`](./provenance.md) §Required fields). A config/env-driven host — the deployment's real target — never matches.
2. **Production has never observed the host**, now or before — the target `DatabaseNode` carries no `discoveredVia` of `otel`/`merged` (which survives even after an OBSERVED edge is culled) and has no inbound OBSERVED/STALE edge. A host that was observed and went dark reads as ever-observed and is excluded.
3. **The same service is or was observed talking to another datastore of the same engine** — a real store of that kind stands in for it, so the extra literal is a dead alternate.

A matched probe keeps its divergence but its `confidence` is clamped to `0.1` and its `reason`/`recommendation` are rewritten to name the dead-code / fault-probe reading, so it sorts to the bottom and drops below any `minConfidence` filter while a genuinely-suspicious dead declaration is still findable at low confidence (**dampen, don't delete**). The three parts are **conjunctive by design**: dropping any one would risk dampening a real never-observed dependency — a config-driven secondary store not exercised in the window (part 1 protects it), a literal observed then gone dark (part 2), or the sole declared store with no observed sibling (part 3). This is a **signal-preserving refinement**, not a taxonomy change — the five locked types and their weighting (§5a) are unchanged; a real broken-dependency `missing-observed` never matches the signature and keeps its full confidence.

### 5f. Symbol/field-grain divergence (ADR-215)

The five edge-grain types answer *"does a declared edge have an observed twin?"*. A whole class of code↔runtime disagreement never appears as a missing edge: the code declares access to a **field, attribute, method, or column the runtime object does not have**. The call the member sits behind is made and observed — the edge is present — but the access fails at runtime, recorded as an incident localized to the declaring `code.filepath`/`code.lineno`. The `products_list` case from the live PRAXIS bench is the exemplar: `recommendation` reads `cat_response.products_list` where the proto has `products`, so runtime raises `'ListProductsResponse' object has no attribute 'products_list'` — a textbook declared-vs-observed disagreement that the edge sets cannot surface because no edge is missing.

`observed-symbol-mismatch` is the sixth type. It fuses an OBSERVED incident whose error content indicates a member mismatch with the EXTRACTED code location that declares the access, surfaced through `get_divergences` at the exact `file:line`. Its rules:

- **Sourced from the incident store, not the edge sets.** The signal lives in the OBSERVED error content, so `computeDivergences` reads it from `opts.incidents` (§4). Absent incidents ⇒ no symbol/field findings and an unchanged edge-grain result.
- **Classified on generic error *semantics*, never a language/framework/provider/field name** (the ADR-158 §6 invariant; `divergences.ts` is under the mechanical agnosticity scan). A closed, neutral set of categories keys the detector: `missing-attribute`, `missing-field`, `missing-property`, `missing-column`, `undefined-method`. A new phrasing joins a category; a new language never gets a branch.
- **Located at the finest code node the incident fused to** — a `SymbolNode`, else a `FileNode`, else the owning service — with `source` and `target` both that node (mirroring the column locus), the accessed `symbol` when the message names it, and `location` the declaring `file:line`. It carries the fused `incidentId` + `errorMessage` and an `incidentCount` (repeated incidents of one mismatch collapse to one finding).
- **Provenance INFERRED, confidence `0.6`** — the stitch grade between the OBSERVED error and the EXTRACTED location. It ranks below the definitive (`1.0`) and structural edge divergences and above a dampened dead-code probe (§5e, `0.1`); the type-leadership tiebreak places it last so a same-confidence edge finding leads.

This is schema growth by successor ADR (§"The divergence types"), not a re-reading of the five: it adds one deliberate type at a grain the edge detectors do not reach. The taxonomy does not otherwise grow — the categories are generic and closed, so it never becomes a per-language or per-error catalogue.

### 5g. Behavioral-failure divergence (ADR-220)

The five edge-triple types ask *"does a declared edge have an observed twin?"* and the symbol type (§5f) asks *"does the runtime shape match the declared access?"*. Neither reaches the case where a dependency the code declares **and** production observes has calls that **predominantly fail**: the edge is present (so not `missing-observed`, not `missing-extracted`), the access is fine (so not `observed-symbol-mismatch`), yet "the code declares this dependency and in production it fails every call" is the truest declared-intent-vs-observed-reality divergence there is. `observed-failing` is the seventh type. It surfaces at two loci and, like §5f, is graded INFERRED (`0.6`) — the cross-layer join between the declared call and the observed failure.

- **Edge locus.** A declared+observed dependency edge whose observed error rate is over the threshold. Both provenances must be present: an observed-only failing edge is already the headline `missing-extracted` finding (and has no declared intent to diverge against), and a declared-only edge has no observed calls to fail — so neither is re-flagged. "Predominantly failing" is `errorCount / spanCount >= 0.5` over an edge with `spanCount >= 5`. Half is the defensible line between *degraded* (a working dependency erroring on a minority of calls — an SLO/alerting concern, not a divergence) and *broken* (the declared intent is not realized for most calls); the 5-span floor keeps a one-off or low-volume blip off the surface. The `spanCount`/`errorCount`/`errorRate` ride on the finding as evidence, and — additively — the edge's bounded last-error **`lastError`** exemplar when the edge recorded one (ADR-236): the rate says how much is failing, the exemplar says *what* (a timeout vs a deadlock vs a connection-refused), the first question a root-cause reading asks. It is read straight off `signal.lastError` on the observed edge — no new computation, and absent when the edge carried no exemplar. This holds the existing false-positive discipline: a healthy or flaky-but-working edge never trips 50%.

- **Incident locus.** A declared external call whose recorded incident indicates a transport/5xx failure, fused to the declaring `file:line` through the same locus machinery §5f uses (`symbolLocus`, ADR-215; recoverable from a stacktrace by ADR-216). This covers the wrong-host / connection-refused and deadline cases where the failing call mints no successful observed edge, so the signal lives only in the incident store — read from `opts.incidents` (§4), never re-fetched, so the function stays pure. Repeated incidents of one `(locus, family)` collapse to a single finding carrying the `incidentCount`.

  An incident whose call has no declared twin rides the edge finding instead, the incident-locus mirror of the edge-locus rule above. When the incident carries a `dependencyNode` (ADR-306) and its `file -> dependency` OBSERVED edge is a `missing-extracted` finding (static analysis never resolved the call, an env-var host being the usual reason), the failure is appended to that finding's reason and no `observed-failing` is emitted: one call, one finding, and no claim that the code declared what static analysis never resolved (#1976). An incident with no `dependencyNode` recorded in a request (same trace and service) where a stamped call failed is that call's symptom, a handler answering 5xx because its call failed, and is not a finding of its own.

**Classified on generic failure *semantics*, never a provider/framework/host/language name** (the ADR-158 §6 invariant, scanned). The failure kinds are a closed, neutral set: `error-rate` (the edge locus), and the incident-locus transport families `connection-refused`, `deadline-exceeded`, `timeout`, `unavailable`, `server-error`. The transport families match cross-language semantics from the error text — a gRPC/status name (`DEADLINE_EXCEEDED`, `UNAVAILABLE`), a POSIX errno (`ECONNREFUSED`, `ETIMEDOUT`, `ECONNRESET`), and their plain-English equivalents — so a new phrasing joins a family and a new language never gets a branch; a 5xx is classified structurally off the incident's `httpStatusCode` (500–599), never a message substring, and a 4xx is a client-side concern left out.

**Ranked below the definitive structural and symbol divergences.** At `0.6` it sorts beneath `version-mismatch`/`compat-violation` (1.0) and structural `missing-extracted`, and above a dampened dead-code probe (§5e, 0.1); the type-leadership tiebreak places it last, so at equal confidence a structural or symbol finding leads. The edge and incident loci are complementary readings — the failing edge as the caller sees it, and the declaring call site with the runtime's own reason — and each de-duplicates within itself. Schema growth by successor ADR, not a re-reading of the six; nothing on the existing types changes.

### 5h. Flag-grain divergence (ADR-242)

A feature-flag store is a dependency the services call, and its flags are its grain the way columns are a table's: a `flag-store` InfraNode carrying a provenanced `flags` list ([`flag-grain.md`](./flag-grain.md)). `flag-mismatch` is the ninth type, the column-drift idea applied to flags, with one difference that earns it a type of its own: the fault is not a missing or extra member but a member whose *value* differs between declared and running. A flagged fault flips a flag and nothing else. The code, the edges and the deploy are unchanged, so every other detector is silent and the incident reads only as its symptom.

- **Both sides exact, node-local.** It compares the committed definition with the served one in canonical form, so a targeting-only change fires too. With no served definition, it compares an evaluation's variant, and only when the resolution was untargeted (`static`/`default`). Confidence `0.9`, like `deploy-mismatch`.
- **Lands where the symptom is.** One finding per service whose code holds the key as a literal (`source` = the service, `target` = the store), carrying that service's `readers` (`file:line`). A flag no code reads lands on the store alone.
- **Provider-neutral.** `divergences.ts` reads the grain; provider names live in `compat.json` and the reader table, never here (the ADR-158 §6 scan).
- **Rendered once.** `flagMismatchPhrase` (`incidents-render.ts`) is the line on the card, `neat divergences`, MCP `get_divergences` and the monitor stream.

### 5i. Config drift (ADR-265)

A fault can sit in one configuration value that has to agree with another on a different object: a Service selector widened onto a second workload's pods, a caller's `*_ADDR` pointing at a port its callee does not serve. Some never raise an incident (a caller stuck Pending never dials), so the check is graph-only and runs on every query. `config-mismatch` is the tenth type.

- **Kinds, closed.** `selector-overlap` (a selector covers more than one workload), `selector-empty` (it covers none while workloads run), `address-port` (a caller's address config names a port the callee does not expose: the Service `port` when the callee is reached through a Service, else its container ports and code-declared listen ports), `target-port` (a Service targetPort, defaulting to `port`, that no container of a selected workload declares; a named targetPort resolves against named container ports only).
- **No verdict.** The finding carries `field` and `evidence[]` (`role`, `value`, `location`, `provenance`), at least two sides. It never says which side is wrong; the reason and recommendation name both sides and leave the call to the reader. A policy-stated intent as a tiebreak is out of scope here.
- **Both sides or nothing.** Every comparison needs both values on the graph. A node without the field, a workload with no known ports, an address whose host resolves to no service, a loopback or IP host, a reference descriptor and a redacted value all stay silent.
- **Fields read.** The k8s substrate's `observedSpec` under the names in [`connectors.md`](./connectors.md) §10: `selector`, `selectsWorkloads` and `ports` on a `k8s-service` node, `containerPorts` on a workload node. Read where present: a workload's `observedSpec.containerEnv` (`NAME=value` descriptors, redacted like ADR-237's), a faulted workload's `observedDeployContext.containerEnv`, and on the ServiceNode `listenPorts` and `declaredEnv` (EXTRACTED, `file:line`).
- **Generic.** Address config is recognised by name convention (`*_ADDR`, `*_ADDRESS`, `*_HOST`, `*_HOSTNAME`, `*_URL`, `*_URI`, `*_ENDPOINT`, `*_PORT`), a host resolved to a service by its first DNS label or an alias. The detector lives in `config-drift.ts`, pure like this module, and is under the ADR-158 §6 scan.
- **Locus.** `address-port`: `source` the caller, `target` the callee. Selector kinds: `source` the `k8s-service` node, `target` the service of the same name when there is one. `target-port`: `source` the Service, `target` the selected workload. Node scoping, and so the incident card's divergence field, resolves it from either end.
- **Rendered once.** `configMismatchPhrase` (`incidents-render.ts`) is the line on the card, `neat divergences`, MCP `get_divergences` and the monitor stream.

### 5j. STALE-at-onset locus and the silent-cause candidate (ADR-271)

The edge-triple detectors read a present twin as fused, so a declared dependency that **was** observed and **went quiet** falls through: a STALE twin keeps its OBSERVED-format id, so `missing-observed` does not fire (the twin exists) and `observed-failing` ignores it (not live OBSERVED). "Declared, was running, stopped" is a real divergence. This does not grow a new type — `missing-observed` gains a **STALE-at-onset locus** beside its edge and column loci.

- **The finding.** A declared edge (EXTRACTED) with a STALE twin, and no live one from the same environment, is reported as `missing-observed` carrying both the declared `extracted` edge and the `stale` twin. The `stale` twin is what tells a reader "went quiet" (its `lastObserved` is when the edge last served) from "never ran" (the plain edge locus, no `stale`). Confidence is the EXTRACTED edge's graded confidence, as on the never-observed locus, and it is not dampened; FrontierNode / ServerActionNode targets are excluded, as there.
- **Each environment on its own (#2701).** A call that is live in one environment says nothing about another. When production's call went quiet and staging's didn't, the finding is reported, with production's as the `stale` twin, and its reason names the environments that went quiet and those still calling. A quiet call that names no environment is settled by a live call in a named one only when that one took over from it (#2731): its `firstObserved` is no more than an hour before the quiet one's `lastObserved`, the hour being for a rollout. That is a project starting to label its traffic, which makes every earlier call go quiet at once. Where the named environment was already calling for longer than that, as when staging is labelled and production isn't, its call says nothing about the quiet one, which is reported. Live nowhere, it is reported. The other way round nothing is settled: a live call that names no environment doesn't say which one it came from, so a quiet one in a named environment stays reported. **What stays unknown.** An edge recorded before `firstObserved` was kept doesn't say when its environment started calling, so a live one of those settles the quiet call, and an unlabelled production that stops beside it isn't reported. Nor is one that stops within an hour of another environment's first labelled call, or before it: that reads the same as a label being switched on.
- **Windowless, day-scale.** This surface has no incident window, so "went quiet" is the daemon's own STALE marking (ADR-033's staleness sweep). A severed path, a blocked network/DNS/policy change, or a dependency that stopped all surface here as a declared edge that quietly lost its traffic.

**The silent-cause candidate (`incidentLead`, ADR-264's lead).** The lead ranks only nodes that *emit* incidents, so a cause that emits nothing at itself — blocked traffic, a dependency that went down — is absent from the candidate set and the card leads with a downstream victim. `incidentLead` gains a candidate source: a declared node that emits no incident of its own but on which the failing victims depend through declared `CALLS`/`CONNECTS_TO` topology, and whose runtime signal went quiet **at onset**. An `IncidentLeadRow` for such a node carries `silent: true` and `dependents` (how many ranked victims declare a path to it), with `count`/`windowCount` 0.

- **Incident-grain clock.** The lead has a window, so "went quiet at onset" is the edge's `lastObserved` against that window, **not** the day-scale STALE marking — an edge blocked minutes ago during an incident is still OBSERVED with an old `lastObserved`, well short of the staleness threshold. A candidate has no live OBSERVED traffic in the window and last served within one window before it; a chronically-dead declared dependency does not lead.
- **The precision gate.** A silent node is a candidate only when a failing victim declares a path to it — "expected X, saw nothing, and everything failing depends on X." A quiet-but-unreached node (a scaled-to-zero job, a healthy idle service) is never surfaced; the gate is structural declared reachability, never a name list.
- **Ranked by the volume it explains.** Within ADR-264's onset classes, a silent candidate ranks by the summed in-window incident volume of the victims that depend on it, so it leads the symptoms it explains without leapfrogging unrelated faults — it interleaves by onset, it does not override the ranking.
- **v1 scope.** Ships the went-quiet signal on service nodes. A never-observed declared node (too noisy on a partly-instrumented system), a database-dependency silence, and a k8s replica/pod shortfall are deferred to a successor.
- **The number is the gate.** ADR-271 is Accepted only once the fix-set recall@3 / precision lift on the ABSENCE subset is reproduced; until then it stands Proposed, and this clause describes the shipped detector, not a settled verdict.

### 5k. OpenAPI divergence (ADR-297)

An OpenAPI spec is a policy source, not a graph node ([`policy-schema.md`](./policy-schema.md), policy sources). Deniz (ADR-297, Q3): "New divergence types". Three types compare its operations with the graph's RouteNodes.

- **Matching.** An operation `(service, METHOD, template)` matches a RouteNode when the service is the same, the methods are equal or the route's method is `ALL`, and `normalizePathTemplate` gives the same key for both templates: the rule `findRouteNodeByHttpRoute` fuses SERVER spans by. The runtime side is the route's OBSERVED `CONTAINS` edge from its service, which a fused span or an observed-first route (ADR-275) lands; there is no second span matcher.
- **`spec-unimplemented`.** `source` and `target` are both the owning service, since the operation has no node. Dampened to `0.3` when the service has no EXTRACTED RouteNode, because then route extraction may not read its framework and the absence says little.
- **`spec-undeclared`.** `source` is the service, `target` the route. Ranked `0.9` when the route has an OBSERVED edge, because runtime has shown it is served. A route that is neither EXTRACTED nor OBSERVED now (an observed-first route whose edge has gone STALE) is not judged. A declared page (`RouteNode.page`, neat#2452) is not an API operation: it is never `spec-undeclared`, OBSERVED or not, and it doesn't count as an EXTRACTED route when `spec-unimplemented` is ranked.
- **`spec-violated`.** `source` is the service, `target` the route. It reads the bounded `statusCodes` count on the OBSERVED route edge ([`otel-ingest.md`](./otel-ingest.md), ADR-297). Codes of 500 and up stay with `observed-failing`. Only method, path and status code are judged at runtime; Deniz (ADR-297, Q4): "Runtime meta, sandbox bodies". Body shapes are checked only by the gate's sandbox `openapi` check ([`sandbox-qa.md`](./sandbox-qa.md)), whose findings sit in the gate verdict and never in this query.
- **Fields.** Each carries the operation (`method`, `template`, `operationId` when present), the spec's `specFile` and `specLine`, and a provenance per side: the spec side `declared`, the route side `EXTRACTED` or `OBSERVED`. `spec-undeclared` has no operation, so its operation is the route's method and template, and its `specFile` and `specLine` name the covering spec's `paths` key. `spec-violated` is one divergence per status code and names the code and its count.
- **Only policy-named specs.** Deniz (ADR-297, 2026-12-07): "Only policy-named specs feed `get_divergences`, not every discovered spec." The types are computed only for specs an `openapi` policy rule names ([`policy-schema.md`](./policy-schema.md)); a spec the extractor read with no such rule produces no divergence. A rule's `checks` narrow which of the three types its spec produces, and two rules naming one spec produce the union. A `policy.json` or spec that fails to load leaves its specs out of the answer; the policy routes report the error. On a hosted project the rules and specs are its bound repos', each repo's rules checked against its own specs and judged apart from the other repos', and a set in error leaves every spec out ([`policy-evaluation.md`](./policy-evaluation.md), "A hosted project's policy set"). The rule also turns them into violations that the gate holds ([`policy-evaluation.md`](./policy-evaluation.md)).

On main, the pass is `specFindings` (packages/core/src/spec-divergences.ts:206), run from `computeDivergences` (packages/core/src/divergences.ts:1484), and the `openapi` evaluator reads the same findings. The gate's proof of the `unimplemented` and `undeclared` checks matches with the same `operationMatches` (packages/core/src/spec-divergences.ts:177), so the two can't disagree on what matches ([`formal-proofs.md`](./formal-proofs.md) section 7). It reads `statusCodes` through a local type (packages/core/src/spec-divergences.ts:131) until #2182 adds the field to `GraphEdgeSchema` and ingest fills it, so on main `spec-violated` fires only on an edge that carries the count.

### 5l. Compat walks follow the service's files (#1935)

Deniz (2026-12-07, on #1930): "the compat walks (divergence and policy) also follow `CONNECTS_TO` declared by the service's files." Under file-first attribution (ADR-089) a service's database edge usually starts at a file: `file:<svc>:db-config.yaml` EXTRACTED, `file:<svc>:index.js` OBSERVED when the span carries `code.filepath`. The driver-engine and deprecated-api rules read the service's declared dependencies against every `CONNECTS_TO` out of the service **and** out of each FileNode the service `CONTAINS`, so whether a span carried a file decides nothing. The provenance rule is unchanged: `version-mismatch` and `compat-violation` still need an OBSERVED edge, and `source` stays the ServiceNode, whose manifest declares the driver. One divergence per (rule, target), however many of the service's edges reach that database. The `compatibility` policy (`policy-evaluation.md`) walks the same edges.

### 5m. A route whose prefix is assumed from a settings default (#2270)

A FastAPI route mounted under a pydantic settings field (`app.include_router(api_router, prefix=settings.API_V1_STR)`) is declared at the field's default, `/api/v1/...`. An environment variable can override that default when the service starts, and production then serves `/api/v2/...`. Static extraction marks such a route with `prefixSource: 'settings-default'` and the `prefixSettings` it read ([`static-extraction.md`](./static-extraction.md), Python mount prefixes). A never-observed `missing-observed` whose target is a marked route, where the route has no OBSERVED or STALE edge and was never minted from a span (`discoveredVia` is neither `otel` nor `merged`), is unconfirmed rather than a confident gap: the declared path may simply not be the one production runs under. It keeps its type, its `confidence` is capped at `0.3`, and its `reason` ends with `Unconfirmed: prefix assumed from <SettingsClass>.<field> default; runtime may override.`. Once production has served the route at the declared path, the prefix is confirmed and the finding is not softened. A literal or module-constant prefix is never marked and never softened. This is a refinement inside `missing-observed`, not a new type.

### 6. Allowlist amendments are explicit

This contract amends ADR-039 (nine→ten MCP tools) and ADR-050 (nine→ten CLI verbs). The amendments are recorded in ADR-060's "Amendments to prior contracts" section. The original ADRs stay frozen; the contract test scans update to include `get_divergences` / `neat divergences` in the allowlist.

### 7. Frontend integration is out of scope here

The frontend surfaces for this query are real and several — `/divergences` page, GraphCanvas annotation, Rail entry, Inspector tab, StatusBar count — but they belong to Jed's v0.3.0 track. Captured separately at `docs/frontend-divergence-suggestions.md` as recommendations, not bindings.

Superseded by ADR-289: there is no local dashboard, and `docs/frontend-divergence-suggestions.md` does not exist on main.

## Divergence is a built-in policy bundle (ADR-095)

Under the governance kernel, the divergence engine is expressed as a **standard, built-in policy bundle** — the five types shipped by default — rather than a separate primitive. `missing-observed` ("an EXTRACTED edge with no OBSERVED twin on the same `(source, target, type)`") is a `provenance` policy; `version-mismatch` / `compat-violation` are `compatibility` policies; structural cases are `structural` policies — all on the policy overlay ([`policy-overlay.md`](./policy-overlay.md), ADR-105). The policy engine is the general form; divergence is a bundle over it.

**The consumer surface is unchanged.** `get_divergences` (REST + MCP + CLI) stays a convenience view over the bundle's violations on *settled* provenance — the flag path — with the same shape, the same five types, the same weighting (§5a). What unifies underneath is the implementation: one evaluator ([`policy-evaluation.md`](./policy-evaluation.md), ADR-043) with a built-in bundle, not two engines. `computeDivergences` (`divergences.ts`) remains the read path and the bundle's view; the unification is that its checks become standard policies evaluated by the same machinery the gate uses.

This is re-expression, not new mechanism: the kernel's flag path (ADR-093) already makes "a settled edge violating a policy" the divergence output, so divergence-as-bundle is the same checks spoken in the policy vocabulary. New divergence types still require a successor ADR; they now arrive as bundle policies.

On main, divergences are computed only by `computeDivergences` (`packages/core/src/divergences.ts:1367`); `packages/core/src/policy.ts` holds no built-in divergence bundle.

## Authority

- **Schema:** `packages/types/src/divergence.ts` — new file
- **Computation:** `packages/core/src/divergences.ts` — new file, pure; the config-drift pass (§5i) in `packages/core/src/config-drift.ts`, same purity
- **REST surface:** `packages/core/src/api.ts` — add `GET /graph/divergences`, dual-mounted per ADR-026
- **MCP surface:** `packages/mcp/src/index.ts` — register tenth tool, route via REST client

  On main, the MCP tool is registered through the per-family registry in `packages/mcp/src/tools/navigation.ts:868`.
- **CLI surface:** `packages/core/src/cli.ts` + `packages/core/src/cli-client.ts` — register tenth verb, plumb through

## Enforcement (ADR-066 additions)

New live assertions in the `Divergence query (ADR-060)` describe block of `contracts.test.ts`:

- `missing-extracted` orders ahead of `missing-observed` at the same confidence grade.
- `missing-observed` rows whose EXTRACTED edge graded below the precision floor never enter the graph, and therefore never appear in `computeDivergences` output.
- `/graph/divergences` returns `DivergenceResultSchema` on snapshot-load (graph reconstructed from `graph.json`), zero-result (no divergences detected), and live-state paths — at both mount points.

Initial entries are `it.todo` in the contract PR; they flip live in the v0.3.4 implementation PRs.

On main, these assertions are live in the `Divergence query (ADR-060)` block (`packages/core/test/audits/contracts.test.ts:7939`).

## Enforcement (ADR-060 baseline)

`it.todo` block in `contracts.test.ts` for ADR-060:

On main, this block is live and asserts thirteen variants (`packages/core/test/audits/contracts.test.ts:7939`).

- `DivergenceSchema` exists in `@neat.is/types` with the five-variant discriminated union; each variant parses cleanly with valid fixture data.
- `DivergenceResultSchema` exists and validates the wrapped result shape.
- `GET /graph/divergences` is registered and dual-mounted per ADR-026 (both `/graph/divergences` and `/projects/:project/graph/divergences`).
- `get_divergences` is registered as the tenth MCP tool — amends the ADR-039 allowlist scan.
- `neat divergences` is registered as the tenth CLI verb — amends the ADR-050 allowlist scan.
- For each of the five divergence types: a fixture graph triggers the type; the query returns the expected divergence with correct discriminator + schema fields.
- Read-only: `divergences.ts` contains no graph mutation calls (mutation-authority scan extended to cover this file).
- Filtering: `?type=`, `?minConfidence=`, `?node=` each narrow the result correctly.
- Default sort: results returned in `confidence` descending.

Full rationale: [ADR-060](../decisions.md#adr-060--get_divergences---the-thesis-surface).
