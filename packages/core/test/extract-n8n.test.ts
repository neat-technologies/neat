import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resetGraph, getGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { stepQualname } from '../src/extract/n8n/index.js'
import { retireEdgesByFile } from '../src/extract/retire.js'
import { classifyChange, runExtractPhases } from '../src/watch.js'
import type { GraphEdge, SymbolNode, WorkflowNode } from '@neat.is/types'
import {
  EdgeType,
  NodeType,
  Provenance,
  extractedEdgeId,
  fileId,
  parseWorkflowId,
  serviceId,
  symbolId,
  workflowId,
} from '@neat.is/types'

// n8n workflow extraction, piece 1 (ADR-293). Every fixture below is written for
// this test, modelled on the shape of real exports; nothing is copied from a
// template collection.

const SECRET_BEARER = 'Bearer sk-live-4f9b2c7d1e0a8b6c'
const SECRET_API_KEY = 'ak_9d8c7b6a5f4e3d2c1b0a'
const SECRET_PASSWORD = 'correct-horse-battery-staple-91'
const PINNED_EMAIL = 'pinned.person@example.org'
const CRED_DISPLAY_NAME = 'Shared inbox (ops personal)'

// A Gmail-trigger intake flow: trigger, code, sheet lookup, an if with two
// outputs, two sends, and a disabled step. Parameters and pinData carry values
// that must never reach the graph.
const intake = {
  id: 'wfIntake0001',
  name: 'Lead intake',
  active: true,
  nodes: [
    {
      id: '0f1e2d3c-0001-4000-8000-000000000001',
      name: 'New email',
      type: 'n8n-nodes-base.gmailTrigger',
      typeVersion: 1.2,
      position: [0, 0],
      parameters: { pollTimes: { item: [{ mode: 'everyMinute' }] }, filters: {} },
      credentials: { gmailOAuth2: { id: 'cred-gm-1', name: CRED_DISPLAY_NAME } },
    },
    {
      id: '0f1e2d3c-0001-4000-8000-000000000002',
      name: 'Normalise',
      type: 'n8n-nodes-base.code',
      typeVersion: 2,
      position: [220, 0],
      parameters: { jsCode: `const key = '${SECRET_API_KEY}';\nreturn $input.all();` },
    },
    {
      id: '0f1e2d3c-0001-4000-8000-000000000003',
      name: 'Find row',
      type: 'n8n-nodes-base.googleSheets',
      typeVersion: 4.5,
      position: [440, 0],
      parameters: { operation: 'lookup', documentId: { __rl: true, mode: 'id', value: 'sheet-1' } },
      credentials: { googleSheetsOAuth2Api: { id: 'cred-gs-1', name: CRED_DISPLAY_NAME } },
    },
    {
      id: '0f1e2d3c-0001-4000-8000-000000000004',
      name: 'Known lead?',
      type: 'n8n-nodes-base.if',
      typeVersion: 2,
      position: [660, 0],
      parameters: { conditions: {} },
    },
    {
      id: '0f1e2d3c-0001-4000-8000-000000000005',
      name: 'Send reply',
      type: 'n8n-nodes-base.gmail',
      typeVersion: 2.1,
      position: [880, -100],
      parameters: { sendTo: '={{ $json.from }}', message: 'Thanks' },
    },
    {
      id: '0f1e2d3c-0001-4000-8000-000000000006',
      name: 'Notify CRM',
      type: 'n8n-nodes-base.httpRequest',
      typeVersion: 4.2,
      position: [880, 100],
      parameters: {
        method: 'POST',
        url: 'https://crm.example.test/api/leads',
        sendHeaders: true,
        headerParameters: {
          parameters: [
            { name: 'Authorization', value: SECRET_BEARER },
            { name: 'X-Password', value: SECRET_PASSWORD },
          ],
        },
      },
    },
    {
      id: '0f1e2d3c-0001-4000-8000-000000000007',
      name: 'Old notifier',
      type: 'n8n-nodes-base.slack',
      typeVersion: 2.2,
      position: [440, 200],
      disabled: true,
      parameters: { text: 'legacy' },
    },
  ],
  connections: {
    'New email': { main: [[{ node: 'Normalise', type: 'main', index: 0 }]] },
    Normalise: {
      main: [
        [
          { node: 'Find row', type: 'main', index: 0 },
          { node: 'Old notifier', type: 'main', index: 0 },
        ],
      ],
    },
    'Find row': { main: [[{ node: 'Known lead?', type: 'main', index: 0 }]] },
    'Known lead?': {
      main: [
        [{ node: 'Send reply', type: 'main', index: 0 }],
        [{ node: 'Notify CRM', type: 'main', index: 0 }],
      ],
    },
    'Send reply': { main: [[]] },
  },
  pinData: { 'New email': [{ json: { from: PINNED_EMAIL, subject: 'hello' } }] },
  settings: { executionOrder: 'v1' },
  meta: { instanceId: 'abc123' },
  tags: [],
}

// An AI agent with a language model and a tool wired in through ai_* connections.
const agent = {
  id: 'wfAgent0001',
  name: 'Support agent',
  nodes: [
    {
      name: 'Chat in',
      type: '@n8n/n8n-nodes-langchain.chatTrigger',
      typeVersion: 1.1,
      position: [0, 0],
      parameters: {},
    },
    {
      name: 'Agent',
      type: '@n8n/n8n-nodes-langchain.agent',
      typeVersion: 1.7,
      position: [220, 0],
      parameters: {},
    },
    {
      name: 'Model',
      type: '@n8n/n8n-nodes-langchain.lmChatOpenAi',
      typeVersion: 1,
      position: [200, 200],
      parameters: {},
    },
    {
      name: 'Lookup tool',
      type: '@n8n/n8n-nodes-langchain.toolHttpRequest',
      typeVersion: 1.1,
      position: [340, 200],
      parameters: {},
    },
  ],
  connections: {
    'Chat in': { main: [[{ node: 'Agent', type: 'main', index: 0 }]] },
    Model: { ai_languageModel: [[{ node: 'Agent', type: 'ai_languageModel', index: 0 }]] },
    'Lookup tool': { ai_tool: [[{ node: 'Agent', type: 'ai_tool', index: 0 }]] },
  },
}

// No id, no name, and a step name carrying the characters a symbol id reserves.
const anonymous = {
  nodes: [
    {
      name: 'Start',
      type: 'n8n-nodes-base.manualTrigger',
      typeVersion: 1,
      position: [0, 0],
      parameters: {},
    },
    {
      name: 'Step #1~2',
      type: 'n8n-nodes-base.set',
      typeVersion: 3.4,
      position: [220, 0],
      parameters: {},
    },
  ],
  connections: {
    Start: { main: [[{ node: 'Step #1~2', type: 'main', index: 0 }]] },
    // A step wired back into itself, as a retry loop is.
    'Step #1~2': { main: [[{ node: 'Step #1~2', type: 'main', index: 0 }]] },
  },
}

const sharedA = {
  id: 'wfShared01',
  name: 'Copy A',
  nodes: [
    {
      name: 'Start',
      type: 'n8n-nodes-base.manualTrigger',
      typeVersion: 1,
      position: [0, 0],
      parameters: {},
    },
  ],
  connections: {},
}
const sharedB = { ...sharedA, name: 'Copy B' }

// The intake flow after an edit: renamed, deactivated, a step inserted near the
// top, the old notifier re-enabled and the reply step disabled.
function editedIntake(opts: { dropNotifyEdge?: boolean } = {}): typeof intake {
  const nodes = intake.nodes.map((n) => {
    const copy: Record<string, unknown> = { ...n }
    if (n.name === 'Old notifier') delete copy.disabled
    if (n.name === 'Send reply') copy.disabled = true
    return copy
  })
  nodes.splice(1, 0, {
    name: 'Tag lead',
    type: 'n8n-nodes-base.set',
    typeVersion: 3,
    position: [100, 0],
    parameters: {},
  })
  const connections: Record<string, unknown> = { ...intake.connections }
  if (opts.dropNotifyEdge) {
    connections['Known lead?'] = { main: [[{ node: 'Send reply', type: 'main', index: 0 }]] }
  }
  return {
    ...intake,
    name: 'Lead intake v2',
    active: false,
    nodes,
    connections,
  } as unknown as typeof intake
}

async function writeJson(dir: string, rel: string, value: unknown): Promise<void> {
  const abs = path.join(dir, rel)
  await fs.mkdir(path.dirname(abs), { recursive: true })
  await fs.writeFile(abs, JSON.stringify(value, null, 2))
}

async function makeKitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-n8n-kit-'))
  await writeJson(dir, 'workflows/intake.json', intake)
  await writeJson(dir, 'workflows/agent.json', agent)
  await writeJson(dir, 'workflows/anonymous.json', anonymous)
  await writeJson(dir, 'copies/a.json', sharedA)
  await writeJson(dir, 'copies/b.json', sharedB)
  // Unrelated JSON, and a broken export.
  await writeJson(dir, 'config/settings.json', { theme: 'dark', retries: 3 })
  await fs.writeFile(
    path.join(dir, 'workflows/broken.json'),
    '{"nodes":[{"name":"A","type":"n8n-nodes-base.set","typeVersion":1',
  )
  return dir
}

describe('n8n workflow extraction, piece 1 (ADR-293)', () => {
  let dir: string
  let svc: string

  beforeEach(async () => {
    resetGraph()
    dir = await makeKitRepo()
    svc = path.basename(dir)
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  const step = (rel: string, name: string): string => symbolId(svc, rel, stepQualname(name))

  it('mints a WorkflowNode under its file, keyed by its n8n id, owned by the scan root', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)

    const wid = workflowId('n8n', 'wfIntake0001')
    const wf = graph.getNodeAttributes(wid) as WorkflowNode
    expect(wf.type).toBe(NodeType.WorkflowNode)
    expect(wf.platform).toBe('n8n')
    expect(wf.name).toBe('Lead intake')
    expect(wf.keyKind).toBe('platform-id')
    expect(wf.file).toBe('workflows/intake.json')
    expect(wf.active).toBe(true)
    expect(parseWorkflowId(wid)).toEqual({ platform: 'n8n', key: 'wfIntake0001' })

    // No manifest anywhere, so the scan root owns the file.
    const owner = graph.getNodeAttributes(serviceId(svc)) as { framework?: string }
    expect(owner.framework).toBe('n8n')
    const fid = fileId(svc, 'workflows/intake.json')
    expect(graph.hasEdge(extractedEdgeId(serviceId(svc), fid, EdgeType.CONTAINS))).toBe(true)
    expect(graph.hasEdge(extractedEdgeId(fid, wid, EdgeType.CONTAINS))).toBe(true)
  })

  it('mints each n8n node as a workflow-step symbol under the file and the workflow', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const rel = 'workflows/intake.json'
    const sid = step(rel, 'Find row')
    const node = graph.getNodeAttributes(sid) as SymbolNode
    expect(node.type).toBe(NodeType.SymbolNode)
    expect(node.kind).toBe('workflow-step')
    expect(node.qualname).toBe('Find row')
    expect(node.stepType).toBe('n8n-nodes-base.googleSheets')
    expect(node.typeVersion).toBe(4.5)
    expect(node.span.startLine).toBeGreaterThan(1)
    expect(graph.hasEdge(extractedEdgeId(fileId(svc, rel), sid, EdgeType.CONTAINS))).toBe(true)
    expect(
      graph.hasEdge(extractedEdgeId(workflowId('n8n', 'wfIntake0001'), sid, EdgeType.CONTAINS)),
    ).toBe(true)
  })

  it('draws main connections as CALLS with the output index, and keeps a disabled step marked', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const rel = 'workflows/intake.json'
    const calls = (a: string, b: string): GraphEdge | undefined => {
      const id = extractedEdgeId(step(rel, a), step(rel, b), EdgeType.CALLS)
      return graph.hasEdge(id) ? (graph.getEdgeAttributes(id) as GraphEdge) : undefined
    }
    const trueBranch = calls('Known lead?', 'Send reply')
    const falseBranch = calls('Known lead?', 'Notify CRM')
    expect(trueBranch?.outputIndex).toBe(0)
    expect(falseBranch?.outputIndex).toBe(1)
    expect(trueBranch?.provenance).toBe(Provenance.EXTRACTED)
    expect(trueBranch?.evidence?.file).toBe(rel)

    const toDisabled = calls('Normalise', 'Old notifier')
    expect(toDisabled?.disabled).toBe(true)
    expect(calls('Normalise', 'Find row')?.disabled).toBeUndefined()
    expect((graph.getNodeAttributes(step(rel, 'Old notifier')) as SymbolNode).disabled).toBe(true)
    const intoDisabled = extractedEdgeId(
      workflowId('n8n', 'wfIntake0001'),
      step(rel, 'Old notifier'),
      EdgeType.CONTAINS,
    )
    expect((graph.getEdgeAttributes(intoDisabled) as GraphEdge).disabled).toBe(true)
  })

  it('reverses ai_* connections to the direction of use and records the connection type', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const rel = 'workflows/agent.json'
    const model = extractedEdgeId(step(rel, 'Agent'), step(rel, 'Model'), EdgeType.CALLS)
    const tool = extractedEdgeId(step(rel, 'Agent'), step(rel, 'Lookup tool'), EdgeType.CALLS)
    expect((graph.getEdgeAttributes(model) as GraphEdge).connectionType).toBe('ai_languageModel')
    expect((graph.getEdgeAttributes(tool) as GraphEdge).connectionType).toBe('ai_tool')
    // Never the data direction.
    expect(
      graph.hasEdge(extractedEdgeId(step(rel, 'Model'), step(rel, 'Agent'), EdgeType.CALLS)),
    ).toBe(false)
  })

  it('keys by path when there is no id or two files share one, and names an unnamed workflow by its file', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)

    const anon = graph.getNodeAttributes(
      workflowId('n8n', `${svc}/workflows/anonymous.json`),
    ) as WorkflowNode
    expect(anon.keyKind).toBe('path')
    expect(anon.name).toBe('anonymous.json')

    expect(graph.hasNode(workflowId('n8n', 'wfShared01'))).toBe(false)
    expect(
      (graph.getNodeAttributes(workflowId('n8n', `${svc}/copies/a.json`)) as WorkflowNode).name,
    ).toBe('Copy A')
    expect(
      (graph.getNodeAttributes(workflowId('n8n', `${svc}/copies/b.json`)) as WorkflowNode).name,
    ).toBe('Copy B')
  })

  it('escapes the characters a symbol id reserves, keeping the raw name on the node', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const sid = symbolId(svc, 'workflows/anonymous.json', 'Step %231%7E2')
    expect((graph.getNodeAttributes(sid) as SymbolNode).qualname).toBe('Step #1~2')
  })

  it('gives a step wired back into itself no edge, and keeps the rest of the pass going', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const sid = symbolId(svc, 'workflows/anonymous.json', 'Step %231%7E2')
    expect(graph.hasEdge(extractedEdgeId(sid, sid, EdgeType.CALLS))).toBe(false)
    const start = symbolId(svc, 'workflows/anonymous.json', 'Start')
    expect(graph.hasEdge(extractedEdgeId(start, sid, EdgeType.CALLS))).toBe(true)
    expect(graph.hasNode(workflowId('n8n', 'wfIntake0001'))).toBe(true)
  })

  it('records a broken export as an extraction error and stays quiet about unrelated JSON', async () => {
    const graph = getGraph()
    const result = await extractFromDirectory(graph, dir)
    const n8nErrors = result.errorEntries.filter((e) => e.producer === 'n8n workflow')
    expect(n8nErrors.map((e) => path.basename(e.file))).toEqual(['broken.json'])
    expect(graph.hasNode(fileId(svc, 'config/settings.json'))).toBe(false)
  })

  it('records a malformed export by position only, never quoting its text', async () => {
    await fs.writeFile(
      path.join(dir, 'workflows/leaky.json'),
      `{"nodes":[{"name":"A","type":"n8n-nodes-base.set","typeVersion":1,\n"x": ${SECRET_PASSWORD}}],"connections":{}}`,
    )
    const graph = getGraph()
    const result = await extractFromDirectory(graph, dir)
    const leaky = result.errorEntries.find((e) => path.basename(e.file) === 'leaky.json')
    expect(leaky).toBeDefined()
    expect(JSON.stringify(leaky)).not.toContain('horse')
    expect(leaky?.error).toMatch(/^not valid JSON( at line \d+ column \d+)?$/)
  })

  it('stores no parameter value, credential name or pinned data', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const dump = JSON.stringify(graph.export())
    for (const secret of [
      SECRET_BEARER,
      'sk-live-4f9b2c7d1e0a8b6c',
      SECRET_API_KEY,
      SECRET_PASSWORD,
      PINNED_EMAIL,
      CRED_DISPLAY_NAME,
    ]) {
      expect(dump).not.toContain(secret)
    }
  })

  it('is idempotent: a second pass changes nothing', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const nodes = graph.nodes().sort()
    const edges = graph.edges().sort()
    await extractFromDirectory(graph, dir)
    expect(graph.nodes().sort()).toEqual(nodes)
    expect(graph.edges().sort()).toEqual(edges)
  })

  it('refreshes a workflow and its steps when the export is edited and extracted again', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const rel = 'workflows/intake.json'
    const wid = workflowId('n8n', 'wfIntake0001')
    const before = (graph.getNodeAttributes(step(rel, 'Known lead?')) as SymbolNode).span.startLine

    await writeJson(dir, rel, editedIntake())
    await extractFromDirectory(graph, dir)

    const wf = graph.getNodeAttributes(wid) as WorkflowNode
    expect(wf.name).toBe('Lead intake v2')
    expect(wf.active).toBe(false)
    const oldNotifier = step(rel, 'Old notifier')
    expect((graph.getNodeAttributes(oldNotifier) as SymbolNode).disabled).toBeUndefined()
    expect(
      (graph.getEdgeAttributes(
        extractedEdgeId(step(rel, 'Normalise'), oldNotifier, EdgeType.CALLS),
      ) as GraphEdge).disabled,
    ).toBeUndefined()
    expect(
      (graph.getEdgeAttributes(extractedEdgeId(wid, oldNotifier, EdgeType.CONTAINS)) as GraphEdge)
        .disabled,
    ).toBeUndefined()
    const sendReply = graph.getNodeAttributes(step(rel, 'Send reply')) as SymbolNode
    expect(sendReply.disabled).toBe(true)
    expect(
      (graph.getEdgeAttributes(
        extractedEdgeId(step(rel, 'Known lead?'), step(rel, 'Send reply'), EdgeType.CALLS),
      ) as GraphEdge).disabled,
    ).toBe(true)
    // A step inserted above moves the ones below it down.
    const after = (graph.getNodeAttributes(step(rel, 'Known lead?')) as SymbolNode).span.startLine
    expect(after).toBeGreaterThan(before)
    expect(graph.hasNode(step(rel, 'Tag lead'))).toBe(true)
  })

  it('keeps an edited export in the graph through a watch re-extract', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const rel = 'workflows/intake.json'
    const wid = workflowId('n8n', 'wfIntake0001')

    await writeJson(dir, rel, editedIntake({ dropNotifyEdge: true }))
    // The watch flush, as startWatch runs it for one changed path.
    const phases = classifyChange(rel)
    expect(phases.has('n8n')).toBe(true)
    const retired = retireEdgesByFile(graph, rel)
    expect(retired).toBeGreaterThan(0)
    await runExtractPhases(graph, dir, phases)

    expect((graph.getNodeAttributes(wid) as WorkflowNode).name).toBe('Lead intake v2')
    expect(graph.hasNode(step(rel, 'Normalise'))).toBe(true)
    expect(graph.hasNode(step(rel, 'Tag lead'))).toBe(true)
    expect(graph.hasEdge(extractedEdgeId(fileId(svc, rel), wid, EdgeType.CONTAINS))).toBe(true)
    expect(
      graph.hasEdge(extractedEdgeId(step(rel, 'Normalise'), step(rel, 'Find row'), EdgeType.CALLS)),
    ).toBe(true)
    // The connection the edit removed is gone.
    expect(
      graph.hasEdge(
        extractedEdgeId(step(rel, 'Known lead?'), step(rel, 'Notify CRM'), EdgeType.CALLS),
      ),
    ).toBe(false)
    // Other exports were not touched.
    expect(graph.hasNode(workflowId('n8n', 'wfAgent0001'))).toBe(true)
  })

  // #1916 re-review: a workflow whose key changes must not leave its old node behind.
  const workflowIds = (graph: ReturnType<typeof getGraph>) =>
    graph.filterNodes((_id, a) => (a as { type?: string }).type === NodeType.WorkflowNode).sort()
  const containsEdges = (graph: ReturnType<typeof getGraph>) =>
    graph.filterEdges((_id, a) => (a as GraphEdge).type === EdgeType.CONTAINS).sort()

  it('matches a fresh pass when a copy makes two exports share an id', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    expect(graph.hasNode(workflowId('n8n', 'wfAgent0001'))).toBe(true)
    await writeJson(dir, 'workflows/agent-copy.json', agent)
    await extractFromDirectory(graph, dir)

    resetGraph()
    const fresh = getGraph()
    await extractFromDirectory(fresh, dir)
    const freshIds = workflowIds(fresh)
    const freshContains = containsEdges(fresh)
    expect(freshIds).not.toContain(workflowId('n8n', 'wfAgent0001'))

    resetGraph()
    const again = getGraph()
    await fs.rm(path.join(dir, 'workflows/agent-copy.json'))
    await extractFromDirectory(again, dir)
    await writeJson(dir, 'workflows/agent-copy.json', agent)
    await extractFromDirectory(again, dir)
    expect(workflowIds(again)).toEqual(freshIds)
    expect(containsEdges(again)).toEqual(freshContains)
  })

  it('goes back to one id-keyed workflow when the copy is removed', async () => {
    const graph = getGraph()
    await writeJson(dir, 'workflows/agent-copy.json', agent)
    await extractFromDirectory(graph, dir)
    expect(graph.hasNode(workflowId('n8n', 'wfAgent0001'))).toBe(false)
    await fs.rm(path.join(dir, 'workflows/agent-copy.json'))
    await extractFromDirectory(graph, dir)
    const agentWorkflows = workflowIds(graph).filter((id) => /agent/i.test(id))
    expect(agentWorkflows).toEqual([workflowId('n8n', 'wfAgent0001')])
  })

  it('drops the old workflow when an export changes its id', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    await writeJson(dir, 'workflows/agent.json', { ...agent, id: 'wfAgent0002' })
    await extractFromDirectory(graph, dir)
    expect(graph.hasNode(workflowId('n8n', 'wfAgent0001'))).toBe(false)
    expect(graph.hasNode(workflowId('n8n', 'wfAgent0002'))).toBe(true)
    const step = symbolId(svc, 'workflows/agent.json', stepQualname('Agent'))
    expect(graph.inboundEdges(step).map((e) => graph.source(e)).filter((s) => s.startsWith('workflow:'))).toEqual([
      workflowId('n8n', 'wfAgent0002'),
    ])
  })

  it('retires a deleted export: its edges, file, workflow and steps go', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const rel = 'workflows/agent.json'
    expect(graph.hasNode(workflowId('n8n', 'wfAgent0001'))).toBe(true)

    await fs.rm(path.join(dir, rel))
    await extractFromDirectory(graph, dir)

    expect(graph.hasNode(workflowId('n8n', 'wfAgent0001'))).toBe(false)
    expect(graph.hasNode(fileId(svc, rel))).toBe(false)
    expect(graph.hasNode(step(rel, 'Agent'))).toBe(false)
    expect(graph.hasNode(step(rel, 'Model'))).toBe(false)
    // The rest of the kit is untouched.
    expect(graph.hasNode(workflowId('n8n', 'wfIntake0001'))).toBe(true)
  })
})

describe('n8n workflows inside a discovered service (ADR-293 decision 3)', () => {
  let dir: string
  beforeEach(async () => {
    resetGraph()
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-n8n-svc-'))
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'automations', version: '1.0.0' }),
    )
    await writeJson(dir, 'flows/agent.json', agent)
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('is owned by the nearest discovered service, with a service-relative path', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const wf = graph.getNodeAttributes(workflowId('n8n', 'wfAgent0001')) as WorkflowNode
    expect(wf.service).toBe('automations')
    expect(wf.file).toBe('flows/agent.json')
    const fid = fileId('automations', 'flows/agent.json')
    expect(graph.hasEdge(extractedEdgeId(serviceId('automations'), fid, EdgeType.CONTAINS))).toBe(
      true,
    )
    expect(graph.hasNode(serviceId(path.basename(dir)))).toBe(false)
  })

  it('leaves out workflows under test and fixture directories, which tests read and nothing runs', async () => {
    for (const rel of ['test/fixtures/n8n-cloud/n8n-kit/workflows/kit.json', 'tests/agent.json', '__fixtures__/agent.json']) {
      await writeJson(dir, rel, { ...agent, id: `fx${rel.length}` })
    }
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const files = graph.filterNodes((_, a) => (a as WorkflowNode).type === NodeType.WorkflowNode).map((id) => (graph.getNodeAttributes(id) as WorkflowNode).file)
    expect(files).toEqual(['flows/agent.json'])
  })
})
