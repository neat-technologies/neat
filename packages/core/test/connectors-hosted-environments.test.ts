import { describe, it, expect, vi } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { mkdtempSync } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import { NodeType, infraId, observedEdgeId, routeId, serviceId, EdgeType, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { runConnectorPoll, type ConnectorContext } from '../src/connectors/index.js'
import { readErrorEvents } from '../src/ingest.js'
import { resetJunctionRateLimiters } from '../src/connectors/junction.js'
import { createStripeConnector } from '../src/connectors/stripe/index.js'
import { hostedConnectionWrites, listHostedConnectorStatus, startHostedConnectors, type HostedConnectorDeps } from '../src/connectors/hosted.js'
import { runGatedConnectorWrite, type ConnectorWriteRecord } from '../src/connectors/write.js'
import type { startConnectorPollLoop } from '../src/connectors/index.js'

// A hosted daemon runs each connection on its own and stamps its evidence with the connection's environment
// (connectors.md §3c, neat#2243).

const newGraph = (): NeatGraph => {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  g.addNode(serviceId('api'), { id: serviceId('api'), type: NodeType.ServiceNode, name: 'api', language: 'javascript' } as GraphNode)
  const rid = routeId('api', 'POST', '/webhooks/stripe')
  g.addNode(rid, { id: rid, type: NodeType.RouteNode, name: 'POST /webhooks/stripe', service: 'api', method: 'POST', pathTemplate: '/webhooks/stripe', declaredBy: 'EXTRACTED' } as unknown as GraphNode)
  return g
}

const CONNECTIONS = [
  { provider: 'stripe', connectionId: 'Staging:test mode', environment: 'Staging', runtimeEnv: 'staging', branch: 'develop', subject: 'test mode', settings: { pollIntervalSec: 120 } },
  { provider: 'stripe', connectionId: 'Production:live mode', environment: 'Production', runtimeEnv: 'prod', subject: 'live mode', settings: { writes: true } },
]

function cp(seen: string[]): typeof fetch {
  return (async (url: string | URL | Request) => {
    const u = String(url)
    seen.push(u)
    if (u.endsWith('/connections')) return Response.json(CONNECTIONS)
    if (u.includes('/credential?connection=Staging%3Atest%20mode')) return Response.json({ provider: 'stripe', accessToken: 'rk_test_' + 'a'.repeat(20), expiresAt: null })
    if (u.includes('/credential?connection=Production%3Alive%20mode')) return Response.json({ provider: 'stripe', accessToken: 'rk_live_' + 'b'.repeat(20), expiresAt: null })
    return new Response('not found', { status: 404 })
  }) as unknown as typeof fetch
}

const deps = (fetchImpl: typeof fetch): HostedConnectorDeps => ({ cpUrl: 'https://cp.example', projectId: 'prj_1', daemonToken: 'daemon-auth-token', fetchImpl })

describe('hosted connections, one loop each', () => {
  it('starts a loop per connection with its own credential, environment, interval and status id', async () => {
    const seen: string[] = []
    const started: { ctx: ConnectorContext; options: Parameters<typeof startConnectorPollLoop>[4] }[] = []
    const startLoop = ((_c, ctx, _g, _r, options) => {
      started.push({ ctx, options })
      return () => {}
    }) as typeof startConnectorPollLoop
    const stop = await startHostedConnectors({ deps: deps(cp(seen)), graph: newGraph(), projectDir: '/repo', project: 'env-proj', startLoop, intervalMs: 3_600_000 })
    expect(started.map((s) => [s.ctx.env, s.options?.connectorId, s.options?.intervalMs])).toEqual([
      ['staging', 'hosted:stripe:Staging:test mode', 120_000],
      ['prod', 'hosted:stripe:Production:live mode', undefined],
    ])
    expect(await started[0]!.options!.refreshCredentials!()).toEqual({ apiKey: 'rk_test_' + 'a'.repeat(20) })
    expect(await started[1]!.options!.refreshCredentials!()).toEqual({ apiKey: 'rk_live_' + 'b'.repeat(20) })
    expect(listHostedConnectorStatus('env-proj').map((e) => [e.connectionId, e.environment])).toEqual([
      ['Production:live mode', 'Production'],
      ['Staging:test mode', 'Staging'],
    ])
    expect(hostedConnectionWrites('env-proj', 'stripe', 'Production:live mode')).toBe(true)
    expect(hostedConnectionWrites('env-proj', 'stripe', 'Staging:test mode')).toBe(false)
    // Two connections and no name: no guess.
    expect(hostedConnectionWrites('env-proj', 'stripe')).toBe(false)
    stop()
  })
})

describe('two Stripe keys on two environments never cross', () => {
  it("stamps each connection's edges and incidents with its own environment", async () => {
    resetJunctionRateLimiters()
    const graph = newGraph()
    const events = (id: string, type: string) => ({ object: 'list', has_more: false, data: [
      { id: `${id}-ok`, type: 'payment_intent.succeeded', created: 1_766_000_100, data: { object: { id: 'pi_1' } } },
      { id: `${id}-bad`, type, created: 1_766_000_200, data: { object: { id: 'pi_2', last_payment_error: { type: 'api_error', code: 'x' } } } },
    ] })
    const fake = (id: string): typeof fetch => (async (input: string | URL | Request) => {
      const u = new URL(String(input))
      if (u.pathname === '/v1/webhook_endpoints') return Response.json({ object: 'list', data: [{ id: 'we_1', url: 'https://api.example.com/webhooks/stripe', status: 'enabled', enabled_events: ['*'] }], has_more: false })
      if (u.searchParams.get('delivery_success') === 'false') return Response.json({ object: 'list', data: [], has_more: false })
      return Response.json(events(id, 'payment_intent.payment_failed'))
    }) as unknown as typeof fetch
    const errorsPath = path.join(mkdtempSync(path.join(os.tmpdir(), 'neat-env-')), 'errors.ndjson')
    const run = async (env: string, key: string, id: string) => {
      const { connector, resolveTarget } = createStripeConnector(graph, {}, fake(id))
      await runConnectorPoll(connector, { projectDir: os.tmpdir(), credentials: { apiKey: key }, errorsPath, env, since: '2025-12-17T00:00:00Z', until: '2025-12-18T00:00:00Z' }, graph, resolveTarget)
    }
    await run('staging', 'rk_test_' + 'a'.repeat(20), 'stg')
    await run('prod', 'rk_live_' + 'b'.repeat(20), 'prd')
    const staging = graph.getEdgeAttributes(observedEdgeId(serviceId('api'), infraId('stripe-account', 'test'), EdgeType.CALLS, 'staging')) as GraphEdge
    const prod = graph.getEdgeAttributes(observedEdgeId(serviceId('api'), infraId('stripe-account', 'live'), EdgeType.CALLS, 'prod')) as GraphEdge
    expect(staging.env).toBe('staging')
    expect(prod.env).toBe('prod')
    // No staging evidence on production's edge id, and none without an environment.
    expect(graph.hasEdge(observedEdgeId(serviceId('api'), infraId('stripe-account', 'test'), EdgeType.CALLS, 'prod'))).toBe(false)
    expect(graph.hasEdge(observedEdgeId(serviceId('api'), infraId('stripe-account', 'test'), EdgeType.CALLS))).toBe(false)
    const incidents = await readErrorEvents(errorsPath)
    expect(incidents.map((i) => [i.id, i.env]).sort()).toEqual([
      ['stripe:event:prd-bad', 'prod'],
      ['stripe:event:stg-bad', 'staging'],
    ])
  })
})

describe('the writes switch', () => {
  it('refuses a write with writes off before the gate or any request, and records it', async () => {
    const records: ConnectorWriteRecord[] = []
    const gate = vi.fn()
    const fetchImpl = vi.fn()
    const result = await runGatedConnectorWrite({
      request: { provider: 'hubspot', connectorId: 'hubspot', operation: 'update', target: 'contacts/1', summary: 'set a field', payload: {} },
      gate: gate as never,
      writer: { send: vi.fn() } as never,
      authHeaders: { Authorization: 'Bearer x' },
      accountKey: '1',
      origin: 'https://api.hubapi.com',
      recorder: (r) => {
        records.push(r)
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      writes: false,
    })
    expect(result.outcome).toBe('refused')
    expect(result.reason).toContain('writes are off')
    expect(gate).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(records.map((r) => r.outcome)).toEqual(['refused'])
  })
})
