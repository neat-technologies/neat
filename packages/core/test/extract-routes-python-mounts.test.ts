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

  it('marks a prefix read off a settings default as assumed, and a literal prefix as certain', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, fixture('fastapi-template'))
    const assumed = graph.getNodeAttributes(routeId('app', 'GET', '/api/v1/items/{id}')) as RouteNode
    expect(assumed.prefixSource).toBe('settings-default')
    expect(assumed.prefixSettings).toEqual(['Settings.API_V1_STR'])

    resetGraph()
    const flask = getGraph()
    await extractFromDirectory(flask, fixture('flask-blueprints'))
    // url_prefix=API_PREFIX + "/shop", a module constant: what the code serves.
    const literal = flask.getNodeAttributes(routeId('shop', 'GET', '/api/shop/<int:order_id>')) as RouteNode
    expect(literal.prefixSource).toBeUndefined()
    expect(literal.prefixSettings).toBeUndefined()
  })

  it('records a router mounted at two prefixes and keeps its per-file prefix', async () => {
    const graph = getGraph()
    const result = await extractFromDirectory(graph, fixture('fastapi-double-mount'))
    expect(routeIds('double-api')).toEqual([routeId('double-api', 'GET', '/items/{item_id}')])
    expect(result.unresolvedRoutePrefixes).toHaveLength(1)
    const gap = result.unresolvedRoutePrefixes[0]!
    expect(gap.file).toBe('api/items.py')
    expect(gap.line).toBe(3)
    expect(gap.expression).toBe('router')
    expect(gap.reason).toContain("'/v1/items' (api/main.py:6)")
    expect(gap.reason).toContain("'/v2/items' (api/main.py:7)")
  })

  const router = (route: string, ...lines: string[]) => ['from fastapi import APIRouter', 'router = APIRouter()', `@router.get('${route}')`, 'def h(): pass', ...lines, ''].join('\n')
  const includes = (mod: string, ...prefixes: string[]) => [`from ${mod} import router as ${mod}_router`, ...prefixes.map((p) => `router.include_router(${mod}_router, prefix='${p}')`)]
  const write = async (files: Record<string, string>) => {
    for (const [f, text] of Object.entries({ 'requirements.txt': 'fastapi==0.115.0\n', ...files })) await fs.writeFile(path.join(tmp, f), text)
    return extractFromDirectory(getGraph(), tmp)
  }
  const main = (mod: string, prefix: string) => `from fastapi import FastAPI\nfrom ${mod} import router\napp = FastAPI()\napp.include_router(router, prefix='${prefix}')\n`
  const templates = () => routeIds(path.basename(tmp)).map((id) => id.slice(id.indexOf('GET ') + 4))

  it.each([
    ['two routers that include each other', { 'a.py': router('/p', ...includes('b', '/b')), 'b.py': router('/q', ...includes('a', '/a')) }, ['/x/b/q', '/x/p']],
    ['a router that includes itself', { 'a.py': router('/p', "router.include_router(router, prefix='/again')") }, ['/x/p']],
  ])('follows %s for one lap', async (_label, files, expected) => {
    const result = await write({ 'main.py': main('a', '/x'), ...files })
    expect(templates()).toEqual(expected)
    expect(result.unresolvedRoutePrefixes).toEqual([])
  })

  it('keeps the per-file paths down a chain of routers that each include the next at two prefixes', async () => {
    const files: Record<string, string> = { 'main.py': main('m0', '/x') }
    const depth = 22
    for (let i = 0; i < depth; i++) files[`m${i}.py`] = router(`/r${i}`, ...(i < depth - 1 ? includes(`m${i + 1}`, '/l', '/r') : []))
    const result = await write(files)
    expect(templates()).toContain('/x/r0')
    expect(templates()).toContain('/r21')
    expect(result.unresolvedRoutePrefixes).toHaveLength(depth - 1)
  })

  // openfun/mork (MIT), trimmed: the root app includes a health router and mounts
  // a versioned FastAPI sub-app with `app.mount("/v1", v1)`; the sub-app includes
  // its own APIRouter(prefix="/tasks") / ("/users"). Starlette serves the sub-app's
  // routes under the mount path.
  it('composes an app.mount sub-app with its own include_router chain', async () => {
    const graph = getGraph()
    const result = await extractFromDirectory(graph, fixture('fastapi-subapp'))
    expect(routeIds('mork')).toEqual(
      [
        routeId('mork', 'GET', '/__lbheartbeat__'),
        routeId('mork', 'GET', '/__heartbeat__'),
        routeId('mork', 'POST', '/v1/tasks'),
        routeId('mork', 'GET', '/v1/tasks/{task_id}/status'),
        routeId('mork', 'GET', '/v1/users'),
        routeId('mork', 'GET', '/v1/users/{user_id}'),
        routeId('mork', 'PATCH', '/v1/users/{user_id}/status/{service_name}'),
      ].sort(),
    )
    const node = graph.getNodeAttributes(routeId('mork', 'GET', '/v1/tasks/{task_id}/status')) as RouteNode
    expect(node.path).toBe('mork/api/v1/routers/tasks.py')
    expect(node.prefixSource).toBeUndefined()
    expect(result.unresolvedRoutePrefixes).toEqual([])
  })

  it('composes a Mount(app=...) sub-app, skips StaticFiles and third-party apps, records a factory', async () => {
    const graph = getGraph()
    const result = await extractFromDirectory(graph, fixture('starlette-mounts'))
    expect(routeIds('mounts-api')).toEqual(
      [
        // Mount("/internal/", app=admin_app): the trailing slash is stripped.
        routeId('mounts-api', 'GET', '/internal/stats'),
        routeId('mounts-api', 'GET', '/items/{item_id}'),
        // The factory's app is not followed; its route keeps the per-file path.
        routeId('mounts-api', 'GET', '/daily'),
      ].sort(),
    )
    // StaticFiles (inline and in routes=) and piccolo_admin's create_admin are
    // third-party ASGI apps: skipped, not recorded. The service's own factory is.
    expect(result.unresolvedRoutePrefixes.map((g) => g.expression)).toEqual(['build_reports_app()'])
    expect(result.unresolvedRoutePrefixes[0]!.reason).toMatch(/sub-app built by a call/)
  })
})
