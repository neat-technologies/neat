import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  EdgeType,
  observedEdgeId,
  Provenance,
  symbolId,
  workflowId,
  type GraphEdge,
} from '@neat.is/types'
import { getGraph, resetGraph, type NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { runConnectorPoll, type ConnectorContext } from '../src/connectors/index.js'
import { readErrorEvents } from '../src/ingest.js'
import { resetJunctionRateLimiters } from '../src/connectors/junction.js'
import { createN8nConnector, scrubN8nText } from '../src/connectors/n8n/index.js'
import { getProviderDispatch } from '../src/connectors/registry.js'
import { startHostedConnectors } from '../src/connectors/hosted.js'
import type { startConnectorPollLoop } from '../src/connectors/index.js'

// The n8n Cloud connector's read path (ADR-299). The API is a real local HTTP server
// that replays fixtures written by hand in the shape n8n's public API returns (as
// recorded on #1910); every value in them is made up. The credential, email and phone
// number planted in the execution data (the phone number is from the range set aside
// for fiction) exist to prove the scrub: none of them may reach the graph or the
// incident ledger.

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.resolve(__dirname, 'fixtures', 'n8n-cloud')
const KIT = path.join(FIXTURES, 'n8n-kit')
const API_KEY = 'n8n-test-api-key-0001-not-real'
const PLANTED = [
  'sk-live-4f9b2c7d1e0a8b6c9d2e',
  'sk_live_9f8e7d6c5b4a39281706',
  'jordan.lead@example.org',
  '+1 415 555 0123',
  'item-marker-do-not-store',
  API_KEY,
]

function fixture(name: string): string {
  return readFileSync(path.join(FIXTURES, 'api', name), 'utf8')
}

let server: Server
let baseUrl = ''
let received: Array<{ method: string; url: string; apiKey: string | undefined }> = []

beforeAll(async () => {
  server = createServer((req, res) => {
    received.push({ method: req.method ?? '', url: req.url ?? '', apiKey: req.headers['x-n8n-api-key'] as string | undefined })
    const url = new URL(req.url ?? '/', 'http://local')
    if (req.headers['x-n8n-api-key'] !== API_KEY) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end('{"message":"unauthorized"}')
      return
    }
    let body: string | null = null
    if (req.method === 'GET' && url.pathname === '/api/v1/executions') {
      const cursor = url.searchParams.get('cursor')
      body =
        cursor === null
          ? fixture('executions-page-1.json')
          : cursor === 'cursor-page-2'
            ? fixture('executions-page-2.json')
            : cursor === 'cursor-page-3'
              ? fixture('executions-page-3.json')
              : '{"data":[],"nextCursor":null}'
    } else if (req.method === 'GET' && url.pathname === '/api/v1/workflows') {
      body = fixture('workflows-page.json')
    }
    if (body === null) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{"message":"not found"}')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

afterEach(() => {
  received = []
})

const SERVICE = 'n8n-kit'
const REL = 'workflows/lead-intake.json'
const WF = workflowId('n8n', 'wfLeadIntake01')
const step = (name: string): string => symbolId(SERVICE, REL, name)

function observed(graph: NeatGraph, type: string, source: string, target: string): GraphEdge | undefined {
  const id = observedEdgeId(source, target, type as GraphEdge['type'])
  return graph.hasEdge(id) ? (graph.getEdgeAttributes(id) as GraphEdge) : undefined
}

async function poll(graph: NeatGraph): Promise<{ result: Awaited<ReturnType<typeof runConnectorPoll>>; errorsPath: string }> {
  const { connector, resolveTarget } = createN8nConnector(graph, {
    baseUrl,
    // The fixtures carry fixed dates, so the lookback is opened wide for the test.
    maxLookbackMs: 10 * 365 * 24 * 60 * 60 * 1000,
  })
  const errorsPath = path.join(mkdtempSync(path.join(os.tmpdir(), 'neat-n8n-')), 'errors.ndjson')
  const ctx: ConnectorContext = {
    projectDir: KIT,
    credentials: { apiKey: API_KEY },
    since: '2026-12-01T09:00:00.000Z',
    errorsPath,
  }
  const result = await runConnectorPoll(connector, ctx, graph, resolveTarget)
  return { result, errorsPath }
}

describe('n8n Cloud connector: executions fuse onto the extracted workflow (ADR-299)', () => {
  let graph: NeatGraph

  beforeEach(async () => {
    resetJunctionRateLimiters()
    resetGraph()
    graph = getGraph()
    await extractFromDirectory(graph, KIT)
  })

  it('extracts the nodes the fusion lands on', () => {
    expect(graph.hasNode(WF)).toBe(true)
    for (const name of ['Webhook', 'Normalise', 'Lookup CRM', 'Notify']) expect(graph.hasNode(step(name))).toBe(true)
  })

  it('reads executions unredacted, with the key in X-N8N-API-KEY only, and pages until the window closes', async () => {
    await poll(graph)
    const listCalls = received.filter((r) => r.url.startsWith('/api/v1/executions'))
    // Page 3 holds an execution that started before the window, so page 4 is never asked for.
    expect(listCalls).toHaveLength(3)
    for (const call of listCalls) {
      expect(call.apiKey).toBe(API_KEY)
      expect(call.url).toContain('includeData=true')
      expect(call.url).not.toContain('redact')
      expect(call.url).not.toContain(API_KEY)
    }
    expect(received.every((r) => r.method === 'GET')).toBe(true)
  })

  it('counts each run on OBSERVED workflow CONTAINS step, and each hand-off on OBSERVED step CALLS step', async () => {
    await poll(graph)
    const runs = (name: string) => observed(graph, EdgeType.CONTAINS, WF, step(name))
    expect(runs('Webhook')?.signal?.spanCount).toBe(3)
    expect(runs('Normalise')?.signal?.spanCount).toBe(2)
    expect(runs('Lookup CRM')?.signal?.spanCount).toBe(2)
    expect(runs('Lookup CRM')?.signal?.errorCount).toBe(1)
    expect(runs('Notify')?.signal?.spanCount).toBe(1)
    expect(runs('Webhook')?.provenance).toBe(Provenance.OBSERVED)

    const calls = (from: string, to: string) => observed(graph, EdgeType.CALLS, step(from), step(to))
    expect(calls('Webhook', 'Normalise')?.signal?.spanCount).toBe(2)
    expect(calls('Normalise', 'Lookup CRM')?.signal?.spanCount).toBe(2)
    expect(calls('Normalise', 'Lookup CRM')?.signal?.errorCount).toBe(1)
    expect(calls('Lookup CRM', 'Notify')?.signal?.spanCount).toBe(1)
    expect(calls('Webhook', 'Normalise')?.provenance).toBe(Provenance.OBSERVED)
    // The OBSERVED hand-off sits beside ADR-293's EXTRACTED main edge, never on it.
    const extracted = [...graph.edges(step('Webhook'), step('Normalise'))]
      .map((id) => graph.getEdgeAttributes(id) as GraphEdge)
      .map((e) => e.provenance)
    expect(extracted).toEqual(expect.arrayContaining([Provenance.EXTRACTED, Provenance.OBSERVED]))
  })

  it('counts what does not fuse and mints nothing for it', async () => {
    const nodesBefore = graph.order
    const { result } = await poll(graph)
    // An unscanned workflow's run, a step renamed live, and the hand-off into it.
    expect(result.unresolved).toBe(3)
    expect(graph.order).toBe(nodesBefore)
    expect(graph.hasNode(workflowId('n8n', 'wfNotScanned99'))).toBe(false)
    // The path-keyed workflow in the kit gets no OBSERVED edge.
    const pathKeyed = graph.filterNodes((_id, a) => a.type === 'WorkflowNode' && a.keyKind === 'path')
    expect(pathKeyed).toHaveLength(1)
    for (const id of pathKeyed) {
      expect(graph.outboundEdges(id).map((e) => (graph.getEdgeAttributes(e) as GraphEdge).provenance)).not.toContain(Provenance.OBSERVED)
    }
  })

  it('records a step failure as an incident on the step, and an execution crash as one on the workflow', async () => {
    const { errorsPath } = await poll(graph)
    const incidents = await readErrorEvents(errorsPath)
    const stepIncident = incidents.find((i) => i.id === 'n8n:execution:1002:Lookup CRM')
    expect(stepIncident?.affectedNode).toBe(step('Lookup CRM'))
    expect(stepIncident?.service).toBe(SERVICE)
    expect(stepIncident?.errorMessage).toContain('n8n step "Lookup CRM" failed')
    expect(stepIncident?.attributes?.['n8n.error.httpCode']).toBe('401')
    const crash = incidents.find((i) => i.id === 'n8n:execution:1006')
    expect(crash?.affectedNode).toBe(WF)
    // Execution 1002 failed at a step, so it gets no second, workflow-level incident.
    expect(incidents.find((i) => i.id === 'n8n:execution:1002')).toBeUndefined()
    expect(incidents).toHaveLength(2)
  })

  it('stores no credential, email, phone number or item value anywhere it writes', async () => {
    const { errorsPath } = await poll(graph)
    const stored = [JSON.stringify(graph.export()), readFileSync(errorsPath, 'utf8')]
    for (const text of stored) {
      for (const planted of PLANTED) expect(text).not.toContain(planted)
    }
    const ledger = readFileSync(errorsPath, 'utf8')
    expect(ledger).toContain('[REDACTED]')
    expect(ledger).toContain('[email]')
    expect(ledger).toContain('[phone]')
  })

  it('scrubs every string an incident carries, field by field', async () => {
    const { errorsPath } = await poll(graph)
    const strings: string[] = []
    const walk = (v: unknown): void => {
      if (typeof v === 'string') strings.push(v)
      else if (Array.isArray(v)) v.forEach(walk)
      else if (v && typeof v === 'object') Object.values(v).forEach(walk)
    }
    walk(await readErrorEvents(errorsPath))
    expect(strings.length).toBeGreaterThan(10)
    for (const s of strings) {
      expect(scrubN8nText(s, Number.MAX_SAFE_INTEGER)).toBe(s)
      for (const planted of PLANTED) expect(s).not.toContain(planted)
    }
  })

  it('reads nothing new once the watermark is past every execution', async () => {
    const { connector, resolveTarget } = createN8nConnector(graph, { baseUrl, maxLookbackMs: 10 * 365 * 24 * 60 * 60 * 1000 })
    const result = await runConnectorPoll(
      connector,
      { projectDir: KIT, credentials: { apiKey: API_KEY }, since: '2026-12-02T00:00:00.000Z' },
      graph,
      resolveTarget,
    )
    expect(result.signalCount).toBe(0)
    // Page 1 already starts before the window, so one request is all it takes.
    expect(received.filter((r) => r.url.startsWith('/api/v1/executions'))).toHaveLength(1)
  })
})

describe('n8n scrub (ADR-295 section 12)', () => {
  it('runs credentials, then emails, then phone numbers, then clips', () => {
    expect(scrubN8nText('auth Bearer sk-live-4f9b2c7d1e0a8b6c9d2e from jordan.lead@example.org on +1 415 555 0123')).toBe(
      'auth Bearer [REDACTED] from [email] on [phone]',
    )
    expect(scrubN8nText('x'.repeat(50), 10)).toBe(`${'x'.repeat(10)}...`)
    expect(scrubN8nText(undefined)).toBe('')
  })
})

describe('n8n dispatch entry', () => {
  it('validates a key against the workflows list and refuses a bad one without echoing it', async () => {
    const dispatch = getProviderDispatch('n8n')!
    expect(await dispatch.validate({ credentials: { apiKey: API_KEY }, options: { baseUrl } })).toEqual({ ok: true })
    const bad = await dispatch.validate({ credentials: { apiKey: 'wrong-key-0002' }, options: { baseUrl } })
    expect(bad.ok).toBe(false)
    expect(JSON.stringify(bad)).not.toContain('wrong-key-0002')
    expect(received.every((r) => r.url.startsWith('/api/v1/workflows?limit=1'))).toBe(true)
  })
})

describe('n8n on hosted (connection shape from #1913)', () => {
  it('maps projectRef to baseUrl and the delivered key to apiKey, and polls the instance with it', async () => {
    resetGraph()
    const graph = getGraph()
    await extractFromDirectory(graph, KIT)
    const cpFetch = (async (url: string | URL | Request) => {
      const u = String(url)
      if (u.endsWith('/connections')) return new Response(JSON.stringify([{ provider: 'n8n', status: 'connected', projectRef: baseUrl }]))
      if (u.endsWith('/connections/n8n/credential')) {
        return new Response(JSON.stringify({ provider: 'n8n', accessToken: API_KEY, expiresAt: null, projectRef: baseUrl }))
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch
    const started: Array<{ provider: string; credentials: Record<string, unknown>; poll: () => Promise<unknown> }> = []
    const startLoop = ((connector, ctx, g, resolve, options) => {
      started.push({
        provider: connector.provider,
        credentials: {},
        poll: async () => {
          const credentials = await options!.refreshCredentials!()
          started[0]!.credentials = credentials
          return runConnectorPoll(
            connector,
            { ...ctx, credentials, since: '2026-12-01T09:00:00.000Z' },
            g,
            resolve,
          )
        },
      })
      return () => {}
    }) as typeof startConnectorPollLoop
    const stop = await startHostedConnectors({
      deps: { cpUrl: 'https://cp.example', projectId: 'prj_1', daemonToken: 'daemon-auth-token', fetchImpl: cpFetch },
      graph,
      projectDir: KIT,
      project: 'n8n-kit',
      startLoop,
    })
    expect(started.map((s) => s.provider)).toEqual(['n8n'])
    // The fixtures are dated, so this poll reads with the default 7-day window and finds nothing,
    // but it must reach the instance with the delivered key.
    await started[0]!.poll()
    expect(started[0]!.credentials).toEqual({ apiKey: API_KEY })
    expect(received.some((r) => r.url.startsWith('/api/v1/executions') && r.apiKey === API_KEY)).toBe(true)
    stop()
  })
})
