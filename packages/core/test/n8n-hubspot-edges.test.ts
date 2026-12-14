import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import {
  EdgeType,
  extractedEdgeId,
  observedEdgeId,
  Provenance,
  symbolId,
  workflowId,
  type GraphEdge,
  type GraphNode,
  type N8nStep,
  type SymbolNode,
} from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { buildApi } from '../src/api.js'
import { SCHEMA_VERSION } from '../src/persist.js'
import { ensureInfraNode } from '../src/ingest.js'
import { computeDivergences } from '../src/divergences.js'
import { getBlastRadius } from '../src/traverse.js'
import { runConnectorPoll, type ConnectorContext } from '../src/connectors/index.js'
import { resetJunctionRateLimiters } from '../src/connectors/junction.js'
import { createHubspotConnector, hubspotObjectNodeId } from '../src/connectors/hubspot/index.js'
import { createN8nConnector } from '../src/connectors/n8n/index.js'
import { crmAccessOf, linkN8nCrmSteps } from '../src/extract/n8n/crm.js'

// Edges from n8n steps to HubSpot objects (ADR-304). The HubSpot and n8n APIs are
// real local HTTP servers: HubSpot replays the connector's own fixtures, n8n answers
// with executions written here. Every value is made up. The workflow export is written
// fresh per test, with a planted secret in a parameter outside the allowlist and an
// expression in one that is inside it, neither of which may reach the graph.

const PORTAL = '123456'
const HUBSPOT_TOKEN = 'neat-hubspot-test-token-0001-not-real'
const N8N_KEY = 'n8n-test-api-key-0001-not-real'
// Built here so no key-shaped literal sits in the repo (it trips secret scanning).
const PLANTED_SECRET = ['sk', 'live', 'crmedgeplanted0123456789'].join('_')
const EXPRESSION = '={{ $json.kind }}'
const PRIVATE_APP_TOKEN = ['pat', 'na1', '0000aaaa', 'bbbb', 'cccc', 'dddd', 'eeeeffff0000'].join('-')
const HUBSPOT_FIXTURES = JSON.parse(
  readFileSync(path.resolve(__dirname, 'fixtures/hubspot/portal-read.json'), 'utf8').split('{{PRIVATE_APP_TOKEN}}').join(PRIVATE_APP_TOKEN),
) as Record<string, { status: number; body: unknown }>

const WF_ID = 'wfCrmSync01'
const REL = 'workflows/crm-sync.json'

function exportWith(overrides: { updateResource?: string } = {}) {
  return {
    id: WF_ID,
    name: 'CRM sync',
    nodes: [
      { name: 'Webhook', type: 'n8n-nodes-base.webhook', typeVersion: 2, parameters: { path: 'crm' } },
      {
        name: 'Update contact',
        type: 'n8n-nodes-base.hubspot',
        typeVersion: 2.1,
        parameters: {
          ...(overrides.updateResource ? { resource: overrides.updateResource } : { resource: 'contact' }),
          operation: overrides.updateResource === 'company' ? 'update' : 'upsert',
          additionalFields: { note: PLANTED_SECRET },
        },
        credentials: { hubspotOAuth2Api: { id: 'cred01', name: 'Sales portal' } },
      },
      { name: 'Find deal', type: 'n8n-nodes-base.hubspot', typeVersion: 2, parameters: { resource: 'deal', operation: 'search' } },
      // typeVersion 1, resource and operation both left at their defaults: deal, create.
      { name: 'Create deal', type: 'n8n-nodes-base.hubspot', typeVersion: 1, parameters: {} },
      { name: 'Dynamic', type: 'n8n-nodes-base.hubspot', typeVersion: 2, parameters: { resource: EXPRESSION, operation: 'get' } },
      { name: 'Log call', type: 'n8n-nodes-base.hubspot', typeVersion: 2, parameters: { resource: 'engagement', operation: 'create' } },
      {
        name: 'On company change',
        type: 'n8n-nodes-base.hubspotTrigger',
        typeVersion: 1,
        parameters: { eventsUi: { eventValues: [{ name: 'company.propertyChange' }] } },
      },
    ],
    connections: {
      Webhook: { main: [[{ node: 'Update contact', type: 'main', index: 0 }]] },
      'Update contact': { main: [[{ node: 'Find deal', type: 'main', index: 0 }]] },
      'Find deal': { main: [[{ node: 'Create deal', type: 'main', index: 0 }]] },
    },
  }
}

let repo = ''
function writeExport(overrides: Parameters<typeof exportWith>[0] = {}): void {
  mkdirSync(path.join(repo, 'workflows'), { recursive: true })
  writeFileSync(path.join(repo, REL), JSON.stringify(exportWith(overrides), null, 2))
}

// The scan root owns the export (no manifest), so the service is the root's basename.
const service = () => path.basename(repo)
const step = (name: string) => symbolId(service(), REL, name)
const WF = workflowId('n8n', WF_ID)
const CONTACTS = hubspotObjectNodeId(PORTAL, 'contacts')
const COMPANIES = hubspotObjectNodeId(PORTAL, 'companies')
const DEALS = hubspotObjectNodeId(PORTAL, 'deals')

function extracted(graph: NeatGraph, from: string, to: string): GraphEdge | undefined {
  const id = extractedEdgeId(from, to, EdgeType.CALLS)
  return graph.hasEdge(id) ? (graph.getEdgeAttributes(id) as GraphEdge) : undefined
}
function observed(graph: NeatGraph, from: string, to: string): GraphEdge | undefined {
  const id = observedEdgeId(from, to, EdgeType.CALLS)
  return graph.hasEdge(id) ? (graph.getEdgeAttributes(id) as GraphEdge) : undefined
}
// Every step-to-HubSpot-object edge in the graph, as `provenance step -> object`.
function crmEdges(graph: NeatGraph): string[] {
  const out: string[] = []
  graph.forEachEdge((_id, a) => {
    const e = a as GraphEdge
    if (e.type === EdgeType.CALLS && e.target.startsWith('infra:hubspot-object:') && e.source.startsWith('symbol:')) {
      out.push(`${e.provenance} ${e.source.split('#').pop()} -> ${e.target.split('/').pop()}`)
    }
  })
  return out.sort()
}

let hubspot: Server
let hubspotUrl = ''
let n8n: Server
let n8nUrl = ''
let executions: unknown[] = []

beforeAll(async () => {
  hubspot = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://stub')
    const hit = HUBSPOT_FIXTURES[`${req.method} ${url.pathname}`] ?? { status: 404, body: { status: 'error' } }
    res.writeHead(hit.status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(hit.body))
  })
  n8n = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://stub')
    if (req.headers['x-n8n-api-key'] !== N8N_KEY) {
      res.writeHead(401).end('{}')
      return
    }
    const body = url.pathname === '/api/v1/executions' ? { data: executions, nextCursor: null } : { data: [] }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  })
  await new Promise<void>((r) => hubspot.listen(0, '127.0.0.1', r))
  await new Promise<void>((r) => n8n.listen(0, '127.0.0.1', r))
  hubspotUrl = `http://127.0.0.1:${(hubspot.address() as AddressInfo).port}`
  n8nUrl = `http://127.0.0.1:${(n8n.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((r) => hubspot.close(() => r()))
  await new Promise<void>((r) => n8n.close(() => r()))
})

let graph: NeatGraph
beforeEach(() => {
  resetJunctionRateLimiters()
  repo = mkdtempSync(path.join(os.tmpdir(), 'neat-crm-edges-'))
  graph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  executions = []
})
afterEach(() => {
  rmSync(repo, { recursive: true, force: true })
})

async function readHubspot(g: NeatGraph, portalId = PORTAL): Promise<void> {
  const { connector, resolveTarget } = createHubspotConnector({
    portalId,
    apiUrl: hubspotUrl,
    objectTypes: ['contacts', 'companies', 'deals', 'tickets'],
  })
  await runConnectorPoll(connector, { projectDir: repo, credentials: { token: HUBSPOT_TOKEN } }, g, resolveTarget)
}

async function readN8n(g: NeatGraph) {
  const { connector, resolveTarget } = createN8nConnector(g, { baseUrl: n8nUrl, maxLookbackMs: 10 * 365 * 24 * 3600 * 1000 })
  const ctx: ConnectorContext = {
    projectDir: repo,
    credentials: { apiKey: N8N_KEY },
    since: '2026-12-01T09:00:00.000Z',
    errorsPath: path.join(repo, 'errors.ndjson'),
  }
  return runConnectorPoll(connector, ctx, g, resolveTarget)
}

const EXPECTED_EXTRACTED = [
  'EXTRACTED Create deal -> deals',
  'EXTRACTED Find deal -> deals',
  'EXTRACTED On company change -> companies',
  'EXTRACTED Update contact -> contacts',
]

describe('what a HubSpot step reads or writes (ADR-304 decisions 1 to 3)', () => {
  const s = (over: Partial<N8nStep>): N8nStep => ({ name: 'x', type: 'n8n-nodes-base.hubspot', typeVersion: 2, ...over })

  it('reads resource and operation, and takes the version defaults when the export omits them', () => {
    expect(crmAccessOf(s({ parameters: { resource: 'contact', operation: 'get' } }))).toEqual({ platform: 'hubspot', access: 'read', operation: 'get', objectTypes: ['contacts'] })
    expect(crmAccessOf(s({ parameters: {} }))).toMatchObject({ access: 'write', operation: 'upsert', objectTypes: ['contacts'] })
    expect(crmAccessOf(s({ typeVersion: 1, parameters: {} }))).toMatchObject({ access: 'write', operation: 'create', objectTypes: ['deals'] })
    expect(crmAccessOf(s({ parameters: { resource: 'ticket', operation: 'delete' } }))).toMatchObject({ access: 'write', objectTypes: ['tickets'] })
  })

  it('records unknown, never the value, for an expression, a resource with no object type, or a version outside the table', () => {
    const expr = crmAccessOf(s({ parameters: { resource: EXPRESSION } }))
    expect(expr).toEqual({ platform: 'hubspot', objectTypes: [], unknown: 'resource is an expression' })
    expect(JSON.stringify(expr)).not.toContain('$json')
    expect(crmAccessOf(s({ parameters: { resource: 'engagement' } }))?.objectTypes).toEqual([])
    expect(crmAccessOf(s({ typeVersion: 9, parameters: {} }))?.unknown).toBeDefined()
    expect(crmAccessOf(s({ parameters: { resource: 'ticket', operation: 'search' } }))?.unknown).toBe('operation not in the table')
    expect(crmAccessOf(s({ type: 'n8n-nodes-base.httpRequest' }))).toBeUndefined()
  })

  it('reads a trigger event as a read of its object type', () => {
    const trigger = s({ type: 'n8n-nodes-base.hubspotTrigger', typeVersion: 1 })
    expect(crmAccessOf({ ...trigger, parameters: { eventsUi: { eventValues: [{ name: 'deal.creation' }, { name: 'contact.deletion' }] } } })).toEqual({
      platform: 'hubspot',
      access: 'read',
      operation: 'trigger',
      objectTypes: ['contacts', 'deals'],
    })
    // An event left at its default is contact.creation.
    expect(crmAccessOf({ ...trigger, parameters: { eventsUi: { eventValues: [{}] } } })?.objectTypes).toEqual(['contacts'])
  })
})

describe('EXTRACTED step CALLS object, where the export declares it (ADR-304 decisions 4 to 6)', () => {
  it('joins the steps when the HubSpot read lands after extraction', async () => {
    writeExport()
    await extractFromDirectory(graph, repo)
    expect(crmEdges(graph)).toEqual([])
    await readHubspot(graph)
    expect(crmEdges(graph)).toEqual(EXPECTED_EXTRACTED)
    const edge = extracted(graph, step('Update contact'), CONTACTS)!
    expect(edge.evidence?.file).toBe(REL)
    expect(edge.evidence?.line).toBeGreaterThan(1)
  })

  it('joins them at extraction when the HubSpot read came first, and records the access on the step', async () => {
    await readHubspot(graph)
    writeExport()
    await extractFromDirectory(graph, repo)
    expect(crmEdges(graph)).toEqual(EXPECTED_EXTRACTED)
    const update = graph.getNodeAttributes(step('Update contact')) as SymbolNode
    expect(update.crmAccess).toEqual({ platform: 'hubspot', access: 'write', operation: 'upsert', objectTypes: ['contacts'] })
    const find = graph.getNodeAttributes(step('Find deal')) as SymbolNode
    expect(find.crmAccess?.access).toBe('read')
    expect((graph.getNodeAttributes(step('Dynamic')) as SymbolNode).crmAccess?.unknown).toBe('resource is an expression')
    expect((graph.getNodeAttributes(step('Log call')) as SymbolNode).crmAccess?.objectTypes).toEqual([])
  })

  it('keeps every parameter value out of the graph but the allowlisted literals', async () => {
    await readHubspot(graph)
    writeExport()
    await extractFromDirectory(graph, repo)
    const text = JSON.stringify(graph.export())
    expect(text).not.toContain(PLANTED_SECRET)
    expect(text).not.toContain('$json')
    expect(text).not.toContain('Sales portal')
  })

  it('mints no node: an object type the portal read did not name stays unjoined and counted', async () => {
    await readHubspot(graph)
    writeExport()
    await extractFromDirectory(graph, repo)
    const before = graph.order
    graph.dropNode(DEALS)
    const result = linkN8nCrmSteps(graph)
    expect(result.unresolved).toBe(2)
    expect(graph.hasNode(DEALS)).toBe(false)
    expect(graph.order).toBe(before - 1)
    expect(crmEdges(graph)).toEqual(['EXTRACTED On company change -> companies', 'EXTRACTED Update contact -> contacts'])
  })

  it('resolves nothing when the project has two portals, and nothing when it has none', async () => {
    writeExport()
    await extractFromDirectory(graph, repo)
    expect(linkN8nCrmSteps(graph)).toMatchObject({ linked: 0, unresolved: 4 })
    await readHubspot(graph)
    expect(crmEdges(graph)).toHaveLength(4)
    ensureInfraNode(graph, 'hubspot-portal', '999999', 'hubspot')
    expect(linkN8nCrmSteps(graph)).toMatchObject({ linked: 0, dropped: 4 })
    expect(crmEdges(graph)).toEqual([])
  })

  it('re-points the edge when the export changes what the step touches', async () => {
    await readHubspot(graph)
    writeExport()
    await extractFromDirectory(graph, repo)
    writeExport({ updateResource: 'company' })
    await extractFromDirectory(graph, repo)
    expect(extracted(graph, step('Update contact'), CONTACTS)).toBeUndefined()
    expect(extracted(graph, step('Update contact'), COMPANIES)).toBeDefined()
    expect((graph.getNodeAttributes(step('Update contact')) as SymbolNode).crmAccess?.operation).toBe('update')
  })

  it('survives a neat sync push, whose snapshot was extracted without the HubSpot nodes', async () => {
    writeExport()
    const cliGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    await extractFromDirectory(cliGraph, repo)
    await readHubspot(graph)
    await extractFromDirectory(graph, repo)
    expect(crmEdges(graph)).toEqual(EXPECTED_EXTRACTED)
    const app = await buildApi({ graph })
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/snapshot',
        payload: { snapshot: { schemaVersion: SCHEMA_VERSION, exportedAt: new Date().toISOString(), graph: cliGraph.export() } },
      })
      expect(res.statusCode).toBe(200)
    } finally {
      await app.close()
    }
    expect(crmEdges(graph)).toEqual(EXPECTED_EXTRACTED)
  })
})

describe('OBSERVED step CALLS object, where an execution proves it (ADR-304 decisions 7 and 8)', () => {
  beforeEach(async () => {
    await readHubspot(graph)
    writeExport()
    await extractFromDirectory(graph, repo)
    const run = (start: number, extra: Record<string, unknown> = {}) => ({ startTime: start, executionTime: 40, executionStatus: 'success', ...extra })
    executions = [
      {
        id: 7001,
        workflowId: WF_ID,
        status: 'error',
        finished: true,
        startedAt: '2026-12-08T10:00:00.000Z',
        stoppedAt: '2026-12-08T10:00:01.000Z',
        data: {
          resultData: {
            runData: {
              Webhook: [run(Date.parse('2026-12-08T10:00:00.000Z'))],
              'Update contact': [run(Date.parse('2026-12-08T10:00:00.100Z'), { source: [{ previousNode: 'Webhook' }] })],
              'Find deal': [
                run(Date.parse('2026-12-08T10:00:00.200Z'), {
                  executionStatus: 'error',
                  error: { name: 'NodeApiError', message: 'rate limited' },
                  source: [{ previousNode: 'Update contact' }],
                }),
              ],
            },
          },
        },
      },
      {
        id: 7002,
        workflowId: WF_ID,
        status: 'success',
        finished: true,
        startedAt: '2026-12-08T11:00:00.000Z',
        stoppedAt: '2026-12-08T11:00:01.000Z',
        data: {
          resultData: {
            runData: {
              Webhook: [run(Date.parse('2026-12-08T11:00:00.000Z'))],
              'Update contact': [run(Date.parse('2026-12-08T11:00:00.100Z'), { source: [{ previousNode: 'Webhook' }] })],
            },
          },
        },
      },
    ]
  })

  it('counts each run of a HubSpot step as a call on the OBSERVED twin, errors included', async () => {
    await readN8n(graph)
    const update = observed(graph, step('Update contact'), CONTACTS)!
    expect(update.provenance).toBe(Provenance.OBSERVED)
    expect(update.signal?.spanCount).toBe(2)
    expect(update.signal?.errorCount).toBe(0)
    const find = observed(graph, step('Find deal'), DEALS)!
    expect(find.signal?.spanCount).toBe(1)
    expect(find.signal?.errorCount).toBe(1)
    // Steps that didn't run, and steps that touch nothing, have no OBSERVED edge.
    expect(observed(graph, step('Create deal'), DEALS)).toBeUndefined()
    expect(crmEdges(graph).filter((e) => e.startsWith('OBSERVED'))).toEqual(['OBSERVED Find deal -> deals', 'OBSERVED Update contact -> contacts'])
  })

  it('counts a run unresolved, and mints nothing, when the object node is not there', async () => {
    graph.dropNode(CONTACTS)
    const before = graph.order
    const result = await readN8n(graph)
    expect(result.unresolved).toBeGreaterThanOrEqual(1)
    expect(graph.order).toBe(before)
    expect(graph.hasNode(CONTACTS)).toBe(false)
  })

  it('puts the n8n step and its workflow in the HubSpot object blast radius', async () => {
    await readN8n(graph)
    const affected = getBlastRadius(graph, CONTACTS).affectedNodes.map((n) => n.nodeId)
    expect(affected).toContain(step('Update contact'))
    expect(affected).toContain(WF)
    expect(affected).toContain(step('Webhook'))
    const deals = getBlastRadius(graph, DEALS).affectedNodes.map((n) => n.nodeId)
    expect(deals).toEqual(expect.arrayContaining([step('Find deal'), step('Create deal')]))
  })

  it('lets divergence read both sides: a declared HubSpot step that never ran is missing-observed', async () => {
    await readN8n(graph)
    const divergences = computeDivergences(graph).divergences
    const onCrm = divergences.filter((d) => d.target?.startsWith('infra:hubspot-object:'))
    const kinds = onCrm.map((d) => `${d.type} ${d.source.split('#').pop()}`)
    expect(kinds).toContain('missing-observed Create deal')
    expect(kinds).not.toContain('missing-observed Update contact')
    expect(kinds.some((k) => k.startsWith('missing-extracted'))).toBe(false)
  })
})
