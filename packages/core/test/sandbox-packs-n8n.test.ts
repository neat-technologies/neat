import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import type { StubFixture } from '@neat.is/types'
import { getGraph, resetGraph, type NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { gradeCase } from '../src/sandbox/cases-grade.js'
import { judgeWorkflowCase } from '../src/sandbox/n8n-cases.js'
import { judgeN8nWorkflows, n8nStubHosts, nodeCoverage, n8nWorkflows, stepHostsInGraph, type StubAnswers, type WorkflowRun } from '../src/sandbox/n8n-plan.js'
import type { Exec } from '../src/sandbox/docker.js'
import { readExports, runN8nWorkflows } from '../src/sandbox/n8n-run.js'
import { VENDOR_PACKS } from '../src/sandbox/packs/index.js'
import { planStub, type StubPlan } from '../src/sandbox/stub-plan.js'
import { createStub, type StubLogRow } from '../src/sandbox/stub-server.js'

// A workflow with a Google Sheets node, through the pieces a Recon n8n run is made of (sandbox-qa.md
// sections 5, 8 and 10): the graph's host index, the stub's plan, the real stub answering over
// HTTP the requests the Sheets node makes (n8n-nodes-base 3.4.4, measured on the packs' PR), the
// coverage judge and the verdicts. Everything but Docker and n8n itself.

const workflow = {
  id: 'wfSheetsAppend01',
  name: 'Append signups',
  nodes: [
    { id: 'a0000000-0000-4000-8000-000000000001', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
    {
      id: 'a0000000-0000-4000-8000-000000000002',
      name: 'Append row',
      type: 'n8n-nodes-base.googleSheets',
      typeVersion: 4.7,
      position: [220, 0],
      parameters: {
        authentication: 'oAuth2',
        operation: 'append',
        documentId: { __rl: true, mode: 'id', value: '1AbCdEf' },
        sheetName: { __rl: true, mode: 'list', value: 'gid=0' },
        columns: { mappingMode: 'autoMapInputData', value: {} },
      },
      credentials: { googleSheetsOAuth2Api: { id: 'cred-sheets-1', name: 'Sheets account' } },
    },
  ],
  connections: { Start: { main: [[{ node: 'Append row', type: 'main', index: 0 }]] } },
}

// What the Sheets node sent when it appended a row, in order (measured).
const APPEND_CALLS = [
  ['GET', '/v4/spreadsheets/1AbCdEf'],
  ['GET', "/v4/spreadsheets/1AbCdEf/values/'Sheet1'"],
  ['POST', '/v4/spreadsheets/1AbCdEf:batchUpdate'],
  ['PUT', '/v4/spreadsheets/1AbCdEf/values/Sheet1!4:4'],
] as const

let dir: string
let graph: NeatGraph
let server: http.Server | null = null

beforeEach(async () => {
  resetGraph()
  graph = getGraph()
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-packs-n8n-'))
  await fs.mkdir(path.join(dir, 'workflows'))
  await fs.writeFile(path.join(dir, 'workflows', 'append.json'), JSON.stringify(workflow))
  await extractFromDirectory(graph, dir)
})

afterEach(async () => {
  if (server) {
    server.closeAllConnections()
    await new Promise<void>((r) => server!.close(() => r()))
    server = null
  }
  await fs.rm(dir, { recursive: true, force: true })
})

/** The run's view of the workflow: its Sheets node, the node's index hosts, and the stub's hosts. */
async function runView() {
  const [w] = n8nWorkflows(graph)
  const [e] = await readExports(graph, dir)
  const index = stepHostsInGraph(graph, w!.wid)
  const sheets = e!.nodes.find((n) => n.name === 'Append row')!
  return { w: w!, sheets, index, stubHosts: n8nStubHosts(index) }
}

/** The real stub on a local port; send() makes one request as the node would, under its host. */
async function startStub(plan: StubPlan) {
  const stub = createStub({ plan })
  server = http.createServer(stub.handler)
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as AddressInfo).port
  const send = (host: string, method: string, p: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `${host}:443` } }, (res) => {
        let body = ''
        res.on('data', (c) => (body += c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      })
      req.on('error', reject)
      req.end()
    })
  stub.activateCase({})
  return { stub, send }
}

function plan(fixtures: StubFixture[], stubHosts: string[], packs = VENDOR_PACKS): StubPlan {
  const r = planStub(graph, { services: [], aliases: [], fixtures, extraHosts: stubHosts, packs })
  if (!r.ok) throw new Error(r.reason)
  return r.plan
}

const answers = (stubHosts: string[], fixtures: StubFixture[], packs = VENDOR_PACKS): StubAnswers => ({
  hosts: new Set(stubHosts),
  fixtureHosts: new Set(fixtures.map((f) => f.host)),
  packs,
})

const completed: WorkflowRun = { status: 'success', nodes: { Start: { ran: true, items: 1 }, 'Append row': { ran: true, items: 1 } } }
const erroredAtSheets: WorkflowRun = { status: 'error', erroredAt: 'Append row', nodes: { Start: { ran: true, items: 1 }, 'Append row': { ran: true, items: 0 } } }

describe('a workflow with a Google Sheets node', () => {
  it('reads the Sheets hosts from the graph, OAuth token endpoint included', async () => {
    const { index } = await runView()
    expect(index.get('Append row')).toMatchObject({ hosts: ['oauth2.googleapis.com', 'sheets.googleapis.com', 'www.googleapis.com'], unknown: false })
  })

  it("is unknown without a pack: the stub's {} isn't Google's answer, and the node fails on it", async () => {
    const { sheets, index, stubHosts } = await runView()
    expect(nodeCoverage(sheets, index.get('Append row'), answers(stubHosts, [], []))).toEqual({ covered: false })

    const { stub, send } = await startStub(plan([], stubHosts, []))
    // The spreadsheet lookup gets {}, so `sheets.find` throws in the node (measured).
    expect(await send('sheets.googleapis.com', 'GET', APPEND_CALLS[0][1])).toEqual({ status: 200, body: '{}' })
    expect(stub.log()[0]).not.toHaveProperty('template')
    expect(stub.log()[0]).not.toHaveProperty('pack')

    const r = judgeN8nWorkflows([{ key: workflow.id, name: workflow.name, base: erroredAtSheets, head: erroredAtSheets, covered: new Set(['Start']), nodeCount: 2, nodeNames: ['Start', 'Append row'] }])
    expect(r.coverage).toEqual({ note: 'workflow nodes the stub covers', covered: 1, total: 2 })
    const case_ = judgeWorkflowCase('append', erroredAtSheets, new Set(['Start']), new Map([['Append row', index.get('Append row')!.hosts]]), stub.log())
    expect(case_).toMatchObject({ status: 'unknown' })
  })

  it("is covered with NEAT's Google packs, every call answered by a pack, and the verdict says so", async () => {
    const { sheets, index, stubHosts } = await runView()
    const coverage = nodeCoverage(sheets, index.get('Append row'), answers(stubHosts, []))
    expect(coverage.covered).toBe(true)
    expect(coverage.packs?.map((u) => [u.label, u.hosts])).toEqual([
      ["NEAT's Google Sheets pack v1", ['sheets.googleapis.com']],
      ["NEAT's Google pack v1", ['oauth2.googleapis.com', 'www.googleapis.com']],
    ])

    const { stub, send } = await startStub(plan([], stubHosts))
    for (const [method, p] of APPEND_CALLS) expect((await send('sheets.googleapis.com', method, p)).status).toBe(200)
    const sheet = JSON.parse((await send('sheets.googleapis.com', 'GET', APPEND_CALLS[0][1])).body)
    expect(sheet.sheets[0].properties).toMatchObject({ sheetId: 0, title: 'Sheet1' })
    const rows = stub.log()
    expect(rows.every((r) => r.pack === 'google-sheets@1' && r.template !== undefined)).toBe(true)

    // n8n-workflows: the node counts as covered, named with the packs on the note and in evidence.
    const r = judgeN8nWorkflows([{ key: workflow.id, name: workflow.name, base: completed, head: completed, covered: new Set(['Start', 'Append row']), packs: new Map([['Append row', coverage.packs!]]), nodeCount: 2, nodeNames: ['Start', 'Append row'] }])
    expect(r.status).toBe('pass')
    expect(r.coverage).toEqual({
      note: "workflow nodes the stub covers; 1 covered by NEAT's Google Sheets pack v1 and NEAT's Google pack v1 on oauth2.googleapis.com, sheets.googleapis.com, www.googleapis.com (Append row): NEAT's stand-in answers, not the vendor's own",
      covered: 2,
      total: 2,
    })
    expect(r.coverage!.note).not.toMatch(/tested against/i)
    const node = r.evidence!.workflows[0]!.nodes.find((n) => n.name === 'Append row')
    expect(node).toMatchObject({ covered: true, outcome: 'held', packs: ['google-sheets@1', 'google@1'] })

    // A workflow case that completes passes, and names the pack it rests on.
    const passed = gradeCase({ kase: { name: 'append', workflow: workflow.id }, response: { status: null, contains: null }, rows, workflowOutcome: null })
    expect(passed).toEqual({ name: 'append', status: 'pass', detail: "held, covered by NEAT's Google Sheets pack v1: NEAT's stand-in answers, not the vendor's own" })
    // One that errors after a pack's answer is unknown, never a fail: the stand-in may be the cause.
    const hosts = new Map([['Append row', index.get('Append row')!.hosts]])
    const errored = judgeWorkflowCase('append', erroredAtSheets, new Set(['Start', 'Append row']), hosts, rows)
    expect(errored).toMatchObject({ status: 'unknown' })
    expect(errored!.detail).toContain("NEAT's Google Sheets pack v1")
  })

  it("answers with the repo's fixture over a pack, however general, and the case is then the repo's to fail", async () => {
    const { sheets, index, stubHosts } = await runView()
    // The repo's own spreadsheet answers; its second fixture is far more general than the pack's, and still wins.
    const fixtures: StubFixture[] = [
      { host: 'sheets.googleapis.com', method: 'GET', path: '/v4/spreadsheets/{id}', status: 200, body: { sheets: [{ properties: { sheetId: 7, title: 'Signups' } }] } },
      { host: 'sheets.googleapis.com', method: 'GET', path: '/v4/{a}/{b}/{c}/{d}', status: 200, body: { values: [['email']] } },
    ]
    const coverage = nodeCoverage(sheets, index.get('Append row'), answers(stubHosts, fixtures))
    expect(coverage.covered).toBe(true)

    const { stub, send } = await startStub(plan(fixtures, stubHosts))
    expect(JSON.parse((await send('sheets.googleapis.com', 'GET', APPEND_CALLS[0][1])).body).sheets[0].properties.title).toBe('Signups')
    expect(JSON.parse((await send('sheets.googleapis.com', 'GET', APPEND_CALLS[1][1])).body)).toEqual({ values: [['email']] })
    const own = stub.log()
    expect(own.map((r) => [r.template, r.pack])).toEqual([['/v4/spreadsheets/{id}', undefined], ['/v4/{a}/{b}/{c}/{d}', undefined]])

    // Every call the repo answered: an error at the node fails the case.
    const hosts = new Map([['Append row', index.get('Append row')!.hosts]])
    expect(judgeWorkflowCase('append', erroredAtSheets, new Set(['Start', 'Append row']), hosts, own)).toEqual({ name: 'append', status: 'fail', detail: 'the workflow errored at Append row' })

    // A call the repo has no fixture for still gets the pack's answer.
    await send('sheets.googleapis.com', 'PUT', APPEND_CALLS[3][1])
    expect((stub.log() as StubLogRow[]).at(-1)).toMatchObject({ template: '/v4/spreadsheets/{spreadsheetId}/values/{range}', pack: 'google-sheets@1' })
  })

  it('judges a workflow the change adds on head alone, naming the packs it rests on', async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-packs-n8n-base-'))
    const node = [{ executionStatus: 'success', data: { main: [[{ json: {} }]] } }]
    const output = JSON.stringify({ status: 'success', data: { resultData: { runData: { Start: node, 'Append row': node } } } }, null, 2)
    // Docker, answering every call: what is copied out is the stub's CA, or n8n's own output.
    const exec: Exec = async (_cmd, args) => {
      const [verb, from, to] = args
      if (verb === 'cp' && from!.endsWith('/neat-out/.')) {
        await fs.mkdir(to!, { recursive: true })
        await fs.writeFile(path.join(to!, `${workflow.id}.code`), '0')
        await fs.writeFile(path.join(to!, `${workflow.id}.out`), output)
      } else if (verb === 'cp' && !from!.startsWith('/')) {
        await fs.writeFile(to!, 'ca')
      }
      return { code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 0 }
    }
    try {
      const r = await runN8nWorkflows({ baseDir, headDir: dir, baseGraph: getGraph('packs-base'), headGraph: graph, changedPaths: ['workflows/append.json'] }, { exec })
      expect(r).toMatchObject({ status: 'pass', coverage: { covered: 2, total: 2 } })
      expect(r.detail).toContain('1 new in this change, no base to compare: Append signups')
      expect(r.coverage!.note).toContain("covered by NEAT's Google Sheets pack v1")
      expect(r.evidence!.workflows[0]!.nodes.find((n) => n.name === 'Append row')).toMatchObject({ covered: true, packs: ['google-sheets@1', 'google@1'] })
    } finally {
      await fs.rm(baseDir, { recursive: true, force: true })
    }
  })
})
