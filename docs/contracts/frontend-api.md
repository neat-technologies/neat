---
name: frontend-api
description: SSE event stream at /events for live graph updates. Locked event taxonomy (10 types). Multi-project switcher endpoint at /projects. WebSocket and per-event filtering deferred to successor ADRs.
governs:
  - "packages/core/src/api.ts"
  - "packages/core/src/streaming.ts"
  - "packages/core/src/events.ts"
  - "packages/core/src/ingest.ts"
  - "packages/core/src/extract/index.ts"
  - "packages/core/src/watch.ts"
  - "packages/core/src/policy.ts"
adr: [ADR-051, ADR-040, ADR-026, ADR-048, ADR-289]
enforcement: [lint, review]
---

# Frontend-facing API contract

The second of two v0.2.8 contracts. Sibling: [`cli-surface.md`](./cli-surface.md).

The existing REST surface (ADR-040) is request-response, fine for initial render, insufficient for live views. Live views need two things it doesn't cover: live update streaming and multi-project enumeration. WebSocket-style symmetric subscription is plausibly needed but not surfaced yet.

The local web UI that first drove this surface was removed in 0.13.0 (ADR-289). The `/events` stream, the event taxonomy, `/projects` and the event bus all stay: the daemon serves them, and the hosted dashboard and any read client consume them. Only the in-repo browser consumer is gone.

Sections labeled **(deferred)** wait for a successor ADR to surface a concrete ask.

## SSE stream at `/events`

Dual-mounted per ADR-026:

```
GET /events                      ← default project
GET /projects/:project/events    ← scoped
```

Content-type `text/event-stream`. Each event line is JSON-encoded, prefixed by `event: <type>` so the EventSource API routes by type:

```
event: node-added
data: {"node":{"id":"service:checkout",...}}

event: edge-added
data: {"edge":{...}}
```

## Event taxonomy (locked)

Ten event types. New types still require a successor ADR: the taxonomy held at eight under ADR-051 and grew by exactly one — `incident` — under ADR-221, on the principle that only an append-only, non-reconstructable fact earns a type (a re-derivable query like divergence stays off the bus). ADR-279 added the tenth, `finding`, on the same principle.

| Event | Payload | Trigger |
|---|---|---|
| `node-added` | `{ node: GraphNode }` | extract or auto-create in ingest |
| `node-updated` | `{ id: string, changes: Partial<GraphNode> }` | property change in extract / ingest |
| `node-removed` | `{ id: string }` | retire path in extract |
| `edge-added` | `{ edge: GraphEdge }` | any provenance |
| `edge-removed` | `{ id: string }` | retire / promotion rewire |
| `extraction-complete` | `{ project, fileCount, nodesAdded, edgesAdded }` | watch.ts re-extract finishes |
| `policy-violation` | `{ violation: PolicyViolation }` | evaluator emits a new violation |
| `stale-transition` | `{ edgeId, from: 'OBSERVED', to: 'STALE' }` | staleness loop tick |
| `incident` | `{ incidentId, affectedNode, service, incidentKind, at }` | ingest.ts appends an ErrorEvent (ADR-221) |
| `finding` | the findings ledger row: `{ findingId, kind, affectedNode, repository, sha, firstSeenAt, divergenceType?, advisoryId? }`, or `{ findingId, kind, sha, clearedAt, cleared: true }` | findings-ledger.ts appends a row that is not a baseline row (ADR-279) |

## Heartbeat

Every 30 seconds: a comment line (`:heartbeat\n\n`) keeps proxies / load balancers from idle-timing out the connection. EventSource clients ignore comments by spec.

## Multi-project switcher

```
GET /projects
```

Returns `Array<{ name, path, status, registeredAt, lastSeenAt?, languages }>` — direct passthrough of `listProjects()` from `registry.ts` (ADR-048). Distinct from the dual-mount routing in ADR-026 (which exposes per-project endpoints); this exposes the registry itself for a project picker.

On main, each entry also carries `hostedHere`, and a single-project daemon returns only its own project (`packages/core/src/api.ts:2126`, `packages/core/src/api.ts:2150`).

## Backpressure

SSE writes are non-blocking. If a client's socket is slow, events queue up to a per-connection cap (default 1000 messages) before the connection is dropped with `event: error` payload `{ reason: 'backpressure' }`. Independent of OTel span dropping at the ingest layer (ADR-033).

## Error shape unchanged

Same `{ error, status, details? }` envelope from ADR-040. SSE errors land as a final `event: error` payload before the connection closes; non-SSE errors keep the existing JSON-body convention.

## Event emission threading

A single `EventEmitter` singleton in `packages/core/src/events.ts` is the bus. Producers emit:

- `ingest.ts` → `node-added`, `node-updated`, `edge-added`, `edge-removed` (for promotion rewire), `stale-transition`
- `extract/index.ts` → `node-added`, `node-removed`, `edge-added`, `edge-removed`, `extraction-complete`
- `watch.ts` → `extraction-complete`
- `policy.ts` → `policy-violation`
- `findings-ledger.ts` → `finding`

On main, node and edge events come from `attachGraphToEventBus`, which re-emits every graph mutation whichever module makes it; `ingest.ts` emits `stale-transition` itself and `ingest/error-events.ts` emits `incident` (`packages/core/src/events.ts:145`).

Consumers subscribe inside the SSE handler in `api.ts` / `streaming.ts`. No direct producer-to-handler coupling.

## WebSocket transport (deferred)

Symmetric subscription (client subscribes to specific node ids, sends ping/pong, etc.) waits for a successor ADR. Triggered when v0.3.0 frontend work surfaces a concrete need SSE can't cover. SSE is sufficient for one-way streaming and is the MVP transport.

## Per-event filtering inside SSE (deferred)

The default-project mount streams every event for the default graph; the `/projects/:project/events` mount streams events for that project. Filtering by node id or edge type within a stream is a successor concern.

## Authority

`packages/core/src/api.ts` (extend) for `/projects`. SSE endpoint in `packages/core/src/api.ts` or a new `packages/core/src/streaming.ts` if the surface grows. Event bus in `packages/core/src/events.ts`. Producers in ingest / extract / watch / policy modules emit through the bus.

## Enforcement

`it.todo` for v0.2.8 #24. Regression tests cover: `/events` endpoint with `text/event-stream` content-type, dual-mount per ADR-026, event-type taxonomy locked (ten types), `/projects` endpoint shape, heartbeat interval, backpressure cap.

On main, these are live tests in the `Frontend-facing API contract (ADR-051)` block (`packages/core/test/audits/contracts.test.ts:7045`).

Full rationale: [ADR-051](../decisions.md#adr-051--frontend-facing-api-contract).
