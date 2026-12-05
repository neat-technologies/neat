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

Ten event types (`NEAT_EVENT_TYPES` in `events.ts`). New types still require a successor ADR: the taxonomy held at eight under ADR-051 and grew by exactly one, `incident`, under ADR-221, on the principle that only an append-only, non-reconstructable fact earns a type (a re-derivable query like divergence stays off the bus). ADR-279 added the tenth, `finding`, on the same principle.

| Event | Payload | Trigger |
|---|---|---|
| `node-added` | `{ node: GraphNode }` | extract or auto-create in ingest |
| `node-updated` | `{ id: string, changes: Partial<GraphNode> }` | property change in extract / ingest |
| `node-removed` | `{ id: string }` | retire path in extract |
| `edge-added` | `{ edge: GraphEdge }` | any provenance |
| `edge-removed` | `{ id: string }` | retire / promotion rewire |
| `extraction-complete` | `{ project, fileCount, nodesAdded, edgesAdded }` | an extraction pass finishes (`extract/index.ts`, `watch.ts`) |
| `policy-violation` | `{ violation: PolicyViolation }` | evaluator emits a new violation |
| `stale-transition` | `{ edgeId, from: 'OBSERVED', to: 'STALE' }` | staleness loop tick |
| `incident` | `{ incidentId, affectedNode, service, incidentKind, at }` | ingest appends an ErrorEvent (`ingest/error-events.ts`, ADR-221) |
| `finding` | the findings ledger row: `{ findingId, kind, affectedNode, repository, sha, firstSeenAt, divergenceType?, advisoryId? }`, or `{ findingId, kind, sha, clearedAt, cleared: true }` | findings-ledger.ts appends a row that is not a baseline row (ADR-279) |

## Heartbeat

Every 30 seconds (`SSE_HEARTBEAT_MS`): a comment line (`:heartbeat\n\n`) keeps proxies / load balancers from idle-timing out the connection. EventSource clients ignore comments by spec.

## Multi-project switcher

```
GET /projects
```

Returns `Array<{ name, path, status, registeredAt, lastSeenAt?, languages, hostedHere }>`: the entries of `listProjects()` from `registry.ts` (ADR-048), each marked `hostedHere` when this daemon serves it (#884). A single-project daemon returns its one project. Distinct from the dual-mount routing in ADR-026 (which exposes per-project endpoints); this exposes the registry itself for a project picker.

## Backpressure

SSE writes are non-blocking. If a client's socket is slow, events queue up to a per-connection cap (default 1000 messages, `SSE_BACKPRESSURE_CAP`) before the connection is dropped with `event: error` payload `{ reason: 'backpressure' }`. Independent of OTel span dropping at the ingest layer (ADR-033).

## Error shape unchanged

Same `{ error, status, details? }` envelope from ADR-040. SSE errors land as a final `event: error` payload before the connection closes; non-SSE errors keep the existing JSON-body convention.

## Event emission threading

A single `EventEmitter` singleton in `packages/core/src/events.ts` is the bus. Producers emit:

- `attachGraphToEventBus` (`events.ts`) → `node-added`, `node-updated`, `node-removed`, `edge-added`, `edge-removed`. It subscribes to a project's graph and re-emits every node and edge mutation, whichever module made it (extract, ingest, promotion). The daemon and `neat watch` attach it before the first extraction.
- `ingest.ts` → `stale-transition` (a provenance flip is an attribute update to the graph, so ingest emits it itself)
- `ingest/error-events.ts` → `incident`
- `extract/index.ts` and `watch.ts` → `extraction-complete`
- `policy.ts` → `policy-violation`
- `findings-ledger.ts` → `finding`

Consumers subscribe inside the SSE handler in `api.ts` / `streaming.ts`. No direct producer-to-handler coupling.

## WebSocket transport (deferred)

Symmetric subscription (client subscribes to specific node ids, sends ping/pong, etc.) waits for a successor ADR. Triggered when a client surfaces a concrete need SSE can't cover. SSE is sufficient for one-way streaming and is the MVP transport.

## Per-event filtering inside SSE (deferred)

The default-project mount streams every event for the default graph; the `/projects/:project/events` mount streams events for that project. Filtering by node id or edge type within a stream is a successor concern.

## Authority

`packages/core/src/api.ts` for `/projects` and the `/events` routes. The SSE writer (heartbeat, backpressure, the trigger streams) in `packages/core/src/streaming.ts`. Event bus in `packages/core/src/events.ts`. Producers in ingest / extract / watch / policy / findings modules emit through the bus.

## Enforcement

Regression tests in `contracts.test.ts` cover: `/events` endpoint with `text/event-stream` content-type, dual-mount per ADR-026, event-type taxonomy locked (ten types), `/projects` endpoint shape, heartbeat interval, backpressure cap.

Full rationale: [ADR-051](../decisions.md#adr-051--frontend-facing-api-contract).
