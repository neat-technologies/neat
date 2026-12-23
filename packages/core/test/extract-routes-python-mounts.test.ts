import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resetGraph, getGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { extractionHealthPathFor, readExtractionHealth } from '../src/extract/errors.js'
import { observedRouteTemplate } from '../src/identity/route.js'
import type { RouteNode } from '@neat.is/types'
import { NodeType, routeId } from '@neat.is/types'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fixture = (name: string): string => path.resolve(__dirname, 'fixtures', name)

function routeIds(service: string): string[] {
  const graph = getGraph()
  const out: string[] = []
  graph.forEachNode((id, attrs) => {
    const n = attrs as RouteNode
    if (n.type === NodeType.RouteNode && n.service === service) out.push(id)
  })
  return out.sort()
}

// #2270: FastAPI and Flask assemble their URL space across modules. The
// template's backend (fastapi/full-stack-fastapi-template, trimmed) declares
// `APIRouter(prefix="/items")` in a route module, includes it on `api_router` in
// app/api/main.py, and mounts that under `settings.API_V1_STR` in app/main.py,
// where API_V1_STR is a BaseSettings field defaulting to "/api/v1". Spans carry
// the composed path, so the declared node has to carry it too.
describe('Python cross-module mount prefixes (#2270)', () => {
  let tmp: string
  beforeEach(async () => {
    resetGraph()
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-2270-'))
  })
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true })
  })

  it('composes settings.API_V1_STR + include_router + APIRouter prefix on the template backend', async () => {
    const graph = getGraph()
    const result = await extractFromDirectory(graph, fixture('fastapi-template'))

    for (const [method, template] of [
      ['GET', '/api/v1/items'],
      ['POST', '/api/v1/items'],
      ['GET', '/api/v1/items/{id}'],
      ['DELETE', '/api/v1/items/{id}'],
      ['POST', '/api/v1/login/access-token'],
      ['POST', '/api/v1/login/test-token'],
      ['GET', '/api/v1/users/me'],
      ['POST', '/api/v1/users/signup'],
      ['GET', '/api/v1/utils/health-check'],
      // Included under `if settings.FASTAPI_ENV == "development":`; the route is
      // declared in code either way.
      ['POST', '/api/v1/private/users'],
    ] as const) {
      expect(graph.hasNode(routeId('app', method, template)), `${method} ${template}`).toBe(true)
    }
    // The leaf-relative ids the per-file reader used to mint are gone.
    expect(graph.hasNode(routeId('app', 'GET', '/items'))).toBe(false)
    expect(graph.hasNode(routeId('app', 'POST', '/login/access-token'))).toBe(false)
    expect(routeIds('app').every((id) => id.includes(' /api/v1/'))).toBe(true)

    // Evidence still points at the decorator in the route module.
    const node = graph.getNodeAttributes(routeId('app', 'GET', '/api/v1/items/{id}')) as RouteNode
    expect(node.path).toBe('app/api/routes/items.py')
    expect(node.pathTemplate).toBe('/api/v1/items/{id}')
    expect(node.framework).toBe('fastapi')

    expect(result.unresolvedRoutePrefixes).toEqual([])
  })

  it('lands the trailing-slash route on the id a span mints, with or without the slash', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, fixture('fastapi-template'))
    // `@router.get("/health-check/")` under /api/v1/utils. FastAPI's http.route is
    // the declared path, slash included; a client hitting it without the slash
    // still reports the bare path. Both canonicalise to one id.
    const declared = routeId('app', 'GET', '/api/v1/utils/health-check')
    expect(graph.hasNode(declared)).toBe(true)
    for (const span of ['/api/v1/utils/health-check/', '/api/v1/utils/health-check']) {
      expect(routeId('app', 'GET', observedRouteTemplate(span)!)).toBe(declared)
    }
  })

  it('leaves a route unprefixed and records why when the mount prefix is not static', async () => {
    const graph = getGraph()
    const errorsPath = path.join(tmp, 'errors.ndjson')
    const result = await extractFromDirectory(graph, fixture('fastapi-unresolved'), { errorsPath })

    // Each router keeps only its own literal prefix, as the per-file reader
    // composes it. Nothing is guessed.
    expect(routeIds('unresolved-api')).toEqual(
      [
        routeId('unresolved-api', 'GET', '/admin/stats'),
        routeId('unresolved-api', 'GET', '/orders/{order_id}'),
        routeId('unresolved-api', 'GET', '/reports/daily'),
      ].sort(),
    )

    const gaps = result.unresolvedRoutePrefixes
    expect(gaps.map((g) => g.expression).sort()).toEqual(
      ['f"/v{VERSION}"', 'os.getenv("API_PREFIX", "/api")', 'settings.ADMIN_PREFIX'].sort(),
    )
    for (const g of gaps) {
      expect(g.service).toBe('unresolved-api')
      expect(g.file).toBe('api/main.py')
      expect(g.line).toBeGreaterThan(0)
    }
    const byExpr = new Map(gaps.map((g) => [g.expression, g.reason]))
    expect(byExpr.get('settings.ADMIN_PREFIX')).toMatch(/no default/)
    expect(byExpr.get('os.getenv("API_PREFIX", "/api")')).toMatch(/call/)
    expect(byExpr.get('f"/v{VERSION}"')).toMatch(/f-string/)

    // The same gaps reach /health through the extraction-health sidecar.
    const cov = await readExtractionHealth(extractionHealthPathFor(errorsPath))
    expect(cov?.unresolvedRoutePrefixes?.count).toBe(3)
    expect(cov?.unresolvedRoutePrefixes?.items).toHaveLength(3)
  })

  it('composes Flask blueprints: a register_blueprint url_prefix replaces the own one, nesting appends', async () => {
    const graph = getGraph()
    const result = await extractFromDirectory(graph, fixture('flask-blueprints'))
    expect(routeIds('shop')).toEqual(
      [
        // url_prefix=API_PREFIX + "/shop" (imported constant) replaces "/orders".
        routeId('shop', 'GET', '/api/shop/<int:order_id>'),
        // admin ("/admin") registered on v1 ("/v1"), v1 on the app.
        routeId('shop', 'GET', '/v1/admin/stats'),
        routeId('shop', 'GET', '/health'),
      ].sort(),
    )
    expect(result.unresolvedRoutePrefixes).toEqual([])
  })
})
