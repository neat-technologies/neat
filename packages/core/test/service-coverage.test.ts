import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import {
  EdgeType,
  NodeType,
  Provenance,
  ServiceCoverageEntrySchema,
  ServiceCoverageResultSchema,
  extractedEdgeId,
  fileId,
  inferredEdgeId,
  observedEdgeId,
  routeId,
  serviceId,
  symbolId,
  type GraphEdge,
  type GraphNode,
} from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { serviceCoverage } from '../src/service-coverage.js'
import { buildApi } from '../src/api.js'
import { extractionHealthPathFor, writeExtractionHealth } from '../src/extract/errors.js'

// Per-service coverage (service-coverage.md, neat#2085). One project:
// - web's file calls orders in production (web reports, orders is the callee);
// - orders serves a route, and a symbol in orders calls the payments-db;
// - billing is called by orders' symbol and does nothing it was seen doing: caller-side only;
// - audit has only a STALE edge, an INFERRED one and an EXTRACTED one: dark;
// - ledger has only a call-site CONTAINS to its own file: dark;
// - a staging-only OTel service, and a staging edge to audit, both outside production.

const T1 = '2026-12-13T10:00:00.000Z'
const T2 = '2026-12-13T11:00:00.000Z'
const WEB = serviceId('web')
const ORDERS = serviceId('orders')
const BILLING = serviceId('billing')
const AUDIT = serviceId('audit')
const LEDGER = serviceId('ledger')
const STAGING_ONLY = serviceId('canary', 'staging')
const WEB_FILE = fileId('web', 'src/client.ts')
const ORDERS_FILE = fileId('orders', 'src/handler.ts')
const ORDERS_SYM = symbolId('orders', 'src/handler.ts', 'charge')
const LEDGER_FILE = fileId('ledger', 'src/index.ts')
const OTEL_FILE = fileId('orders', 'src/runtime-only.ts')
const ROUTE = routeId('orders', 'GET', '/orders/:id')
const DB = 'database:postgresql:payments-db'

function edge(source: string, target: string, type: string, provenance: string, extra: Partial<GraphEdge> = {}): GraphEdge {
  const env = extra.env
  const id =
    provenance === Provenance.OBSERVED || provenance === Provenance.STALE
      ? observedEdgeId(source, target, type, env)
      : provenance === Provenance.INFERRED
        ? inferredEdgeId(source, target, type, env)
        : extractedEdgeId(source, target, type)
  return { id, source, target, type, provenance, confidence: 1, ...extra } as GraphEdge
}

function project(): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  const svc = (id: string, name: string, extra: Record<string, unknown> = {}) =>
    g.addNode(id, { id, type: NodeType.ServiceNode, name, language: 'typescript', ...extra } as unknown as GraphNode)
  svc(WEB, 'web')
  svc(ORDERS, 'orders', { language: 'unknown' })
  svc(BILLING, 'billing', { platform: 'cloudflare' })
  svc(AUDIT, 'audit')
  svc(LEDGER, 'ledger')
  svc(STAGING_ONLY, 'canary', { env: 'staging', discoveredVia: 'otel' })
  const file = (id: string, service: string, relPath: string, discoveredVia?: string) =>
    g.addNode(id, { id, type: NodeType.FileNode, path: relPath, service, ...(discoveredVia ? { discoveredVia } : {}) } as unknown as GraphNode)
  file(WEB_FILE, 'web', 'src/client.ts', 'static')
  file(ORDERS_FILE, 'orders', 'src/handler.ts', 'merged')
  file(LEDGER_FILE, 'ledger', 'src/index.ts') // legacy: no discoveredVia, minted by extraction
  file(OTEL_FILE, 'orders', 'src/runtime-only.ts', 'otel') // runtime saw it; extraction never read it
  g.addNode(ORDERS_SYM, { id: ORDERS_SYM, type: NodeType.SymbolNode, name: 'charge', service: 'orders' } as unknown as GraphNode)
  g.addNode(ROUTE, { id: ROUTE, type: NodeType.RouteNode, name: 'GET /orders/:id', method: 'GET', path: '/orders/:id' } as unknown as GraphNode)
  g.addNode(DB, { id: DB, type: NodeType.DatabaseNode, name: 'payments-db', engine: 'postgresql', engineVersion: '15', compatibleDrivers: [] } as unknown as GraphNode)

  const add = (e: GraphEdge) => g.addEdgeWithKey(e.id, e.source, e.target, e)
  // Ownership.
  add(edge(WEB, WEB_FILE, EdgeType.CONTAINS, Provenance.EXTRACTED))
  add(edge(ORDERS, ORDERS_FILE, EdgeType.CONTAINS, Provenance.EXTRACTED))
  add(edge(ORDERS_FILE, ORDERS_SYM, EdgeType.CONTAINS, Provenance.EXTRACTED))
  add(edge(ORDERS, ROUTE, EdgeType.CONTAINS, Provenance.EXTRACTED))
  add(edge(LEDGER, LEDGER_FILE, EdgeType.CONTAINS, Provenance.EXTRACTED))
  // Production behaviour.
  add(edge(WEB_FILE, ORDERS, EdgeType.CALLS, Provenance.OBSERVED, { env: 'production', lastObserved: T1 }))
  add(edge(ORDERS, ROUTE, EdgeType.CONTAINS, Provenance.OBSERVED, { env: 'production', lastObserved: T1 }))
  add(edge(ORDERS_SYM, DB, EdgeType.CONNECTS_TO, Provenance.OBSERVED, { env: 'production', lastObserved: T2 }))
  add(edge(ORDERS_SYM, BILLING, EdgeType.CALLS, Provenance.OBSERVED, { env: 'production', lastObserved: T2 }))
  // Evidence that credits nothing.
  add(edge(AUDIT, DB, EdgeType.CONNECTS_TO, Provenance.STALE, { env: 'production', lastObserved: T1 }))
  add(edge(AUDIT, BILLING, EdgeType.CALLS, Provenance.INFERRED, { env: 'production' }))
  add(edge(AUDIT, ORDERS, EdgeType.CALLS, Provenance.EXTRACTED))
  add(edge(LEDGER, LEDGER_FILE, EdgeType.CONTAINS, Provenance.OBSERVED, { env: 'production', lastObserved: T1 }))
  // Another environment.
  add(edge(WEB, AUDIT, EdgeType.CALLS, Provenance.OBSERVED, { env: 'staging', lastObserved: T2 }))
  add(edge(STAGING_ONLY, ORDERS, EdgeType.CALLS, Provenance.OBSERVED, { env: 'staging', lastObserved: T2 }))
  return g
}

const byName = (r: ReturnType<typeof serviceCoverage>) => Object.fromEntries(r.services.map((s) => [s.name, s]))

describe('serviceCoverage (service-coverage.md §2)', () => {
  it('credits a service through the files, symbols and routes it owns', () => {
    const s = byName(serviceCoverage(project(), 'production', undefined))
    // web is credited through its file, orders through its route and its symbol.
    expect(s.web).toEqual({ id: WEB, name: 'web', language: 'typescript', observed: true, callerSideOnly: false, lastObserved: T1 , data: { declared: [], observed: [], state: 'none-declared' } })
    expect(s.orders).toEqual({
      id: ORDERS,
      name: 'orders',
      observed: true,
      callerSideOnly: false,
      lastObserved: T2,
      data: {
        declared: [{ id: 'database:postgresql:payments-db', name: 'payments-db', engine: 'postgresql' }],
        observed: ['database:postgresql:payments-db'],
        state: 'seen',
      },
    })
  })

  it('marks a callee seen only from its caller as observed and caller-side only', () => {
    const s = byName(serviceCoverage(project(), 'production', undefined))
    expect(s.billing).toMatchObject({ observed: true, callerSideOnly: true, lastObserved: T2, platform: 'cloudflare' })
    // orders is also a callee (of web's file), but it reports for itself, so it isn't caller-side.
    expect(s.orders?.callerSideOnly).toBe(false)
  })

  it('credits nothing from STALE, INFERRED, EXTRACTED or call-site CONTAINS edges', () => {
    const s = byName(serviceCoverage(project(), 'production', undefined))
    expect(s.audit).toEqual({ id: AUDIT, name: 'audit', language: 'typescript', observed: false, callerSideOnly: false , data: { declared: [], observed: [], state: 'none-declared' } })
    expect(s.ledger).toMatchObject({ observed: false, callerSideOnly: false })
    expect(s.ledger?.lastObserved).toBeUndefined()
  })

  it('follows the CONTAINS chain, never a service attribute or a name', () => {
    const g = project()
    // A file that names orders but that billing CONTAINS belongs to billing.
    const stray = fileId('orders', 'src/stray.ts')
    g.addNode(stray, { id: stray, type: NodeType.FileNode, path: 'src/stray.ts', service: 'orders', discoveredVia: 'static' } as unknown as GraphNode)
    g.addEdgeWithKey(extractedEdgeId(BILLING, stray, EdgeType.CONTAINS), BILLING, stray, edge(BILLING, stray, EdgeType.CONTAINS, Provenance.EXTRACTED))
    const e = edge(stray, DB, EdgeType.CONNECTS_TO, Provenance.OBSERVED, { env: 'production', lastObserved: T1 })
    g.addEdgeWithKey(e.id, stray, DB, e)
    // An orphan file with a name and no owner credits nobody.
    const orphan = fileId('audit', 'src/orphan.ts')
    g.addNode(orphan, { id: orphan, type: NodeType.FileNode, path: 'src/orphan.ts', service: 'audit', discoveredVia: 'static' } as unknown as GraphNode)
    const o = edge(orphan, DB, EdgeType.CONNECTS_TO, Provenance.OBSERVED, { env: 'production', lastObserved: T1 })
    g.addEdgeWithKey(o.id, orphan, DB, o)
    const s = byName(serviceCoverage(g, 'production', undefined))
    expect(s.billing).toMatchObject({ observed: true, callerSideOnly: false })
    expect(s.audit?.observed).toBe(false)
  })

  it('answers one environment and leaves out a service only another one minted', () => {
    const prod = serviceCoverage(project(), 'production', undefined)
    expect(prod.services.map((s) => s.name)).toEqual(['audit', 'billing', 'ledger', 'orders', 'web'])
    expect(prod).toMatchObject({ env: 'production', otherEnvEdges: 2, count: 5, total: 5 })

    const staging = serviceCoverage(project(), 'staging', undefined)
    const s = byName(staging)
    expect(staging.services.map((x) => x.name)).toEqual(['audit', 'billing', 'canary', 'ledger', 'orders', 'web'])
    expect(s.audit).toMatchObject({ observed: true, callerSideOnly: true, lastObserved: T2 })
    expect(s.canary).toMatchObject({ observed: true, callerSideOnly: false })
    expect(s.billing?.observed).toBe(false)
  })

  it('omits env for unknown, as every answer does', () => {
    const r = serviceCoverage(project(), 'unknown', undefined)
    expect(r.env).toBeUndefined()
    expect(r.services.every((s) => !s.observed)).toBe(true)
  })
})

describe('static coverage (service-coverage.md §3)', () => {
  it('is null with no extraction-health record, never a clean pass', () => {
    expect(serviceCoverage(project(), 'production', undefined).static).toBeNull()
  })

  it('counts the files extraction minted, and takes skipped from the record', () => {
    const r = serviceCoverage(project(), 'production', { skippedFiles: 3, updatedAt: T1 })
    // web's (static), orders' (merged) and ledger's (legacy, none); not the otel-only file.
    expect(r.static).toEqual({ filesRead: 3, filesSkipped: 3, extractedAt: T1 })
  })
})

describe('the schema (service-coverage.md §1)', () => {
  it('refuses a dark service that claims to be caller-side or carries a time', () => {
    const dark = { id: AUDIT, name: 'audit', observed: false, callerSideOnly: false }
    expect(ServiceCoverageEntrySchema.safeParse(dark).success).toBe(true)
    expect(ServiceCoverageEntrySchema.safeParse({ ...dark, callerSideOnly: true }).success).toBe(false)
    expect(ServiceCoverageEntrySchema.safeParse({ ...dark, lastObserved: T1 }).success).toBe(false)
  })
})

describe('GET /graph/coverage (service-coverage.md §4)', () => {
  const dirs: string[] = []
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
  })

  async function api(graph: NeatGraph, health?: number) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'neat-coverage-'))
    dirs.push(dir)
    const errorsPath = path.join(dir, 'errors.ndjson')
    if (health !== undefined) {
      const errors = Array.from({ length: health }, (_, i) => ({ file: `src/bad${i}.ts`, producer: 'routes' }))
      await writeExtractionHealth(errors as Parameters<typeof writeExtractionHealth>[0], extractionHealthPathFor(errorsPath), T1)
    }
    const app = await buildApi({ graph, scanPath: dir, errorsPath })
    return async (url: string) => {
      const res = await app.inject({ method: 'GET', url })
      return { status: res.statusCode, body: res.json() as Record<string, unknown> }
    }
  }

  it('answers for production by default, with the extraction record', async () => {
    const get = await api(project(), 2)
    const res = await get('/graph/coverage')
    expect(res.status).toBe(200)
    const body = ServiceCoverageResultSchema.parse(res.body)
    expect(body).toMatchObject({ env: 'production', otherEnvEdges: 2, count: 5, total: 5 })
    expect(body.static).toEqual({ filesRead: 3, filesSkipped: 2, extractedAt: T1 })
    expect(byName(body).billing).toMatchObject({ observed: true, callerSideOnly: true })
  })

  it('takes ?env= and says static is unknown with no record', async () => {
    const get = await api(project())
    const res = await get('/graph/coverage?env=staging')
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ env: 'staging', static: null, count: 6 })
  })

  it('refuses with the environments when several are present and none is production', async () => {
    const g = project()
    for (const id of [...g.edges()]) {
      const e = g.getEdgeAttributes(id)
      if (e.env === 'production') g.dropEdge(id)
    }
    const qa = edge(WEB, ORDERS, EdgeType.CALLS, Provenance.OBSERVED, { env: 'qa', lastObserved: T1 })
    g.addEdgeWithKey(qa.id, WEB, ORDERS, qa)
    const get = await api(g)
    const res = await get('/graph/coverage')
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ code: 'environment_required', environments: ['qa', 'staging'] })
  })

  it('takes no ref', async () => {
    const get = await api(project())
    expect((await get('/graph/coverage?ref=main')).status).toBe(400)
  })
})
