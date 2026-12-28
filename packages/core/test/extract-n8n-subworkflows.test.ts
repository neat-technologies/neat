import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resetGraph, getGraph, type NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { stepQualname } from '../src/extract/n8n/index.js'
import { findWorkflowCandidates } from '../src/extract/n8n/detect.js'
import { subWorkflowRef, subWorkflowTrigger } from '../src/extract/n8n/subworkflow.js'
import { retireEdgesByFile } from '../src/extract/retire.js'
import { classifyChange, runExtractPhases } from '../src/watch.js'
import {
  EdgeType,
  N8nWorkflowSchema,
  NodeType,
  Provenance,
  extractedEdgeId,
  symbolId,
  workflowId,
  type GraphEdge,
  type N8nStep,
  type SymbolNode,
} from '@neat.is/types'

// Sub-workflow calls of n8n steps (static-extraction.md, "n8n workflow extraction",
// "Sub-workflow calls"; ADR-293 decisions 6 and 8). Every fixture is written for this
// test in the shape of real exports; nothing is copied from a template collection.

const EXEC = 'n8n-nodes-base.executeWorkflow'
const TOOL = '@n8n/n8n-nodes-langchain.toolWorkflow'
const TRIGGER = 'n8n-nodes-base.executeWorkflowTrigger'
const SELF = '={{ $workflow.id }}'

// Values that must never reach the graph: a cached display name and URL, the inline
// workflow JSON of a `parameter` source, and an expression's text.
const CACHED_NAME = 'Payroll export (ops only)'
const CACHED_URL = 'https://acme.app.n8n.cloud/workflow/wfEnrich0001'
const INLINE_SECRET = 'sk-inline-7a6b5c4d3e2f1a0b'
const EXPRESSION_TEXT = '$json.targetWorkflow'

const step = (type: string, typeVersion: number, parameters: Record<string, unknown>): N8nStep => {
  // Parse through the shared schema so the test reads what the producer reads.
  const wf = N8nWorkflowSchema.parse({ nodes: [{ name: 'S', type, typeVersion, parameters }], connections: {} })
  return wf.nodes[0]!
}
const rl = (value: unknown, mode = 'id', extra: Record<string, unknown> = {}) => ({ __rl: true, value, mode, ...extra })

describe('subWorkflowRef', () => {
  it('reads a plain string on Execute Workflow 1 and on the tool at 1 and 1.1', () => {
    expect(subWorkflowRef(step(EXEC, 1, { workflowId: 'wfA' }))).toEqual({ kind: 'id', id: 'wfA' })
    expect(subWorkflowRef(step(TOOL, 1, { workflowId: 'wfA' }))).toEqual({ kind: 'id', id: 'wfA' })
    expect(subWorkflowRef(step(TOOL, 1.1, { workflowId: 'wfA' }))).toEqual({ kind: 'id', id: 'wfA' })
  })

  it("reads a resource locator's value in mode id or list on every later version", () => {
    expect(subWorkflowRef(step(EXEC, 1.1, { workflowId: rl('wfA') }))).toEqual({ kind: 'id', id: 'wfA' })
    expect(subWorkflowRef(step(EXEC, 1.3, { workflowId: rl('wfA', 'list', { cachedResultName: CACHED_NAME, cachedResultUrl: CACHED_URL }) }))).toEqual({ kind: 'id', id: 'wfA' })
    expect(subWorkflowRef(step(TOOL, 1.2, { workflowId: rl('wfA', 'list') }))).toEqual({ kind: 'id', id: 'wfA' })
    expect(subWorkflowRef(step(TOOL, 2.2, { workflowId: rl('wfA') }))).toEqual({ kind: 'id', id: 'wfA' })
  })

  it('reads only the shape n8n reads at that version', () => {
    // A locator where n8n reads a string, and a string where it reads a locator's value.
    expect(subWorkflowRef(step(EXEC, 1, { workflowId: rl('wfA') }))).toEqual({ kind: 'unknown', reason: 'no-id' })
    expect(subWorkflowRef(step(EXEC, 1.1, { workflowId: 'wfA' }))).toEqual({ kind: 'unknown', reason: 'no-id' })
    expect(subWorkflowRef(step(TOOL, 1.2, { workflowId: 'wfA' }))).toEqual({ kind: 'unknown', reason: 'no-id' })
    // Another mode, no mode, no value, an empty one, a number, nothing at all.
    expect(subWorkflowRef(step(EXEC, 1.1, { workflowId: rl('https://x.example/workflow/wfA', 'url') }))).toEqual({ kind: 'unknown', reason: 'no-id' })
    expect(subWorkflowRef(step(EXEC, 1.1, { workflowId: { __rl: true, value: 'wfA' } }))).toEqual({ kind: 'unknown', reason: 'no-id' })
    expect(subWorkflowRef(step(EXEC, 1.1, { workflowId: rl('') }))).toEqual({ kind: 'unknown', reason: 'no-id' })
    expect(subWorkflowRef(step(EXEC, 1.1, { workflowId: rl(42) }))).toEqual({ kind: 'unknown', reason: 'no-id' })
    expect(subWorkflowRef(step(EXEC, 1, { workflowId: '' }))).toEqual({ kind: 'unknown', reason: 'no-id' })
    expect(subWorkflowRef(step(TOOL, 1.1, {}))).toEqual({ kind: 'unknown', reason: 'no-id' })
  })

  it('resolves exactly $workflow.id to the caller, and leaves any other expression unknown', () => {
    expect(subWorkflowRef(step(EXEC, 1, { workflowId: SELF }))).toEqual({ kind: 'self' })
    expect(subWorkflowRef(step(EXEC, 1.1, { workflowId: rl(SELF) }))).toEqual({ kind: 'self' })
    expect(subWorkflowRef(step(TOOL, 1.1, { workflowId: SELF }))).toEqual({ kind: 'self' })
    expect(subWorkflowRef(step(EXEC, 1.1, { workflowId: rl(`={{ ${EXPRESSION_TEXT} }}`) }))).toEqual({ kind: 'unknown', reason: 'expression' })
    expect(subWorkflowRef(step(EXEC, 1, { workflowId: '={{$workflow.id}}' }))).toEqual({ kind: 'unknown', reason: 'expression' })
    expect(subWorkflowRef(step(EXEC, 1, { workflowId: '=wfA' }))).toEqual({ kind: 'unknown', reason: 'expression' })
  })

  it('reads workflowId only from the database source', () => {
    expect(subWorkflowRef(step(EXEC, 1.1, { source: 'database', workflowId: rl('wfA') }))).toEqual({ kind: 'id', id: 'wfA' })
    for (const source of ['parameter', 'localFile', 'url', 'somethingElse', '']) {
      expect(subWorkflowRef(step(EXEC, 1.1, { source, workflowId: rl('wfA') }))).toEqual({ kind: 'unknown', reason: 'source' })
    }
    expect(subWorkflowRef(step(TOOL, 1.1, { source: 'parameter', workflowJson: `{"k":"${INLINE_SECRET}"}` }))).toEqual({ kind: 'unknown', reason: 'source' })
    expect(subWorkflowRef(step(EXEC, 1.1, { source: '={{ $json.src }}', workflowId: rl('wfA') }))).toEqual({ kind: 'unknown', reason: 'expression' })
    // A source that isn't a string is not read as the default.
    expect(subWorkflowRef(step(EXEC, 1.1, { source: { x: 1 }, workflowId: rl('wfA') }))).toEqual({ kind: 'unknown', reason: 'source' })
  })

  it('is null for a step that calls no sub-workflow', () => {
    expect(subWorkflowRef(step('n8n-nodes-base.httpRequest', 4.2, { workflowId: 'wfA' }))).toBeNull()
    expect(subWorkflowRef(step(TRIGGER, 1, {}))).toBeNull()
  })

  it('never keeps the cached display name or URL past the parse', () => {
    const s = step(EXEC, 1.3, { workflowId: rl('wfA', 'list', { cachedResultName: CACHED_NAME, cachedResultUrl: CACHED_URL }) })
    expect(JSON.stringify(s)).not.toContain(CACHED_NAME)
    expect(JSON.stringify(s)).not.toContain(CACHED_URL)
  })
})

describe('subWorkflowTrigger', () => {
  it('is the first Execute Workflow Trigger in node order, or null', () => {
    const wf = (types: string[]) =>
      N8nWorkflowSchema.parse({ nodes: types.map((type, i) => ({ name: `N${i}`, type, typeVersion: 1, parameters: {} })), connections: {} })
    expect(subWorkflowTrigger(wf(['n8n-nodes-base.manualTrigger', TRIGGER, TRIGGER]))).toBe('N1')
    expect(subWorkflowTrigger(wf(['n8n-nodes-base.manualTrigger', 'n8n-nodes-base.set']))).toBeNull()
  })
})

// ── In the graph ──

const node = (name: string, type: string, typeVersion: number, parameters: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  name,
  type,
  typeVersion,
  position: [0, 0],
  parameters,
  ...extra,
})

// A parent that calls children every way an export can.
const parent = () => ({
  id: 'wfParent0001',
  name: 'Parent',
  nodes: [
    node('Called by parent', TRIGGER, 1.1, { inputSource: 'passthrough' }),
    node('Start', 'n8n-nodes-base.manualTrigger', 1),
    node('Run enrich', EXEC, 1.1, { workflowId: rl('wfEnrich0001', 'id') }),
    node('Run legacy', EXEC, 1, { workflowId: 'wfLegacy0001' }),
    node('Run picked', EXEC, 1.3, { workflowId: rl('wfEnrich0001', 'list', { cachedResultName: CACHED_NAME, cachedResultUrl: CACHED_URL }) }),
    node('Loop back', EXEC, 1.1, { workflowId: rl(SELF) }),
    node('Dynamic', EXEC, 1.1, { workflowId: rl(`={{ ${EXPRESSION_TEXT} }}`) }),
    node('Inline', TOOL, 1.1, { source: 'parameter', workflowJson: `{"nodes":[],"secret":"${INLINE_SECRET}"}` }),
    node('Shared', EXEC, 1.1, { workflowId: rl('wfShared0001') }),
    node('Missing', EXEC, 1.1, { workflowId: rl('wfGone000001') }),
    node('Off call', EXEC, 1.1, { workflowId: rl('wfEnrich0001') }, { disabled: true }),
    node('Lookup tool', TOOL, 2.2, { workflowId: rl('wfEnrich0001', 'list', { cachedResultName: CACHED_NAME }) }),
    node('Into quiet', EXEC, 1.1, { workflowId: rl('wfQuiet00001') }),
    node('Agent', '@n8n/n8n-nodes-langchain.agent', 1.7),
  ],
  connections: {
    Start: { main: [[{ node: 'Run enrich', type: 'main', index: 0 }]] },
    'Run enrich': { main: [[{ node: 'Run legacy', type: 'main', index: 0 }]] },
    'Lookup tool': { ai_tool: [[{ node: 'Agent', type: 'ai_tool', index: 0 }]] },
  },
})

// A child with two Execute Workflow Triggers: n8n starts at the first.
const enrich = (id = 'wfEnrich0001', withTrigger = true) => ({
  id,
  name: 'Enrich',
  nodes: [
    ...(withTrigger ? [node('When called', TRIGGER, 1.1, { inputSource: 'passthrough' })] : []),
    node('Shape', 'n8n-nodes-base.set', 3.4),
    ...(withTrigger ? [node('Also when called', TRIGGER, 1.1)] : []),
  ],
  connections: withTrigger ? { 'When called': { main: [[{ node: 'Shape', type: 'main', index: 0 }]] } } : {},
})

// A child with no Execute Workflow Trigger: the call lands on the workflow.
const legacy = () => ({
  id: 'wfLegacy0001',
  name: 'Legacy',
  nodes: [node('Manual', 'n8n-nodes-base.manualTrigger', 1), node('Work', 'n8n-nodes-base.noOp', 1)],
  connections: { Manual: { main: [[{ node: 'Work', type: 'main', index: 0 }]] } },
})

// A child whose only trigger is disabled.
const quiet = () => ({
  id: 'wfQuiet00001',
  name: 'Quiet',
  nodes: [node('Quiet trigger', TRIGGER, 1.1, {}, { disabled: true }), node('Noop', 'n8n-nodes-base.noOp', 1)],
  connections: {},
})

const shared = (name: string) => ({
  id: 'wfShared0001',
  name,
  nodes: [node('Entry', TRIGGER, 1.1)],
  connections: {},
})

async function writeJson(dir: string, rel: string, value: unknown): Promise<void> {
  const abs = path.join(dir, rel)
  await fs.mkdir(path.dirname(abs), { recursive: true })
  await fs.writeFile(abs, JSON.stringify(value, null, 2))
}

function lineOf(text: string, name: string): number {
  const at = text.indexOf(`"name": ${JSON.stringify(name)}`, text.indexOf('"nodes"'))
  return text.slice(0, at).split('\n').length
}

const subWorkflowEdges = (graph: NeatGraph, from: string): GraphEdge[] =>
  graph
    .outboundEdges(from)
    .map((e) => graph.getEdgeAttributes(e) as GraphEdge)
    .filter((e) => e.type === EdgeType.CALLS && e.outputIndex === undefined && e.connectionType === undefined)

describe('n8n sub-workflow calls in the graph', () => {
  let dir: string
  let svc: string
  const st = (rel: string, name: string): string => symbolId(svc, rel, stepQualname(name))
  const P = 'flows/parent.json'
  const E = 'flows/enrich.json'
  const L = 'flows/legacy.json'

  beforeEach(async () => {
    resetGraph()
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-n8n-sub-'))
    svc = path.basename(dir)
    await writeJson(dir, P, parent())
    await writeJson(dir, E, enrich())
    await writeJson(dir, L, legacy())
    await writeJson(dir, 'flows/quiet.json', quiet())
    await writeJson(dir, 'flows/shared-a.json', shared('Shared A'))
    await writeJson(dir, 'flows/shared-b.json', shared('Shared B'))
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it("draws a call to the callee's first Execute Workflow Trigger, with the caller's file and line", async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const text = await fs.readFile(path.join(dir, P), 'utf8')
    for (const caller of ['Run enrich', 'Run picked', 'Lookup tool']) {
      const id = extractedEdgeId(st(P, caller), st(E, 'When called'), EdgeType.CALLS)
      expect(graph.hasEdge(id)).toBe(true)
      const e = graph.getEdgeAttributes(id) as GraphEdge
      expect(e.provenance).toBe(Provenance.EXTRACTED)
      expect(e.evidence).toEqual({ file: P, line: lineOf(text, caller) })
      expect(e.disabled).toBeUndefined()
      expect(e.outputIndex).toBeUndefined()
      expect(e.connectionType).toBeUndefined()
      expect(graph.hasEdge(extractedEdgeId(st(P, caller), st(E, 'Also when called'), EdgeType.CALLS))).toBe(false)
      expect((graph.getNodeAttributes(st(P, caller)) as SymbolNode).subWorkflow).toBeUndefined()
    }
    // A plain-string reference on Execute Workflow 1 resolves too; that callee has no
    // trigger, so the call lands on the workflow.
    expect(graph.hasEdge(extractedEdgeId(st(P, 'Run legacy'), workflowId('n8n', 'wfLegacy0001'), EdgeType.CALLS))).toBe(true)
    // The main connection between the two callers is still its own edge.
    expect((graph.getEdgeAttributes(extractedEdgeId(st(P, 'Run enrich'), st(P, 'Run legacy'), EdgeType.CALLS)) as GraphEdge).outputIndex).toBe(0)
  })

  it('resolves $workflow.id to the calling workflow', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    expect(subWorkflowEdges(graph, st(P, 'Loop back')).map((e) => e.target)).toEqual([st(P, 'Called by parent')])
  })

  it('resolves $workflow.id even when the caller is keyed by path', async () => {
    const graph = getGraph()
    const { id: _drop, ...noId } = parent()
    void _drop
    await writeJson(dir, P, noId)
    await extractFromDirectory(graph, dir)
    expect(subWorkflowEdges(graph, st(P, 'Loop back')).map((e) => e.target)).toEqual([st(P, 'Called by parent')])
  })

  it("lands on the calling workflow itself when a self-call's workflow has no trigger", async () => {
    const graph = getGraph()
    const p = parent()
    p.nodes = p.nodes.filter((n) => n.type !== TRIGGER)
    await writeJson(dir, P, p)
    await extractFromDirectory(graph, dir)
    expect(subWorkflowEdges(graph, st(P, 'Loop back')).map((e) => e.target)).toEqual([workflowId('n8n', 'wfParent0001')])
  })

  it('gives an expression, a non-database source, an ambiguous id and a missing id no edge, and records why', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const reasons: Record<string, string> = {
      Dynamic: 'expression',
      Inline: 'source',
      Shared: 'ambiguous',
      Missing: 'not-in-scan',
    }
    for (const [name, reason] of Object.entries(reasons)) {
      expect((graph.getNodeAttributes(st(P, name)) as SymbolNode).subWorkflow).toEqual({ target: 'unknown', reason })
      expect(subWorkflowEdges(graph, st(P, name))).toEqual([])
    }
    // The ambiguous id keyed both copies by path, and neither is called.
    for (const rel of ['flows/shared-a.json', 'flows/shared-b.json']) {
      expect(graph.inboundEdges(st(rel, 'Entry')).filter((e) => (graph.getEdgeAttributes(e) as GraphEdge).type === EdgeType.CALLS)).toEqual([])
    }
  })

  it('keeps a disabled call, and a call into a disabled trigger, marked disabled', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const off = graph.getEdgeAttributes(extractedEdgeId(st(P, 'Off call'), st(E, 'When called'), EdgeType.CALLS)) as GraphEdge
    expect(off.disabled).toBe(true)
    const intoQuiet = graph.getEdgeAttributes(extractedEdgeId(st(P, 'Into quiet'), st('flows/quiet.json', 'Quiet trigger'), EdgeType.CALLS)) as GraphEdge
    expect(intoQuiet.disabled).toBe(true)

    // Re-enabled, the mark goes.
    const p = parent()
    const offStep = p.nodes.find((n) => n.name === 'Off call')! as Record<string, unknown>
    delete offStep.disabled
    await writeJson(dir, P, p)
    await extractFromDirectory(graph, dir)
    expect((graph.getEdgeAttributes(extractedEdgeId(st(P, 'Off call'), st(E, 'When called'), EdgeType.CALLS)) as GraphEdge).disabled).toBeUndefined()
  })

  it('stores no cached name, cached URL, inline workflow or expression text', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const dump = JSON.stringify(graph.export())
    for (const value of [CACHED_NAME, CACHED_URL, INLINE_SECRET, EXPRESSION_TEXT, 'wfGone000001']) {
      expect(dump).not.toContain(value)
    }
  })

  it('is idempotent: a second pass changes nothing', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const before = JSON.stringify(graph.export())
    await extractFromDirectory(graph, dir)
    expect(JSON.stringify(graph.export())).toBe(before)
  })

  it('drops the call when the callee changes id, and draws it again when the caller follows', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const call = extractedEdgeId(st(P, 'Run enrich'), st(E, 'When called'), EdgeType.CALLS)
    expect(graph.hasEdge(call)).toBe(true)

    await writeJson(dir, E, enrich('wfEnrich0002'))
    await extractFromDirectory(graph, dir)
    expect(graph.hasEdge(call)).toBe(false)
    for (const caller of ['Run enrich', 'Run picked', 'Lookup tool', 'Off call']) {
      expect(subWorkflowEdges(graph, st(P, caller))).toEqual([])
      expect((graph.getNodeAttributes(st(P, caller)) as SymbolNode).subWorkflow).toEqual({ target: 'unknown', reason: 'not-in-scan' })
    }
    // The main connection out of the same step is not a sub-workflow edge and stays.
    expect(graph.hasEdge(extractedEdgeId(st(P, 'Run enrich'), st(P, 'Run legacy'), EdgeType.CALLS))).toBe(true)

    const p = parent()
    ;(p.nodes.find((n) => n.name === 'Run enrich')!.parameters as { workflowId: unknown }).workflowId = rl('wfEnrich0002')
    await writeJson(dir, P, p)
    await extractFromDirectory(graph, dir)
    expect(graph.hasEdge(call)).toBe(true)
    expect((graph.getNodeAttributes(st(P, 'Run enrich')) as SymbolNode).subWorkflow).toBeUndefined()
  })

  it("withdraws a stale call only when this pass's source is its only declarer (ADR-233)", async () => {
    const quiet = { announce: false } as const
    const call = () => extractedEdgeId(st(P, 'Run enrich'), st(E, 'When called'), EdgeType.CALLS)

    const solo = getGraph()
    await extractFromDirectory(solo, dir, { ...quiet, source: 'org/a' })
    expect((solo.getEdgeAttributes(call()) as GraphEdge).declaredBy).toEqual(['org/a'])
    await writeJson(dir, E, enrich('wfEnrich0002'))
    await extractFromDirectory(solo, dir, { ...quiet, source: 'org/a' })
    expect(solo.hasEdge(call())).toBe(false)

    resetGraph()
    await writeJson(dir, E, enrich())
    const both = getGraph()
    await extractFromDirectory(both, dir, { ...quiet, source: 'org/a' })
    await extractFromDirectory(both, dir, { ...quiet, source: 'org/b' })
    await writeJson(dir, E, enrich('wfEnrich0002'))
    await extractFromDirectory(both, dir, { ...quiet, source: 'org/a' })
    expect(both.hasEdge(call())).toBe(true)
  })

  it('drops the call through a watch re-extract of the callee alone', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const call = extractedEdgeId(st(P, 'Run enrich'), st(E, 'When called'), EdgeType.CALLS)
    expect(graph.hasEdge(call)).toBe(true)

    await writeJson(dir, E, enrich('wfEnrich0002'))
    // The watch flush, as startWatch runs it for one changed path: the caller's file
    // is not retired, so only the pass can drop its edge.
    const phases = classifyChange(E)
    expect(phases.has('n8n')).toBe(true)
    retireEdgesByFile(graph, E)
    expect(graph.hasEdge(call)).toBe(true)
    await runExtractPhases(graph, dir, phases)
    expect(graph.hasEdge(call)).toBe(false)
  })

  it('moves the call to the workflow when the callee loses its trigger', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    await writeJson(dir, E, enrich('wfEnrich0001', false))
    await extractFromDirectory(graph, dir)
    expect(subWorkflowEdges(graph, st(P, 'Run enrich')).map((e) => e.target)).toEqual([workflowId('n8n', 'wfEnrich0001')])
  })

  it('drops the call and a workflow only the call held when a triggerless callee changes id', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const old = workflowId('n8n', 'wfLegacy0001')
    expect(graph.hasEdge(extractedEdgeId(st(P, 'Run legacy'), old, EdgeType.CALLS))).toBe(true)
    await writeJson(dir, L, { ...legacy(), id: 'wfLegacy0002' })
    await extractFromDirectory(graph, dir)
    expect(graph.hasNode(old)).toBe(false)
    expect(graph.hasNode(workflowId('n8n', 'wfLegacy0002'))).toBe(true)
    expect(subWorkflowEdges(graph, st(P, 'Run legacy'))).toEqual([])
  })

  it('drops the call when the callee export is deleted', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    await fs.rm(path.join(dir, E))
    await extractFromDirectory(graph, dir)
    expect(graph.hasNode(st(E, 'When called'))).toBe(false)
    expect(subWorkflowEdges(graph, st(P, 'Run enrich'))).toEqual([])
    expect((graph.getNodeAttributes(st(P, 'Run enrich')) as SymbolNode).subWorkflow).toEqual({ target: 'unknown', reason: 'not-in-scan' })
  })

  it('matches a fresh pass after the callee changes id', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    await writeJson(dir, E, enrich('wfEnrich0002'))
    await writeJson(dir, L, { ...legacy(), id: 'wfLegacy0002' })
    await extractFromDirectory(graph, dir)

    resetGraph()
    const fresh = getGraph()
    await extractFromDirectory(fresh, dir)
    const calls = (g: NeatGraph) => g.filterEdges((_id, a) => (a as GraphEdge).type === EdgeType.CALLS).sort()
    expect(calls(graph)).toEqual(calls(fresh))
    expect(graph.nodes().sort()).toEqual(fresh.nodes().sort())
  })
})

describe('n8n sub-workflow calls across files, whatever the walk order', () => {
  let dir: string
  beforeEach(() => resetGraph())
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  const caller = (calleeId: string) => ({
    id: 'wfOrderCaller',
    nodes: [node('Go', 'n8n-nodes-base.manualTrigger', 1), node('Call', EXEC, 1.1, { workflowId: rl(calleeId) })],
    connections: { Go: { main: [[{ node: 'Call', type: 'main', index: 0 }]] } },
  })
  const callee = (id: string) => ({ id, nodes: [node('Entry', TRIGGER, 1.1)], connections: {} })

  for (const [order, callerRel, calleeRel] of [
    ['caller walked first', 'flows/a-caller.json', 'flows/z-callee.json'],
    ['callee walked first', 'flows/z-caller.json', 'flows/a-callee.json'],
  ] as const) {
    it(`resolves a call when the ${order}`, async () => {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-n8n-order-'))
      const svc = path.basename(dir)
      await writeJson(dir, callerRel, caller('wfOrderCallee'))
      await writeJson(dir, calleeRel, callee('wfOrderCallee'))
      const walked = (await findWorkflowCandidates([], dir)).map((c) => c.relPath)
      const callerFirst = walked.indexOf(callerRel) < walked.indexOf(calleeRel)
      expect(callerFirst).toBe(order === 'caller walked first')

      const graph = getGraph()
      await extractFromDirectory(graph, dir)
      const from = symbolId(svc, callerRel, 'Call')
      expect(graph.hasEdge(extractedEdgeId(from, symbolId(svc, calleeRel, 'Entry'), EdgeType.CALLS))).toBe(true)
    })
  }
})

describe('n8n sub-workflow calls inside a discovered service', () => {
  let dir: string
  beforeEach(async () => {
    resetGraph()
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-n8n-sub-svc-'))
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'automations', version: '1.0.0' }))
    await writeJson(dir, 'flows/parent.json', parent())
    await writeJson(dir, 'flows/enrich.json', enrich())
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('drops a stale call through a watch re-extract, where per-file retirement does not reach', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const from = symbolId('automations', 'flows/parent.json', 'Run enrich')
    const call = extractedEdgeId(from, symbolId('automations', 'flows/enrich.json', 'When called'), EdgeType.CALLS)
    expect(graph.hasEdge(call)).toBe(true)
    expect((graph.getNodeAttributes(from) as SymbolNode).type).toBe(NodeType.SymbolNode)

    await writeJson(dir, 'flows/enrich.json', enrich('wfEnrich0002'))
    const rel = 'flows/enrich.json'
    retireEdgesByFile(graph, rel)
    await runExtractPhases(graph, dir, classifyChange(rel))
    expect(graph.hasEdge(call)).toBe(false)
  })
})
