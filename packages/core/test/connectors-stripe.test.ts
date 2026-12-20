import { describe, it, expect, beforeEach } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { mkdtempSync } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import { NodeType, infraId, routeId, serviceId, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { runConnectorPoll, type ConnectorContext } from '../src/connectors/index.js'
import { readErrorEvents } from '../src/ingest.js'
import { incidentMatchesNode } from '../src/traverse.js'
import { resetJunctionRateLimiters } from '../src/connectors/junction.js'
import { PROVIDER_DISPATCH } from '../src/connectors/registry.js'
import {
  createStripeConnector,
  mapStripe,
  readStripeCredentials,
  type StripeEvent,
  type StripeWebhookEndpoint,
} from '../src/connectors/stripe/index.js'

// The Stripe connector (connectors.md §10, neat#2243). Fixtures follow the Event, PaymentIntent, Charge and
// WebhookEndpoint objects as Stripe's API reference documents them, trimmed to the fields read.

const KEY = 'rk_test_' + 'x'.repeat(24)
const T0 = 1_766_000_000

const pi = (id: string, created: number, type: string, lastError?: Record<string, unknown>): StripeEvent => ({
  id,
  object: 'event',
  type,
  created,
  livemode: false,
  pending_webhooks: 0,
  data: { object: { id: `pi_${id}`, object: 'payment_intent', status: lastError ? 'requires_payment_method' : 'succeeded', ...(lastError ? { last_payment_error: lastError } : {}) } },
} as StripeEvent)

const PAYMENTS: StripeEvent[] = [
  pi('evt_ok', T0 + 10, 'payment_intent.succeeded'),
  pi('evt_decline', T0 + 20, 'payment_intent.payment_failed', { type: 'card_error', code: 'card_declined', decline_code: 'insufficient_funds', message: 'Your card has insufficient funds.' }),
  pi('evt_bad', T0 + 30, 'payment_intent.payment_failed', { type: 'invalid_request_error', code: 'parameter_missing', message: 'Missing required param: currency.', doc_url: 'https://stripe.com/docs/error-codes/parameter-missing' }),
  // A PaymentIntent's charge: already counted through the PaymentIntent event.
  { id: 'evt_charge_pi', type: 'charge.failed', created: T0 + 31, data: { object: { id: 'ch_1', object: 'charge', payment_intent: 'pi_evt_bad', outcome: { type: 'invalid' } } } },
  // A legacy Charges API charge Stripe refused as malformed.
  { id: 'evt_charge_legacy', type: 'charge.failed', created: T0 + 40, data: { object: { id: 'ch_2', object: 'charge', payment_intent: null, failure_code: 'invalid_request', failure_message: 'Invalid source object', outcome: { type: 'invalid' } } } },
]

const ENDPOINT: StripeWebhookEndpoint = { id: 'we_1', url: 'https://api.example.com/webhooks/stripe', status: 'enabled', enabled_events: ['*'] }
const UNDELIVERED: StripeEvent[] = [
  { id: 'evt_u1', type: 'payment_intent.succeeded', created: T0 - 7200, pending_webhooks: 1 },
  { id: 'evt_u2', type: 'customer.created', created: T0 - 3700, pending_webhooks: 1 },
]

function graphWithWebhookRoute(): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  g.addNode(serviceId('api'), { id: serviceId('api'), type: NodeType.ServiceNode, name: 'api', language: 'javascript' } as GraphNode)
  const rid = routeId('api', 'POST', '/webhooks/stripe')
  g.addNode(rid, { id: rid, type: NodeType.RouteNode, name: 'POST /webhooks/stripe', service: 'api', method: 'POST', pathTemplate: '/webhooks/stripe', path: 'src/webhooks.ts', line: 12, declaredBy: 'EXTRACTED' } as unknown as GraphNode)
  return g
}

function fakeStripe(seen: URL[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input))
    seen.push(u)
    expect(init?.method ?? 'GET').toBe('GET')
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`)
    if (u.pathname === '/v1/webhook_endpoints') return Response.json({ object: 'list', data: [ENDPOINT], has_more: false })
    if (u.pathname === '/v1/events' && u.searchParams.get('delivery_success') === 'false') return Response.json({ object: 'list', data: UNDELIVERED, has_more: false })
    if (u.pathname === '/v1/events') return Response.json({ object: 'list', data: PAYMENTS, has_more: false })
    return new Response('', { status: 404 })
  }) as unknown as typeof fetch
}

describe('Stripe credentials', () => {
  it('takes a restricted test or live key and refuses anything else', () => {
    expect(readStripeCredentials({ apiKey: KEY }).mode).toBe('test')
    expect(readStripeCredentials({ apiKey: 'rk_live_abc' }).mode).toBe('live')
    for (const apiKey of ['sk_test_abc', 'sk_live_abc', 'pk_test_abc', '']) {
      expect(() => readStripeCredentials({ apiKey })).toThrow(/restricted key|non-empty/)
    }
  })

  it('refuses a secret key at validate without a request, and never puts the key in the reason', async () => {
    let called = false
    const r = await PROVIDER_DISPATCH.stripe!.validate({ credentials: { apiKey: 'sk_live_secret123' }, options: {}, fetchImpl: (async () => { called = true; return new Response('') }) as unknown as typeof fetch })
    expect(r.ok).toBe(false)
    expect(called).toBe(false)
    expect(JSON.stringify(r)).not.toContain('secret123')
  })
})

describe('mapStripe', () => {
  it("counts every payment, errors only the integration's faults, and mints an incident for each fault", () => {
    const signals = mapStripe({ mode: 'test', payments: PAYMENTS, undelivered: [], endpoints: [ENDPOINT] })
    const count = signals.find((s) => !s.incident)!
    expect(count).toMatchObject({ callCount: 4, errorCount: 2 })
    const incidents = signals.filter((s) => s.incident).map((s) => s.incident!)
    expect(incidents.map((i) => i.id).sort()).toEqual(['stripe:event:evt_bad', 'stripe:event:evt_charge_legacy'])
    expect(incidents.find((i) => i.id === 'stripe:event:evt_bad')).toMatchObject({
      errorType: 'stripe-payment-error',
      attributes: { 'stripe.errorType': 'invalid_request_error', 'stripe.errorCode': 'parameter_missing' },
    })
    // A decline is the customer's: no incident.
    expect(incidents.some((i) => i.id.includes('evt_decline'))).toBe(false)
  })

  it('attributes undelivered events to an endpoint only when exactly one would receive them', () => {
    const one = mapStripe({ mode: 'test', payments: [], undelivered: UNDELIVERED, endpoints: [ENDPOINT] })
    expect(one).toHaveLength(1)
    expect(one[0]!.incident).toMatchObject({ id: 'stripe:webhook:we_1:evt_u2', attributes: { 'stripe.undeliveredCount': 2, 'stripe.webhookPath': '/webhooks/stripe' } })
    const two = mapStripe({ mode: 'test', payments: [], undelivered: UNDELIVERED, endpoints: [ENDPOINT, { ...ENDPOINT, id: 'we_2', url: 'https://other.example.com/hook' }] })
    expect(two).toEqual([])
    const disabled = mapStripe({ mode: 'test', payments: [], undelivered: UNDELIVERED, endpoints: [{ ...ENDPOINT, status: 'disabled' }] })
    expect(disabled).toEqual([])
    // A disabled endpoint's backlog never lands on a healthy endpoint that shares the type.
    const shared = mapStripe({ mode: 'test', payments: [], undelivered: UNDELIVERED, endpoints: [{ ...ENDPOINT, id: 'we_off', status: 'disabled' }, ENDPOINT] })
    expect(shared).toEqual([])
  })
})

describe('Stripe connector through the pipeline', () => {
  beforeEach(() => resetJunctionRateLimiters())

  it('reads with GETs only, lands the count on the webhook service, the faults on it, and the backlog on its route', async () => {
    const graph = graphWithWebhookRoute()
    const seen: URL[] = []
    const { connector, resolveTarget } = createStripeConnector(graph, {}, fakeStripe(seen))
    const errorsPath = path.join(mkdtempSync(path.join(os.tmpdir(), 'neat-stripe-')), 'errors.ndjson')
    const ctx: ConnectorContext = { projectDir: os.tmpdir(), credentials: { apiKey: KEY }, errorsPath, since: new Date((T0 - 60) * 1000).toISOString(), until: new Date(T0 * 1000 + 120_000).toISOString() }
    await runConnectorPoll(connector, ctx, graph, resolveTarget)

    const payments = seen.find((u) => u.pathname === '/v1/events' && u.searchParams.has('types[0]'))!
    expect([0, 1, 2].map((i) => payments.searchParams.get(`types[${i}]`))).toEqual(['payment_intent.succeeded', 'payment_intent.payment_failed', 'charge.failed'])
    expect(payments.searchParams.get('created[gt]')).toBe(String(T0 - 60))
    const backlog = seen.find((u) => u.searchParams.get('delivery_success') === 'false')!
    expect(Number(backlog.searchParams.get('created[lt]'))).toBe(T0 + 120 - 3600)

    const account = infraId('stripe-account', 'test')
    expect(graph.hasNode(account)).toBe(true)
    const edge = graph.edges(serviceId('api'), account).map((e) => graph.getEdgeAttributes(e) as GraphEdge)[0]
    expect(edge).toMatchObject({ provenance: 'OBSERVED' })

    const incidents = await readErrorEvents(errorsPath)
    expect(incidents.find((i) => i.id === 'stripe:event:evt_bad')?.affectedNode).toBe(serviceId('api'))
    expect(incidents.find((i) => i.id.startsWith('stripe:webhook:'))?.affectedNode).toBe(routeId('api', 'POST', '/webhooks/stripe'))
    // Every incident names the service it landed under, so it is in that service's history, root cause and card.
    expect(incidents.map((i) => i.service)).toEqual(incidents.map(() => 'api'))
    for (const i of incidents) expect(incidentMatchesNode(i, serviceId('api'))).toBe(true)
  })

  it('drops a signal honestly when no service serves the webhook and none is configured', async () => {
    const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    const { connector, resolveTarget } = createStripeConnector(graph, {}, fakeStripe([]))
    const errorsPath = path.join(mkdtempSync(path.join(os.tmpdir(), 'neat-stripe-')), 'errors.ndjson')
    await runConnectorPoll(connector, { projectDir: os.tmpdir(), credentials: { apiKey: KEY }, errorsPath }, graph, resolveTarget)
    expect(graph.order).toBe(0)
    expect(await readErrorEvents(errorsPath)).toEqual([])
  })
})
