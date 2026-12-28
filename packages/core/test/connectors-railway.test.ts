import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import {
  EdgeType,
  NodeType,
  Provenance,
  fileId,
  observedEdgeId,
  routeId,
  serviceId,
  type FileNode,
  type GraphEdge,
  type GraphNode,
  type RouteNode,
  type ServiceNode,
} from '@neat.is/types'
import { runConnectorPoll, type ConnectorContext } from '../src/connectors/index.js'
import type { NeatGraph } from '../src/graph.js'
import {
  buildRailwayRouteIndex,
  createRailwayConnector,
  createRailwayResolveTarget,
  mapRailwayHttpLogsToSignals,
  mapRailwayNetworkFlowLogsToSignals,
  resolveLatestRailwayDeploymentId,
  type RailwayConnectorConfig,
  type RailwayHttpLogEntry,
  type RailwayNetworkFlowLogEntry,
} from '../src/connectors/railway/index.js'
import { __resetRailwayAuthStyleCache } from '../src/connectors/railway/client.js'
import { resetJunctionRateLimiters } from '../src/connectors/junction.js'
import httpLogsFixture from './fixtures/railway/http-logs.json' with { type: 'json' }
import networkFlowLogsFixture from './fixtures/railway/network-flow-logs.json' with { type: 'json' }

// Fixtures below mirror Railway's own documented field names for these two
// log families (docs.railway.com/cli/logs, fetched 2026-07-03): httpLogs
// carries `method`/`path`/`httpStatus`/`totalDuration`/`requestId`/
// `deploymentId`/`edgeRegion` (a subset of the full attribute list that
// page documents — the fields docs/connectors/railway.md's own §1 names as
// what this connector needs); networkFlowLogs carries `peerServiceId` +
// byte/packet counts + `dropCause`. Per docs/contracts/connectors.md §5,
// these are the closest-documented real provider response shapes available
// without live GraphiQL introspection against an actual Railway project —
// see the "needs-endpoint-testing" comments in
// packages/core/src/connectors/railway/types.ts for exactly what remains
// unconfirmed (whether httpLogs/networkFlowLogs are literal top-level query
// names, the pagination shape, and any provider-side rate limit).

const RAILWAY_SERVICE_ID = 'railway-svc-orders'
const RAILWAY_PEER_SERVICE_ID = 'railway-svc-billing'
const NEAT_SERVICE = 'orders-api'
const NEAT_PEER_SERVICE = 'billing-api'

function config(overrides: Partial<RailwayConnectorConfig> = {}): RailwayConnectorConfig {
  return {
    environmentId: 'env-abc123',
    serviceId: RAILWAY_SERVICE_ID,
    serviceNameById: {
      [RAILWAY_SERVICE_ID]: NEAT_SERVICE,
      [RAILWAY_PEER_SERVICE_ID]: NEAT_PEER_SERVICE,
    },
    ...overrides,
  }
}

function newGraph(): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })

  const service: ServiceNode = {
    id: serviceId(NEAT_SERVICE),
    type: NodeType.ServiceNode,
    name: NEAT_SERVICE,
    language: 'typescript',
  }
  g.addNode(service.id, service)

  const peer: ServiceNode = {
    id: serviceId(NEAT_PEER_SERVICE),
    type: NodeType.ServiceNode,
    name: NEAT_PEER_SERVICE,
    language: 'typescript',
  }
  g.addNode(peer.id, peer)

  // EXTRACTED FileNode a static extractor already minted for the file the
  // routes below are declared in — the same fusion target
  // reconcileObservedRelPath resolves onto (file-awareness.md §4).
  const file: FileNode = {
    id: fileId(NEAT_SERVICE, 'src/routes/users.ts'),
    type: NodeType.FileNode,
    service: NEAT_SERVICE,
    path: 'src/routes/users.ts',
    language: 'typescript',
  }
  g.addNode(file.id, file)

  const getUser: RouteNode = {
    id: routeId(NEAT_SERVICE, 'GET', '/users/:id'),
    type: NodeType.RouteNode,
    name: 'GET /users/:id',
    service: NEAT_SERVICE,
    method: 'GET',
    pathTemplate: '/users/:id',
    path: 'src/routes/users.ts',
    line: 10,
    framework: 'express',
    discoveredVia: 'static',
  }
  g.addNode(getUser.id, getUser)

  const createUser: RouteNode = {
    id: routeId(NEAT_SERVICE, 'POST', '/users'),
    type: NodeType.RouteNode,
    name: 'POST /users',
    service: NEAT_SERVICE,
    method: 'POST',
    pathTemplate: '/users',
    path: 'src/routes/users.ts',
    line: 20,
    framework: 'express',
    discoveredVia: 'static',
  }
  g.addNode(createUser.id, createUser)

  return g
}

function baseCtx(overrides: Partial<ConnectorContext> = {}): ConnectorContext {
  return {
    projectDir: '/repo/orders-api',
    credentials: { token: 'test-project-access-token' },
    ...overrides,
  }
}

describe('Railway connector — httpLogs/networkFlowLogs → ObservedSignal mapping (ADR-127)', () => {
  it('normalizes and matches httpLogs entries onto existing RouteNodes, aggregating by route', () => {
    const graph = newGraph()
    const routeIndex = buildRailwayRouteIndex(graph, NEAT_SERVICE)

    const signals = mapRailwayHttpLogsToSignals(httpLogsFixture as RailwayHttpLogEntry[], routeIndex)

    // /users/42, /users/17, /users/999 all normalise to /users/:param and
    // match the declared GET /users/:id route — one aggregated signal, not
    // three, with the 500 counted as the error.
    const getUserRoute = routeId(NEAT_SERVICE, 'GET', '/users/:id')
    const getUserSignal = signals.find((s) => s.targetKind === 'route' && s.targetName === getUserRoute)
    expect(getUserSignal).toBeDefined()
    expect(getUserSignal?.callCount).toBe(3)
    expect(getUserSignal?.errorCount).toBe(1)
    expect(getUserSignal?.lastObservedIso).toBe('2026-07-03T10:00:05.000Z')
    expect(getUserSignal?.callSite).toEqual({ file: 'src/routes/users.ts', line: 10 })

    const createUserRoute = routeId(NEAT_SERVICE, 'POST', '/users')
    const createUserSignal = signals.find(
      (s) => s.targetKind === 'route' && s.targetName === createUserRoute,
    )
    expect(createUserSignal).toBeDefined()
    expect(createUserSignal?.callCount).toBe(1)
    expect(createUserSignal?.errorCount).toBe(0)
    expect(createUserSignal?.callSite).toEqual({ file: 'src/routes/users.ts', line: 20 })
  })

  it('gives no call site for a matched route with no source path (neat#2158)', () => {
    const graph = newGraph()
    const createUserRoute = routeId(NEAT_SERVICE, 'POST', '/users')
    // RouteNode.path is optional: a route a static extractor found without its file.
    graph.updateNodeAttributes(createUserRoute, (a) => {
      const { path: _path, ...rest } = a as RouteNode
      return rest as RouteNode
    })
    const signals = mapRailwayHttpLogsToSignals(httpLogsFixture as RailwayHttpLogEntry[], buildRailwayRouteIndex(graph, NEAT_SERVICE))
    const createUserSignal = signals.find((s) => s.targetKind === 'route' && s.targetName === createUserRoute)
    expect(createUserSignal?.callCount).toBe(1)
    expect(createUserSignal?.callSite).toBeUndefined()
  })

  it('falls back to an honest unmatched-route signal when no static route resolves', () => {
    const graph = newGraph()
    const routeIndex = buildRailwayRouteIndex(graph, NEAT_SERVICE)

    const signals = mapRailwayHttpLogsToSignals(httpLogsFixture as RailwayHttpLogEntry[], routeIndex)

    const unmatched = signals.find((s) => s.targetKind === 'unmatched-route')
    expect(unmatched).toBeDefined()
    expect(unmatched?.targetName).toBe('GET /internal/healthz')
    expect(unmatched?.callCount).toBe(1)
    expect(unmatched?.callSite).toBeUndefined()

    // createRailwayResolveTarget must drop this honestly (never fabricate a
    // RouteNode target — RouteNode.path is a required, real source location,
    // packages/types/src/nodes.ts) rather than mint anything for it.
    const resolveTarget = createRailwayResolveTarget(config())
    expect(resolveTarget(unmatched!, baseCtx())).toBeNull()
  })

  it('maps networkFlowLogs into a peer-service signal, dropping entries with no peer identity', () => {
    const signals = mapRailwayNetworkFlowLogsToSignals(
      networkFlowLogsFixture as RailwayNetworkFlowLogEntry[],
    )

    expect(signals).toHaveLength(1)
    const [peerSignal] = signals
    expect(peerSignal.targetKind).toBe('peer-service')
    expect(peerSignal.targetName).toBe(RAILWAY_PEER_SERVICE_ID)
    expect(peerSignal.callCount).toBe(2)
    // One of the two flow rows carries a non-null dropCause.
    expect(peerSignal.errorCount).toBe(1)
    expect(peerSignal.lastObservedIso).toBe('2026-07-03T10:00:04.000Z')
  })
})

describe('Railway mapping — shape-drift robustness (never crashes a poll tick)', () => {
  // One malformed row must not throw the whole tick (see the Cloudflare block's
  // note for why a thrown tick is worse than a dropped row) — connectors.md §4.
  it('drops null / empty httpLogs rows, and rows missing method/path/timestamp', () => {
    expect(mapRailwayHttpLogsToSignals([null as unknown as RailwayHttpLogEntry], [])).toEqual([])
    expect(mapRailwayHttpLogsToSignals([{} as RailwayHttpLogEntry], [])).toEqual([])
    expect(
      mapRailwayHttpLogsToSignals(
        [{ method: 123 as unknown as string, path: '/x', httpStatus: 200, timestamp: 't' } as RailwayHttpLogEntry],
        [],
      ),
    ).toEqual([])
    expect(
      mapRailwayHttpLogsToSignals(
        [{ method: 'GET', path: 123 as unknown as string, httpStatus: 200, timestamp: 't' } as RailwayHttpLogEntry],
        [],
      ),
    ).toEqual([])
  })

  it('drops null / empty networkFlowLogs rows honestly rather than throwing', () => {
    expect(mapRailwayNetworkFlowLogsToSignals([null as unknown as RailwayNetworkFlowLogEntry])).toEqual([])
    expect(mapRailwayNetworkFlowLogsToSignals([{} as RailwayNetworkFlowLogEntry])).toEqual([])
  })

  it('drops a non-array body honestly rather than throwing on for..of', () => {
    expect(mapRailwayHttpLogsToSignals(undefined as unknown as RailwayHttpLogEntry[], [])).toEqual([])
    expect(
      mapRailwayNetworkFlowLogsToSignals(undefined as unknown as RailwayNetworkFlowLogEntry[]),
    ).toEqual([])
  })
})

describe('Railway connector — createRailwayResolveTarget (ADR-127)', () => {
  it('resolves a matched route signal to the RouteNode with a CALLS edge', () => {
    const resolveTarget = createRailwayResolveTarget(config())
    const routeNodeId = routeId(NEAT_SERVICE, 'GET', '/users/:id')

    const resolved = resolveTarget(
      {
        targetKind: 'route',
        targetName: routeNodeId,
        callCount: 3,
        errorCount: 1,
        lastObservedIso: '2026-07-03T10:00:05.000Z',
        callSite: { file: 'src/routes/users.ts', line: 10 },
      },
      baseCtx(),
    )

    expect(resolved).toEqual({
      targetNodeId: routeNodeId,
      serviceName: NEAT_SERVICE,
      edgeType: EdgeType.CALLS,
    })
  })

  it('resolves a mapped peer-service signal to a CONNECTS_TO edge between ServiceNodes', () => {
    const resolveTarget = createRailwayResolveTarget(config())

    const resolved = resolveTarget(
      {
        targetKind: 'peer-service',
        targetName: RAILWAY_PEER_SERVICE_ID,
        callCount: 2,
        errorCount: 1,
        lastObservedIso: '2026-07-03T10:00:04.000Z',
      },
      baseCtx(),
    )

    expect(resolved).toEqual({
      targetNodeId: serviceId(NEAT_PEER_SERVICE),
      serviceName: NEAT_SERVICE,
      edgeType: EdgeType.CONNECTS_TO,
    })
  })

  it('drops an unmapped peer serviceId honestly rather than guessing', () => {
    const resolveTarget = createRailwayResolveTarget(config())

    const resolved = resolveTarget(
      {
        targetKind: 'peer-service',
        targetName: 'railway-svc-unknown',
        callCount: 1,
        errorCount: 0,
        lastObservedIso: '2026-07-03T10:00:04.000Z',
      },
      baseCtx(),
    )

    expect(resolved).toBeNull()
  })
})

// Shared across both `describe` blocks below (fixture-driven and
// failure-path) — a real Railway deployment id, matching httpLogsFixture's
// own `deploymentId` field.
const LATEST_DEPLOYMENT_ID = 'dep_9f8e7d6c'

describe('Railway connector — end-to-end poll() against fixture GraphQL responses (docs/contracts/connectors.md §5)', () => {
  let realFetch: typeof globalThis.fetch

  beforeEach(() => {
    realFetch = globalThis.fetch
  })

  afterEach(() => {
    globalThis.fetch = realFetch
  })

  // Three live queries now (client.ts): `deployments` resolves the
  // deploymentId httpLogs needs fresh every poll, then httpLogs +
  // networkFlowLogs run. Routed by query text the same way the fixture
  // stub always has been — `body.query.includes(...)`.
  function stubRailwayGraphQL(): void {
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string }
      const data = body.query.includes('LatestDeployment')
        ? { deployments: { edges: [{ node: { id: LATEST_DEPLOYMENT_ID, status: 'SUCCESS', createdAt: '2026-07-03T09:00:00.000Z' } }] } }
        : body.query.includes('httpLogs')
          ? { httpLogs: httpLogsFixture }
          : { networkFlowLogs: networkFlowLogsFixture }
      return new Response(JSON.stringify({ data }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof globalThis.fetch
  }

  it('poll() fetches both queries and maps them into ObservedSignal[]', async () => {
    stubRailwayGraphQL()
    const graph = newGraph()
    const connector = createRailwayConnector(graph, config())

    const signals = await connector.poll(baseCtx())

    const routeSignals = signals.filter((s) => s.targetKind === 'route')
    const unmatchedSignals = signals.filter((s) => s.targetKind === 'unmatched-route')
    const peerSignals = signals.filter((s) => s.targetKind === 'peer-service')
    expect(routeSignals).toHaveLength(2)
    expect(unmatchedSignals).toHaveLength(1)
    expect(peerSignals).toHaveLength(1)
  })

  it('mints file-grained OBSERVED CALLS + CONNECTS_TO edges through runConnectorPoll', async () => {
    stubRailwayGraphQL()
    const graph = newGraph()
    const connector = createRailwayConnector(graph, config())
    const resolveTarget = createRailwayResolveTarget(config())

    const result = await runConnectorPoll(connector, baseCtx(), graph, resolveTarget)

    // 2 matched routes + 1 peer-service resolve; the unmatched-route signal
    // drops honestly.
    expect(result.edgesCreated).toBe(3)
    expect(result.unresolved).toBe(1)

    const fileNodeId = fileId(NEAT_SERVICE, 'src/routes/users.ts')
    const getUserEdgeId = observedEdgeId(
      fileNodeId,
      routeId(NEAT_SERVICE, 'GET', '/users/:id'),
      EdgeType.CALLS,
    )
    expect(graph.hasEdge(getUserEdgeId)).toBe(true)
    const getUserEdge = graph.getEdgeAttributes(getUserEdgeId) as GraphEdge
    expect(getUserEdge.provenance).toBe(Provenance.OBSERVED)
    expect(getUserEdge.signal?.spanCount).toBe(3)
    expect(getUserEdge.signal?.errorCount).toBe(1)
    expect(getUserEdge.evidence).toEqual({ file: 'src/routes/users.ts', line: 10 })

    const connectsToId = observedEdgeId(
      serviceId(NEAT_SERVICE),
      serviceId(NEAT_PEER_SERVICE),
      EdgeType.CONNECTS_TO,
    )
    expect(graph.hasEdge(connectsToId)).toBe(true)
    const connectsToEdge = graph.getEdgeAttributes(connectsToId) as GraphEdge
    expect(connectsToEdge.provenance).toBe(Provenance.OBSERVED)
    expect(connectsToEdge.signal?.spanCount).toBe(2)
    expect(connectsToEdge.signal?.errorCount).toBe(1)
  })

  // Three queries run concurrently-ish per poll now (deployments is awaited
  // first, then httpLogs + networkFlowLogs run via Promise.allSettled) — a
  // single shared "last captured variables" var is no longer safe to assert
  // on, since which of the two concurrent calls lands last isn't
  // deterministic. Captured per query-name instead.
  function stubCapturingVariables(): Record<string, Record<string, unknown>> {
    const captured: Record<string, Record<string, unknown>> = {}
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        query: string
        variables: Record<string, unknown>
      }
      if (body.query.includes('LatestDeployment')) {
        captured.deployments = body.variables
        return new Response(
          JSON.stringify({
            data: {
              deployments: {
                edges: [{ node: { id: LATEST_DEPLOYMENT_ID, status: 'SUCCESS', createdAt: '2026-07-03T09:00:00.000Z' } }],
              },
            },
          }),
          { status: 200 },
        )
      }
      if (body.query.includes('httpLogs')) {
        captured.httpLogs = body.variables
        return new Response(JSON.stringify({ data: { httpLogs: [] } }), { status: 200 })
      }
      captured.networkFlowLogs = body.variables
      return new Response(JSON.stringify({ data: { networkFlowLogs: [] } }), { status: 200 })
    }) as typeof globalThis.fetch
    return captured
  }

  it('passes since through unchanged when it is within the lookback window', async () => {
    const captured = stubCapturingVariables()
    const graph = newGraph()
    const connector = createRailwayConnector(graph, config())
    // An hour ago, computed at test-run time - not a hardcoded calendar date.
    // DEFAULT_MAX_LOOKBACK_MS is 24h, so this always lands inside the window
    // regardless of which day the suite runs, unlike a fixed ISO string.
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString()

    await connector.poll(baseCtx({ since }))

    // httpLogs is scoped by deploymentId now, resolved fresh from
    // (environmentId, serviceId) via the deployments query — not passed
    // environmentId/serviceId directly (client.ts).
    expect(captured.httpLogs?.startDate).toBe(since)
    expect(captured.httpLogs?.deploymentId).toBe(LATEST_DEPLOYMENT_ID)
    expect(captured.deployments?.environmentId).toBe('env-abc123')
    expect(captured.deployments?.serviceId).toBe(RAILWAY_SERVICE_ID)
    // networkFlowLogs takes no date window at all (live-confirmed, client.ts).
    expect(captured.networkFlowLogs?.startDate).toBeUndefined()
    expect(captured.networkFlowLogs?.environmentId).toBe('env-abc123')
  })

  it('bounds since to maxLookbackMs when the gap is too wide, or when since is absent', async () => {
    const captured = stubCapturingVariables()
    const graph = newGraph()
    const connector = createRailwayConnector(graph, config())
    const beforeMs = Date.now()

    // A since well outside the 24h default lookback (a laptop off for a week).
    const staleSince = new Date(beforeMs - 7 * 24 * 60 * 60 * 1000).toISOString()
    await connector.poll(baseCtx({ since: staleSince }))
    const staleStartMs = new Date(captured.httpLogs?.startDate as string).getTime()
    expect(staleStartMs).toBeGreaterThan(new Date(staleSince).getTime())
    expect(beforeMs - staleStartMs).toBeLessThanOrEqual(24 * 60 * 60 * 1000 + 5000)

    // No since at all (first poll ever) gets the same floor treatment.
    await connector.poll(baseCtx({ since: undefined }))
    const absentStartMs = new Date(captured.httpLogs?.startDate as string).getTime()
    expect(beforeMs - absentStartMs).toBeLessThanOrEqual(24 * 60 * 60 * 1000 + 5000)
  })

  it('requires ctx.credentials.token and never lets it reach a graph mutation', async () => {
    const graph = newGraph()
    const connector = createRailwayConnector(graph, config())

    await expect(connector.poll(baseCtx({ credentials: {} }))).rejects.toThrow(/credentials\.token/)
  })
})

// Live-confirmed against a real Railway project (2026-07-08, issue #738):
// `Authorization: Bearer <token>` authenticates at the HTTP gateway (200 OK)
// but is not authorized for httpLogs/networkFlowLogs/deployments, which come
// back as an HTTP-200 response carrying a GraphQL-level "Not Authorized"
// error — a bad/expired/wrongly-scoped token surfaces exactly this shape,
// never an HTTP 401/403. These tests exercise that failure mode plus the
// other hardening cases issue #738 asks for: an empty poll window, a service
// with no deployment yet, and one surface's failure not silently discarding
// the other's good data (the Promise.allSettled fix in index.ts).
describe('Railway connector — failure paths (issue #738 hardening)', () => {
  let realFetch: typeof globalThis.fetch

  beforeEach(() => {
    resetJunctionRateLimiters()
    realFetch = globalThis.fetch
  })

  afterEach(() => {
    globalThis.fetch = realFetch
  })

  function graphqlErrorResponse(message: string): Response {
    return new Response(JSON.stringify({ data: null, errors: [{ message }] }), { status: 200 })
  }

  it('a bad/wrongly-scoped token (HTTP 200 + GraphQL "Not Authorized") rejects poll() cleanly', async () => {
    globalThis.fetch = (async () => graphqlErrorResponse('Not Authorized')) as typeof globalThis.fetch

    const graph = newGraph()
    const connector = createRailwayConnector(graph, config())

    await expect(connector.poll(baseCtx())).rejects.toThrow(/Not Authorized/)
  })

  it('a service with no deployments yet gets an empty httpLogs result, not a thrown error', async () => {
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string }
      if (body.query.includes('LatestDeployment')) {
        return new Response(JSON.stringify({ data: { deployments: { edges: [] } } }), { status: 200 })
      }
      // networkFlowLogs still succeeds — the two surfaces are independent.
      return new Response(JSON.stringify({ data: { networkFlowLogs: [] } }), { status: 200 })
    }) as typeof globalThis.fetch

    const graph = newGraph()
    const connector = createRailwayConnector(graph, config())

    const signals = await connector.poll(baseCtx())
    expect(signals).toEqual([])
  })

  it('an empty httpLogs/networkFlowLogs window produces zero signals, not an error', async () => {
    stubRailwayGraphQL0()

    const graph = newGraph()
    const connector = createRailwayConnector(graph, config())
    const signals = await connector.poll(baseCtx())

    expect(signals).toEqual([])
  })

  function stubRailwayGraphQL0(): void {
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string }
      const data = body.query.includes('LatestDeployment')
        ? { deployments: { edges: [{ node: { id: LATEST_DEPLOYMENT_ID, status: 'SUCCESS', createdAt: '2026-07-03T09:00:00.000Z' } }] } }
        : body.query.includes('httpLogs')
          ? { httpLogs: [] }
          : { networkFlowLogs: [] }
      return new Response(JSON.stringify({ data }), { status: 200 })
    }) as typeof globalThis.fetch
  }

  it('an httpLogs failure does not discard a successful networkFlowLogs result', async () => {
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string }
      if (body.query.includes('LatestDeployment')) {
        return new Response(
          JSON.stringify({
            data: { deployments: { edges: [{ node: { id: LATEST_DEPLOYMENT_ID, status: 'SUCCESS', createdAt: '2026-07-03T09:00:00.000Z' } }] } },
          }),
          { status: 200 },
        )
      }
      if (body.query.includes('httpLogs')) return graphqlErrorResponse('Not Authorized')
      return new Response(JSON.stringify({ data: { networkFlowLogs: networkFlowLogsFixture } }), { status: 200 })
    }) as typeof globalThis.fetch

    const graph = newGraph()
    const connector = createRailwayConnector(graph, config())
    const signals = await connector.poll(baseCtx())

    // httpLogs contributed nothing (it failed), but the peer-service signal
    // from networkFlowLogs still landed — one surface's failure doesn't cost
    // the other's data (index.ts's Promise.allSettled, not Promise.all).
    const peerSignals = signals.filter((s) => s.targetKind === 'peer-service')
    expect(peerSignals).toHaveLength(1)
    expect(signals.some((s) => s.targetKind === 'route' || s.targetKind === 'unmatched-route')).toBe(false)
    // And the status can say so (connectors.md §8): refused, not "no traffic yet".
    expect(connector.pollWarning?.()).toBe('request logs not read: Railway GraphQL errors: Not Authorized')
  })

  it('a networkFlowLogs failure does not discard a successful httpLogs result', async () => {
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string }
      if (body.query.includes('LatestDeployment')) {
        return new Response(
          JSON.stringify({
            data: { deployments: { edges: [{ node: { id: LATEST_DEPLOYMENT_ID, status: 'SUCCESS', createdAt: '2026-07-03T09:00:00.000Z' } }] } },
          }),
          { status: 200 },
        )
      }
      if (body.query.includes('httpLogs')) {
        return new Response(JSON.stringify({ data: { httpLogs: httpLogsFixture } }), { status: 200 })
      }
      return graphqlErrorResponse('Not Authorized')
    }) as typeof globalThis.fetch

    const graph = newGraph()
    const connector = createRailwayConnector(graph, config())
    const signals = await connector.poll(baseCtx())

    const routeSignals = signals.filter((s) => s.targetKind === 'route')
    expect(routeSignals).toHaveLength(2)
    expect(signals.some((s) => s.targetKind === 'peer-service')).toBe(false)
    expect(connector.pollWarning?.()).toBe('network flow logs not read: Railway GraphQL errors: Not Authorized')
  })

  // `deployments` answers; `logs` decides what each surface says.
  function stubSurfaces(deployed: boolean, logs: (surface: 'http' | 'flow') => Response): void {
    const edges = deployed ? [{ node: { id: LATEST_DEPLOYMENT_ID, status: 'SUCCESS', createdAt: '2026-07-03T09:00:00.000Z' } }] : []
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const { query } = JSON.parse(String(init?.body)) as { query: string }
      if (query.includes('LatestDeployment')) return new Response(JSON.stringify({ data: { deployments: { edges } } }), { status: 200 })
      return logs(query.includes('httpLogs') ? 'http' : 'flow')
    }) as typeof globalThis.fetch
  }

  it('fails the poll when both surfaces are refused, instead of reading as no traffic', async () => {
    stubSurfaces(true, () => graphqlErrorResponse('Not Authorized'))
    const connector = createRailwayConnector(newGraph(), config())
    await expect(connector.poll(baseCtx())).rejects.toThrow(
      'request logs not read: Railway GraphQL errors: Not Authorized; network flow logs not read: Railway GraphQL errors: Not Authorized',
    )
  })

  it('fails the poll when the only surface it could try is refused (no deployment yet)', async () => {
    stubSurfaces(false, () => graphqlErrorResponse('Not Authorized'))
    const connector = createRailwayConnector(newGraph(), config())
    await expect(connector.poll(baseCtx())).rejects.toThrow('network flow logs not read')
  })

  it('drops the warning once the refused surface reads again', async () => {
    let refused = true
    const ok = (s: 'http' | 'flow') => new Response(JSON.stringify({ data: s === 'http' ? { httpLogs: [] } : { networkFlowLogs: [] } }), { status: 200 })
    stubSurfaces(true, (s) => (s === 'http' && refused ? graphqlErrorResponse('Not Authorized') : ok(s)))
    const connector = createRailwayConnector(newGraph(), config())
    await connector.poll(baseCtx())
    expect(connector.pollWarning?.()).toContain('request logs not read')
    refused = false
    expect(await connector.poll(baseCtx())).toEqual([])
    expect(connector.pollWarning?.()).toBeUndefined()
  })
})

// The connector accepts both Railway token families, and which HTTP auth header
// a token needs depends on its family: an account/team token authenticates on
// `Authorization: Bearer`, a project token on the `Project-Access-Token` header
// (#868). A token on the wrong header is rejected exactly like a bad one — an
// HTTP-200 body carrying a GraphQL "Not Authorized" error. The stub below is
// header-sensitive on purpose: the fixture stubs above return data regardless
// of header, which is exactly why #868 (an account token rejected because the
// connector only ever sent `Project-Access-Token`) slipped through green tests.
type RailwayAuthStyleSeen = 'bearer' | 'project-access-token' | 'none'

describe('Railway connector — token-family auth header (#868)', () => {
  let realFetch: typeof globalThis.fetch

  beforeEach(() => {
    realFetch = globalThis.fetch
    __resetRailwayAuthStyleCache()
    // The token bucket junction shares across the whole file (railway:env-abc123,
    // capacity 30) accumulates every prior test's requests; these header-probe
    // cases add enough to drain it, which would otherwise stall a poll on token
    // refill (10s) past the test timeout. Start each case with a full bucket.
    resetJunctionRateLimiters()
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    __resetRailwayAuthStyleCache()
  })

  function headerStyleOf(init?: RequestInit): RailwayAuthStyleSeen {
    const headers = (init?.headers ?? {}) as Record<string, string>
    if (typeof headers.Authorization === 'string' && headers.Authorization.startsWith('Bearer ')) {
      return 'bearer'
    }
    if (typeof headers['Project-Access-Token'] === 'string') return 'project-access-token'
    return 'none'
  }

  // Authorizes exactly one (style, token) pair; every other combination —
  // including the right token on the wrong header — gets Railway's HTTP-200
  // "Not Authorized". Records the header style of each request so a test can
  // assert both the probe order and that the resolved style is memoised (not
  // re-probed on every query).
  function stubAcceptingOnly(
    accepted: 'bearer' | 'project-access-token',
    token: string,
  ): { seen: RailwayAuthStyleSeen[] } {
    const seen: RailwayAuthStyleSeen[] = []
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const style = headerStyleOf(init)
      seen.push(style)
      const headers = (init?.headers ?? {}) as Record<string, string>
      const presentedToken =
        style === 'bearer'
          ? headers.Authorization.slice('Bearer '.length)
          : style === 'project-access-token'
            ? headers['Project-Access-Token']
            : ''
      if (style !== accepted || presentedToken !== token) {
        return new Response(JSON.stringify({ data: null, errors: [{ message: 'Not Authorized' }] }), {
          status: 200,
        })
      }
      const body = JSON.parse(String(init?.body)) as { query: string }
      const data = body.query.includes('LatestDeployment')
        ? { deployments: { edges: [{ node: { id: LATEST_DEPLOYMENT_ID, status: 'SUCCESS', createdAt: '2026-07-03T09:00:00.000Z' } }] } }
        : body.query.includes('httpLogs')
          ? { httpLogs: httpLogsFixture }
          : { networkFlowLogs: networkFlowLogsFixture }
      return new Response(JSON.stringify({ data }), { status: 200 })
    }) as typeof globalThis.fetch
    return { seen }
  }

  it('validate path: resolveLatestRailwayDeploymentId accepts an account token over Authorization: Bearer', async () => {
    // The exact call `neat connector add`'s validate step makes
    // (connectors/registry.ts). Before the fix it forced the Project-Access-
    // Token header and rejected a valid account token — the airtight half of
    // #868.
    const token = 'railway-account-token-abc'
    stubAcceptingOnly('bearer', token)

    const deploymentId = await resolveLatestRailwayDeploymentId(config(), token)

    expect(deploymentId).toBe(LATEST_DEPLOYMENT_ID)
  })

  it('poll() succeeds with an account token (authorized only on Bearer)', async () => {
    const token = 'railway-account-token-def'
    const { seen } = stubAcceptingOnly('bearer', token)
    const graph = newGraph()
    const connector = createRailwayConnector(graph, config())

    const signals = await connector.poll(baseCtx({ credentials: { token } }))

    // Real signals came back — the account token was accepted, not rejected.
    expect(signals.filter((s) => s.targetKind === 'route')).toHaveLength(2)
    expect(signals.filter((s) => s.targetKind === 'peer-service')).toHaveLength(1)
    // Account-first ordering means Bearer worked on the first try; the connector
    // never fell back to the Project-Access-Token header.
    expect(seen).not.toContain('project-access-token')
  })

  it('poll() succeeds with a project token (authorized only on Project-Access-Token) and memoises the resolved header', async () => {
    const token = 'railway-project-token-ghi'
    const { seen } = stubAcceptingOnly('project-access-token', token)
    const graph = newGraph()
    const connector = createRailwayConnector(graph, config())

    const signals = await connector.poll(baseCtx({ credentials: { token } }))

    expect(signals.filter((s) => s.targetKind === 'route')).toHaveLength(2)
    expect(signals.filter((s) => s.targetKind === 'peer-service')).toHaveLength(1)
    // The first query (deployments, awaited before the other two) probes Bearer
    // once, fails over to Project-Access-Token, and caches it — so Bearer is
    // tried exactly once across the whole poll, not once per query.
    expect(seen.filter((s) => s === 'bearer')).toHaveLength(1)
    expect(seen.filter((s) => s === 'project-access-token').length).toBeGreaterThanOrEqual(3)
  })

  it('a token authorized on neither header rejects cleanly, having tried both', async () => {
    const token = 'railway-bad-token-jkl'
    // Accept a *different* token, so every request this poll makes is rejected.
    const { seen } = stubAcceptingOnly('bearer', 'some-other-token')
    const graph = newGraph()
    const connector = createRailwayConnector(graph, config())

    await expect(connector.poll(baseCtx({ credentials: { token } }))).rejects.toThrow(/Not Authorized/)
    // Both header styles were attempted before giving up.
    expect(seen).toContain('bearer')
    expect(seen).toContain('project-access-token')
  })
})
