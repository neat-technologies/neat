import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NodeType, PRODUCTION_ROUTES_MAX, Provenance, ProductionRoutesSchema, type GraphEdge } from '@neat.is/types'
import { buildApi } from '../src/api.js'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { productionRoutes } from '../src/production-routes.js'

// The routes production used (production-comparison.md section 1, ADR-349), on made-up traffic.

const NOW = Date.parse('2027-01-02T12:00:00.000Z')
const ago = (hours: number): string => new Date(NOW - hours * 3_600_000).toISOString()
interface Use {
  env?: string
  hours: number
  first?: number
  calls?: number
  provenance?: string
  page?: true
  seenOnly?: true
}

function graphOf(uses: Record<string, Use>): NeatGraph {
  const g = makeGraph()
  g.addNode('service:shop', { id: 'service:shop', type: NodeType.ServiceNode, name: 'shop', language: 'javascript' } as never)
  for (const [key, u] of Object.entries(uses)) {
    const [method, pathTemplate] = key.split(' ') as [string, string]
    const id = `route:shop:${key}`
    g.addNode(id, { id, type: NodeType.RouteNode, name: key, service: 'shop', method, pathTemplate, declaredBy: 'code', ...(u.page ? { page: true } : {}), discoveredVia: u.seenOnly ? 'otel' : 'merged' } as never)
    const edge = { id: `edge:${id}:${u.env ?? ''}`, source: 'service:shop', target: id, type: 'CONTAINS', provenance: u.provenance ?? Provenance.OBSERVED, confidence: 1, callCount: u.calls ?? 1, lastObserved: ago(u.hours), firstObserved: ago(u.first ?? u.hours), ...(u.env === undefined ? {} : { env: u.env }) }
    g.addEdgeWithKey(edge.id, edge.source, edge.target, edge as unknown as GraphEdge)
  }
  return g
}
const named = (r: ReturnType<typeof productionRoutes>): string[] => (r.state === 'routes' ? r.routes.map((x) => `${x.method} ${x.pathTemplate}`) : [])

describe('the routes production used', () => {
  it('lists what was used in the last 30 days, the most called first, STALE included', () => {
    const r = productionRoutes(
      graphOf({
        'GET /orders': { env: 'production', hours: 2, first: 24 * 90, calls: 5 },
        'GET /days-ago': { env: 'production', hours: 24 * 29, provenance: Provenance.STALE, calls: 9 },
        'GET /home': { env: 'production', hours: 1, page: true },
        'GET /too-old': { env: 'production', hours: 24 * 31, provenance: Provenance.STALE, calls: 99 },
        'GET /guessed': { env: 'production', hours: 1, provenance: Provenance.INFERRED },
        'GET /staging-only': { env: 'staging', hours: 1 },
        'GET /unnamed': { hours: 1 },
      }),
      'production',
      NOW,
    )
    expect(named(r)).toEqual(['GET /days-ago', 'GET /orders', 'GET /home'])
    expect(r).toMatchObject({ state: 'routes', environment: 'production', readAt: ago(0), watchedSince: ago(24 * 90), lastSeenAt: ago(1), leftOut: 0 })
    expect(ProductionRoutesSchema.parse(r)).toEqual(r)
    expect(r.state === 'routes' && r.routes[2]).toEqual({ service: 'shop', method: 'GET', pathTemplate: '/home', page: true, calls: 1, lastSeenAt: ago(1) })
    // No node or edge id leaves it.
    expect(JSON.stringify(r)).not.toMatch(/route:|edge:|service:/)
  })

  it.each<[string, Record<string, Use>, string]>([
    ['only staging', { 'GET /orders': { env: 'staging', hours: 1 } }, 'no-production-environment'],
    ['only an environment with no name', { 'GET /orders': { hours: 1 } }, 'no-production-environment'],
    ['nothing seen', {}, 'never-seen'],
    ['a last use 31 days ago', { 'GET /orders': { env: 'production', hours: 24 * 31, provenance: Provenance.STALE } }, 'quiet'],
  ])('has no list with %s', (_name, uses, reason) => {
    expect(productionRoutes(graphOf(uses), 'production', NOW)).toEqual({ state: 'none', reason, readAt: ago(0) })
  })

  it('says which routes no code declares', () => {
    const r = productionRoutes(graphOf({ 'GET /orders': { env: 'production', hours: 1, calls: 2 }, 'GET /hooks': { env: 'production', hours: 1, seenOnly: true } }), 'production', NOW)
    expect(r.state === 'routes' && r.routes.map((x) => x.seenOnly)).toEqual([undefined, true])
  })

  it('takes the environment the project names', () => {
    expect(named(productionRoutes(graphOf({ 'GET /orders': { env: 'live', hours: 1 } }), 'Live', NOW))).toEqual(['GET /orders'])
  })

  it('stops at the cap and says how many it left out', () => {
    const uses = Object.fromEntries(Array.from({ length: PRODUCTION_ROUTES_MAX + 3 }, (_, i) => [`GET /r${i}`, { env: 'production', hours: 1 }]))
    const r = productionRoutes(graphOf(uses), 'production', NOW)
    expect(r).toMatchObject({ leftOut: 3 })
    expect(named(r)).toHaveLength(PRODUCTION_ROUTES_MAX)
  })
})

describe('GET /graph/production-routes', () => {
  const dirs: string[] = []
  afterEach(async () => {
    vi.useRealTimers()
    for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true })
  })
  const api = async (graph: NeatGraph) => {
    const scanPath = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-production-routes-'))
    dirs.push(scanPath)
    return buildApi({ graph, scanPath })
  }

  it('answers the list, and never falls back to staging', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
    const app = await api(graphOf({ 'GET /orders': { env: 'production', hours: 2 }, 'GET /test': { env: 'staging', hours: 1 } }))
    const res = await app.inject({ method: 'GET', url: '/graph/production-routes' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ state: 'routes', routes: [{ pathTemplate: '/orders' }] })
    const staging = await (await api(graphOf({ 'GET /test': { env: 'staging', hours: 1 } }))).inject({ method: 'GET', url: '/graph/production-routes' })
    expect(staging.json()).toMatchObject({ state: 'none', reason: 'no-production-environment' })
  })

  it('takes no env and no ref', async () => {
    const app = await api(graphOf({}))
    for (const q of ['env=staging', 'ref=main']) expect((await app.inject({ method: 'GET', url: `/graph/production-routes?${q}` })).statusCode).toBe(400)
  })
})
