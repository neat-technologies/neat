// Railway connector (ADR-127, docs/connectors/railway.md) — the second
// connectors-plane provider after the shared pull/map/fuse scaffold
// (ADR-124, connectors/index.ts). Railway names nothing in application code:
// the signal comes entirely from Railway's own edge/ingress layer (httpLogs)
// and L4 flow records (networkFlowLogs), so fusion binds onto the RouteNode
// `extract/routes.ts` already builds — the same node an OBSERVED server span
// would fuse onto if the app were OTel-instrumented — rather than a
// client-SDK call site the way the Supabase connector design does.

import { EdgeType, serviceId } from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import {
  ROUTE_TARGET_KIND,
  SignalCounts,
  countRouteRequest,
  isHttpErrorStatus,
  serviceRoutes,
  type ServiceRoute,
} from '../route-request-logs.js'
import type {
  ConnectorContext,
  ObservedConnector,
  ObservedSignal,
  ResolveConnectorTarget,
} from '../index.js'
import type { RailwayConnectorConfig, RailwayHttpLogEntry, RailwayNetworkFlowLogEntry } from './types.js'
import {
  DEFAULT_MAX_LOOKBACK_MS,
  boundedRailwayStartDate,
  fetchRailwayHttpLogs,
  fetchRailwayNetworkFlowLogs,
  readRailwayToken,
  resolveLatestRailwayDeploymentId,
} from './client.js'

export type { RailwayConnectorConfig, RailwayHttpLogEntry, RailwayNetworkFlowLogEntry } from './types.js'
export { DEFAULT_RAILWAY_API_URL, resolveLatestRailwayDeploymentId } from './client.js'

// A signal's `targetKind` for this provider (README.md's "provider's own
// vocabulary" — connectors/index.ts never inspects these strings itself):
//
// - 'route'           — the record's (method, path) normalised onto an
//                        existing RouteNode (extract/routes.ts). targetName
//                        already carries that RouteNode's own graph id.
// - 'unmatched-route' — no RouteNode resolved. See createRailwayResolveTarget
//                        below for why this drops honestly rather than
//                        fabricating a target.
// - 'peer-service'    — a networkFlowLogs record naming another Railway
//                        service. targetName carries the raw Railway
//                        peerServiceId, resolved through config.serviceNameById.
const PEER_SERVICE_TARGET_KIND = 'peer-service'

// The polled service's routes, which its httpLogs are matched against
// (docs/connectors/railway.md §Fusion).
export function buildRailwayRouteIndex(graph: NeatGraph, serviceName: string): ServiceRoute[] {
  return serviceRoutes(graph, serviceName)
}

// ── httpLogs → ObservedSignal[] ─────────────────────────────────────────────
//
// Route-grain fusion (docs/connectors/railway.md §Fusion): normalise each
// record's `path` the same way route-match.ts normalises a client call
// site's URL path, then match against the polled service's own RouteNodes.
// A match carries the matched RouteNode's own `path`/`line` as this signal's
// callSite — reconciled onto the EXTRACTED service-relative path
// (connectors/index.ts's shared fuse step) the same way every other OBSERVED
// surface in NEAT lands file-grained, because that path IS the extracted
// path a static pass already walked (routes.ts's own file:line).
export function mapRailwayHttpLogsToSignals(
  entries: RailwayHttpLogEntry[],
  routeIndex: ServiceRoute[],
): ObservedSignal[] {
  const counts = new SignalCounts()
  if (!Array.isArray(entries)) return []

  for (const entry of entries) {
    // Drop a null/garbage slot or a row missing the method/path/timestamp a
    // signal needs, honestly, rather than throwing on `.toUpperCase()` /
    // normalizePathTemplate's `.split()` (connectors.md §4).
    if (!entry || typeof entry !== 'object') continue
    if (typeof entry.method !== 'string' || typeof entry.path !== 'string' || typeof entry.timestamp !== 'string') {
      continue
    }
    countRouteRequest(counts, routeIndex, {
      method: entry.method,
      path: entry.path,
      timestamp: entry.timestamp,
      isError: isHttpErrorStatus(entry.httpStatus),
    })
  }

  return counts.signals()
}

// ── networkFlowLogs → ObservedSignal[] ──────────────────────────────────────
//
// Service-dependency signal, independent of any route (docs/connectors/
// railway.md §Fusion — "independent of whether any route resolves for the
// traffic that produced the flow"). A record with no `peerServiceId` names
// no Railway-internal peer (public internet egress, say) and is dropped
// honestly — never guessed at.
export function mapRailwayNetworkFlowLogsToSignals(
  entries: RailwayNetworkFlowLogEntry[],
): ObservedSignal[] {
  const counts = new SignalCounts()
  if (!Array.isArray(entries)) return []

  for (const entry of entries) {
    // A null/garbage slot, or a record with no Railway-internal peer (public
    // egress carries a null peerServiceId), drops honestly rather than
    // throwing or being guessed at (connectors.md §4, railway.md §Fusion).
    if (!entry || typeof entry !== 'object') continue
    if (typeof entry.peerServiceId !== 'string' || entry.peerServiceId.length === 0) continue
    if (typeof entry.timestamp !== 'string') continue
    const isError = entry.dropCause !== null && entry.dropCause !== ''
    counts.add(entry.peerServiceId, isError, entry.timestamp, {
      targetKind: PEER_SERVICE_TARGET_KIND,
      targetName: entry.peerServiceId,
    })
  }

  return counts.signals()
}

// ── target resolution (README.md pipeline step 2 — provider-specific) ──────
//
// A pure function of (signal, ctx, config) — no graph access, unlike
// poll()/the route index above, which need a read-only graph query to match
// against existing RouteNodes. That matching already happened in poll();
// resolveTarget's job here is only the id-shape mapping README.md describes
// ("targetKind/targetName → NEAT node id").
export function createRailwayResolveTarget(config: RailwayConnectorConfig): ResolveConnectorTarget {
  return (signal: ObservedSignal) => {
    const serviceName = config.serviceNameById[config.serviceId]
    // This connector's own polled service has no configured mapping — a
    // config error, not something to guess past (docs/connectors/railway.md
    // §Fusion, "resolved once, never guessed").
    if (!serviceName) return null

    if (signal.targetKind === ROUTE_TARGET_KIND) {
      // targetName is already the exact RouteNode graph id poll()'s route
      // index resolved — this is the two-sided divergence's OBSERVED half,
      // landing on the same node the EXTRACTED client↔route CALLS edge
      // (route-match.ts, ADR-119) and a future OBSERVED server span (#576)
      // would.
      return { targetNodeId: signal.targetName, serviceName, edgeType: EdgeType.CALLS }
    }

    if (signal.targetKind === PEER_SERVICE_TARGET_KIND) {
      const peerName = config.serviceNameById[signal.targetName]
      // Unmapped peer serviceId — dropped honestly rather than guessed
      // (docs/connectors/railway.md §Fusion). A future config update adding
      // the mapping picks this traffic up on the next poll; it never
      // fabricates a peer identity in the meantime.
      if (!peerName) return null
      return { targetNodeId: serviceId(peerName), serviceName, edgeType: EdgeType.CONNECTS_TO }
    }

    // UNMATCHED_ROUTE_TARGET_KIND (and anything else unrecognised): no
    // RouteNode resolved for this traffic, and the scaffold's shared pipeline
    // (connectors/index.ts) has no primitive to auto-vivify one the way
    // ensureGraphqlOperationNode/ensureGrpcMethodNode do for an OTel span
    // (ingest.ts) — those exist on the OTLP-ingest path, not on
    // ResolveConnectorTarget's (signal, ctx) => ResolvedConnectorTarget
    // shape, which only names an id, never creates one. Even if it could:
    // RouteNode.path names the real source location a static extractor found
    // (packages/types/src/nodes.ts), when it found one — a
    // Railway-observed route with no static match has no honest value to
    // put there, so minting one here would fabricate provenance
    // (file-awareness.md §6). Returning null routes this through the
    // scaffold's own honest-miss path (ConnectorPollResult.unresolved)
    // instead of forcing an edge. See this PR's description for the gap
    // this leaves open: a route Railway observes but no static extractor
    // recognises today produces no missing-extracted divergence via this
    // connector, pending either a scaffold extension (observed-first target
    // creation, mirroring the OTel-ingest pattern) or a product decision on
    // how to represent it without fabricating a path.
    return null
  }
}

// ── connector ────────────────────────────────────────────────────────────────
//
// Constructed with a `graph` reference so poll() can read (never mutate,
// per ADR-030 mutation authority — every write this connector's signals
// eventually cause flows back through connectors/index.ts's ingest.ts
// primitives, not through this module) the polled service's existing
// RouteNodes to match httpLogs against, the same read-only access
// extract/calls/route-match.ts already has to the graph for the identical
// purpose on the static-extraction side.
export function createRailwayConnector(graph: NeatGraph, config: RailwayConnectorConfig): ObservedConnector {
  let warning: string | undefined
  return {
    provider: 'railway',
    pollWarning: () => warning,
    async poll(ctx: ConnectorContext): Promise<ObservedSignal[]> {
      const token = readRailwayToken(ctx.credentials)
      const now = new Date()
      const maxLookbackMs = config.maxLookbackMs ?? DEFAULT_MAX_LOOKBACK_MS
      const startDate = boundedRailwayStartDate(ctx.since, now, maxLookbackMs)
      const endDate = now.toISOString()

      // httpLogs is scoped by deploymentId, which is minted fresh on every
      // redeploy — resolved here, every poll, from the stable
      // (environmentId, serviceId) pair (client.ts). A service with no
      // deployment yet (or none this token can see) gets an honest empty
      // httpLogs result rather than a thrown error — the same "empty window,
      // not a failure" treatment an empty startDate..endDate range gets.
      const deploymentId = await resolveLatestRailwayDeploymentId(config, token)
      // allSettled, not all: httpLogs and networkFlowLogs are independent
      // surfaces (docs/connectors/railway.md §Surfaces), so one failing doesn't
      // discard a good result from the other. A failed one is the poll's warning,
      // and when every surface tried fails the poll does (connectors.md §8).
      const [httpLogsResult, flowLogsResult] = await Promise.allSettled([
        deploymentId ? fetchRailwayHttpLogs(config, token, deploymentId, startDate, endDate) : Promise.resolve([]),
        fetchRailwayNetworkFlowLogs(config, token),
      ])
      const unread: string[] = []
      if (httpLogsResult.status === 'rejected') unread.push(`request logs not read: ${(httpLogsResult.reason as Error).message}`)
      if (flowLogsResult.status === 'rejected') unread.push(`network flow logs not read: ${(flowLogsResult.reason as Error).message}`)
      warning = unread.length > 0 ? unread.join('; ') : undefined
      // With no deployment the request logs weren't tried, so they don't count as read.
      if (unread.length === (deploymentId ? 2 : 1)) throw new Error(warning)
      if (warning) console.warn(`[neat connector] railway: ${warning}`)
      const httpLogs = httpLogsResult.status === 'fulfilled' ? httpLogsResult.value : []
      const flowLogs = flowLogsResult.status === 'fulfilled' ? flowLogsResult.value : []

      const serviceName = config.serviceNameById[config.serviceId]
      const routeIndex = serviceName ? buildRailwayRouteIndex(graph, serviceName) : []

      return [
        ...mapRailwayHttpLogsToSignals(httpLogs, routeIndex),
        ...mapRailwayNetworkFlowLogsToSignals(flowLogs),
      ]
    },
  }
}
