import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { symbolId, workflowId, type NoRegressionGateVerdict, type WorkflowNode, type SymbolNode } from '@neat.is/types'
import { getGraph, resetGraph, type NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { resetJunctionRateLimiters } from '../src/connectors/junction.js'
import { markConnectorWrite } from '../src/connectors/index.js'
import {
  executeConnectorWrite,
  proposeConnectorWrite,
  type ConnectorWriteRecord,
  type ConnectorWriteRequest,
} from '../src/connectors/write.js'
import {
  changedN8nSteps,
  createN8nWorkflowWriter,
  n8nAccountKey,
  n8nAuthHeader,
  runN8nWorkflowUpdate,
  stageN8nWorkflowUpdate,
  type N8nWorkflow,
} from '../src/connectors/n8n/index.js'

// The n8n write path (ADR-299 decision 8) through the gated seam (ADR-295). The
// instance is a real local HTTP server that replays the recorded workflow and counts
// every request, so "refused" is checked as zero writes on the wire.

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.resolve(__dirname, 'fixtures', 'n8n-cloud')
const KIT = path.join(FIXTURES, 'n8n-kit')
const API_KEY = 'n8n-test-api-key-0001-not-real'
const WORKFLOW_ID = 'wfLeadIntake01'
const SERVICE = 'n8n-kit'
const REL = 'workflows/lead-intake.json'

let server: Server
let baseUrl = ''
let received: Array<{ method: string; url: string; apiKey: string | undefined; body: string }> = []

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => resolve(body))
  })
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = await readBody(req)
    received.push({ method: req.method ?? '', url: req.url ?? '', apiKey: req.headers['x-n8n-api-key'] as string | undefined, body })
    if (req.method === 'GET' && req.url === `/api/v1/workflows/${WORKFLOW_ID}`) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(readFileSync(path.join(FIXTURES, 'api', `workflow-${WORKFLOW_ID}.json`), 'utf8'))
      return
    }
    if (req.method === 'PUT' && req.url === `/api/v1/workflows/${WORKFLOW_ID}`) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(body)
      return
    }
    res.writeHead(404)
    res.end()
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

function verdict(passed: boolean): NoRegressionGateVerdict {
  return {
    conditions: [
      { name: 'blast-radius', status: 'pass', detail: '1 workflow' },
      { name: 'tests', status: passed ? 'pass' : 'unknown', detail: 'sandbox QA of the workflow' },
      { name: 'no-new-divergence', status: 'pass', detail: 'no new divergence' },
      { name: 'security', status: 'pass', detail: 'no known vulnerability introduced' },
    ],
    findings: [],
    passed,
  }
}

function recorder(): { records: ConnectorWriteRecord[]; fn: (r: ConnectorWriteRecord) => void } {
  const records: ConnectorWriteRecord[] = []
  return { records, fn: (r) => void records.push(r) }
}

const writes = (): typeof received => received.filter((r) => r.method !== 'GET')

// The recorded workflow with the CRM lookup pointed at a new path.
function head(): N8nWorkflow {
  const wf = JSON.parse(readFileSync(path.join(FIXTURES, 'api', `workflow-${WORKFLOW_ID}.json`), 'utf8')) as N8nWorkflow
  const nodes = (wf.nodes ?? []).map((n) =>
    n.name === 'Lookup CRM' ? { ...n, parameters: { method: 'GET', url: 'https://crm.example.test/api/v2/contacts' } } : n,
  )
  return { ...wf, nodes }
}

describe('n8n workflow updates go through the gate (ADR-299, ADR-295)', () => {
  let graph: NeatGraph

  beforeEach(async () => {
    resetJunctionRateLimiters()
    resetGraph()
    graph = getGraph()
    await extractFromDirectory(graph, KIT)
  })

  async function staged(): Promise<ConnectorWriteRequest> {
    const { request } = await stageN8nWorkflowUpdate({
      connectorId: 'n8n-main',
      baseUrl,
      apiKey: API_KEY,
      workflowId: WORKFLOW_ID,
      head: head(),
      summary: 'Point Lookup CRM at the v2 contacts path',
      graph,
    })
    received = []
    return request
  }

  it('staging reads the base and names the workflow and the one changed step', async () => {
    const { request, base } = await stageN8nWorkflowUpdate({
      connectorId: 'n8n-main',
      baseUrl,
      apiKey: API_KEY,
      workflowId: WORKFLOW_ID,
      head: head(),
      summary: 'Point Lookup CRM at the v2 contacts path',
      graph,
    })
    expect(received).toEqual([expect.objectContaining({ method: 'GET', url: `/api/v1/workflows/${WORKFLOW_ID}`, apiKey: API_KEY })])
    expect(changedN8nSteps(base, head())).toEqual(['Lookup CRM'])
    // A step whose keys only moved around is not a change.
    const reordered = { ...base, nodes: (base.nodes ?? []).map((n) => Object.fromEntries(Object.entries(n).reverse()) as typeof n) }
    expect(changedN8nSteps(base, reordered)).toEqual([])
    expect(request.nodes).toEqual([workflowId('n8n', WORKFLOW_ID), symbolId(SERVICE, REL, 'Lookup CRM')])
    expect(request.target).toBe(`n8n:workflow:${WORKFLOW_ID}`)
    expect(Object.keys((request.payload as { workflow: object }).workflow).sort()).toEqual(['connections', 'name', 'nodes', 'settings'])
  })

  it('a write the gate refuses never reaches n8n', async () => {
    const request = await staged()
    const rec = recorder()
    const result = await runN8nWorkflowUpdate({ request, gate: async () => verdict(false), baseUrl, apiKey: API_KEY, recorder: rec.fn })
    expect(result.outcome).toBe('refused')
    expect(result.reason).toContain('tests: unknown')
    expect(received).toHaveLength(0)
    expect(markConnectorWrite(graph, result.record)).toBe(0)
    expect(rec.records[0]).toMatchObject({ outcome: 'refused', provider: 'n8n', operation: 'update-workflow' })
    expect((graph.getNodeAttributes(workflowId('n8n', WORKFLOW_ID)) as WorkflowNode).neatWrite).toBeUndefined()
  })

  it("a connection with writes off is refused before the gate or n8n, and recorded", async () => {
    const request = await staged()
    const rec = recorder()
    let gated = 0
    const result = await runN8nWorkflowUpdate({
      request,
      gate: async () => {
        gated++
        return verdict(true)
      },
      baseUrl,
      apiKey: API_KEY,
      recorder: rec.fn,
      writes: false,
    })
    expect(result.outcome).toBe('refused')
    expect(result.reason).toContain('writes are off')
    expect(gated).toBe(0)
    expect(received).toHaveLength(0)
    expect(rec.records.map((r) => r.outcome)).toEqual(['refused'])
  })

  it('a gate that throws refuses the write, with zero requests', async () => {
    const request = await staged()
    const rec = recorder()
    const result = await runN8nWorkflowUpdate({
      request,
      gate: async () => {
        throw new Error('no tests provider for n8n')
      },
      baseUrl,
      apiKey: API_KEY,
      recorder: rec.fn,
    })
    expect(result.outcome).toBe('refused')
    expect(received).toHaveLength(0)
  })

  it('a request mutated after the gate passed is refused before any request', async () => {
    const request = await staged()
    const proposed = await proposeConnectorWrite(request, async () => verdict(true))
    expect(proposed.pass).not.toBeNull()
    const mutated: ConnectorWriteRequest = {
      ...proposed.request!,
      payload: { workflowId: WORKFLOW_ID, workflow: { ...head(), nodes: [] } },
    }
    const rec = recorder()
    const result = await executeConnectorWrite({
      pass: proposed.pass,
      request: mutated,
      writer: createN8nWorkflowWriter(baseUrl),
      authHeaders: n8nAuthHeader(API_KEY),
      accountKey: n8nAccountKey(baseUrl),
      origin: baseUrl,
      recorder: rec.fn,
    })
    expect(result.outcome).toBe('refused')
    expect(result.reason).toContain('different write')
    expect(received).toHaveLength(0)
  })

  it('a change made to the caller object while the gate runs is never sent', async () => {
    const request = await staged()
    const rec = recorder()
    const result = await runN8nWorkflowUpdate({
      request,
      gate: async () => {
        ;(request.payload as { workflow: { name: string } }).workflow.name = 'renamed while the gate ran'
        return verdict(true)
      },
      baseUrl,
      apiKey: API_KEY,
      recorder: rec.fn,
    })
    expect(result.outcome).toBe('written')
    expect(writes()).toHaveLength(1)
    expect(JSON.parse(writes()[0]!.body).name).toBe('Lead intake')
  })

  it('a passing gate sends one PUT with only the writable fields, and marks the changed nodes', async () => {
    const request = await staged()
    const rec = recorder()
    const result = await runN8nWorkflowUpdate({ request, gate: async () => verdict(true), baseUrl, apiKey: API_KEY, recorder: rec.fn })
    expect(result.outcome).toBe('written')
    expect(writes()).toHaveLength(1)
    const put = writes()[0]!
    expect(put).toMatchObject({ method: 'PUT', url: `/api/v1/workflows/${WORKFLOW_ID}`, apiKey: API_KEY })
    expect(Object.keys(JSON.parse(put.body)).sort()).toEqual(['connections', 'name', 'nodes', 'settings'])
    // The n8n module only returns the record; the plane marks the graph (connectors.md 4a).
    expect((graph.getNodeAttributes(workflowId('n8n', WORKFLOW_ID)) as WorkflowNode).neatWrite).toBeUndefined()
    expect(markConnectorWrite(graph, result.record)).toBe(2)
    const mark = { writeId: result.record.id, provider: 'n8n', operation: 'update-workflow' }
    expect((graph.getNodeAttributes(workflowId('n8n', WORKFLOW_ID)) as WorkflowNode).neatWrite).toMatchObject(mark)
    expect((graph.getNodeAttributes(symbolId(SERVICE, REL, 'Lookup CRM')) as SymbolNode).neatWrite).toMatchObject(mark)
    expect((graph.getNodeAttributes(symbolId(SERVICE, REL, 'Notify')) as SymbolNode).neatWrite).toBeUndefined()
    // The write log holds no payload and no key.
    const logged = JSON.stringify(rec.records)
    expect(logged).not.toContain(API_KEY)
    expect(logged).not.toContain('api/v2/contacts')
  })

  it('a spent pass is refused the second time, with zero requests', async () => {
    const request = await staged()
    const proposed = await proposeConnectorWrite(request, async () => verdict(true))
    const input = {
      pass: proposed.pass,
      request: proposed.request!,
      writer: createN8nWorkflowWriter(baseUrl),
      authHeaders: n8nAuthHeader(API_KEY),
      accountKey: n8nAccountKey(baseUrl),
      origin: baseUrl,
      recorder: recorder().fn,
    }
    expect((await executeConnectorWrite(input)).outcome).toBe('written')
    received = []
    expect((await executeConnectorWrite(input)).outcome).toBe('refused')
    expect(received).toHaveLength(0)
  })

  it('the writer refuses a target that does not name the payload workflow', async () => {
    const request = await staged()
    const rec = recorder()
    const result = await runN8nWorkflowUpdate({
      request: { ...request, target: 'n8n:workflow:someOtherWorkflow' },
      gate: async () => verdict(true),
      baseUrl,
      apiKey: API_KEY,
      recorder: rec.fn,
    })
    expect(result.outcome).toBe('failed')
    expect(received).toHaveLength(0)
  })
})
