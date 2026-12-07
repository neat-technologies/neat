import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EdgeType, NodeType, Provenance, type GraphEdge } from '@neat.is/types'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { conditionFix, parseConditions, proveStatedConditions, type ConditionsProofResult } from '../src/formal/proofs.js'
import { conditionKey, formalGateProviders, statedConditionsProvider, UNCOMMITTED_NOTE } from '../src/formal/gate-providers.js'
import { checkLean, LeanUnavailableError } from '../src/formal/lean.js'

// formal-proofs.md section 6: what an agent states about its change, where the gate
// reads it, and the witness a refuted condition carries.

const lean = process.env.NEAT_LEAN_ELAN_HOME ? describe : describe.skip
const noLean = { lean: async () => { throw new LeanUnavailableError('offline') } }

function node(g: NeatGraph, id: string, type: NodeType, extra: Record<string, unknown> = {}): void {
  g.addNode(id, { id, type, name: id, ...extra } as never)
}
function edge(g: NeatGraph, source: string, target: string, type: string, evidence?: { file: string; line: number }): void {
  const id = `${type}:${source}->${target}`
  g.addEdgeWithKey(id, source, target, { id, source, target, type, provenance: Provenance.EXTRACTED, ...(evidence ? { evidence } : {}) } as unknown as GraphEdge)
}

/** web -> api -> db, and an admin service on the side. */
function shop(): NeatGraph {
  const g = makeGraph()
  for (const s of ['web', 'api', 'admin']) node(g, `service:${s}`, NodeType.ServiceNode)
  node(g, 'database:postgresql:db', NodeType.DatabaseNode)
  edge(g, 'service:web', 'service:api', EdgeType.CALLS, { file: 'web/client.ts', line: 12 })
  edge(g, 'service:api', 'database:postgresql:db', EdgeType.CONNECTS_TO, { file: 'api/db.ts', line: 3 })
  return g
}

describe('parsing stated conditions', () => {
  it('refuses a list that states nothing', () => {
    expect(() => parseConditions([])).toThrow('no conditions stated; list at least one')
  })

  it('refuses a node or edge type the schema does not have, and takes a real one the repo lacks', () => {
    expect(() => parseConditions([{ kind: 'no-path', from: 'a', to: 'b', edgeTypes: ['CALS'] }])).toThrow('condition 0: edgeTypes: CALS is not an edge type')
    expect(() => parseConditions([{ kind: 'no-new-edge', edgeType: 'CALLZ' }])).toThrow('condition 0: edgeType: CALLZ is not an edge type')
    expect(() => parseConditions([{ kind: 'keeps-edge', from: 'a', to: 'b', edgeType: 'calls' }])).toThrow('is not an edge type')
    expect(() => parseConditions([{ kind: 'no-new-node-of-type', nodeType: 'DBNode' }])).toThrow('condition 0: nodeType: DBNode is not a node type')
    expect(parseConditions([{ kind: 'no-new-node-of-type', nodeType: 'DatabaseNode' }])).toEqual([{ kind: 'no-new-node-of-type', nodeType: 'DatabaseNode' }])
  })

  it('keys two conditions as the same after edgeTypes defaults and sorts, with absent fields as wildcards', () => {
    expect(conditionKey({ kind: 'no-path', from: 'a', to: 'b' })).toBe(conditionKey({ kind: 'no-path', from: 'a', to: 'b', edgeTypes: ['CALLS'] }))
    expect(conditionKey({ kind: 'no-path', from: 'a', to: 'b', edgeTypes: ['IMPORTS', 'CALLS'] })).toBe(conditionKey({ kind: 'no-path', from: 'a', to: 'b', edgeTypes: ['CALLS', 'IMPORTS'] }))
    expect(conditionKey({ kind: 'no-new-edge', edgeType: 'CALLS' })).not.toBe(conditionKey({ kind: 'no-new-edge', edgeType: 'CALLS', from: 'a' }))
  })
})

describe('where the gate reads stated conditions', () => {
  let dir: string
  let headDir: string
  let file: string
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-conditions-'))
    headDir = path.join(dir, 'head')
    await fs.mkdir(path.join(headDir, '.neat'), { recursive: true })
    file = path.join(headDir, '.neat', 'conditions.json')
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })
  const ctx = () => ({ baseDir: dir, headDir, baseGraph: shop(), headGraph: shop(), changedPaths: [] })
  const write = (f: string, body: unknown) => fs.writeFile(f, JSON.stringify(body))
  const run = (sources: Parameters<typeof statedConditionsProvider>[0]) => statedConditionsProvider(sources, noLean).run(ctx())

  it('registers stated-conditions whenever head has the file, with no flag', async () => {
    expect(await formalGateProviders({ headDir })).toEqual([])
    await write(file, [{ kind: 'no-new-node-of-type', nodeType: 'ServiceNode' }])
    expect((await formalGateProviders({ headDir })).map((p) => [p.name, p.required])).toEqual([['stated-conditions', true]])
    expect(await formalGateProviders({ headDir, headConditions: null })).toEqual([])
  })

  it('names what is wrong with each source, never its contents', async () => {
    await write(file, [])
    expect(await run({ head: { file } })).toMatchObject({ status: 'unknown', detail: '.neat/conditions.json: no conditions stated; list at least one, or delete the file' })
    await write(file, [{ kind: 'no-path', from: 'service:web' }])
    expect((await run({ head: { file } })).detail).toBe('.neat/conditions.json: condition 0: to must be a non-empty string')
    await fs.writeFile(file, '{ not json')
    expect((await run({ head: { file } })).detail).toBe('.neat/conditions.json: not valid JSON')
    expect((await run({ head: { file: path.join(dir, 'gone.json') } })).detail).toBe('.neat/conditions.json: file not found')
    const flag = path.join(dir, 'c.json')
    await write(flag, [])
    expect((await run({ conditionsFile: flag })).detail).toBe('--conditions: no conditions stated; list at least one')
  })

  it('refuses more than 50 conditions in all', async () => {
    await write(file, Array.from({ length: 51 }, (_, i) => ({ kind: 'keeps-edge', from: 'service:web', to: `service:s${i}`, edgeType: 'CALLS' })))
    expect(await run({ head: { file } })).toMatchObject({ status: 'unknown', detail: 'more than 50 conditions stated (51); state fewer' })
  })

  it('joins the file and --conditions, the file first, a repeat counted once', async () => {
    await write(file, [
      { kind: 'no-new-node-of-type', nodeType: 'ServiceNode' },
      { kind: 'no-path', from: 'service:web', to: 'service:admin' },
    ])
    const flag = path.join(dir, 'c.json')
    await write(flag, [{ to: 'service:admin', from: 'service:web', kind: 'no-path', edgeTypes: ['CALLS'] }, { kind: 'no-new-edge', edgeType: 'CALLS' }])
    const r = await run({ head: { file }, conditionsFile: flag })
    expect((r.evidence as ConditionsProofResult).conditions.map((c) => c.condition.kind)).toEqual(['no-new-node-of-type', 'no-path', 'no-new-edge'])
  })

  it('says an uncommitted file applies only locally', async () => {
    await write(file, [{ kind: 'no-new-node-of-type', nodeType: 'ServiceNode' }])
    const r = await run({ head: { file, uncommitted: true } })
    expect(r.detail).toContain(UNCOMMITTED_NOTE)
    expect((await run({ head: { file } })).detail).not.toContain(UNCOMMITTED_NOTE)
  })
})

describe('a condition naming a node id neither graph has', () => {
  it('is unproven and names the field, rather than holding vacuously', async () => {
    const r = await proveStatedConditions(
      { base: shop(), head: shop(), conditions: parseConditions([{ kind: 'no-path', from: 'service:web', to: 'service:admn' }]) },
      noLean,
    )
    expect(r.conditions[0]).toMatchObject({ status: 'unproven', detail: 'unproven: condition 0: to service:admn is in neither base nor head' })
  })
})

describe('what to change', () => {
  it('tells a removed edge apart from one base never had', () => {
    const c = { kind: 'keeps-edge' as const, from: 'a', to: 'b', edgeType: 'CALLS' }
    expect(conditionFix(c, { kind: 'missing-edge', edge: c, inBase: true })).toBe('Restore this call, which the change removed.')
    expect(conditionFix(c, { kind: 'missing-edge', edge: c, inBase: false })).toBe('Base had no such edge either; check the ids and the edge type.')
  })
})

lean('witnesses for refuted conditions (formal-proofs.md section 6)', () => {
  it('shows a shortest path, the missing edge, the new edges and the new nodes, each confirmed by the kernel', async () => {
    const head = shop()
    head.dropEdge(`${EdgeType.CONNECTS_TO}:service:api->database:postgresql:db`)
    edge(head, 'service:api', 'service:admin', EdgeType.CALLS, { file: 'api/admin.ts', line: 40 })
    node(head, 'service:billing', NodeType.ServiceNode, { file: 'billing/package.json' })
    const conditions = parseConditions([
      { kind: 'no-path', from: 'service:web', to: 'service:admin' },
      { kind: 'keeps-edge', from: 'service:api', to: 'database:postgresql:db', edgeType: 'CONNECTS_TO' },
      { kind: 'no-new-edge', edgeType: 'CALLS' },
      { kind: 'no-new-node-of-type', nodeType: NodeType.ServiceNode },
      { kind: 'keeps-edge', from: 'service:web', to: 'service:api', edgeType: 'CALLS' },
      { kind: 'keeps-edge', from: 'service:admin', to: 'service:web', edgeType: 'CALLS' },
    ])
    const r = await proveStatedConditions({ base: shop(), head, conditions })
    expect(r.conditions.map((c) => c.status)).toEqual(['refuted', 'refuted', 'refuted', 'refuted', 'proven', 'refuted'])
    expect(r.conditions[0]!.witness).toEqual({
      kind: 'path',
      edges: [
        { from: 'service:web', to: 'service:api', edgeType: 'CALLS', file: 'web/client.ts', line: 12 },
        { from: 'service:api', to: 'service:admin', edgeType: 'CALLS', file: 'api/admin.ts', line: 40 },
      ],
    })
    expect(r.conditions[1]!.witness).toEqual({ kind: 'missing-edge', edge: { from: 'service:api', to: 'database:postgresql:db', edgeType: 'CONNECTS_TO' }, inBase: true })
    expect(r.conditions[1]!.fix).toBe('Restore this call, which the change removed.')
    expect(r.conditions[2]!.witness).toEqual({ kind: 'new-edges', edges: [{ from: 'service:api', to: 'service:admin', edgeType: 'CALLS', file: 'api/admin.ts', line: 40 }], more: 0 })
    expect(r.conditions[3]!.witness).toEqual({ kind: 'new-nodes', nodes: [{ id: 'service:billing', file: 'billing/package.json' }], more: 0 })
    expect(r.conditions[4]!.witness).toBeUndefined()
    expect(r.conditions[5]!.witness).toMatchObject({ kind: 'missing-edge', inBase: false })
    expect(r.conditions[5]!.fix).toBe('Base had no such edge either; check the ids and the edge type.')
  }, 300_000)

  it('leaves a refuted condition unproven when Lean does not confirm its witness', async () => {
    const head = shop()
    edge(head, 'service:api', 'service:admin', EdgeType.CALLS)
    let runs = 0
    const check: typeof checkLean = async (env, source, timeoutMs) =>
      runs++ === 0 ? checkLean(env, source, timeoutMs) : { ok: false, output: '', nonStandardAxioms: [], timedOut: false }
    const r = await proveStatedConditions({ base: shop(), head, conditions: parseConditions([{ kind: 'no-path', from: 'service:web', to: 'service:admin' }]) }, { check })
    expect(r.conditions[0]).toMatchObject({ status: 'unproven' })
    expect(r.conditions[0]!.witness).toBeUndefined()
    expect(r.conditions[0]!.detail).toContain('did not confirm the witness')
    expect(runs).toBe(2)
  }, 300_000)

  it('caps the new edges a witness lists, and counts the rest', async () => {
    const head = shop()
    for (let i = 0; i < 23; i++) {
      node(head, `service:s${i}`, NodeType.ServiceNode)
      edge(head, 'service:web', `service:s${i}`, EdgeType.CALLS)
    }
    const r = await proveStatedConditions({ base: shop(), head, conditions: parseConditions([{ kind: 'no-new-edge', from: 'service:web' }]) })
    const w = r.conditions[0]!.witness
    expect(w && w.kind === 'new-edges' ? [w.edges.length, w.more] : null).toEqual([20, 3])
  }, 300_000)
})
