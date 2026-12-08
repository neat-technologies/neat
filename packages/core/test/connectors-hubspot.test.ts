import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import type { GraphEdge, GraphNode, InfraNode, NoRegressionGateVerdict } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { runConnectorPoll, type ConnectorContext, type startConnectorPollLoop } from '../src/connectors/index.js'
import { resetJunctionRateLimiters } from '../src/connectors/junction.js'
import { getProviderDispatch } from '../src/connectors/registry.js'
import { startHostedConnectors } from '../src/connectors/hosted.js'
import {
  connectorWriteLedger,
  executeConnectorWrite,
  proposeConnectorWrite,
  runGatedConnectorWrite,
  type ConnectorWriteRecord,
  type ConnectorWriteRequest,
} from '../src/connectors/write.js'
import {
  createHubspotConnector,
  createHubspotWriteGate,
  createHubspotWriter,
  hubspotObjectNodeId,
  hubspotPortalNodeId,
  hubspotRecordUpdate,
  HUBSPOT_TESTS_UNAVAILABLE,
  runHubspotWrite,
  scrubHubspotString,
  withNeatWriteMark,
  type HubspotConnectorConfig,
} from '../src/connectors/hubspot/index.js'

// The HubSpot connector (ADR-295, docs/connectors/hubspot.md), against a real local
// HTTP server that replays the API fixtures in fixtures/hubspot/ and counts every
// request, so "never reaches the API" is checked as zero requests on the wire.

const PORTAL = '123456'
const TOKEN = 'neat-hubspot-test-token-0001-not-real'
// A string in HubSpot's private-app token format, built here so no token-shaped
// literal sits in the repo (it trips secret scanning, rightly).
const PRIVATE_APP_TOKEN = ['pat', 'na1', '0000aaaa', 'bbbb', 'cccc', 'dddd', 'eeeeffff0000'].join('-')
const FIXTURES = JSON.parse(
  readFileSync(path.resolve(__dirname, 'fixtures/hubspot/portal-read.json'), 'utf8').split('{{PRIVATE_APP_TOKEN}}').join(PRIVATE_APP_TOKEN),
) as Record<string, { status: number; body: unknown }>

// Strings planted in the fixtures that must never be stored as they are.
const PLANTED = [
  'jane.fixture@example.com',
  'jane.backup@example.org',
  'sam.fixture@example.net',
  'ops-owner@example.com',
  '4155552671',
  '(415) 555-0123',
  '+1 415 555 0100',
  '+44 20 7946 0958',
  '020 7946 0958',
  '07700 900123',
  'fixture-int-token-0001',
  PRIVATE_APP_TOKEN,
  'neatfixturetoken0123456789abcdef',
  'hunter2fixture',
]

let server: Server
let baseUrl = ''
let received: Array<{ method: string; path: string; query: string; auth: string | undefined; body: string }> = []
// Per-test overrides of the replayed answers, by `METHOD /path`. A list is served in
// order, its last answer repeating.
type Answer = { status: number; body: unknown }
let overrides: Record<string, Answer | Answer[]> = {}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => resolve(body))
  })
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://stub')
    const method = req.method ?? ''
    received.push({ method, path: url.pathname, query: url.search, auth: req.headers.authorization, body: await readBody(req) })
    const key = `${method} ${url.pathname}`
    const o = overrides[key]
    const hit = Array.isArray(o) ? (o.length > 1 ? o.shift() : o[0]) : (o ?? FIXTURES[key])
    // A write lands only when a test sets an answer for it; anything unknown is a 404,
    // the way HubSpot answers an object type the portal doesn't have.
    const answer = hit ?? { status: 404, body: { status: 'error', category: 'OBJECT_NOT_FOUND' } }
    res.writeHead(answer.status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(answer.body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

beforeEach(() => {
  resetJunctionRateLimiters()
})

afterEach(() => {
  received = []
  overrides = {}
})

function newGraph(): NeatGraph {
  return new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
}

function config(extra: Partial<HubspotConnectorConfig> = {}): HubspotConnectorConfig {
  return { portalId: PORTAL, apiUrl: baseUrl, objectTypes: ['contacts', 'companies', 'deals', 'tickets'], ...extra }
}

async function poll(graph: NeatGraph, cfg: HubspotConnectorConfig, credentials: Record<string, unknown> = { token: TOKEN }) {
  const { connector, resolveTarget } = createHubspotConnector(cfg)
  const ctx: ConnectorContext = { projectDir: '/repo', credentials }
  return runConnectorPoll(connector, ctx, graph, resolveTarget)
}

function node(graph: NeatGraph, id: string): InfraNode {
  return graph.getNodeAttributes(id) as InfraNode
}

// Every string anywhere inside a value, keys included.
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const v of value) strings(v, out)
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k)
      strings(v, out)
    }
  }
  return out
}

describe('HubSpot read path', () => {
  it('reads every object type it can see at column grain, from the replayed API', async () => {
    const graph = newGraph()
    const result = await poll(graph, config())
    // The portal, contacts, companies, deals and the custom object. Tickets answered 403.
    expect(result.signalCount).toBe(5)
    expect(result.edgesCreated).toBe(0)

    const contacts = node(graph, hubspotObjectNodeId(PORTAL, 'contacts'))
    expect(contacts).toMatchObject({ kind: 'hubspot-object', provider: 'hubspot', name: `${PORTAL}/contacts` })
    expect(contacts.columns?.map((c) => c.name).sort()).toEqual(
      ['email', 'firstname', 'hs_object_id', 'integration_token', 'lifecyclestage', 'phone', 'support_notes'],
    )
    expect(contacts.columns?.every((c) => c.provenances.includes('OBSERVED'))).toBe(true)
    const spec = contacts.observedSpec as { properties: Array<Record<string, unknown>>; records: Array<{ id: string; properties: Record<string, unknown> }> }
    expect(spec.properties.find((p) => p.name === 'lifecyclestage')).toMatchObject({
      type: 'enumeration',
      options: [{ label: 'Lead', value: 'lead' }, { label: 'Customer', value: 'customer' }],
    })
    expect(spec.properties.find((p) => p.name === 'hs_object_id')).toMatchObject({ readOnly: true })
    expect(spec.records.map((r) => r.id)).toEqual(['101', '102'])
    expect(spec.records[0]!.properties).toMatchObject({ firstname: 'Jane', lifecyclestage: 'customer', hs_object_id: '101' })

    const custom = node(graph, hubspotObjectNodeId(PORTAL, 'p123456_vehicles'))
    expect(custom.observedSpec).toMatchObject({ custom: true, objectTypeId: '2-9001', label: 'Vehicles' })
    expect(graph.hasNode(hubspotObjectNodeId(PORTAL, 'p123456_old_things'))).toBe(false)
    expect(graph.hasNode(hubspotObjectNodeId(PORTAL, 'tickets'))).toBe(false)

    const portal = node(graph, hubspotPortalNodeId(PORTAL))
    expect(portal.observedSpec).toMatchObject({
      portalId: PORTAL,
      objectTypes: ['companies', 'contacts', 'deals', 'p123456_vehicles'],
      unreadable: ['tickets'],
      workflowsRead: true,
    })
    const flows = (portal.observedSpec as { workflows: Array<Record<string, unknown>> }).workflows
    expect(flows.map((f) => [f.id, f.objectType, f.revisionId, f.isEnabled])).toEqual([
      ['5001', 'contacts', '7', true],
      ['5002', 'p123456_vehicles', '3', false],
    ])
  })

  it('only reads: every request is a GET with the bearer, and the record read asks for the properties by name', async () => {
    await poll(newGraph(), config())
    expect(received.length).toBeGreaterThan(0)
    expect(received.every((r) => r.method === 'GET')).toBe(true)
    expect(received.every((r) => r.auth === `Bearer ${TOKEN}`)).toBe(true)
    const recordRead = received.find((r) => r.path === '/crm/v3/objects/contacts')!
    const params = new URLSearchParams(recordRead.query)
    expect(params.get('limit')).toBe('5')
    expect(params.get('properties')?.split(',')).toContain('lifecyclestage')
  })

  it('reads the default standard object list and treats a type the portal lacks as unreadable', async () => {
    const graph = newGraph()
    await poll(graph, config({ objectTypes: undefined }))
    const spec = node(graph, hubspotPortalNodeId(PORTAL)).observedSpec as { unreadable: string[]; objectTypes: string[] }
    expect(spec.objectTypes).toEqual(['companies', 'contacts', 'deals', 'p123456_vehicles'])
    expect(spec.unreadable).toContain('tickets')
    expect(spec.unreadable).toContain('line_items')
  })

  it('skips workflows when the granted scopes leave out automation', async () => {
    const graph = newGraph()
    await poll(graph, config(), { token: TOKEN, scopes: ['crm.objects.contacts.read', 'crm.schemas.contacts.read'] })
    expect(received.some((r) => r.path.startsWith('/automation/'))).toBe(false)
    const spec = node(graph, hubspotPortalNodeId(PORTAL)).observedSpec as Record<string, unknown>
    expect(spec.workflowsRead).toBe(false)
    expect(spec.workflows).toBeUndefined()
  })

  it('reads a 403 from workflows as the automation scope being absent when the scopes are unknown', async () => {
    overrides['GET /automation/v4/flows'] = { status: 403, body: { category: 'MISSING_SCOPES' } }
    const graph = newGraph()
    const result = await poll(graph, config())
    expect(result.signalCount).toBe(5)
    expect((node(graph, hubspotPortalNodeId(PORTAL)).observedSpec as Record<string, unknown>).workflowsRead).toBe(false)
  })

  it('follows the workflows paging', async () => {
    const first = FIXTURES['GET /automation/v4/flows']!
    overrides['GET /automation/v4/flows'] = [
      { status: 200, body: { ...(first.body as object), paging: { next: { after: 'p2' } } } },
      { status: 200, body: { results: [{ id: '5003', name: 'Third', objectTypeId: '0-3' }] } },
    ]
    const graph = newGraph()
    await poll(graph, config())
    const calls = received.filter((r) => r.path === '/automation/v4/flows')
    expect(calls).toHaveLength(2)
    expect(new URLSearchParams(calls[1]!.query).get('after')).toBe('p2')
    const flows = (node(graph, hubspotPortalNodeId(PORTAL)).observedSpec as { workflows: Array<{ id: string; objectType?: string }> }).workflows
    expect(flows.map((f) => f.id)).toEqual(['5001', '5002', '5003'])
    expect(flows[2]!.objectType).toBe('deals')
  })

  it('reads at most once per readEveryMs', async () => {
    let now = Date.parse('2026-12-08T10:00:00.000Z')
    const { connector } = createHubspotConnector(config({ readEveryMs: 60_000 }), { now: () => new Date(now) })
    const ctx: ConnectorContext = { projectDir: '/repo', credentials: { token: TOKEN } }
    expect((await connector.poll(ctx)).length).toBe(5)
    const after = received.length
    now += 30_000
    expect(await connector.poll(ctx)).toEqual([])
    expect(received.length).toBe(after)
    now += 31_000
    expect((await connector.poll(ctx)).length).toBe(5)
  })

  it('refuses a config with no numeric portal id', () => {
    expect(() => createHubspotConnector({ portalId: '../x' } as HubspotConnectorConfig)).toThrow(/portalId/)
  })

  it('starts a hosted loop on the delivered portal, with the granted scopes in the credential', async () => {
    const started: Array<{ provider: string; refresh?: () => Promise<Record<string, unknown>> }> = []
    const startLoop = ((connector, _ctx, _graph, _resolve, options) => {
      started.push({ provider: connector.provider, refresh: options?.refreshCredentials })
      return () => {}
    }) as typeof startConnectorPollLoop
    const fetchImpl = (async (url: string | URL | Request) => {
      const u = String(url)
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 })
      if (u.endsWith('/connections')) return json([{ provider: 'hubspot', projectRef: PORTAL }])
      if (u.endsWith('/hubspot/credential')) {
        return json({
          provider: 'hubspot',
          accessToken: TOKEN,
          expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          scopes: ['crm.objects.contacts.read'],
          projectRef: PORTAL,
        })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch
    const stop = await startHostedConnectors({
      deps: { cpUrl: 'https://cp.example', projectId: 'prj_1', daemonToken: 'daemon-token', fetchImpl },
      graph: newGraph(),
      projectDir: '/repo',
      project: 'app',
      startLoop,
    })
    expect(started.map((s) => s.provider)).toEqual(['hubspot'])
    expect(await started[0]!.refresh!()).toEqual({ token: TOKEN, scopes: ['crm.objects.contacts.read'] })
    stop()
  })

  it('registers in the provider dispatch table', () => {
    const d = getProviderDispatch('hubspot')
    expect(d?.requiredOptionFields).toEqual(['portalId'])
    expect(d?.requiredCredentialFields).toEqual(['token'])
  })
})

describe('HubSpot scrub: every stored string', () => {
  it('stores no planted email, phone number or credential anywhere on a HubSpot node', async () => {
    const graph = newGraph()
    await poll(graph, config())
    const stored: string[] = []
    graph.forEachNode((_id, attrs) => {
      if ((attrs as InfraNode).provider === 'hubspot') strings(attrs, stored)
    })
    expect(stored.length).toBeGreaterThan(50)
    const all = stored.join('\n')
    for (const planted of PLANTED) expect(all).not.toContain(planted)
    // Every stored string is already scrubbed: the scrub leaves it as it is.
    for (const s of stored) expect(scrubHubspotString(s)).toBe(s)
    // And the graph as a whole, the way a snapshot would serialize it.
    const exported = JSON.stringify(graph.export())
    for (const planted of PLANTED) expect(exported).not.toContain(planted)
  })

  it('replaces values in the ruled order and by field type', async () => {
    const graph = newGraph()
    await poll(graph, config())
    const contacts = node(graph, hubspotObjectNodeId(PORTAL, 'contacts')).observedSpec as {
      properties: Array<{ name: string; description?: string }>
      records: Array<{ properties: Record<string, string | null> }>
    }
    const [jane, sam] = contacts.records
    expect(jane!.properties.email).toBe('[email]')
    // An unseparated number the value scrub can't see is caught by the property's type.
    expect(jane!.properties.phone).toBe('[phone]')
    expect(sam!.properties.phone).toBe('[phone]')
    // A credential-named property is replaced whole; a null stays null.
    expect(jane!.properties.integration_token).toBe('[REDACTED]')
    expect(sam!.properties.integration_token).toBeNull()
    expect(jane!.properties.support_notes).toBe(
      'Call [phone] or write to [email]. Old key: [REDACTED], Authorization: Bearer [REDACTED]',
    )
    expect(sam!.properties.support_notes).toBe('password=[REDACTED] was sent by mistake')
    expect(contacts.properties.find((p) => p.name === 'integration_token')?.description).toBe(
      'Ask [email] or ring [phone] before changing this.',
    )
    const deal = node(graph, hubspotObjectNodeId(PORTAL, 'deals')).observedSpec as { records: Array<{ properties: Record<string, string> }> }
    expect(deal.records[0]!.properties).toEqual({ dealname: 'Renewal for [email]', amount: '1200.50', dealstage: 'closedwon' })
    const company = node(graph, hubspotObjectNodeId(PORTAL, 'companies')).observedSpec as { records: Array<{ properties: Record<string, string> }> }
    expect(company.records[0]!.properties).toEqual({ name: 'Fixture Ltd', domain: 'fixture.example', phone: '[phone]' })
    const vehicle = node(graph, hubspotObjectNodeId(PORTAL, 'p123456_vehicles')).observedSpec as { records: Array<{ properties: Record<string, string> }> }
    expect(vehicle.records[0]!.properties.owner_contact).toBe('owner: [email], [phone]')
    const portal = node(graph, hubspotPortalNodeId(PORTAL)).observedSpec as { workflows: Array<{ name: string }> }
    expect(portal.workflows[1]!.name).toBe('Escalate to [email]')
  })

  it('runs the credential scrub before the email and phone scrubs', () => {
    // A credential URL with an email-shaped user part: the credential step takes the
    // password first, then the email step takes the address.
    expect(scrubHubspotString('postgres://jane@example.com:s3cretfixture@db.example.com/app')).not.toContain('s3cretfixture')
    expect(scrubHubspotString('ring 020 7946 0958, mail a@b.example')).toBe('ring [phone], mail [email]')
  })
})

// ── writes ──────────────────────────────────────────────────────────────────

function update(properties: Record<string, string | number | boolean | null> = { lifecyclestage: 'payload-marker-7' }) {
  return hubspotRecordUpdate({ connectorId: 'hosted:hubspot', portalId: PORTAL, objectType: 'contacts', recordId: '101', properties })
}

function recorder(): { records: ConnectorWriteRecord[]; fn: (r: ConnectorWriteRecord) => void } {
  const records: ConnectorWriteRecord[] = []
  return { records, fn: (r) => void records.push(r) }
}

// Stands in for the n8n sandbox replay (#1944 step 4), which doesn't exist yet. Used only
// to reach the seam's later checks and the writer; the HubSpot gate itself never passes.
const replayStandIn = async (): Promise<NoRegressionGateVerdict> => ({
  conditions: [
    { name: 'blast-radius', status: 'pass', detail: 'test' },
    { name: 'tests', status: 'pass', detail: 'test stand-in for the n8n sandbox replay' },
    { name: 'no-new-divergence', status: 'pass', detail: 'test' },
    { name: 'security', status: 'pass', detail: 'test' },
  ],
  findings: [],
  passed: true,
})

async function graphWithContacts(): Promise<NeatGraph> {
  const graph = newGraph()
  await poll(graph, config())
  received = []
  return graph
}

describe('HubSpot write path (ADR-295)', () => {
  it('refuses every HubSpot write at the gate on tests, and the API gets zero requests', async () => {
    const graph = await graphWithContacts()
    const rec = recorder()
    const result = await runHubspotWrite({ graph, request: update(), token: TOKEN, portalId: PORTAL, apiUrl: baseUrl, recorder: rec.fn })
    expect(result.outcome).toBe('refused')
    expect(result.reason).toContain('tests: unknown')
    expect(received).toHaveLength(0)
    expect(rec.records).toHaveLength(1)
    const verdict = rec.records[0]!.verdict!
    expect(verdict.passed).toBe(false)
    expect(verdict.conditions.find((c) => c.name === 'tests')).toEqual({ name: 'tests', status: 'unknown' })
    expect(verdict.conditions.find((c) => c.name === 'write-scope')).toEqual({ name: 'write-scope', status: 'pass' })
    // Nothing was written, so nothing is marked.
    expect((graph.getNodeAttributes(hubspotObjectNodeId(PORTAL, 'contacts')) as InfraNode).neatWrite).toBeUndefined()
  })

  it('keeps tests unknown even when every other condition passes', async () => {
    const pass = async () => ({ status: 'pass' as const, detail: 'checked' })
    const gate = createHubspotWriteGate({ checks: { 'blast-radius': pass, 'no-new-divergence': pass, security: pass } })
    const verdict = await gate(update())
    expect(verdict.passed).toBe(false)
    expect(verdict.conditions.map((c) => [c.name, c.status])).toEqual([
      ['blast-radius', 'pass'],
      ['tests', 'unknown'],
      ['no-new-divergence', 'pass'],
      ['security', 'pass'],
      ['write-scope', 'pass'],
    ])
    expect(verdict.conditions[1]!.detail).toBe(HUBSPOT_TESTS_UNAVAILABLE)
    const rec = recorder()
    const result = await runGatedConnectorWrite({
      request: update(),
      gate,
      writer: createHubspotWriter({ apiUrl: baseUrl }),
      authHeaders: { Authorization: `Bearer ${TOKEN}` },
      accountKey: PORTAL,
      origin: baseUrl,
      recorder: rec.fn,
    })
    expect(result.outcome).toBe('refused')
    expect(received).toHaveLength(0)
  })

  it('a check that throws is unknown, not a pass', async () => {
    const gate = createHubspotWriteGate({ checks: { security: async () => { throw new Error('boom') } } })
    const verdict = await gate(update())
    expect(verdict.conditions.find((c) => c.name === 'security')?.status).toBe('unknown')
  })

  it('limits writes to contacts, companies, deals and tickets', async () => {
    expect(() =>
      hubspotRecordUpdate({ connectorId: 'c', portalId: PORTAL, objectType: 'products', recordId: '1', properties: { name: 'x' } }),
    ).toThrow(/contacts, companies, deals, tickets/)
    expect(() => hubspotRecordUpdate({ connectorId: 'c', portalId: PORTAL, objectType: 'contacts', recordId: '1/../2', properties: { a: 'x' } })).toThrow(
      /record id/,
    )
    expect(() => hubspotRecordUpdate({ connectorId: 'c', portalId: PORTAL, objectType: 'contacts', recordId: '1', properties: {} })).toThrow(
      /no properties/,
    )
    for (const objectType of ['contacts', 'companies', 'deals', 'tickets']) {
      expect(() => hubspotRecordUpdate({ connectorId: 'c', portalId: PORTAL, objectType, recordId: '1', properties: { a: 'x' } })).not.toThrow()
    }
    // A request built by hand around the builder fails the gate's write-scope.
    const forged: ConnectorWriteRequest = { ...update(), payload: { objectType: 'products', recordId: '1', properties: { name: 'x' } } }
    const verdict = await createHubspotWriteGate()(forged)
    expect(verdict.conditions.find((c) => c.name === 'write-scope')).toMatchObject({ status: 'fail' })
  })

  it('the writer refuses an out-of-scope object even with a pass, before any request', async () => {
    const forged: ConnectorWriteRequest = { ...update(), payload: { objectType: 'products', recordId: '1', properties: { name: 'x' } } }
    const rec = recorder()
    const result = await runGatedConnectorWrite({
      request: forged,
      gate: replayStandIn,
      writer: createHubspotWriter({ apiUrl: baseUrl }),
      authHeaders: { Authorization: `Bearer ${TOKEN}` },
      accountKey: PORTAL,
      origin: baseUrl,
      recorder: rec.fn,
    })
    expect(result.outcome).toBe('failed')
    expect(received).toHaveLength(0)
  })

  it('refuses a request changed after the gate judged it, with zero requests', async () => {
    const request = update()
    const proposed = await proposeConnectorWrite(request, replayStandIn)
    expect(proposed.pass).not.toBeNull()
    // The same record, a different value: not the change the gate judged.
    const mutated: ConnectorWriteRequest = {
      ...proposed.request!,
      payload: { objectType: 'contacts', recordId: '101', properties: { lifecyclestage: 'something-else' } },
    }
    const rec = recorder()
    const result = await executeConnectorWrite({
      pass: proposed.pass,
      request: mutated,
      writer: createHubspotWriter({ apiUrl: baseUrl }),
      authHeaders: { Authorization: `Bearer ${TOKEN}` },
      accountKey: PORTAL,
      origin: baseUrl,
      recorder: rec.fn,
    })
    expect(result.outcome).toBe('refused')
    expect(result.reason).toContain('different write')
    expect(received).toHaveLength(0)
  })

  it('sends what the gate judged when the caller changes its request while the gate runs', async () => {
    overrides['PATCH /crm/v3/objects/contacts/101'] = { status: 200, body: { id: '101' } }
    const request = update()
    const gate = async () => {
      ;(request.payload as { properties: Record<string, unknown> }).properties.lifecyclestage = 'changed-during-gate'
      return replayStandIn()
    }
    const result = await runGatedConnectorWrite({
      request,
      gate,
      writer: createHubspotWriter({ apiUrl: baseUrl }),
      authHeaders: { Authorization: `Bearer ${TOKEN}` },
      accountKey: PORTAL,
      origin: baseUrl,
      recorder: () => {},
    })
    expect(result.outcome).toBe('written')
    expect(received).toHaveLength(1)
    expect(JSON.parse(received[0]!.body)).toEqual({ properties: { lifecyclestage: 'payload-marker-7' } })
  })

  it('with a pass, sends one PATCH, logs no value, and marks the changed node', async () => {
    overrides['PATCH /crm/v3/objects/contacts/101'] = { status: 200, body: { id: '101' } }
    const graph = await graphWithContacts()
    const dir = mkdtempSync(path.join(tmpdir(), 'neat-hubspot-write-'))
    try {
      const ledger = path.join(dir, 'connector-writes.ndjson')
      const result = await runGatedConnectorWrite({
        request: update(),
        gate: replayStandIn,
        writer: createHubspotWriter({ apiUrl: baseUrl }),
        authHeaders: { Authorization: `Bearer ${TOKEN}` },
        accountKey: PORTAL,
        origin: baseUrl,
        recorder: withNeatWriteMark(graph, connectorWriteLedger(ledger)),
      })
      expect(result.outcome).toBe('written')
      expect(received).toHaveLength(1)
      expect(received[0]).toMatchObject({ method: 'PATCH', path: '/crm/v3/objects/contacts/101', auth: `Bearer ${TOKEN}` })
      expect(JSON.parse(received[0]!.body)).toEqual({ properties: { lifecyclestage: 'payload-marker-7' } })

      const log = readFileSync(ledger, 'utf8')
      expect(log).toContain('"target":"hubspot:123456:contacts:101"')
      expect(log).toContain('Set property lifecyclestage on contacts 101')
      expect(log).not.toContain('payload-marker-7')
      expect(log).not.toContain(TOKEN)

      const contacts = graph.getNodeAttributes(hubspotObjectNodeId(PORTAL, 'contacts')) as InfraNode
      expect(contacts.neatWrite).toEqual({
        writeId: result.record.id,
        at: result.record.at,
        provider: 'hubspot',
        operation: 'update-record',
      })
      expect(JSON.stringify(contacts.neatWrite)).not.toContain('payload-marker-7')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a HubSpot error answer is a failed write and marks nothing', async () => {
    overrides['PATCH /crm/v3/objects/contacts/101'] = { status: 409, body: { category: 'CONFLICT' } }
    const graph = await graphWithContacts()
    const result = await runGatedConnectorWrite({
      request: update(),
      gate: replayStandIn,
      writer: createHubspotWriter({ apiUrl: baseUrl }),
      authHeaders: { Authorization: `Bearer ${TOKEN}` },
      accountKey: PORTAL,
      origin: baseUrl,
      recorder: withNeatWriteMark(graph, () => {}),
    })
    expect(result.outcome).toBe('failed')
    expect(received).toHaveLength(1)
    expect((graph.getNodeAttributes(hubspotObjectNodeId(PORTAL, 'contacts')) as InfraNode).neatWrite).toBeUndefined()
  })
})
