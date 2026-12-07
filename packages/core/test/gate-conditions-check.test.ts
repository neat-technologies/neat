import { describe, it, expect, afterEach } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import type { FastifyInstance } from 'fastify'
import { EdgeType, NodeType, Provenance, type GraphEdge } from '@neat.is/types'
import { makeGraph, resetGraph, getGraph, type NeatGraph } from '../src/graph.js'
import { checkConditions, dirInProject, resolveNodeRef } from '../src/formal/conditions-check.js'
import { buildApi } from '../src/api.js'

// The daemon half of check_conditions (mcp-tools.md, ADR-281 target 4): parse, resolve
// names to ids, preview over the live graph without Lean. It writes nothing.

function node(g: NeatGraph, id: string, type: string, name = id, extra: Record<string, unknown> = {}): void {
  g.addNode(id, { id, type, name, ...extra } as never)
}
function edge(g: NeatGraph, source: string, target: string, type: string, evidence?: { file: string; line: number }): void {
  const id = `${type}:${source}->${target}`
  g.addEdgeWithKey(id, source, target, { id, source, target, type, provenance: Provenance.EXTRACTED, ...(evidence ? { evidence } : {}) } as unknown as GraphEdge)
}

/** web -> api -> db, an admin service, and two files both named handler.ts. */
function shop(g: NeatGraph = makeGraph()): NeatGraph {
  node(g, 'service:web', NodeType.ServiceNode, 'web')
  node(g, 'service:api', NodeType.ServiceNode, 'api')
  node(g, 'service:admin', NodeType.ServiceNode, 'admin')
  node(g, 'database:postgresql:db', NodeType.DatabaseNode, 'db')
  node(g, 'file:web:src/handler.ts', NodeType.FileNode, 'handler.ts', { path: 'src/handler.ts' })
  node(g, 'file:api:src/handler.ts', NodeType.FileNode, 'handler.ts', { path: 'src/handler.ts' })
  edge(g, 'service:web', 'service:api', EdgeType.CALLS, { file: 'web/client.ts', line: 12 })
  edge(g, 'service:api', 'database:postgresql:db', EdgeType.CONNECTS_TO, { file: 'api/db.ts', line: 3 })
  return g
}

describe('resolving node references', () => {
  it('resolves an id to itself and a unique name to its id', () => {
    const g = shop()
    expect(resolveNodeRef(g, 'service:web')).toEqual({ id: 'service:web' })
    expect(resolveNodeRef(g, 'admin')).toEqual({ id: 'service:admin' })
  })

  it('never guesses: a name several nodes share, or none has, is a problem with candidates', () => {
    const g = shop()
    const several = resolveNodeRef(g, 'handler.ts')
    expect('problem' in several && several.problem).toContain('names 2 nodes')
    expect('candidates' in several && several.candidates.map((c) => c.id).sort()).toEqual(['file:api:src/handler.ts', 'file:web:src/handler.ts'])
    expect('candidates' in several && several.candidates[0]!.file).toBe('src/handler.ts')
    const none = resolveNodeRef(g, 'adm')
    expect('problem' in none && none.problem).toContain('not a node id or the name of any node')
    expect('candidates' in none && none.candidates.map((c) => c.id)).toEqual(['service:admin'])
  })
})

describe('checkConditions', () => {
  it('previews no-path and keeps-edge, with a witness on a fail', () => {
    const g = shop()
    const r = checkConditions(g, [
      { kind: 'no-path', from: 'web', to: 'db', edgeTypes: ['CALLS', 'CONNECTS_TO'] },
      { kind: 'no-path', from: 'admin', to: 'db' },
      { kind: 'keeps-edge', from: 'web', to: 'api', edgeType: 'CALLS' },
      { kind: 'keeps-edge', from: 'admin', to: 'api', edgeType: 'CALLS' },
    ])
    expect(r.problems).toEqual([])
    expect(r.resolved?.[0]).toEqual({ kind: 'no-path', from: 'service:web', to: 'database:postgresql:db', edgeTypes: ['CALLS', 'CONNECTS_TO'] })
    expect(r.previews.map((p) => p.status)).toEqual(['fails', 'holds', 'holds', 'fails'])
    expect(r.previews[0]!.witness).toEqual({
      kind: 'path',
      edges: [
        { from: 'service:web', to: 'service:api', edgeType: 'CALLS', file: 'web/client.ts', line: 12 },
        { from: 'service:api', to: 'database:postgresql:db', edgeType: 'CONNECTS_TO', file: 'api/db.ts', line: 3 },
      ],
    })
    expect(r.previews[3]!.witness).toEqual({ kind: 'missing-edge', edge: { from: 'service:admin', to: 'service:api', edgeType: 'CALLS' } })
  })

  it('leaves the base-relative kinds to neat gate, with a count of what matches now', () => {
    const r = checkConditions(shop(), [
      { kind: 'no-new-edge', from: 'web', edgeType: 'CALLS' },
      { kind: 'no-new-node-of-type', nodeType: 'DatabaseNode' },
    ])
    expect(r.previews.map((p) => [p.status, p.matchingNow])).toEqual([
      ['gate', 1],
      ['gate', 1],
    ])
    expect(r.previews[0]!.detail).toContain('checked by `neat gate` against the base')
  })

  it('reports every problem by index and field, and resolves nothing to write when there is one', () => {
    const r = checkConditions(shop(), [
      { kind: 'no-path', from: 'web', to: 'db' },
      { kind: 'keeps-edge', from: 'web', to: 'api', edgeType: 'CALS' },
      { kind: 'no-new-node-of-type', nodeType: 'DBNode' },
      { kind: 'no-path', from: 'handler.ts', to: 'db' },
      { kind: 'teleport' },
    ])
    expect(r.resolved).toBeUndefined()
    const at = (i: number) => r.problems.filter((p) => p.index === i)
    expect(at(0)).toEqual([])
    expect(at(1)[0]).toMatchObject({ field: 'edgeType', message: 'CALS is not an edge type' })
    expect(at(2)[0]).toMatchObject({ field: 'nodeType', message: 'DBNode is not a node type' })
    expect(at(3)[0]).toMatchObject({ field: 'from' })
    expect(at(3)[0]!.candidates).toHaveLength(2)
    expect(at(4)[0]!.field).toBe('kind')
  })
})

describe('dirInProject', () => {
  it('says whether a dir lies inside the project, and null without one', () => {
    const root = path.resolve(os.tmpdir(), 'neat-proj')
    expect(dirInProject(path.join(root, 'src'), root)).toBe(true)
    expect(dirInProject(root, root)).toBe(true)
    expect(dirInProject(path.resolve(os.tmpdir(), 'elsewhere'), root)).toBe(false)
    expect(dirInProject('relative/dir', root)).toBe(false)
    expect(dirInProject(path.join(root, 'src'), undefined)).toBeNull()
  })
})

describe('POST /gate/conditions/check', () => {
  let app: FastifyInstance | undefined
  let scanPath: string | undefined
  afterEach(async () => {
    if (app) await app.close()
    app = undefined
    if (scanPath) await fs.rm(scanPath, { recursive: true, force: true }).catch(() => {})
    scanPath = undefined
  })

  it('resolves and previews, and says whether dir is in the project', async () => {
    resetGraph()
    const graph = shop(getGraph())
    scanPath = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-conditions-api-'))
    app = await buildApi({ graph, scanPath })
    const res = await app.inject({
      method: 'POST',
      url: '/gate/conditions/check',
      payload: { conditions: [{ kind: 'keeps-edge', from: 'web', to: 'api', edgeType: 'CALLS' }], dir: path.join(scanPath, 'src') },
    })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.resolved).toEqual([{ kind: 'keeps-edge', from: 'service:web', to: 'service:api', edgeType: 'CALLS' }])
    expect(body.previews[0].status).toBe('holds')
    expect(body.dirInProject).toBe(true)
    const outside = await app.inject({ method: 'POST', url: '/gate/conditions/check', payload: { conditions: [{ kind: 'no-new-node-of-type', nodeType: 'ServiceNode' }], dir: os.tmpdir() } })
    expect(outside.json().dirInProject).toBe(false)
  })

  it('answers 400 for an empty list or more than 50 conditions', async () => {
    resetGraph()
    app = await buildApi({ graph: shop(getGraph()) })
    expect((await app.inject({ method: 'POST', url: '/gate/conditions/check', payload: { conditions: [] } })).statusCode).toBe(400)
    const many = Array.from({ length: 51 }, () => ({ kind: 'no-new-node-of-type', nodeType: 'ServiceNode' }))
    expect((await app.inject({ method: 'POST', url: '/gate/conditions/check', payload: { conditions: many } })).statusCode).toBe(400)
  })
})
