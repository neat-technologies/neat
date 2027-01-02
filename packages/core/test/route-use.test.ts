import { beforeEach, describe, expect, it } from 'vitest'
import { EdgeType, NodeType, observedEdgeId, routeId, serviceId, type GraphEdge } from '@neat.is/types'
import { getGraph, resetGraph } from '../src/graph.js'
import { handleSpan } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'
import { productionRoutes } from '../src/production-routes.js'

// From a span to the production list (production-comparison.md section 1, ADR-349): a health check, an uptime monitor
// and NEAT's own requests move lastObserved and are never use.

const NOW = Date.parse('2027-01-02T12:00:00.000Z')
const at = (hours: number): number => NOW - hours * 3_600_000
beforeEach(() => {
  resetGraph()
  getGraph().addNode('service:shop', { id: 'service:shop', type: NodeType.ServiceNode, name: 'shop', language: 'javascript', discoveredVia: 'static' } as never)
})

let n = 0
async function request(hours: number, attrs: Record<string, string | boolean> = {}): Promise<void> {
  n++
  const attributes = Object.entries({ 'http.route': '/orders', 'http.request.method': 'GET', ...attrs }).map(([key, value]) => ({ key, value: typeof value === 'boolean' ? { boolValue: value } : { stringValue: value } }))
  const resource = { attributes: Object.entries({ 'service.name': 'shop', 'deployment.environment.name': 'production' }).map(([key, v]) => ({ key, value: { stringValue: v } })) }
  const nano = `${at(hours)}000000`
  const span = { traceId: n.toString(16).padStart(32, '0'), spanId: n.toString(16).padStart(16, '0'), name: 'GET /orders', kind: 2, startTimeUnixNano: nano, endTimeUnixNano: nano, attributes, status: { code: 0 } }
  for (const s of parseOtlpRequest({ resourceSpans: [{ resource, scopeSpans: [{ spans: [span] }] }] } as never)) await handleSpan({ graph: getGraph(), errorsPath: '/dev/null' }, s)
}
const edge = (): GraphEdge => getGraph().getEdgeAttributes(observedEdgeId(serviceId('shop'), routeId('shop', 'GET', '/orders'), EdgeType.CONTAINS, 'production')) as GraphEdge
const list = () => productionRoutes(getGraph(), 'production', NOW)

describe('use and checks', () => {
  it('keeps the newest real use when checks come after it', async () => {
    await request(50, { 'user_agent.original': 'Mozilla/5.0' })
    await request(2, { 'user_agent.original': 'kube-probe/1.31' })
    await request(1, { 'neat.check': true })
    expect(edge()).toMatchObject({ lastObserved: new Date(at(1)).toISOString(), callCount: 3, lastUse: new Date(at(50)).toISOString(), useCount: 1, useSince: new Date(at(50)).toISOString() })
    expect(list()).toMatchObject({ state: 'routes', lastSeenAt: new Date(at(50)).toISOString() })
  })

  it('has no production data when only checks came', async () => {
    for (const ua of ['GoogleHC/1.0', 'ELB-HealthChecker/2.0', 'Amazon-Route53-Health-Check-Service (ref x)', 'Mozilla/5.0+(compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)', 'neat-recon/0.14']) await request(1, { 'http.user_agent': ua })
    expect(edge().useCount).toBe(0)
    expect(list()).toMatchObject({ state: 'none', reason: 'never-seen' })
  })

  it('takes an older span arriving late without moving the newest use back', async () => {
    await request(3)
    await request(9)
    expect(edge()).toMatchObject({ lastUse: new Date(at(3)).toISOString(), useSince: new Date(at(9)).toISOString(), useCount: 2 })
  })
})
