import { EdgeType, NodeType, grpcMethodId, type GraphEdge, type RouteNode } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { databaseIdentity } from '../identity/database.js'
import type { ParsedSpan } from '../otel.js'
import { knownDatastoreEngine } from '../extract/infra/shared.js'
import type { SpanIngest } from './context.js'
import { ensureObservedFileNode, reconcileObservedRelPath } from './call-site.js'
import { ensureDatabaseNode } from './database.js'
import { upsertObservedEdge } from './edges.js'
import { ensureGrpcMethodNode } from './serving.js'
import {
  ensureFrontierNode,
  ensureServiceNode,
  lookupParentSpan,
  resolveServiceId,
  serviceIdForObservedAddress,
} from './service.js'
import { calleeAddress, isLoopbackHost } from './span.js'
import { findRouteNodeByRequestPath, serverRequestPath } from './route.js'

// Which node a calling span reaches, decided once here and read by both the mint
// below and an incident's dependencyNode (ADR-306). Read-only: these name the
// target; ingestPeerSpan creates it. The caller-side gate (spanMintsObservedEdge)
// stays with each caller.

// An opentracing datastore client: engine from `peer.service`, host from
// `peer.hostname` (#1415).
export function datastoreTarget(
  span: ParsedSpan,
): { id: string; host: string; engine: string } | undefined {
  const engine = knownDatastoreEngine(span.peerService)
  if (!engine || !span.peerHostname) return undefined
  return { id: databaseIdentity(engine, span.peerHostname).id, host: span.peerHostname, engine }
}

// The gRPC method a CLIENT span invoked (#1413).
export function grpcMethodTarget(
  span: ParsedSpan,
): { id: string; rpcService: string; rpcMethod: string } | undefined {
  if (span.rpcSystem !== 'grpc' || !span.rpcService || !span.rpcMethod) return undefined
  return { id: grpcMethodId(span.rpcService, span.rpcMethod), rpcService: span.rpcService, rpcMethod: span.rpcMethod }
}

// The peer host tier. Undefined when the host is absent, the span's own service, or
// loopback (the parent-span fallback owns that call). Otherwise the host, and the
// ServiceNode it resolves to, or null when NEAT cannot place it (a FrontierNode
// candidate). A host that resolves back to the caller is null too.
export function peerServiceTarget(
  graph: NeatGraph,
  span: ParsedSpan,
  env: string,
  sourceId: string,
): { host: string; id: string | null; self: boolean } | undefined {
  const host = calleeAddress(span)
  if (!host || host === span.service || isLoopbackHost(host)) return undefined
  const id = resolveServiceId(graph, host, env) ?? serviceIdForObservedAddress(graph, host)
  return { host, id: id && id !== sourceId ? id : null, self: id === sourceId }
}

// The route a call to a resolved peer service reached: the peer's declared route
// matching the client span's request path and method, exactly one or none (the
// same matcher a SERVER span joins its declared route by, ADR-253). Gives a
// declared `file -> route` CALLS (ADR-119) its OBSERVED twin at route grain, so
// the pair compares at the grain they share instead of reading the route call as
// never observed (#1976). Never mints a RouteNode: a concrete path names no route.
export function peerRouteTarget(
  graph: NeatGraph,
  span: ParsedSpan,
  peerServiceId: string,
): string | undefined {
  const requestPath = serverRequestPath(span)
  if (!requestPath || !graph.hasNode(peerServiceId)) return undefined
  const name = (graph.getNodeAttributes(peerServiceId) as { name?: string }).name
  return name ? findRouteNodeByRequestPath(graph, name, span.httpMethod, requestPath) : undefined
}

// The service a loopback HTTP call reached (#1969). `localhost:3102` names no
// service, so the peer-host tier skips it and the edge comes from the callee's
// parent-span lookup instead. The client span still carries its request path and
// method: the one route of another service that serves them (the matcher a SERVER
// span joins its route by, ADR-253) names the service. None or several name
// nothing. Read-only, for an incident's dependencyNode; the edge is unchanged.
export function loopbackServiceTarget(graph: NeatGraph, span: ParsedSpan): string | undefined {
  const host = calleeAddress(span)
  if (!host || !isLoopbackHost(host)) return undefined
  const requestPath = serverRequestPath(span)
  if (!requestPath) return undefined
  const services = new Set<string>()
  graph.forEachNode((_id, attrs) => {
    const a = attrs as RouteNode
    if (a.type === NodeType.RouteNode && a.service !== span.service) services.add(a.service)
  })
  const owners = new Set<string>()
  for (const svc of services) {
    const route = findRouteNodeByRequestPath(graph, svc, span.httpMethod, requestPath)
    if (!route) continue
    for (const edgeId of graph.inboundEdges(route)) {
      const e = graph.getEdgeAttributes(edgeId) as GraphEdge
      if (e.type !== EdgeType.CONTAINS) continue
      if ((graph.getNodeAttributes(e.source) as { type?: string }).type === NodeType.ServiceNode) owners.add(e.source)
    }
  }
  return owners.size === 1 ? [...owners][0] : undefined
}

// Every span the typed branches in handleSpan did not claim: a cross-service call,
// an opentracing datastore client, a gRPC client call, or a callee resolved from
// its parent span.
export function ingestPeerSpan(s: SpanIngest): void {
  const {
    ctx,
    span,
    ts,
    nowMs,
    env,
    sourceId,
    isError,
    durationMs,
    errorDetail,
    callSiteEvidence,
    observedSource,
    mintsFromCallerSide,
  } = s
  // Possibly a cross-service call. Resolve the peer; if it matches a known
  // ServiceNode, record an OBSERVED CALLS edge to the typed target. If it
  // matches nothing — pod IP, ingress hostname, AWS PrivateLink endpoint —
  // create a FrontierNode placeholder and record an OBSERVED edge to that
  // FrontierNode so the call carries the same provenance + signal-block +
  // graded confidence as any other OBSERVED edge (ADR-068). The target ref
  // identifies the node-type; provenance describes how the edge was learned.
  // promoteFrontierNodes (run by the extract orchestrator) rewrites the
  // target ref once a later round resolves the host; the edge's provenance
  // stays OBSERVED across promotion.
  // A loopback host (localhost / 127.0.0.0/8 / ::1) is skipped here: it never
  // resolves to a distinct peer, and minting frontier:localhost would double
  // the edge that the callee's parent-span fallback already records for this
  // same call (issues #590, #577). Leaving resolvedViaAddress false hands the
  // call to that fallback instead.
  let resolvedViaAddress = false

  // An opentracing datastore client (#1415). A Jaeger-converted datastore span
  // carries no `db.system` — it names the engine in `peer.service` and the host in
  // `peer.hostname` (DeathStarBench `memcached_get_profile`: peer.service=memcached,
  // peer.hostname=memcached-profile). The OTel-native db branch above never fires on
  // it, so resolve it the same way that branch does — a DatabaseNode keyed on the
  // host, engine from `peer.service`, `CONNECTS_TO` — fusing onto the datastore node
  // an OTel-native span would land on. Gated on `peer.service` naming an engine NEAT
  // already recognizes (`knownDatastoreEngine`, the one list `classifyImage` reads),
  // so a `peer.service` that is a service name mints nothing rather than a bogus
  // DatabaseNode; a genuine service-name peer tier stays an unclaimed slot
  // (otel-ingest §peer). Caller-side only, matching the db branch.
  const datastore = mintsFromCallerSide ? datastoreTarget(span) : undefined
  if (datastore) {
    const datastoreId = ensureDatabaseNode(ctx.graph, datastore.host, datastore.engine)
    upsertObservedEdge(
      ctx.graph,
      EdgeType.CONNECTS_TO,
      observedSource(),
      datastoreId,
      ts,
      isError,
      callSiteEvidence,
      durationMs,
      errorDetail,
      s.env,
    )
    resolvedViaAddress = true
  }

  // Callee resolution is additive across grains, the way the db branch above mints
  // a mongodb-collection / sql-table CALLS alongside the datastore edge, not instead
  // of it:
  //   • gRPC method (#1413) — a CLIENT span names the method it invoked via
  //     `rpc.service` (the fully-qualified FQN) + `rpc.method`, the same pair the
  //     serving branch (#616) and the static `.proto` key their `grpc:<service>/<method>`
  //     node on. Mint an OBSERVED `CALLS` onto it — the invocation dual of the serving
  //     side's `CONTAINS` ownership — a method-grain callee finer than the peer service.
  //   • peer host — `server.address` / `net.peer.name` / url → ServiceNode, else a
  //     bare-host FrontierNode. [#1415 peer.service/peer.hostname and #1411 ClusterIP→
  //     ServiceNode via the k8s connector extend this host tier.]
  // Both edges are minted, so the service→service reachability the host tier records
  // is preserved. The one interaction: when the method node already captured the
  // callee, an in-cluster ClusterIP on `server.address` needs no FrontierNode — the
  // method node (owned by the serving service through its #616 / `.proto` CONTAINS
  // edge) is the better-resolved callee, so caller→method→owner reaches it where an IP
  // placeholder never would.
  let grpcMethodNodeId: string | undefined
  const grpcMethod = mintsFromCallerSide ? grpcMethodTarget(span) : undefined
  if (grpcMethod) {
    grpcMethodNodeId = ensureGrpcMethodNode(ctx.graph, grpcMethod.rpcService, grpcMethod.rpcMethod)
    upsertObservedEdge(
      ctx.graph,
      EdgeType.CALLS,
      observedSource(),
      grpcMethodNodeId,
      ts,
      isError,
      callSiteEvidence,
      durationMs,
      errorDetail,
      s.env,
    )
    resolvedViaAddress = true
  }

  const peer = mintsFromCallerSide ? peerServiceTarget(ctx.graph, span, env, sourceId) : undefined
  if (peer) {
    const { host, id: targetId, self } = peer
    if (targetId) {
      upsertObservedEdge(
        ctx.graph,
        EdgeType.CALLS,
        observedSource(),
        targetId,
        ts,
        isError,
        callSiteEvidence,
        durationMs,
        errorDetail,
        s.env,
      )
      // The route grain rides alongside the service grain, the way the gRPC
      // method does above: both edges are minted.
      const routeId = peerRouteTarget(ctx.graph, span, targetId)
      if (routeId) {
        upsertObservedEdge(
          ctx.graph,
          EdgeType.CALLS,
          observedSource(),
          routeId,
          ts,
          isError,
          callSiteEvidence,
          durationMs,
          errorDetail,
          s.env,
        )
      }
      resolvedViaAddress = true
    } else if (!self && !grpcMethodNodeId) {
      // No gRPC method node captured this callee, so a bare host (pod IP, ingress
      // hostname, a ClusterIP) still mints a FrontierNode placeholder (ADR-068).
      const frontierNodeId = ensureFrontierNode(ctx.graph, host, ts)
      upsertObservedEdge(
        ctx.graph,
        EdgeType.CALLS,
        observedSource(),
        frontierNodeId,
        ts,
        isError,
        callSiteEvidence,
        durationMs,
        errorDetail,
        s.env,
      )
      resolvedViaAddress = true
    }
  }

  // Parent-span fallback (ADR-033): when address-based resolution didn't
  // produce an edge and the span has a parentSpanId we've cached, the
  // parent's service identifies the caller. The current span is the server
  // side of the call, so the edge direction is parent.service → current.
  // The cached entry carries the parent span's env, so the auto-created
  // parent ServiceNode lands on the env-tagged id the parent advertised.
  if (!resolvedViaAddress && span.parentSpanId) {
    const parent = lookupParentSpan(span.traceId, span.parentSpanId, nowMs)
    if (parent && parent.service !== span.service) {
      const parentId = ensureServiceNode(ctx.graph, parent.service, parent.env)
      // When the parent span carried a `code.*` call site, originate the edge
      // from the parent's FileNode so it anchors to file:line instead of the
      // bare parent ServiceNode (issue #536). Without a cached call site the
      // edge stays service-coarse — never fabricated (file-awareness.md §6).
      const fallbackSource = parent.callSite
        ? ensureObservedFileNode(ctx.graph, parent.service, parentId, parent.callSite)
        : parentId
      const fallbackEvidence: { file: string; line?: number } | undefined =
        parent.callSite
          ? {
              file: reconcileObservedRelPath(
                ctx.graph,
                parent.service,
                parent.callSite.relPath,
              ),
              ...(parent.callSite.line !== undefined
                ? { line: parent.callSite.line }
                : {}),
            }
          : undefined
      upsertObservedEdge(
        ctx.graph,
        EdgeType.CALLS,
        fallbackSource,
        sourceId,
        ts,
        isError,
        fallbackEvidence,
        durationMs,
        errorDetail,
        s.env,
      )
    }
  }
}
