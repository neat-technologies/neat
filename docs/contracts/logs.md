---
name: logs
description: One unified logs surface — native OTLP logs signal (structured-logger output, no bare console.log capture) and connector-sourced OCloud logs (Supabase/Railway/Firebase/Cloudflare/Vercel), merged into one bounded per-project, per-source ring buffer. One REST endpoint (GET /logs) is the single data path every consumer (MCP get_logs, CLI neat logs, the frontend Logs page) reads through, filtered by the same source/service/limit/since params everywhere.
governs:
  - "packages/core/src/otel-logs.ts"
  - "packages/core/src/logs-store.ts"
  - "packages/core/src/api.ts"
  - "packages/mcp/src/**"
  - "packages/core/src/cli.ts"
adr: [ADR-132]
enforcement: [review]
---

# Logs contract

Sibling to [`otel-ingest.md`](./otel-ingest.md) (owns the native-logs receiver half) and [`connectors.md`](./connectors.md) (owns the OCloud-logs half). This contract is the third piece: where both halves land, and the one surface every reader (REST, MCP, CLI, frontend) reads through.

## 1. `LogEntry` is the one shape every source produces

```ts
interface LogEntry {
  id: string
  projectName: string
  source: 'native' | 'supabase' | 'railway' | 'firebase' | 'cloudflare' | 'vercel'
  serviceName?: string
  nodeId?: string
  timestamp: string        // ISO8601, the event's own time — never ingest/poll time
  severity?: string        // normalized: 'debug' | 'info' | 'warn' | 'error'
  message: string
  attributes?: Record<string, unknown>
}
```

`source` is extensible: a future connector provider adds its own string, same as the provider dispatch table in `connector-config.md` grows one entry per provider.

## 2. Native logs come from a real OTLP logs receiver, not a span derivation

`packages/core/src/otel-logs.ts` accepts `/v1/logs` (JSON + protobuf), the same non-blocking-receiver and bearer-token discipline `otel-ingest.md` states for `/v1/traces`. Full rationale and the installer-wiring implications (a logs-export counterpart to the four-deps invariant, log-library auto-instrumentation, the stated no-bare-`console.log`-capture limitation) live in `otel-ingest.md`'s own amendment for this ADR: this contract only names the receiver's existence and its role as one of the two `LogEntry` producers.

On main, `/v1/logs` accepts mobile exception records only, and those go to the incident ledger, not here ([`otel-ingest.md`](./otel-ingest.md), neat#2337). Nothing produces a `native` `LogEntry`.

## 3. OCloud logs come from the same connector mapping layer that already produces `ObservedSignal`s

Each connector's `map.ts` emits a `LogEntry` (tagged with its own `source`) alongside the `ObservedSignal` it already produces for the graph: an addition, not a replacement. `poll()`'s signature and existing signal-mapping tests are unaffected. Full rationale lives in `connectors.md`'s own amendment for this ADR.

On main, no connector `map.ts` emits a `LogEntry`, and nothing calls `appendLogEntry` (`packages/core/src/logs-store.ts:61`).

## 4. One bounded, per-project, per-source ring buffer — never unbounded

`packages/core/src/logs-store.ts` holds entries in memory, capped per `(project, source)` pair (default: last 1,000 entries or 24h, whichever is smaller) so one noisy source can never evict another's entries. No ndjson sidecar, no retention/rotation policy: a daemon restart loses the buffer, the same trade-off NEAT already accepts for the in-memory graph between snapshots. This is a deliberate scope boundary: NEAT is not becoming a log-aggregation platform.

On main, the caps are `LOGS_STORE_MAX_ENTRIES` (1,000) and `LOGS_STORE_MAX_AGE_MS` (24h) (`packages/core/src/logs-store.ts:13-14`).

## 5. One REST endpoint is the only data path

`GET /logs` / `GET /projects/:project/logs` (dual-mount per ADR-026), query params `source` (repeatable), `service`, `limit` (capped), `since`. Envelope per ADR-061: `{ count, total, logs: [...] }`. No consumer below reads `logs-store.ts` directly: MCP, CLI, and the frontend all call this endpoint.

On main, `limit` defaults to 100 and is capped at 1,000 (`packages/core/src/logs-store.ts:19-20`, `packages/core/src/api.ts:803-825`). The frontend is superseded by ADR-289: there is no local web UI.

## 6. MCP `get_logs`, CLI `neat logs`, and the frontend's filter chips all set the identical query parameters

`get_logs(source?, service?, limit?, since?)` is how an agent scopes a read to one provider: a parameter on a read-only tool call, not a stored, mutated, cross-surface filter state. `neat logs [--source <name>] [--service <name>] [--limit N] [--since <date>]` mirrors it at the terminal (the CLI's eleventh verb, per ADR-132/`cli-surface.md`'s successor-ADR allowance). The frontend's Logs page filter UI sets the same `source` param against the same endpoint. All three are thin clients over one data path: none of them talk to each other or to a shared filter-state store.

On main, `get_logs` takes a single `source` and caps `limit` at 500 (`packages/mcp/src/tools/ops.ts:350-365`), and `cli.ts` has no `logs` verb. The frontend Logs page is superseded by ADR-289.

## 7. The k8s incident process-log tail is NOT this surface (ADR-237)

The Kubernetes observed leg attaches a faulted workload's process stdout tail to its **incident** as a `k8s.processLog` attribute (`connectors.md` §10): the last-terminated container's traceback, the OBSERVED "why" of a pre-span failure. That is deliberately **not** a `LogEntry` and does not flow through this surface: it is not ingested into `logs-store.ts`, carries no `source` in the §1 enum, and never appears on `GET /logs` / `get_logs` / `neat logs`. It rides the incident ledger (`errors.ndjson`) as bounded, redacted incident context, read back through `get_incident_history` / `get_root_cause`, exactly as EAS's capped build logs ride their build-failure incident (`connectors.md` §10, closing note). The two must not be conflated: a future k8s *LogEntry* producer (the unified-logs path for ongoing pod logs) would be a separate, additive `source`, not this incident-scoped tail.

## Authority

`otel-logs.ts` and `logs-store.ts` own ingestion and storage. `api.ts` owns the REST endpoint. `packages/mcp/src/` owns `get_logs`. `cli.ts` owns `neat logs`. No module bypasses the REST endpoint to read the store directly. The k8s incident process-log tail (§7) is outside this surface entirely: it is incident context, not a `LogEntry`.

## Enforcement

`enforcement: [review]`: no code has landed yet (this contract lands with ADR-132, ahead of implementation). Once built, a `contracts.test.ts` assertion should check: the per-`(project, source)` cap is actually enforced (a burst from one source never evicts another's entries), the REST envelope shape (`{ count, total, logs }`), and that MCP/CLI both call the REST endpoint rather than importing `logs-store.ts` directly. At that point this contract's enforcement tag moves to `[lint, review]`, the same graduation `connectors.md` took once its scaffold shipped.

On main, the store (`logs-store.ts`), the REST endpoint and MCP `get_logs` exist; no producer writes the store, so the endpoint returns an empty list.

Full rationale: [ADR-132](../decisions.md#adr-132--a-unified-logs-surface-native-otlp-logs-signal--connector-log-retention-one-bounded-store-filterable-by-source).
