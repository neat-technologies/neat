// Connectors plane — the provider-agnostic pull/map/fuse pipeline
// (docs/contracts/connectors.md, docs/connectors/README.md, ADR-124).
//
// A provider module (packages/core/src/connectors/<provider>/, none shipped
// yet) owns exactly two things: fetching `ObservedSignal[]` off its own API
// (`ObservedConnector.poll`) and mapping a signal's targetKind/targetName to
// a NEAT node id (the `resolveTarget` callback below). Everything after that
// — resolving a static call site, minting the OBSERVED edge — is written
// once, here, and is identical for every provider: a connector-sourced edge
// and a span-sourced edge carry the same provenance and land through the
// same mutation primitives OTel ingest uses (README.md's opening paragraph).
//
// Mutation authority (ADR-030 — see contracts.test.ts's "Lifecycle contract"
// audit): only ingest.ts and extract/* may call a graph mutator directly.
// This module never does — every node/edge write below goes through an
// ingest.ts primitive (`ensureServiceNode`, `ensureObservedFileNode`,
// `upsertObservedEdge`), exported for exactly this reuse. A future
// provider's own target-node creation (a Supabase table InfraNode, say)
// belongs in ingest.ts too, for the same reason — this module only ever
// calls into it, never mutates the graph itself.

import { NodeType, parseFileId, Provenance, type EdgeTypeValue, type GraphEdge, type ObservedVia } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import {
  appendConnectorIncident,
  ensureInfraNode,
  ensureObservedFileNode,
  ensureServiceNode,
  mergeObservedColumns,
  mergeObservedDeployState,
  mergeObservedDeployContext,
  mergeObservedInfraSpec,
  reconcileObservedRelPath,
  retireObservedInfraSpecs,
  upsertObservedEdge,
  type CallSite,
  readErrorEvents,
} from '../ingest.js'
import { syncPlatformWorkflows } from '../ingest/platform-workflow.js'
import { CRM_OBJECT_KIND, linkN8nCrmSteps } from '../extract/n8n/crm.js'
import type { ConnectorContext, CredentialSource, ObservedConnector, ObservedSignal } from './types.js'
import { recordConnectorPoll, sanitizePollError } from './status.js'
import { cpuHold } from '../cpu-hold.js'
import { observeK8sPoll } from '../healthy-baseline.js'
import { markNeatWrite, type NeatWriteRecordLike } from '../ingest/connector-write.js'
import path from 'node:path'

export type {
  ConnectorCallSite,
  ConnectorContext,
  CredentialSource,
  ObservedConnector,
  ObservedSignal,
  PlatformWorkflowSignal,
} from './types.js'

// env-unscoped, matching the sentinel identity.ts uses for "no deployment
// signal" (ADR-074 §2) — a connector signal carries no
// deployment.environment(.name) the way an OTel span might.
const NO_ENV = 'unknown'

// The incident ids already in each ledger, read once per process from the ledger's tail, for connectors whose ids
// name one occurrence (`once`, connectors.md §10): a restart doesn't write and announce them again.
const ledgerIncidentIds = new Map<string, Promise<Set<string>>>()

function incidentIdsIn(errorsPath: string): Promise<Set<string>> {
  let ids = ledgerIncidentIds.get(errorsPath)
  if (!ids) {
    ids = readErrorEvents(errorsPath)
      .then((events) => new Set(events.map((e) => e.id).filter((id): id is string => typeof id === 'string')))
      .catch(() => new Set<string>())
    ledgerIncidentIds.set(errorsPath, ids)
  }
  return ids
}

/** Test seam: forget what was read from the ledgers. */
export function resetLedgerIncidentIds(): void {
  ledgerIncidentIds.clear()
}

/**
 * What a provider's target-resolution step hands back for one signal. The
 * generic pipeline needs both endpoints of the edge it's about to mint:
 *
 * - `serviceName` is the NEAT manifest service whose code produced the
 *   signal — the edge's source. The shared pipeline turns it into a plain
 *   ServiceNode id, or a FileNode id once the fuse step below resolves the
 *   signal's callSite against it.
 * - `targetNodeId` is the id the provider's own mapping already resolved —
 *   an `infraId(...)` sub-resource, a RouteNode, a ServiceNode, whatever
 *   (see each provider's docs/connectors/<provider>.md §Fusion).
 *
 * Returning `null` skips the signal honestly: an unresolvable target never
 * fabricates a node or edge (the same discipline file-awareness.md §6
 * states for OTel ingest).
 */
export interface ResolvedConnectorTarget {
  targetNodeId: string
  serviceName: string
  edgeType: EdgeTypeValue
  /**
   * Set when `targetNodeId` names an InfraNode no static extractor has (yet)
   * declared — the honest "observed but undeclared" fallback
   * (docs/contracts/connectors.md §4a, ADR-133). A provider's `resolveTarget`
   * has no mutation authority of its own (ADR-030), so it declares the need
   * here instead of creating the node itself; the generic pipeline below
   * calls `ensureInfraNode` before minting the edge. `targetNodeId` MUST equal
   * `infraId(kind, name)` when this is set.
   */
  ensureInfraNode?: { kind: string; name: string; provider: string }
  /**
   * The edge's source node, when the provider's resolution already knows it and it
   * is neither a service nor a file: an n8n run's previous step, or the workflow that
   * contains the step that ran (ADR-299 decision 4). When set, the edge is minted from
   * this node as it stands: no service auto-create and no call-site fusion. A source
   * that isn't in the graph drops the signal honestly, like a missing target.
   */
  sourceNodeId?: string
}

export type ResolveConnectorTarget = (
  signal: ObservedSignal,
  ctx: ConnectorContext,
) => ResolvedConnectorTarget | null

export interface ConnectorPollResult {
  // Signals connector.poll() returned this tick.
  signalCount: number
  // Fresh OBSERVED edges minted.
  edgesCreated: number
  // Existing OBSERVED edges whose signal block advanced.
  edgesUpdated: number
  // Signals that resolved to no target (resolveTarget returned null, or the
  // resolved target/service node doesn't exist in the graph yet) — dropped
  // honestly rather than minting a fabricated edge. An incident-emitting
  // signal (ADR-185) that resolves and writes counts as neither an edge nor
  // unresolved; a signal count that exceeds edges+unresolved is the tick's
  // incident tally.
  unresolved: number
}

// #803 — file-grain a connector observation by attribution. A pull-connector's
// signal carries the target (table / route) it observed but no source location —
// the provider telemetry never recorded which line called it. The static
// extractor does: `<client>.from('table')` mints a `file → target` EXTRACTED
// edge. So when a connector observes `service → target` with no call site of its
// own, land the OBSERVED edge on the file that statically makes that call —
// but only when exactly one file in the service does, so the attribution is a
// fact, not a guess. Ambiguous (several call sites) or none → service-coarse,
// honestly (connectors.md — never fabricate a source).
function staticCallSiteFor(
  graph: NeatGraph,
  serviceName: string,
  targetNodeId: string,
): CallSite | undefined {
  if (!graph.hasNode(targetNodeId)) return undefined
  const sites: CallSite[] = []
  for (const edgeId of graph.inboundEdges(targetNodeId)) {
    const edge = graph.getEdgeAttributes(edgeId) as GraphEdge
    if (edge.provenance !== Provenance.EXTRACTED) continue
    const parsed = parseFileId(edge.source)
    if (!parsed || parsed.service !== serviceName || !edge.evidence) continue
    const site: CallSite = { relPath: edge.evidence.file }
    if (edge.evidence.line !== undefined) site.line = edge.evidence.line
    sites.push(site)
  }
  return sites.length === 1 ? sites[0] : undefined
}

// #803 — file-grain an *ingress* observation whose target is a RouteNode.
// `staticCallSiteFor` can't reach a route: routes.ts owns a route via
// `service ──CONTAINS──▶ route`, not a `file → route` call-site edge, so there
// is nothing inbound to attribute through. But the RouteNode already records
// its own definition site — `path` (the service-relative source file routes.ts
// parsed the route from) and `line`. So a connector that observes a route being
// hit (Cloudflare Workers, Firebase Hosting) file-grains onto that recorded
// site directly: the route's own source location, a fact the static pass
// already established, never a guess. This generalizes what railway/index.ts
// does per-connector — it reads `route.path`/`route.line` into the signal's own
// `callSite` in its map layer — into the shared pipeline, so every
// route-targeting connector file-grains the same way without duplicating the
// lookup. (Railway keeps setting its own `callSite`, which still wins below;
// this only covers connectors that resolve a route target but carry no
// callSite of their own.)
function routeCallSiteFor(graph: NeatGraph, targetNodeId: string): CallSite | undefined {
  if (!graph.hasNode(targetNodeId)) return undefined
  const attrs = graph.getNodeAttributes(targetNodeId) as { type?: string; path?: string; line?: number }
  if (attrs.type !== NodeType.RouteNode || !attrs.path) return undefined
  const site: CallSite = { relPath: attrs.path }
  if (attrs.line !== undefined) site.line = attrs.line
  return site
}

// Replay one aggregate signal onto an edge from a resolver-named source (ADR-299
// decision 4), the same per-call replay the service and file path below does.
function upsertSignalEdges(
  graph: NeatGraph,
  signal: ObservedSignal,
  edgeType: EdgeTypeValue,
  sourceId: string,
  targetId: string,
  via: ObservedVia,
  env?: string,
): 'created' | 'updated' | 'missing' | 'skip' {
  const calls = Math.trunc(signal.callCount)
  if (!Number.isFinite(calls) || calls < 1) return 'skip'
  if (sourceId === targetId || !graph.hasNode(sourceId) || !graph.hasNode(targetId)) return 'missing'
  const errors = Number.isFinite(signal.errorCount) ? Math.min(Math.max(Math.trunc(signal.errorCount), 0), calls) : 0
  let created = false
  for (let i = 0; i < calls; i++) {
    const result = upsertObservedEdge(graph, edgeType, sourceId, targetId, signal.lastObservedIso, i < errors, { via, ...(env ? { env } : {}) })
    if (!result) return 'missing'
    if (i === 0) created = result.created
  }
  return created ? 'created' : 'updated'
}

/**
 * One poll cycle: fetch, map, fuse, mint. Pure with respect to `ctx` — the
 * caller (`startConnectorPollLoop` below, or a one-shot `neat sync`) owns
 * advancing `ctx.since` between calls.
 */
export async function runConnectorPoll(
  connector: ObservedConnector,
  ctx: ConnectorContext,
  graph: NeatGraph,
  resolveTarget: ResolveConnectorTarget,
): Promise<ConnectorPollResult> {
  const signals = await connector.poll(ctx)
  // The plane this poll observes on (#1979, #2084), on every edge and node it mints.
  const via: ObservedVia = `connector:${connector.provider}`
  let edgesCreated = 0
  let edgesUpdated = 0
  let unresolved = 0
  // A CRM object node was stamped this tick, so n8n steps that read or write it can
  // now resolve (ADR-304).
  let crmObjectsRead = false

  for (const signal of signals) {
    // Inventory (#1484) — clear the spec off nodes whose object is gone. It names
    // a kind, not a node, so it needs no target.
    if (signal.infraInventory) {
      retireObservedInfraSpecs(graph, signal.infraInventory)
      continue
    }

    const resolved = resolveTarget(signal, ctx)
    if (!resolved) {
      unresolved++
      continue
    }

    // Incident-emitting connector (ADR-185, connectors.md §10). A signal that
    // carries a failure the provider recorded writes an OBSERVED incident on
    // the resolved node instead of minting an edge — the terminal write is the
    // only thing that differs. resolveTarget already resolved `targetNodeId`
    // through the fused-node lookup, so the incident attributes to the extracted
    // node get_incident_history / get_root_cause read, never a twin. Ensure the
    // originating service exists as an endpoint first (the same auto-create the
    // edge path does below), so a service-anchored incident lands on a real node
    // even for a service OTel never reached. Dropped honestly when the pipeline
    // has no ledger to write to (`ctx.errorsPath` absent — a programmatic caller
    // that opted out) or the resolved node still isn't in the graph — the same
    // missing-target discipline the edge path holds.
    // Deploy-state stamp (ADR-225) — a k8s deploy-state signal carries the
    // running image / ready replicas to record on the service node as OBSERVED
    // attributes, no edge and no incident. Ensure the service node (the same
    // auto-create the incident/edge paths do), stamp the observed deploy state
    // via the ingest primitive (the additive-node-attribute path, mirroring
    // `mergeObservedColumns`), and stop — a deploy-state-only signal (callCount 0,
    // no incident) mints nothing else. This records the running image for *every*
    // workload, healthy included, so the declared-vs-observed compare catches a
    // stuck rollout that fires no incident.
    if (signal.deployState) {
      ensureServiceNode(graph, resolved.serviceName, NO_ENV, via)
      mergeObservedDeployState(graph, resolved.targetNodeId, signal.deployState)
      continue
    }

    // Platform-sourced workflows (ADR-301): the account's whole list from one read,
    // owned by the account node the resolver names and the pipeline ensures.
    if (signal.workflows) {
      if (!resolved.ensureInfraNode) {
        unresolved++
        continue
      }
      const { kind, name, provider } = resolved.ensureInfraNode
      ensureInfraNode(graph, kind, name, provider)
      syncPlatformWorkflows(graph, {
        platform: signal.workflows.platform,
        ownerNodeId: resolved.targetNodeId,
        workflows: signal.workflows.present,
        at: signal.lastObservedIso,
        ...(ctx.env ? { env: ctx.env } : {}),
        keepUnlabelled: ctx.accountReadUnlabelled?.() === true,
      })
      continue
    }

    // Infra-spec stamp (#1481) — a live object's spec onto its InfraNode, which
    // the resolver names and the pipeline ensures. No edge, no incident.
    if (signal.infraSpec) {
      if (!resolved.ensureInfraNode) {
        unresolved++
        continue
      }
      const { kind, name, provider } = resolved.ensureInfraNode
      ensureInfraNode(graph, kind, name, provider)
      if (kind === CRM_OBJECT_KIND) crmObjectsRead = true
      mergeObservedInfraSpec(graph, resolved.targetNodeId, signal.infraSpec)
      // A spec read can carry the object's columns too (a HubSpot object type's
      // properties); a no-op for a kind that holds none.
      mergeObservedColumns(graph, resolved.targetNodeId, signal.columns)
      continue
    }

    if (signal.incident) {
      ensureServiceNode(graph, resolved.serviceName, NO_ENV, via)
      if (!ctx.errorsPath || !graph.hasNode(resolved.targetNodeId)) {
        unresolved++
        continue
      }
      // Written once: an occurrence already in the ledger, from this process or before a restart, is skipped.
      const seen = signal.incident.once ? await incidentIdsIn(ctx.errorsPath) : undefined
      if (seen?.has(signal.incident.id)) continue
      seen?.add(signal.incident.id)
      // The workload's deploy context goes onto its node (ADR-243); the incident keeps
      // its identity only.
      if (signal.incident.deployContext) {
        mergeObservedDeployContext(
          graph,
          resolved.targetNodeId,
          signal.incident.id,
          signal.incident.timestamp,
          signal.incident.deployContext,
        )
      }
      await appendConnectorIncident(ctx.errorsPath, {
        id: signal.incident.id,
        timestamp: signal.incident.timestamp,
        service: signal.incident.service,
        errorType: signal.incident.errorType,
        errorMessage: signal.incident.errorMessage,
        ...(signal.incident.errorDetail ? { errorDetail: signal.incident.errorDetail } : {}),
        ...(signal.incident.attributes ? { attributes: signal.incident.attributes } : {}),
        affectedNode: resolved.targetNodeId,
        ...(ctx.env ? { env: ctx.env } : {}),
      }, ctx.project)
      continue
    }

    // Honest-fallback declaration (§ResolvedConnectorTarget doc) — ensure the
    // InfraNode exists before the upsert below needs it to. Idempotent no-op
    // once the node is created on a later poll.
    if (resolved.ensureInfraNode) {
      const { kind, name, provider } = resolved.ensureInfraNode
      ensureInfraNode(graph, kind, name, provider)
    }

    // A source the resolver named itself (ADR-299): an n8n step or workflow. The
    // edge goes from that node as it stands, with no service auto-create and no
    // call-site fusion, and only when both ends are already in the graph.
    if (resolved.sourceNodeId !== undefined) {
      const minted = upsertSignalEdges(graph, signal, resolved.edgeType, resolved.sourceNodeId, resolved.targetNodeId, via, ctx.env)
      if (minted === 'skip') continue
      if (minted === 'missing') unresolved++
      else if (minted === 'created') edgesCreated++
      else edgesUpdated++
      continue
    }

    // ADR-157 — when the provider's signal parsed columns off its query text
    // (Neon / Supabase `pg_stat_statements`), merge them onto the resolved table
    // node as OBSERVED column attributes, through the same ingest primitive OTel
    // ingest uses. A no-op for a non-table target or a signal with no columns, so
    // a route / REST-path signal grows nothing.
    mergeObservedColumns(graph, resolved.targetNodeId, signal.columns)

    // Same shape ingest.ts's handleSpan uses for every span: auto-create a
    // minimal ServiceNode the first time this service is seen so the edge
    // upsert below always has a source endpoint, even for a service the
    // static extractor hasn't reached (or never will, in an OTel-less setup).
    const serviceNodeId = ensureServiceNode(graph, resolved.serviceName, NO_ENV, via)

    // File-grain fusion when the signal carries a call site, through the
    // same reconcileObservedRelPath path OTel ingest uses (file-awareness.md
    // §4) — service-level, honestly, when it doesn't (§6, never fabricated).
    const callSite: CallSite | undefined = signal.callSite
      ? { relPath: signal.callSite.file, line: signal.callSite.line }
      : routeCallSiteFor(graph, resolved.targetNodeId) ??
        staticCallSiteFor(graph, resolved.serviceName, resolved.targetNodeId)
    const sourceId = callSite
      ? ensureObservedFileNode(graph, resolved.serviceName, serviceNodeId, callSite, via)
      : serviceNodeId
    const evidence = callSite
      ? {
          file: reconcileObservedRelPath(graph, resolved.serviceName, callSite.relPath),
          line: callSite.line,
        }
      : undefined

    // upsertObservedEdge increments its signal block by exactly one call per
    // invocation — the right unit for a single span, but a connector signal
    // is already an aggregate over the whole poll window (`callCount` calls,
    // `errorCount` of them failing). Replay it that many times so the
    // edge's spanCount/errorCount — and the confidence grade derived from
    // them, ADR-066 — land the same as if `callCount` individual spans had
    // arrived, rather than undercounting a batched signal down to +1.
    const calls = Math.trunc(signal.callCount)
    // A non-finite count (NaN/Infinity from a provider's shape drift) is
    // neither an observation nor an honest miss — drop it rather than letting
    // a zero-iteration loop below tally a phantom edge update (gate #8).
    if (!Number.isFinite(calls) || calls < 1) continue
    const errors = Number.isFinite(signal.errorCount)
      ? Math.min(Math.max(Math.trunc(signal.errorCount), 0), calls)
      : 0

    let created = false
    let ok = true
    for (let i = 0; i < calls; i++) {
      const result = upsertObservedEdge(
        graph,
        resolved.edgeType,
        sourceId,
        resolved.targetNodeId,
        signal.lastObservedIso,
        i < errors,
        { evidence, via, ...(ctx.env ? { env: ctx.env } : {}) },
      )
      if (!result) {
        // Target node doesn't exist yet — an extractor gap (supabase.md
        // §Static extractor gap documents exactly this case) or a provider
        // that hasn't minted it. Honest miss, not a crash.
        ok = false
        break
      }
      if (i === 0) created = result.created
    }
    if (!ok) {
      unresolved++
      continue
    }
    if (created) edgesCreated++
    else edgesUpdated++
  }

  // The export's HubSpot steps join the object nodes this read put in the graph. The
  // edges are EXTRACTED, from the export; extract/n8n/crm.ts mints them (ADR-304).
  if (crmObjectsRead) linkN8nCrmSteps(graph)

  // The healthy baseline (ADR-270): after a poll that read live object specs,
  // record what it read and roll the baseline while the system is healthy. Kept
  // beside the incident ledger; a programmatic caller with no ledger opts out.
  if (ctx.errorsPath && signals.some((s) => s.infraSpec !== undefined)) {
    await observeK8sPoll(graph, signals, { dir: path.dirname(ctx.errorsPath), errorsPath: ctx.errorsPath })
  }

  return { signalCount: signals.length, edgesCreated, edgesUpdated, unresolved }
}

export interface ConnectorPollLoopOptions {
  intervalMs?: number
  onError?: (err: unknown) => void
  // The connector's config-entry id (ADR-130). When set, every tick — success
  // and failure — is recorded to the in-process status tracker (status.ts) the
  // connector-status endpoint reads (ADR-136). A programmatic connector with no
  // id records nothing and never appears on that endpoint.
  connectorId?: string
  // Hosted profile (connectors.md §3: "profile changes credential source"). When set, the loop resolves a
  // fresh credential from this broker before every poll and uses it for that tick, instead of the static
  // `ctx.credentials` captured at loop start — so a short-lived access token brokered by the control plane
  // (INFRA-ADR-011) is renewed before it expires. The source is expected to cache and only refetch near
  // expiry, so this is cheap per tick. A broker failure surfaces as an error tick (the poll is skipped, not
  // run credential-less). Absent = local profile: `ctx.credentials` is used unchanged every tick.
  refreshCredentials?: () => Promise<Record<string, unknown>>
}

const DEFAULT_POLL_INTERVAL_MS = 60_000

/**
 * Recurring wrapper around `runConnectorPoll` — the same setInterval +
 * unref + try/catch + stop-closure shape `startStalenessLoop` (ingest.ts)
 * already uses for the daemon's per-project background tasks, reused here
 * rather than reinvented. `daemon.ts` wires this in exactly where it wires
 * `startStalenessLoop`, tearing both down together per project slot.
 *
 * Advances `since` to the tick's own start time after every successful
 * poll — the next tick asks the provider for "since last tick" rather than
 * replaying. A tick that throws logs and leaves `since` where it was, so a
 * transient provider outage doesn't silently skip the gap once it recovers.
 */
// What one poll of a running loop did, for a caller that asked for it (the manual poll route).
export type ConnectorTickOutcome =
  | { outcome: 'ok'; signalCount: number; warning?: string; note?: string }
  | { outcome: 'error'; error: string }
  // A tick already reading didn't finish within the caller's wait, so this one was dropped before it read.
  | { outcome: 'busy' }

// How long a manual poll waits for a tick already reading before it gives up.
export const MANUAL_POLL_WAIT_MS = 30_000

// The running loops, by project and connector id, so a manual poll (POST /connectors/:id/poll) polls the same
// connector, with its baselines and its `since`, instead of a fresh one that has neither (#2637).
const runningLoops = new Map<string, (cancelled?: () => boolean) => Promise<ConnectorTickOutcome>>()
const loopKey = (project: string | undefined, id: string): string => `${project ?? ''}\u0000${id}`

/**
 * Poll a running loop now, in turn with its own ticks; undefined when no loop runs for that connector. When a tick
 * already reading holds the queue past `waitMs`, this poll is dropped before it reads and answers `busy`.
 */
export function pollRunningConnector(
  project: string | undefined,
  id: string,
  waitMs: number = MANUAL_POLL_WAIT_MS,
): Promise<ConnectorTickOutcome> | undefined {
  const runTick = runningLoops.get(loopKey(project, id))
  if (!runTick) return undefined
  let started = false
  let gaveUp = false
  const tick = runTick(() => {
    if (gaveUp) return true
    started = true
    return false
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const wait = new Promise<ConnectorTickOutcome>((resolve) => {
    timer = setTimeout(() => {
      if (started) return
      gaveUp = true
      resolve({ outcome: 'busy' })
    }, waitMs)
  })
  return Promise.race([tick, wait]).finally(() => clearTimeout(timer))
}

export function startConnectorPollLoop(
  connector: ObservedConnector,
  ctx: ConnectorContext,
  graph: NeatGraph,
  resolveTarget: ResolveConnectorTarget,
  options: ConnectorPollLoopOptions = {},
): () => void {
  let stopped = false
  let since = ctx.since
  const intervalMs = options.intervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const connectorId = options.connectorId
  const onError =
    options.onError ??
    ((err: unknown) => console.error(`[neatd] connector poll failed (${connector.provider})`, err))

  // One poll at a time: a manual poll waits for a tick that is reading, and the next tick waits for it, so a
  // connector that keeps counts or a window never reads the same calls twice.
  let queue: Promise<unknown> = Promise.resolve()
  // Ticks queued or reading. A timer tick is skipped while any is, so a poll slower than its interval never builds a
  // backlog that then runs back to back; a manual poll still queues and waits.
  let pending = 0
  const runTick = (cancelled?: () => boolean): Promise<ConnectorTickOutcome> => {
    pending++
    const run = queue.then(async (): Promise<ConnectorTickOutcome> => {
      // A manual poll that stopped waiting is dropped here, before it reads.
      if (cancelled?.()) return { outcome: 'busy' }
      const tickStartedAt = new Date().toISOString()
      try {
        // Hosted profile: renew the brokered credential before polling (a no-op refetch when the cached
        // token is still fresh). Local profile leaves ctx.credentials untouched. A broker failure throws
        // here and is recorded as an error tick below — the poll never runs on a stale or absent credential.
        const credentials = options.refreshCredentials ? await options.refreshCredentials() : ctx.credentials
        const result = await runConnectorPoll(connector, { ...ctx, credentials, since, until: tickStartedAt }, graph, resolveTarget)
        since = tickStartedAt
        // Record the successful tick for the status endpoint (ADR-136). This is
        // additive to the poll — it never changes what the tick mints or how
        // `since` advances.
        const warning = connector.pollWarning?.()
        if (connectorId) {
          recordConnectorPoll(connectorId, {
            outcome: 'ok',
            at: tickStartedAt,
            signalsLastPoll: result.signalCount,
            ...(warning ? { warning } : {}),
          })
        }
        const note = warning ? undefined : connector.pollNote?.()
        return { outcome: 'ok', signalCount: result.signalCount, ...(warning ? { warning } : {}), ...(note ? { note } : {}) }
      } catch (err) {
        onError(err)
        // The failed tick becomes a queryable fact instead of only a log line.
        // `sanitizePollError` keeps the recorded message short and secret-free.
        const error = sanitizePollError(err)
        if (connectorId) recordConnectorPoll(connectorId, { outcome: 'error', at: tickStartedAt, error })
        return { outcome: 'error', error }
      }
    })
    queue = run
    void run.finally(() => {
      pending--
    })
    return run
  }

  const tick = (): void => {
    if (stopped || pending > 0) return
    // A poll runs on a timer, between requests (cpu-hold.ts).
    void cpuHold.run('connector-poll', () => runTick())
  }

  const key = connectorId ? loopKey(ctx.project, connectorId) : undefined
  if (key) runningLoops.set(key, runTick)

  // Poll once immediately, then on the interval — a freshly-added connector
  // produces OBSERVED data and a queryable status right away instead of sitting
  // idle until the first interval elapses (#871: an operator watched an idle
  // connector for minutes with no signal it was even scheduled).
  tick()
  const interval = setInterval(tick, intervalMs)
  if (typeof interval.unref === 'function') interval.unref()
  return () => {
    stopped = true
    clearInterval(interval)
    if (key && runningLoops.get(key) === runTick) runningLoops.delete(key)
  }
}

/**
 * One project's registered connector, ready for `daemon.ts` to poll on an
 * interval. Deliberately thin — no config-loading or credential-broker logic
 * lives here (that's provider- and profile-specific, later work per
 * docs/contracts/connectors.md §3); this is just the seam a daemon slot
 * wires a connector through.
 */
export interface ConnectorRegistration {
  // The config-entry id this registration was built from, when it came from
  // ~/.neat/connectors.json (ADR-130). The daemon threads it into the poll loop
  // so every tick is recorded per-id for the connector-status endpoint
  // (ADR-136). Absent for a programmatic registration a caller passes directly.
  id?: string
  connector: ObservedConnector
  credentials: Record<string, unknown>
  resolveTarget: ResolveConnectorTarget
  intervalMs?: number
  // A refreshable credential (connector-config.md §9, ADR-230) resolves to a per-tick source instead of a
  // fixed record — a GCP service-account key that mints and re-mints a ~1h token. When set, the daemon wires
  // it to the poll loop's `refreshCredentials` option so a long-running local GCP connector never polls with
  // a dead token. Absent for a static credential (the common case), which the loop reuses unchanged per tick.
  refreshCredentials?: CredentialSource
}

/**
 * Mark the graph after a connector write (ADR-295 decision 9, ADR-299 decision 9).
 * The plane holds the mutation authority a provider module doesn't (connectors.md
 * section 4a, ADR-030), so whoever runs a write hands its record here; only a
 * `written` record marks anything. Provider-agnostic: any writer's record works.
 */
export function markConnectorWrite(graph: NeatGraph, record: NeatWriteRecordLike): number {
  return markNeatWrite(graph, record)
}
