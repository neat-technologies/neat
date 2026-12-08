import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getGraph, resetGraph, type NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { resetJunctionRateLimiters } from '../src/connectors/junction.js'
import { executeConnectorWrite, proposeConnectorWrite, type ConnectorWriteRecord, type ConnectorWriteRequest } from '../src/connectors/write.js'
import {
  compareReplayRuns,
  createHubspotReplayStub,
  createHubspotWriteGate,
  createHubspotWriter,
  fetchHubspotRecordProperties,
  hubspotReadersFromGraph,
  hubspotRecordBaseReader,
  hubspotRecordUpdate,
  n8nWorkflowsReadingHubspotObject,
  loadN8nExportsFromGraph,
  replayHubspotWrite,
  REPLAY_STUB_FIXED_BODY,
  runHubspotWrite,
  stepReadsHubspotObject,
  type HubspotPropertyValue,
  type HubspotReplayDeps,
  type N8nReplayRun,
  type N8nReplayRunner,
} from '../src/connectors/hubspot/index.js'

// The n8n sandbox replay behind a HubSpot write's `tests` condition (ADR-303, on ADR-295
// decision 8 and ADR-294's stub path). The HubSpot API is a real local HTTP server that
// counts every request, so "never reaches the API" is zero requests on the wire, and
// `fetch` is watched so "no network in the replay" is checked, not assumed.

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const KIT = path.join(__dirname, 'fixtures', 'n8n-hubspot-replay')
const PORTAL = '123456'
const TOKEN = 'neat-hubspot-replay-test-token-not-real'
const LIFECYCLE = 'workflow:n8n:wfLifecycle00001'
const EXPORT = 'workflow:n8n:wfContactExport1'

let server: Server
let baseUrl = ''
let received: Array<{ method: string; path: string; query: string }> = []
let answers: Record<string, { status: number; body: unknown }> = {}

function readBody(req: IncomingMessage): Promise<void> {
  return new Promise((resolve) => {
    req.on('data', () => {})
    req.on('end', () => resolve())
  })
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://stub')
    await readBody(req)
    received.push({ method: req.method ?? '', path: url.pathname, query: url.search })
    const hit = answers[`${req.method} ${url.pathname}`] ?? { status: 404, body: { category: 'OBJECT_NOT_FOUND' } }
    res.writeHead(hit.status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(hit.body))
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
  answers = {}
  vi.restoreAllMocks()
})

async function kitGraph(): Promise<NeatGraph> {
  resetGraph()
  const graph = getGraph()
  await extractFromDirectory(graph, KIT)
  return graph
}

function update(properties: Record<string, HubspotPropertyValue>): ConnectorWriteRequest {
  return hubspotRecordUpdate({ connectorId: 'hosted:hubspot', portalId: PORTAL, objectType: 'contacts', recordId: '101', properties })
}

// Stands in for ADR-294's container run, which isn't on main (#1911): it plays the two
// fixture workflows the way n8n would against the stub. Each reading step asks the stub
// for contact 101; "Notify sales" runs only when the record's lifecycle stage is
// `customer`, as the fixture's IF node says. It reaches nothing but the stub it's handed.
function fixtureRunner(opts: { errorOnHead?: boolean; skipStub?: boolean } = {}): N8nReplayRunner & { runs: string[] } {
  const runs: string[] = []
  return {
    runs,
    async run({ workflow, side, stub }) {
      runs.push(`${workflow.workflowNodeId}:${side}`)
      const steps = (workflow.workflow.nodes as Array<{ name: string; disabled?: boolean }>).filter((s) => s.disabled !== true)
      const nodes: N8nReplayRun['nodes'] = {}
      let stage: string | null = null
      for (const step of steps) {
        if (workflow.readingSteps.includes(step.name)) {
          if (!opts.skipStub) {
            const answer = stub.answer({ method: 'GET', path: '/crm/v3/objects/contacts/101?properties=lifecyclestage' })
            stage = (answer.body as { properties?: { lifecyclestage?: string | null } }).properties?.lifecyclestage ?? null
          }
          nodes[step.name] = { ran: true, items: 1 }
        } else if (step.name === 'Notify sales') {
          nodes[step.name] = stage === 'customer' ? { ran: true, items: 1 } : { ran: false, items: 0 }
        } else {
          nodes[step.name] = { ran: true, items: 1 }
        }
      }
      return { status: side === 'head' && opts.errorOnHead ? 'errored' : 'completed', nodes }
    },
  }
}

function deps(
  graph: NeatGraph,
  base: Record<string, HubspotPropertyValue>,
  runner: N8nReplayRunner = fixtureRunner(),
): HubspotReplayDeps {
  return { readers: hubspotReadersFromGraph(graph, KIT), readBase: async () => base, runner }
}

// Test stand-ins for the three CRM conditions that aren't ruled yet, used only to reach
// the seam's checks after the gate. The gate under test supplies `tests` from the replay.
const unruledStandIns = {
  'blast-radius': async () => ({ status: 'pass' as const, detail: 'test stand-in' }),
  'no-new-divergence': async () => ({ status: 'pass' as const, detail: 'test stand-in' }),
  security: async () => ({ status: 'pass' as const, detail: 'test stand-in' }),
}

describe('which n8n workflows read a HubSpot object (the lookup step 3 can replace)', () => {
  it('finds the workflows whose enabled steps read contacts, from the extracted exports', async () => {
    const graph = await kitGraph()
    const exports = await loadN8nExportsFromGraph(graph, KIT)
    expect(exports.map((e) => e.workflowNodeId).sort()).toEqual(
      ['workflow:n8n:wfContactExport1', 'workflow:n8n:wfContactSyncOff', 'workflow:n8n:wfDealDigest0001', LIFECYCLE].sort(),
    )
    const readers = n8nWorkflowsReadingHubspotObject(exports, 'contacts')
    expect(readers.map((r) => [r.workflowNodeId, r.readingSteps]).sort()).toEqual([
      [LIFECYCLE, ['Get contact']],
      [EXPORT, ['Fetch contact']],
    ].sort())
    // Deals are read only by the digest; its contact step is an upsert, not a read.
    expect(n8nWorkflowsReadingHubspotObject(exports, 'deals').map((r) => r.workflowNodeId)).toEqual(['workflow:n8n:wfDealDigest0001'])
    expect(n8nWorkflowsReadingHubspotObject(exports, 'tickets')).toEqual([])
  })

  it('counts a HubSpot step whose resource or operation is unset or an expression, and never a disabled one', () => {
    const hs = (parameters: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
      name: 's',
      type: 'n8n-nodes-base.hubspot',
      typeVersion: 2,
      parameters,
      ...extra,
    })
    expect(stepReadsHubspotObject(hs({}), 'contacts')).toBe(true)
    expect(stepReadsHubspotObject(hs({ resource: '={{ $json.kind }}' }), 'contacts')).toBe(true)
    expect(stepReadsHubspotObject(hs({ resource: 'contact' }), 'contacts')).toBe(true)
    expect(stepReadsHubspotObject(hs({ resource: 'contact', operation: 'search' }), 'contacts')).toBe(true)
    expect(stepReadsHubspotObject(hs({ resource: 'contact', operation: 'delete' }), 'contacts')).toBe(false)
    expect(stepReadsHubspotObject(hs({ resource: 'company', operation: 'get' }), 'contacts')).toBe(false)
    expect(stepReadsHubspotObject(hs({ resource: 'contact', operation: 'get' }, { disabled: true }), 'contacts')).toBe(false)
    const trigger = (events: unknown) => ({ name: 't', type: 'n8n-nodes-base.hubspotTrigger', typeVersion: 1, parameters: { eventsUi: { eventValues: events } } })
    expect(stepReadsHubspotObject(trigger([{ name: 'contact.propertyChange' }]), 'contacts')).toBe(true)
    expect(stepReadsHubspotObject(trigger([{ name: 'deal.creation' }]), 'contacts')).toBe(false)
    const http = (parameters: Record<string, unknown>) => ({ name: 'h', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters })
    expect(stepReadsHubspotObject(http({ url: 'https://api.hubapi.com/crm/v3/objects/0-1/101' }), 'contacts')).toBe(true)
    expect(stepReadsHubspotObject(http({ url: 'https://api.hubapi.com/crm/v3/objects/contacts/search', method: 'POST' }), 'contacts')).toBe(true)
    expect(stepReadsHubspotObject(http({ url: 'https://api.hubapi.com/crm/v3/objects/contacts/101', method: 'PATCH' }), 'contacts')).toBe(false)
    expect(stepReadsHubspotObject(http({ url: 'https://example.com/crm/v3/objects/contacts/101' }), 'contacts')).toBe(false)
  })
})

describe('the replay stub', () => {
  it('serves the changed record on HubSpot v3 reads, counts them, and the fixed body for anything else', () => {
    const stub = createHubspotReplayStub({ side: 'head', objectType: 'contacts', recordId: '101', properties: { lifecyclestage: 'lead', score: 7 } })
    const one = stub.answer({ method: 'GET', path: '/crm/v3/objects/contacts/101?properties=lifecyclestage' })
    expect(one.status).toBe(200)
    expect(one.body).toMatchObject({ id: '101', properties: { lifecyclestage: 'lead', score: '7', hs_object_id: '101' } })
    expect(stub.answer({ method: 'POST', path: '/crm/v3/objects/0-1/search' }).body).toMatchObject({ total: 1 })
    expect(stub.answer({ method: 'GET', path: '/crm/v3/objects/contacts' }).body).toMatchObject({ results: [{ id: '101' }] })
    expect(stub.recordReads).toBe(3)
    // Another record, another object type, a write, a legacy endpoint: the fixed body.
    for (const req of [
      { method: 'GET', path: '/crm/v3/objects/contacts/202' },
      { method: 'GET', path: '/crm/v3/objects/deals/101' },
      { method: 'PATCH', path: '/crm/v3/objects/contacts/101' },
      { method: 'GET', path: '/contacts/v1/contact/vid/101/profile' },
    ]) {
      expect(stub.answer(req)).toEqual({ status: 200, body: REPLAY_STUB_FIXED_BODY })
    }
    expect(stub.recordReads).toBe(3)
  })
})

describe('comparing a base run with a head run (ADR-294 decision 7)', () => {
  const ran = (items = 1) => ({ ran: true, items })
  const done = (nodes: N8nReplayRun['nodes']): N8nReplayRun => ({ status: 'completed', nodes })
  const reads = { base: 1, head: 1 }

  it('holds, regresses, or is unknown', () => {
    expect(compareReplayRuns(done({ A: ran() }), done({ A: ran() }), reads).outcome).toBe('held')
    expect(compareReplayRuns(done({ A: ran() }), { status: 'errored', nodes: {} }, reads)).toEqual({
      outcome: 'regressed',
      reason: 'it completed on base and errored on head',
    })
    expect(compareReplayRuns(done({ A: ran() }), done({ A: { ran: false, items: 0 } }), reads).reason).toBe('step A ran on base and not on head')
    expect(compareReplayRuns(done({ A: ran(2) }), done({ A: ran(3) }), reads).reason).toBe('step A returned 2 items on base and 3 on head')
    // A node the stub can't serve is never a fail.
    expect(compareReplayRuns(done({ A: ran() }), { status: 'completed', nodes: {}, uncovered: ['A'] }, reads).outcome).toBe('held')
    expect(compareReplayRuns(done({ A: ran() }), done({ A: ran() }), { base: 1, head: 0 }).outcome).toBe('unknown')
    expect(compareReplayRuns({ status: 'not-started', nodes: {} }, done({}), reads).outcome).toBe('unknown')
    // An error on base that head fixes is not a regression.
    expect(compareReplayRuns({ status: 'errored', nodes: {} }, done({}), reads).outcome).toBe('held')
  })
})

describe('the HubSpot gate with the n8n sandbox replay (ADR-303)', () => {
  it('a replay that fails refuses the write, and HubSpot and the network get zero requests', async () => {
    const graph = await kitGraph()
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const runner = fixtureRunner()
    const records: ConnectorWriteRecord[] = []
    // Moving the contact off `customer` stops "Notify sales" running.
    const result = await runHubspotWrite({
      request: update({ lifecyclestage: 'lead' }),
      token: TOKEN,
      portalId: PORTAL,
      apiUrl: baseUrl,
      recorder: (r) => void records.push(r),
      replay: deps(graph, { lifecyclestage: 'customer' }, runner),
    })
    expect(result.outcome).toBe('refused')
    expect(result.reason).toContain('tests: fail')
    expect(records[0]!.verdict!.conditions.find((c) => c.name === 'tests')).toEqual({ name: 'tests', status: 'fail' })
    expect(runner.runs.sort()).toEqual([`${EXPORT}:base`, `${EXPORT}:head`, `${LIFECYCLE}:base`, `${LIFECYCLE}:head`].sort())
    expect(received).toHaveLength(0)
    expect(fetchSpy).not.toHaveBeenCalled()

    const replay = await replayHubspotWrite(update({ lifecyclestage: 'lead' }), deps(graph, { lifecyclestage: 'customer' }))
    expect(replay.condition.status).toBe('fail')
    expect(replay.condition.detail).toBe(
      '1 of 2 n8n workflows reading contacts regressed in the sandbox replay: Lifecycle alerts: step Notify sales ran on base and not on head',
    )
    // The verdict names workflows and steps, never a property value.
    expect(JSON.stringify(replay)).not.toMatch(/customer|"lead"/)
  })

  it('a replay that passes sets tests to pass, and the write is still refused on the unruled conditions', async () => {
    const graph = await kitGraph()
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const records: ConnectorWriteRecord[] = []
    // subscriber to lead: neither is `customer`, so every step runs the same on both sides.
    const result = await runHubspotWrite({
      request: update({ lifecyclestage: 'lead' }),
      token: TOKEN,
      portalId: PORTAL,
      apiUrl: baseUrl,
      recorder: (r) => void records.push(r),
      replay: deps(graph, { lifecyclestage: 'subscriber' }),
    })
    expect(result.outcome).toBe('refused')
    const conditions = Object.fromEntries(records[0]!.verdict!.conditions.map((c) => [c.name, c.status]))
    expect(conditions).toEqual({
      'blast-radius': 'unknown',
      tests: 'pass',
      'no-new-divergence': 'unknown',
      security: 'unknown',
      'write-scope': 'pass',
    })
    expect(result.reason).not.toContain('tests')
    expect(received).toHaveLength(0)
    expect(fetchSpy).not.toHaveBeenCalled()

    const verdict = await createHubspotWriteGate({ replay: deps(graph, { lifecyclestage: 'subscriber' }) })(update({ lifecyclestage: 'lead' }))
    expect(verdict.conditions.find((c) => c.name === 'tests')).toEqual({
      name: 'tests',
      status: 'pass',
      detail: 'replayed 2 n8n workflows reading contacts against the stub, base then head, and none regressed',
    })
    expect(verdict.passed).toBe(false)
  })

  it('refuses a request mutated after the gate passed it, with zero requests', async () => {
    const graph = await kitGraph()
    const seen: Array<Record<string, HubspotPropertyValue>> = []
    const runner: N8nReplayRunner = {
      async run(input) {
        const body = input.stub.answer({ method: 'GET', path: '/crm/v3/objects/contacts/101' }).body as { properties: Record<string, string> }
        if (input.side === 'head') seen.push(body.properties)
        return fixtureRunner().run(input)
      },
    }
    const gate = createHubspotWriteGate({ checks: unruledStandIns, replay: deps(graph, { lifecyclestage: 'subscriber' }, runner) })
    const proposed = await proposeConnectorWrite(update({ lifecyclestage: 'lead' }), gate)
    expect(proposed.pass).not.toBeNull()
    expect(proposed.verdict!.conditions.find((c) => c.name === 'tests')!.status).toBe('pass')
    // The replay ran the head value the gate froze.
    expect(seen.every((p) => p.lifecyclestage === 'lead')).toBe(true)

    // The value that made Notify stop running on the failing replay, swapped in after the pass.
    const mutated: ConnectorWriteRequest = {
      ...proposed.request!,
      payload: { objectType: 'contacts', recordId: '101', properties: { lifecyclestage: 'customer' } },
    }
    const result = await executeConnectorWrite({
      pass: proposed.pass,
      request: mutated,
      writer: createHubspotWriter({ apiUrl: baseUrl }),
      authHeaders: { Authorization: `Bearer ${TOKEN}` },
      accountKey: PORTAL,
      origin: baseUrl,
      recorder: () => {},
    })
    expect(result.outcome).toBe('refused')
    expect(result.reason).toContain('different write')
    expect(received).toHaveLength(0)
  })

  it('is unknown, and refuses, whenever the replay could not really run', async () => {
    const graph = await kitGraph()
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const request = update({ lifecyclestage: 'lead' })
    const base = { lifecyclestage: 'customer' }
    const throwing: N8nReplayRunner = {
      async run() {
        throw new Error('docker is not running')
      },
    }
    const cases: Array<[HubspotReplayDeps, string]> = [
      [deps(graph, base, throwing), 'the n8n replay could not run in the sandbox'],
      [deps(graph, base, fixtureRunner({ skipStub: true })), 'none of the 2 n8n workflows reading contacts could be covered by the replay'],
      [{ ...deps(graph, base), readBase: async () => null }, "the record's current values could not be read, so there is no base to replay"],
      [{ ...deps(graph, base), readers: async () => null }, 'the n8n workflows could not be read, so none were replayed'],
      [{ ...deps(graph, base), readers: async () => [] }, 'no n8n workflow in the scan reads contacts, so there was nothing to replay'],
    ]
    for (const [d, detail] of cases) {
      const replay = await replayHubspotWrite(request, d)
      expect(replay.condition).toEqual({ name: 'tests', status: 'unknown', detail })
    }
    // Head erroring where base completed is a regression, not an unknown.
    const errored = await replayHubspotWrite(request, deps(graph, { lifecyclestage: 'subscriber' }, fixtureRunner({ errorOnHead: true })))
    expect(errored.condition.status).toBe('fail')
    expect(received).toHaveLength(0)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('without a replay, tests stays unknown', async () => {
    const verdict = await createHubspotWriteGate({ checks: unruledStandIns })(update({ lifecyclestage: 'lead' }))
    expect(verdict.conditions.find((c) => c.name === 'tests')!.status).toBe('unknown')
    expect(verdict.passed).toBe(false)
  })

  it('reads the base from HubSpot with one GET for the changed properties only', async () => {
    answers['GET /crm/v3/objects/contacts/101'] = {
      status: 200,
      body: { id: '101', properties: { lifecyclestage: 'customer', email: 'not-asked-for@example.com' } },
    }
    const ctx = { config: { portalId: PORTAL, apiUrl: baseUrl }, credentials: { token: TOKEN } }
    const read = hubspotRecordBaseReader(ctx)
    expect(await read({ objectType: 'contacts', recordId: '101', propertyNames: ['lifecyclestage', 'hs_lead_status'] })).toEqual({
      lifecyclestage: 'customer',
      hs_lead_status: null,
    })
    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({ method: 'GET', path: '/crm/v3/objects/contacts/101' })
    expect(new URLSearchParams(received[0]!.query).get('properties')).toBe('lifecyclestage,hs_lead_status')
    expect(await fetchHubspotRecordProperties(ctx, 'contacts', '999', ['lifecyclestage'])).toBeNull()
  })
})
