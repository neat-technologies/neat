---
name: service-coverage
description: One pure read of how much of a project NEAT can vouch for (neat#2085, for neat-infra#257): the files static extraction read and skipped, and per service whether a production edge in the answered environment touches it or a node it owns, whether that evidence is caller-side only, and when it was last observed. Served on GET /graph/coverage. Core states the facts; the hosted score's formula stays in the control plane. Ownership is the CONTAINS chain, never a name match. Unknown is absent or null, never 0.
governs:
  - "packages/core/src/service-coverage.ts"
  - "packages/core/test/service-coverage*.test.ts"
  - "packages/types/src/service-coverage.ts"
adr: [ADR-280, ADR-158, ADR-119, ADR-061]
enforcement: [lint, review]
---

# Service coverage contract

Ruled by Deniz on neat-infra#458 and neat-infra#463 (2026-12-11): the per-service coverage behind the hosted omniscience score is worked out where the graph lives. The control plane relays it, applies its formula and adds nothing else. Before this, the control plane pulled the whole `/graph` and re-derived services, file ownership by name, live OBSERVED and files read from untyped wire JSON, a second copy of the graph's rules in another repo.

## 1. What it answers

One pure function in core's queries layer, `serviceCoverage` (`packages/core/src/service-coverage.ts`). It reads the graph and the extraction-health record it's given and writes nothing:

- `static`: `{ filesRead, filesSkipped, extractedAt }`, or `null` when no extraction pass has recorded its coverage (§3);
- `services`: one entry per service (§2), sorted by name then id;
- `count` and `total`: the number of entries (ADR-061's list envelope; the read filters nothing, so they're equal);
- `env` and `otherEnvEdges`: the environment answered for (absent for `unknown`) and the runtime edges of other environments left out, as on every environment-scoped read ([`env-dimension.md`](./env-dimension.md) §7).

The shape is `ServiceCoverageResult` (`@neat.is/types`, `service-coverage.ts`).

## 2. A service's coverage

- **Which services.** Every `ServiceNode` in the graph, except one whose `env` names an environment other than the one answered for: a service only another environment's spans minted is not a dark service of this one. A static `ServiceNode` carries no `env` and is always listed.
- **Owned nodes.** A node belongs to the service at the top of its inbound `CONTAINS` chain: a file directly and a symbol through its file ([`file-awareness.md`](./file-awareness.md) §2 and §3), a route directly (ADR-119). The one walk is `resolveOwningService` (`traverse.ts`), which root cause already uses. A node is never matched to a service by name, so a service whose `OTEL_SERVICE_NAME` differs from its code name is credited wherever ingest fused it (#1707), and a node with no owning service credits none.
- **`observed`.** `true` when a production edge in the answered environment has either end at the service or at a node it owns. A production edge is [`evidence-line.md`](./evidence-line.md) §2's, read through its one owner, `productionSet` (`production-edges.ts`): live OBSERVED traffic, or a CONTAINS edge to a served operation. STALE, INFERRED, FRONTIER and EXTRACTED edges never count, and neither do call-site CONTAINS edges to files and symbols. OBSERVED evidence from a connector counts the same as from OTel.
- **`callerSideOnly`.** `true` when the service is observed and every production edge that credits it ends at it (or at a node it owns) and starts at a node it doesn't own: something called it, and nothing it did itself was seen. That's Deniz's caller-side mark from 2026-12-09: the callee still has runtime evidence and counts as observed, and a reader can tell it apart from a service that reports. `false` for a dark service. One case reads as caller-side although the service sent spans: its spans named no route and made no calls, and reached the graph only through the parent-span fallback (`otel-ingest.md`), whose edge runs from the parent to it.
- **`lastObserved`.** The latest `lastObserved` across the edges that credit the service, raw ISO 8601. Absent when dark.
- **`firstObserved`.** The earliest `firstObserved` across the edges that credit the service: how long NEAT has watched it, so a reader can tell "nothing reached the database in two days" from "ten minutes after the first request". An OBSERVED edge carries `firstObserved` from the span that created it ([`otel-ingest.md`](./otel-ingest.md)); edges created before that field carry none, so this is absent when every crediting edge predates it, and when the service is dark.
- **`data` (#2645).** The data stores the service's code uses, and which of them production traffic reached, so a service whose routes are seen while its database isn't says so instead of looking healthy. `doctor`, the REST API and the hosted setup page read this one block.
  - `declared`: one entry per store, sorted by id. A store is a `DatabaseNode` or a `sql-table` `InfraNode` that an EXTRACTED edge from a node the service owns reaches, or that its production traffic reached. A client package also names a store: one the service depends on directly, or that a workspace package of the repo brings in (`dependency.scope`, `introducedBy`), whose engine `compat.json`'s `dataClients` lists. When a store of that engine is already known the package becomes its `via`; otherwise the package stands for the store as `client:<package>`. An ORM or query builder (no engine) adds a store only when none is known.
  - Each entry: `id`, `name`, `engine` when known, `via` (the client package), `usedIn` (`count` of the service's files with an EXTRACTED edge to it, and one repo-relative `example`) when extraction recorded any.
  - `why`, only on a store the traffic didn't reach, and only once the service has been watched for `DATA_WATCH_MS` (an hour, from its `firstObserved`; a service observed by edges older than that field counts as watched). A store not seen in the first minutes is not seen yet, not missing. From a closed set, so a reader writes its own words: `client-not-covered` (with `library`) only where the instrumentation registry lists the client as a `gap`; `not-reached` when the registry lists it as traced (or HTTP-traced), or the service has another traced driver, and no traffic reached the store, the case of a driver Next bundled; `unknown` for a client the registry doesn't list. A client missing from the registry is never "not covered". The Python Postgres drivers (`psycopg`, `psycopg2`, `psycopg2-binary`, `asyncpg`, #2685) are in `dataClients` and not in the registry, which lists Node packages: a service on one of them names its store, and says `unknown` while traffic hasn't reached it.
  - `observed`: the ids of the declared stores the traffic reached. A `client:` store counts as reached when traffic reached a store of its engine. A store reached through an HTTP data client (`compat.json`'s `dataClientCalls`), which NEAT sees as calls to a host, counts as reached only by a call that identifies it:

| Provider | Client | A database call | No identifying call |
|---|---|---|---|
| Neon | `@neondatabase/serverless`, `@vercel/postgres` | the store's own host when the graph has one; else a `*.neon.tech` call at `/sql` or `/v2` | own host known: not reached, with a `why`; else no claim |
| Supabase | `@supabase/supabase-js` | a `*.supabase.co` / `*.supabase.in` call at `/rest/v1` or `/graphql/v1` (auth, storage, functions, realtime are not) | no claim |
| PlanetScale | `@planetscale/database` | the store's own host; else a `*.psdb.cloud` call at `/psdb.v1alpha1.Database/` | own host known: not reached; else no claim |
| Turso | `@libsql/client` | the store's own host; else a call to a `*.turso.io` host other than its management API (`api`, `app`) | own host known: not reached; else no claim |
| Upstash | `@upstash/redis` | the store's own host; else a `*.upstash.io` call whose first label isn't QStash, Vector, Search or Kafka | own host known: not reached; else no claim |

The store's host is its `DatabaseNode.host` only; its name is never read as a host. NEAT doesn't read connection strings, so most of these stores have no host, and a host-less store is seen through a database call of its client only when it is the only host-less store of that client: with two, a call can't say which. Ingest marks a database call as `dataApi` on its edge ([`otel-ingest.md`](./otel-ingest.md)). Where NEAT can't tell, it makes no claim: the store carries `cannotTell: true` and no `why`, counts in no `state` (`cannot-tell` when no store can be told about), and doctor says nothing about it.
  - `state`: `none-declared`, `seen` (all reached), `partly-seen` or `unseen`. A dark service is never warned about: `why` is set only while the service is observed.
  - `neat doctor` reads it as a `data` check that never fails: while a service is too new it passes with `watching <service> for N min`; after that an unreached store is a warning (some code paths run once a month), with its likely cause.
- **`language` and `platform`.** The `ServiceNode`'s own: `language` when it is other than `unknown`, `platform` when a static extractor recognized one. They let a reader pair a dark service with what the daemon already serves for a fix (§5), and carry no judgement.
- **The planes.** Which planes observed a service (`otel`, `connector:<provider>`) joins this entry once [`otel-ingest.md`](./otel-ingest.md)'s `observedVia` edge field is on main (#1979). Until then the entry names no plane, and no reader infers one.

## 3. Static coverage

- **`filesRead`.** `FileNode`s static extraction minted: `discoveredVia` `static` or `merged`, or absent on a node that predates the field. A file only runtime has seen (`otel`) was not read.
- **`filesSkipped`.** The latest pass's `skippedFiles` from the extraction-health record, the same number `/health` serves as `coverage.skippedFiles` (#883). It counts each producer's failure, so one file can count twice: it may understate the share read, never overstate it.
- **`extractedAt`.** That record's `updatedAt`.
- **Unknown.** With no extraction-health record, `static` is `null`. It is never `{ filesRead: n, filesSkipped: 0 }`, which would claim a clean pass nobody recorded.

## 4. Where it is served

A `GET` to `/graph/coverage` ([`rest-api.md`](./rest-api.md)). It takes `?env=` and resolves it once in `resolveRead`, like every derived read: with none, the project's production environment, and `409 { code: 'environment_required', environments }` when several are present and none is production. It answers for the live graph only: `?ref=` is a `400`, since a ref's static layer has no extraction-health record of its own. 401 without the bearer.

## 5. Not in this contract

- The score and its weights (`0.4·S + 0.6·R`), and "unknown, never 0" for the score itself: the control plane's (neat-infra `docs/omniscience-score.md`).
- What fix to suggest for a dark service. The daemon already serves the inputs: `/instrumentation` and `/extend/list-uninstrumented` for OTel, `/connectors` for the connector catalog.
- The order a surface lists services in.

## Evidence

`packages/core/test/service-coverage.test.ts`:
- a service observed through a file, a symbol and a route it owns, and not through a node it doesn't own;
- a callee seen only from its caller's span is observed and `callerSideOnly`; one that also reports is not;
- STALE, INFERRED, EXTRACTED and call-site CONTAINS edges credit nothing;
- ownership follows the CONTAINS chain, never a `service` attribute or a name;
- the answered environment only, and another environment's OTel-only service left out;
- `static` null with no health record, and the counts with one;
- the route: `?env=`, the 409, the 400 on `?ref=`, and the schema.
