import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import {
  EdgeType,
  EvidenceLineSchema,
  NodeType,
  Provenance,
  extractedEdgeId,
  frontierEdgeId,
  inferredEdgeId,
  observedEdgeId,
  routeId,
  type GraphEdge,
  type GraphNode,
} from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { evidenceLine, prEvidence } from '../src/evidence-line.js'
import { envView, narrowToEnv } from '../src/env-view.js'
import { isBehaviourEdge, productionSet } from '../src/production-edges.js'
import { composeView } from '../src/extract/ref-view.js'
import { buildApi } from '../src/api.js'

// The evidence line and `?env=` on the graph reads (evidence-line.md, env-dimension.md
// §7, neat-infra#529). One project: web calls orders in production and in staging,
// orders serves a route in production, orders calls billing with no environment label,
// and the stitcher bridged orders to billing in production.

const APP = 'acme/app'
const WEB = 'service:web'
const ORDERS = 'service:orders'
const BILLING = 'service:billing'
const ROUTE = routeId('orders', 'GET', '/orders/:id')

function edge(id: string, source: string, target: string, type: string, provenance: string, env?: string): GraphEdge {
  return { id, source, target, type, provenance, confidence: 1, ...(env ? { env } : {}) } as GraphEdge
}

function project(): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  for (const name of ['web', 'orders', 'billing']) {
    g.addNode(`service:${name}`, {
      id: `service:${name}`,
      type: NodeType.ServiceNode,
      name,
      language: 'javascript',
      declaredBy: [APP],
    } as GraphNode)
  }
  g.addNode(ROUTE, { id: ROUTE, type: NodeType.RouteNode, name: 'GET /orders/:id', method: 'GET', path: '/orders/:id' } as unknown as GraphNode)
  const add = (e: GraphEdge) => g.addEdgeWithKey(e.id, e.source, e.target, e)
  add({ ...edge(extractedEdgeId(WEB, ORDERS, EdgeType.CALLS), WEB, ORDERS, EdgeType.CALLS, Provenance.EXTRACTED), declaredBy: [APP] } as GraphEdge)
  add(edge(observedEdgeId(WEB, ORDERS, EdgeType.CALLS, 'production'), WEB, ORDERS, EdgeType.CALLS, Provenance.OBSERVED, 'production'))
  add(edge(observedEdgeId(ORDERS, ROUTE, EdgeType.CONTAINS, 'production'), ORDERS, ROUTE, EdgeType.CONTAINS, Provenance.OBSERVED, 'production'))
  add(edge(observedEdgeId(WEB, ORDERS, EdgeType.CALLS, 'staging'), WEB, ORDERS, EdgeType.CALLS, Provenance.OBSERVED, 'staging'))
  add(edge(observedEdgeId(ORDERS, BILLING, EdgeType.CALLS), ORDERS, BILLING, EdgeType.CALLS, Provenance.OBSERVED))
  add(edge(inferredEdgeId(ORDERS, BILLING, EdgeType.CALLS, 'production'), ORDERS, BILLING, EdgeType.CALLS, Provenance.INFERRED, 'production'))
  add(edge(frontierEdgeId(WEB, BILLING, EdgeType.CALLS), WEB, BILLING, EdgeType.CALLS, Provenance.FRONTIER))
  return g
}

// A project whose runtime evidence is in staging and qa only, none of it production.
function noProduction(): NeatGraph {
  const g = project()
  for (const id of [...g.edges()]) {
    const e = g.getEdgeAttributes(id)
    if (e.provenance === Provenance.OBSERVED || e.provenance === Provenance.INFERRED) g.dropEdge(id)
  }
  g.addEdgeWithKey(observedEdgeId(WEB, ORDERS, EdgeType.CALLS, 'staging'), WEB, ORDERS, edge(observedEdgeId(WEB, ORDERS, EdgeType.CALLS, 'staging'), WEB, ORDERS, EdgeType.CALLS, Provenance.OBSERVED, 'staging'))
  g.addEdgeWithKey(observedEdgeId(WEB, ORDERS, EdgeType.CALLS, 'qa'), WEB, ORDERS, edge(observedEdgeId(WEB, ORDERS, EdgeType.CALLS, 'qa'), WEB, ORDERS, EdgeType.CALLS, Provenance.OBSERVED, 'qa'))
  return g
}

describe('a production edge (evidence-line.md §2)', () => {
  it('is live OBSERVED traffic or a served operation, never INFERRED, FRONTIER or EXTRACTED', () => {
    const g = project()
    const ids = productionSet(g, 'production').map((e) => e.id).sort()
    expect(ids).toEqual([observedEdgeId(ORDERS, ROUTE, EdgeType.CONTAINS, 'production'), observedEdgeId(WEB, ORDERS, EdgeType.CALLS, 'production')].sort())
    expect(isBehaviourEdge(g, g.getEdgeAttributes(inferredEdgeId(ORDERS, BILLING, EdgeType.CALLS, 'production')))).toBe(false)
  })
})

describe('evidenceLine (evidence-line.md §1, §3)', () => {
  it('counts the project in one environment, with the other environments it left out', () => {
    const line = evidenceLine({ graph: project(), env: 'production' })
    expect(line).toEqual({ env: 'production', production: true, productionEdges: 2, otherEnvEdges: 2, hiddenRuntimeEdges: 0, building: null, staticOnly: false })
    expect(EvidenceLineSchema.parse(line)).toEqual(line)
  })

  it('counts an explicit environment, and says it is not production', () => {
    expect(evidenceLine({ graph: project(), env: 'staging' })).toMatchObject({ env: 'staging', production: false, productionEdges: 1, otherEnvEdges: 4 })
  })

  it("says production only for the project's production environment", () => {
    expect(evidenceLine({ graph: project(), env: 'staging', productionEnv: 'staging' }).production).toBe(true)
    expect(evidenceLine({ graph: project(), env: 'production', productionEnv: 'staging' }).production).toBe(false)
    expect(evidenceLine({ graph: project(), env: 'unknown' }).production).toBe(false)
  })

  it('counts unlabelled evidence beside production as left out, never silently dropped', () => {
    const line = evidenceLine({ graph: project(), env: 'production', scope: new Set([BILLING]) })
    // orders->billing with no label is the one unlabelled edge in scope; the INFERRED bridge is production's but not behaviour.
    expect(line).toMatchObject({ productionEdges: 0, otherEnvEdges: 1, staticOnly: true })
    expect(line.env).toBe('production')
  })

  it('scopes a PR to the touched set: an edge counts when either end is in it', () => {
    expect(evidenceLine({ graph: project(), env: 'production', scope: new Set([ROUTE]) })).toMatchObject({ productionEdges: 1, staticOnly: false })
  })

  it('is static-only on a named environment with no evidence', () => {
    expect(evidenceLine({ graph: project(), env: 'qa' })).toMatchObject({ env: 'qa', productionEdges: 0, staticOnly: true, otherEnvEdges: 5 })
  })

  it('omits env for unknown, as every answer does', () => {
    expect('env' in evidenceLine({ graph: project(), env: 'unknown' })).toBe(false)
  })

  it("takes a branch view's hidden runtime edges and incomplete layer from the view, never a recount", () => {
    const live = project()
    // The ref's static layer: billing doesn't exist at the ref, so the runtime edges into it are hidden.
    const layer = live.copy() as NeatGraph
    for (const id of [...layer.edges()]) if (layer.getEdgeAttributes(id).provenance !== Provenance.EXTRACTED) layer.dropEdge(id)
    layer.dropNode(BILLING)
    layer.dropNode(ROUTE)
    live.mergeNodeAttributes(ROUTE, { discoveredVia: 'otel' } as Partial<GraphNode>)
    const composed = composeView(layer, live, APP)
    expect(composed.hiddenRuntimeEdges).toBe(3) // orders->billing unlabelled, the INFERRED bridge, web->billing FRONTIER
    const line = evidenceLine({
      graph: composed.graph,
      env: 'production',
      view: { hiddenRuntimeEdges: composed.hiddenRuntimeEdges, building: { extractionErrors: 1, skippedFiles: 2 } },
    })
    expect(line).toEqual({
      env: 'production',
      production: true,
      productionEdges: 2,
      otherEnvEdges: 1,
      hiddenRuntimeEdges: 3,
      building: { extractionErrors: 1, skippedFiles: 2 },
      staticOnly: false,
    })
  })
})

describe('prEvidence (evidence-line.md §3, §4)', () => {
  it('counts the touched set in the production environment', () => {
    expect(prEvidence(project(), [WEB], 'production')).toEqual({
      evidence: { env: 'production', production: true, productionEdges: 1, otherEnvEdges: 1, hiddenRuntimeEdges: 0, building: null, staticOnly: false },
    })
  })

  it('carries a reason, never a zero count, when no environment resolves', () => {
    expect(prEvidence(noProduction(), [WEB])).toEqual({ evidenceAbsent: 'environment-required' })
  })

  it("follows the project's productionEnv setting", () => {
    expect(prEvidence(noProduction(), [WEB], 'staging')).toMatchObject({ evidence: { env: 'staging', productionEdges: 1, otherEnvEdges: 1 } })
  })
})

describe('narrowing to one environment (env-dimension.md §7)', () => {
  it("keeps every node and every static, EXTRACTED and FRONTIER edge, and drops other environments' runtime edges", () => {
    const g = project()
    const before = g.size
    const v = narrowToEnv(g, 'production')
    expect(v.otherEnvEdges).toBe(2)
    expect(v.graph.order).toBe(g.order)
    expect(v.graph.hasEdge(extractedEdgeId(WEB, ORDERS, EdgeType.CALLS))).toBe(true)
    expect(v.graph.hasEdge(frontierEdgeId(WEB, BILLING, EdgeType.CALLS))).toBe(true)
    expect(v.graph.hasEdge(inferredEdgeId(ORDERS, BILLING, EdgeType.CALLS, 'production'))).toBe(true)
    expect(v.graph.hasEdge(observedEdgeId(WEB, ORDERS, EdgeType.CALLS, 'staging'))).toBe(false)
    expect(v.graph.hasEdge(observedEdgeId(ORDERS, BILLING, EdgeType.CALLS))).toBe(false)
    expect(g.size).toBe(before)
  })

  it('reuses a view until the graph changes', () => {
    const g = project()
    const a = envView(g, 'production')
    expect(envView(g, 'production')).toBe(a)
    g.dropEdge(observedEdgeId(WEB, ORDERS, EdgeType.CALLS, 'staging'))
    const b = envView(g, 'production')
    expect(b).not.toBe(a)
    expect(b.otherEnvEdges).toBe(1)
  })
})

describe('the reads (rest-api.md, env-dimension.md §7)', () => {
  const dirs: string[] = []
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
  })

  async function api(graph: NeatGraph, productionEnv?: string) {
    const scanPath = await mkdtemp(path.join(os.tmpdir(), 'neat-evidence-'))
    dirs.push(scanPath)
    if (productionEnv) {
      await mkdir(path.join(scanPath, '.neat'), { recursive: true })
      await writeFile(path.join(scanPath, '.neat', 'environments.json'), JSON.stringify({ productionEnv }))
    }
    const app = await buildApi({ graph, scanPath })
    return async (url: string) => {
      const res = await app.inject({ method: 'GET', url })
      return { status: res.statusCode, body: res.json() as Record<string, unknown> }
    }
  }

  it('GET /graph stays every environment unless env is named', async () => {
    const get = await api(project())
    const whole = await get('/graph')
    expect(whole.status).toBe(200)
    expect((whole.body.edges as unknown[]).length).toBe(7)
    expect(whole.body.env).toBeUndefined()
    expect(whole.body.otherEnvEdges).toBeUndefined()

    const staging = await get('/graph?env=staging')
    expect(staging.body).toMatchObject({ env: 'staging', otherEnvEdges: 4 })
    expect((staging.body.edges as unknown[]).length).toBe(3) // EXTRACTED, FRONTIER, OBSERVED@staging
  })

  it('a derived read defaults to production and says what it left out', async () => {
    const get = await api(project())
    const res = await get(`/graph/blast-radius/${encodeURIComponent(ORDERS)}`)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ env: 'production', otherEnvEdges: 2 })
  })

  it('serves the evidence line', async () => {
    const get = await api(project())
    expect((await get('/graph/evidence')).body).toEqual({
      env: 'production',
      production: true,
      productionEdges: 2,
      otherEnvEdges: 2,
      hiddenRuntimeEdges: 0,
      building: null,
      staticOnly: false,
    })
    // A named non-production environment is counted, and the line says it isn't production.
    expect((await get('/graph/evidence?env=staging')).body).toMatchObject({ env: 'staging', production: false, productionEdges: 1 })
  })

  it('refuses a derived read with several environments and none production, and answers the raw read', async () => {
    const get = await api(noProduction())
    for (const url of ['/graph/evidence', `/graph/blast-radius/${encodeURIComponent(ORDERS)}`]) {
      const res = await get(url)
      expect(res.status).toBe(409)
      expect(res.body).toMatchObject({ code: 'environment_required', environments: ['qa', 'staging'] })
    }
    expect((await get('/graph')).status).toBe(200)
    expect((await get('/graph/evidence?env=qa')).body).toMatchObject({ env: 'qa', productionEdges: 1 })
  })

  it("defaults to the project's productionEnv", async () => {
    const get = await api(noProduction(), 'staging')
    expect((await get('/graph/evidence')).body).toMatchObject({ env: 'staging', production: true, productionEdges: 1, otherEnvEdges: 1 })
  })

  it("defaults to the host's NEAT_PRODUCTION_ENV over the project's file, read per request", async () => {
    try {
      const get = await api(noProduction(), 'staging')
      vi.stubEnv('NEAT_PRODUCTION_ENV', 'QA')
      expect((await get('/graph/evidence')).body).toMatchObject({ env: 'qa', productionEdges: 1, otherEnvEdges: 1 })
      vi.stubEnv('NEAT_PRODUCTION_ENV', '')
      expect((await get('/graph/evidence')).body).toMatchObject({ env: 'staging' })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('GET /graph/edges/:id takes no env and answers every environment', async () => {
    const get = await api(project())
    const res = await get(`/graph/edges/${encodeURIComponent(ORDERS)}?env=staging`)
    expect(res.body.env).toBeUndefined()
    expect((res.body.inbound as unknown[]).length).toBe(3)
  })

  it('refuses an env given twice', async () => {
    const get = await api(project())
    expect((await get('/graph/evidence?env=a&env=b')).status).toBe(400)
  })
})

describe('the schemas pin the rules (evidence-line.md §1, §4)', () => {
  it('refuses a line whose staticOnly disagrees with its count', async () => {
    const { EvidenceLineSchema: S } = await import('@neat.is/types')
    const ok = { productionEdges: 0, otherEnvEdges: 0, hiddenRuntimeEdges: 0, building: null, staticOnly: true }
    expect(S.safeParse(ok).success).toBe(true)
    expect(S.safeParse({ ...ok, staticOnly: false }).success).toBe(false)
    expect(S.safeParse({ ...ok, productionEdges: 2 }).success).toBe(false)
  })

  it('refuses a verdict carrying both evidence and evidenceAbsent', async () => {
    const { NoRegressionGateVerdictSchema: V } = await import('@neat.is/types')
    const line = { productionEdges: 1, otherEnvEdges: 0, hiddenRuntimeEdges: 0, building: null, staticOnly: false }
    const base = { conditions: [], findings: [], passed: true }
    expect(V.safeParse({ ...base, evidence: line }).success).toBe(true)
    expect(V.safeParse({ ...base, evidenceAbsent: 'no-live-graph' }).success).toBe(true)
    expect(V.safeParse({ ...base, evidence: line, evidenceAbsent: 'no-live-graph' }).success).toBe(false)
  })
})

describe('the evidence read counts without copying', () => {
  it('never copies the graph, where a derived read on the same project does', async () => {
    const graph = project()
    const copy = vi.spyOn(graph, 'emptyCopy')
    const app = await buildApi({ graph })
    const res = await app.inject({ method: 'GET', url: '/graph/evidence' })
    expect(res.json()).toMatchObject({ env: 'production', productionEdges: 2, otherEnvEdges: 2 })
    expect(copy).not.toHaveBeenCalled()
    await app.inject({ method: 'GET', url: `/graph/blast-radius/${encodeURIComponent(ORDERS)}` })
    expect(copy).toHaveBeenCalledTimes(1)
    // The next one, after more traffic, is answered from the same copy brought up to date (#2079).
    const key = observedEdgeId(WEB, ORDERS, EdgeType.CALLS, 'production')
    graph.mergeEdgeAttributes(key, { callCount: 41 } as never)
    await app.inject({ method: 'GET', url: `/graph/blast-radius/${encodeURIComponent(ORDERS)}` })
    expect(copy).toHaveBeenCalledTimes(1)
  })
})
