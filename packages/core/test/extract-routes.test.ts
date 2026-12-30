import { describe, it, expect, beforeEach } from 'vitest'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resetGraph, getGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { normalizePathTemplate } from '../src/extract/routes.js'
import type { GraphEdge, RouteNode } from '@neat.is/types'
import {
  EdgeType,
  NodeType,
  Provenance,
  extractedEdgeId,
  fileId,
  routeId,
  serviceId,
} from '@neat.is/types'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.resolve(__dirname, 'fixtures', 'routes')

// ADR-119 — server-route extraction + HTTP client↔route cross-service matching.
// The fixture is a real two-service shape: an Express `api-server` defining
// routes and a `web-client` calling them through fetch / axios, plus Fastify
// and Next.js servers for router-coverage. Everything parses like real source.
describe('route extraction + client↔route matching (ADR-119)', () => {
  beforeEach(() => resetGraph())

  it('materialises Express route nodes with method + path-template + file:line', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURES)

    const getUser = routeId('api-server', 'GET', '/users/:id')
    expect(graph.hasNode(getUser)).toBe(true)
    const node = graph.getNodeAttributes(getUser) as RouteNode
    expect(node.type).toBe(NodeType.RouteNode)
    expect(node.method).toBe('GET')
    expect(node.pathTemplate).toBe('/users/:id')
    expect(node.service).toBe('api-server')
    expect(node.path).toBe('index.js')
    expect(node.line).toBeGreaterThan(0)
    expect(node.framework).toBe('express')

    expect(graph.hasNode(routeId('api-server', 'POST', '/users'))).toBe(true)
    expect(graph.hasNode(routeId('api-server', 'GET', '/health'))).toBe(true)

    // The service owns its routes through a CONTAINS edge, carrying file:line.
    const containsId = extractedEdgeId(serviceId('api-server'), getUser, EdgeType.CONTAINS)
    expect(graph.hasEdge(containsId)).toBe(true)
    const contains = graph.getEdgeAttributes(containsId) as GraphEdge
    expect(contains.provenance).toBe(Provenance.EXTRACTED)
    expect(contains.evidence?.file).toBe('index.js')
    expect(contains.evidence?.line).toBeGreaterThan(0)
  })

  it('composes a cross-file Express mount prefix onto a directly-mounted router (ADR-160)', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURES)

    // `app.use('/api', apiRouter)` with apiRouter defined in another file → the
    // controller's leaf `/things` is served at `/api/things`, the path a span carries.
    const getThings = routeId('mount-server', 'GET', '/api/things')
    expect(graph.hasNode(getThings)).toBe(true)
    const node = graph.getNodeAttributes(getThings) as RouteNode
    expect(node.pathTemplate).toBe('/api/things')
    expect(node.method).toBe('GET')
    expect(node.framework).toBe('express')
    // Evidence still points at the file that declares the route.
    expect(node.path).toBe('src/api-router.ts')
    expect(graph.hasNode(routeId('mount-server', 'POST', '/api/things'))).toBe(true)
    // The bare leaf is NOT what lands on the node.
    expect(graph.hasNode(routeId('mount-server', 'GET', '/things'))).toBe(false)

    // A route on the app itself (app.get) is served at root, un-prefixed.
    expect(graph.hasNode(routeId('mount-server', 'GET', '/health'))).toBe(true)
  })

  it('leaves a computed / config-symbol mount prefix un-prefixed rather than guessing (ADR-160)', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURES)

    // `app.use(PREFIX, cfgRouter)` — PREFIX is a runtime value, not a string
    // literal, so cfgRouter's `/cfg` stays bare (never `/legacy/cfg`).
    expect(graph.hasNode(routeId('mount-server', 'GET', '/cfg'))).toBe(true)
    expect(graph.hasNode(routeId('mount-server', 'GET', '/legacy/cfg'))).toBe(false)
  })

  it('fabricates no prefix for an un-mounted router (ADR-160)', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURES)

    // standalone.ts is never mounted — its route stands at its declared path.
    expect(graph.hasNode(routeId('mount-server', 'GET', '/standalone'))).toBe(true)
  })

  it('composes a mount prefix transitively through a chained aggregating router (ADR-160)', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURES)

    // `app.use(routes)` → `Router().use(alpha).use(beta)` mounted under
    // `Router().use('/api', api)` → the controllers' leaves gain `/api`, even
    // though the prefix and the controllers live in three different files.
    expect(graph.hasNode(routeId('mount-aggregator', 'GET', '/api/alpha'))).toBe(true)
    expect(graph.hasNode(routeId('mount-aggregator', 'POST', '/api/alpha'))).toBe(true)
    expect(graph.hasNode(routeId('mount-aggregator', 'GET', '/api/beta/:id'))).toBe(true)
    // Bare leaves must not survive.
    expect(graph.hasNode(routeId('mount-aggregator', 'GET', '/alpha'))).toBe(false)
    expect(graph.hasNode(routeId('mount-aggregator', 'GET', '/beta/:id'))).toBe(false)
    // The app's own root route stays un-prefixed.
    expect(graph.hasNode(routeId('mount-aggregator', 'GET', '/health'))).toBe(true)
  })

  it('composes a mount prefix past middleware between the path and the router', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURES)

    // `app.use('/api', requireAuth, usersRouter)`: Express hands every handler
    // after the path the same mount, so the router is served under /api.
    const getUser = routeId('mount-middleware', 'GET', '/api/users/:id')
    expect(graph.hasNode(getUser)).toBe(true)
    expect((graph.getNodeAttributes(getUser) as RouteNode).path).toBe('src/users-router.ts')
    expect(graph.hasNode(routeId('mount-middleware', 'POST', '/api/users'))).toBe(true)
    expect(graph.hasNode(routeId('mount-middleware', 'GET', '/users/:id'))).toBe(false)
    expect(graph.hasNode(routeId('mount-middleware', 'POST', '/users'))).toBe(false)

    // `app.use('/v2', cors(), rateLimit, ordersRouter)`: a factory call and a
    // local middleware in front of the router.
    expect(graph.hasNode(routeId('mount-middleware', 'GET', '/v2/orders'))).toBe(true)
    expect(graph.hasNode(routeId('mount-middleware', 'GET', '/orders'))).toBe(false)

    // `app.use('/admin', adminRouter, notFound)`: router first, trailing
    // middleware after. Composed before this change; the id must not move.
    expect(graph.hasNode(routeId('mount-middleware', 'GET', '/admin/stats'))).toBe(true)
    expect(graph.hasNode(routeId('mount-middleware', 'GET', '/stats'))).toBe(false)

    // The app's own route stays at root.
    expect(graph.hasNode(routeId('mount-middleware', 'GET', '/health'))).toBe(true)

    // A client calling the served path now lands on the route, not on nothing.
    const client = fileId('mount-middleware-client', 'index.js')
    expect(graph.hasEdge(extractedEdgeId(client, getUser, EdgeType.CALLS))).toBe(true)
    expect(
      graph.hasEdge(
        extractedEdgeId(client, routeId('mount-middleware', 'GET', '/v2/orders'), EdgeType.CALLS),
      ),
    ).toBe(true)
  })

  it('extracts Fastify routes (method call + fastify.route object form)', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURES)

    expect(graph.hasNode(routeId('fastify-server', 'GET', '/ping'))).toBe(true)
    const del = routeId('fastify-server', 'DELETE', '/items/:itemId')
    expect(graph.hasNode(del)).toBe(true)
    expect((graph.getNodeAttributes(del) as RouteNode).framework).toBe('fastify')
  })

  it('extracts Hono routes — same call shape as Express, gated on the hono manifest dependency (ADR-133 §5)', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURES)

    const getWidget = routeId('hono-server', 'GET', '/widgets/:id')
    expect(graph.hasNode(getWidget)).toBe(true)
    const node = graph.getNodeAttributes(getWidget) as RouteNode
    expect(node.framework).toBe('hono')
    expect(node.method).toBe('GET')
    expect(node.pathTemplate).toBe('/widgets/:id')

    expect(graph.hasNode(routeId('hono-server', 'POST', '/widgets'))).toBe(true)

    // Owned through CONTAINS, same as every other recognised router.
    const containsId = extractedEdgeId(serviceId('hono-server'), getWidget, EdgeType.CONTAINS)
    expect(graph.hasEdge(containsId)).toBe(true)
  })

  it('extracts Next.js app-router and pages-api routes from file convention', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURES)

    // app/orders/[orderId]/route.ts exports GET + POST → two routes at /orders/:orderId.
    expect(graph.hasNode(routeId('next-app', 'GET', '/orders/:orderId'))).toBe(true)
    expect(graph.hasNode(routeId('next-app', 'POST', '/orders/:orderId'))).toBe(true)
    // pages/api/legacy/[id].ts → a method-agnostic route.
    const legacy = routeId('next-app', 'ALL', '/api/legacy/:id')
    expect(graph.hasNode(legacy)).toBe(true)
    expect((graph.getNodeAttributes(legacy) as RouteNode).framework).toBe('next')
  })

  it('reads a Next.js handler through TypeScript syntax, and one exported under method names (neat#2368)', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURES)

    // A `.ts` route file is parsed as TypeScript: a return type and an `as` cast no longer hide the handler.
    const invoice = routeId('next-app', 'GET', '/invoices/:invoiceId')
    expect(graph.hasNode(invoice)).toBe(true)
    expect((graph.getNodeAttributes(invoice) as RouteNode).line).toBe(3)
    // `export { answer as GET, answer as POST }`: the exported names are the methods.
    expect(graph.hasNode(routeId('next-app', 'GET', '/proxy/:segments'))).toBe(true)
    expect(graph.hasNode(routeId('next-app', 'POST', '/proxy/:segments'))).toBe(true)
    expect(graph.hasNode(routeId('next-app', 'DELETE', '/proxy/:segments'))).toBe(false)
    // A type-only export serves nothing: only the value export is a route.
    expect(graph.hasNode(routeId('next-app', 'POST', '/webhooks'))).toBe(true)
    expect(graph.hasNode(routeId('next-app', 'GET', '/webhooks'))).toBe(false)
    expect(graph.hasNode(routeId('next-app', 'HEAD', '/webhooks'))).toBe(false)
  })

  it('reads Fastify routes written with TypeScript casts as the literal inside (neat#2368)', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURES)
    for (const [method, template] of [
      ['GET', '/typed/:id'],
      ['GET', '/as-const'],
      ['POST', '/as-options'],
      ['PUT', '/as-options'],
      ['DELETE', '/satisfies'],
      ['POST', '/literal-as-const'],
    ] as const) {
      expect(graph.hasNode(routeId('fastify-server', method, template)), `${method} ${template}`).toBe(true)
    }
    // `method: 'GET' as const` is GET, never the method-agnostic ALL.
    expect(graph.hasNode(routeId('fastify-server', 'ALL', '/as-const'))).toBe(false)
  })

  it('extracts FastAPI routes with in-file APIRouter prefix composition (Python)', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURES)

    // @app.get on the FastAPI app — no prefix. Gated on the `fastapi` dep, which
    // the manifest reader strips from `fastapi[standard]` to the bare name.
    const health = routeId('fastapi-server', 'GET', '/health')
    expect(graph.hasNode(health)).toBe(true)
    const node = graph.getNodeAttributes(health) as RouteNode
    expect(node.type).toBe(NodeType.RouteNode)
    expect(node.framework).toBe('fastapi')
    expect(node.method).toBe('GET')
    expect(node.pathTemplate).toBe('/health')
    expect(node.path).toBe('main.py')
    expect(node.line).toBeGreaterThan(0)

    // @app.api_route(..., methods=["GET","POST"]) → one route per named method.
    expect(graph.hasNode(routeId('fastapi-server', 'GET', '/ping'))).toBe(true)
    expect(graph.hasNode(routeId('fastapi-server', 'POST', '/ping'))).toBe(true)

    // APIRouter(prefix="/items") — the leaf prefix composes onto each decorator
    // path, so `@items.get("/")` → /items and `@items.get("/{item_id}")` →
    // /items/{item_id} (disambiguated from the /users router of a real app).
    expect(graph.hasNode(routeId('fastapi-server', 'GET', '/items'))).toBe(true)
    expect(graph.hasNode(routeId('fastapi-server', 'POST', '/items'))).toBe(true)
    expect(graph.hasNode(routeId('fastapi-server', 'GET', '/items/{item_id}'))).toBe(true)

    // Multi-line decorator (path on its own line) is still captured — ~1 in 5
    // routes in real FastAPI code use this form.
    expect(graph.hasNode(routeId('fastapi-server', 'PATCH', '/items/{item_id}'))).toBe(true)

    // Reversed-kwarg APIRouter(tags=..., prefix="/private") still resolves.
    expect(graph.hasNode(routeId('fastapi-server', 'DELETE', '/private/{id}'))).toBe(true)

    // Owned through CONTAINS with evidence pinned to file:line, like every router.
    const containsId = extractedEdgeId(serviceId('fastapi-server'), health, EdgeType.CONTAINS)
    expect(graph.hasEdge(containsId)).toBe(true)
    const contains = graph.getEdgeAttributes(containsId) as GraphEdge
    expect(contains.provenance).toBe(Provenance.EXTRACTED)
    expect(contains.evidence?.file).toBe('main.py')
    expect(contains.evidence?.line).toBeGreaterThan(0)

    // The declared `{item_id}` template collapses to `:param`, so an OBSERVED
    // FastAPI server span carrying `http.route: /items/{item_id}` matches this
    // node — the fusion key at route grain.
    expect(normalizePathTemplate('/items/{item_id}')).toBe(normalizePathTemplate('/items/{whatever}'))
  })

  it('extracts Flask routes — @app.route/@app.get + Blueprint url_prefix composition (Python)', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURES)

    // @app.route with no methods defaults to GET.
    const health = routeId('flask-server', 'GET', '/health')
    expect(graph.hasNode(health)).toBe(true)
    expect((graph.getNodeAttributes(health) as RouteNode).framework).toBe('flask')

    // @app.get shortcut.
    expect(graph.hasNode(routeId('flask-server', 'GET', '/version'))).toBe(true)

    // @app.route(methods=["POST","PUT"]) → one route per method.
    expect(graph.hasNode(routeId('flask-server', 'POST', '/submit'))).toBe(true)
    expect(graph.hasNode(routeId('flask-server', 'PUT', '/submit'))).toBe(true)

    // Blueprint(url_prefix="/api") composes onto the leaf path; the `<int:id>`
    // converter param is kept verbatim and collapses to :param at match time.
    expect(graph.hasNode(routeId('flask-server', 'GET', '/api/users/<int:user_id>'))).toBe(true)
    expect(graph.hasNode(routeId('flask-server', 'POST', '/api/users'))).toBe(true)
    expect(normalizePathTemplate('/api/users/<int:user_id>')).toBe('/api/users/:param')

    const containsId = extractedEdgeId(serviceId('flask-server'), health, EdgeType.CONTAINS)
    expect(graph.hasEdge(containsId)).toBe(true)
  })

  it('extracts Django URLconf routes — path() in urlpatterns, method-agnostic (Python)', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURES)

    // Django dispatches methods in the view, so a URLconf route is method-agnostic.
    const root = routeId('django-server', 'ALL', '/')
    expect(graph.hasNode(root)).toBe(true)
    expect((graph.getNodeAttributes(root) as RouteNode).framework).toBe('django')

    expect(graph.hasNode(routeId('django-server', 'ALL', '/orders'))).toBe(true)
    const detail = routeId('django-server', 'ALL', '/orders/<int:order_id>')
    expect(graph.hasNode(detail)).toBe(true)
    expect(normalizePathTemplate('/orders/<int:order_id>')).toBe('/orders/:param')

    // `include("api.urls")` is a cross-file mount — skipped, not a fabricated route.
    expect(graph.hasNode(routeId('django-server', 'ALL', '/api'))).toBe(false)

    const containsId = extractedEdgeId(serviceId('django-server'), root, EdgeType.CONTAINS)
    expect(graph.hasEdge(containsId)).toBe(true)
  })

  it('composes an in-file mount prefix onto FastAPI routes, resolving a config constant', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURES)

    // app.include_router(items, prefix=API_PREFIX) where API_PREFIX = "/api/v1"
    // and items = APIRouter(prefix="/items"): the full path is the mount prefix +
    // the router's own prefix + the decorator path.
    const full = routeId('fastapi-mounted', 'GET', '/api/v1/items/{item_id}')
    expect(graph.hasNode(full)).toBe(true)
    expect((graph.getNodeAttributes(full) as RouteNode).framework).toBe('fastapi')
    // The unmounted, leaf-relative path is NOT what lands on the node.
    expect(graph.hasNode(routeId('fastapi-mounted', 'GET', '/items/{item_id}'))).toBe(false)
  })

  it('mints a matched cross-service CALLS edge at route granularity', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURES)

    const clientFile = fileId('web-client', 'index.js')
    const route = routeId('api-server', 'GET', '/users/:id')
    const edgeId = extractedEdgeId(clientFile, route, EdgeType.CALLS)

    expect(graph.hasEdge(edgeId)).toBe(true)
    const edge = graph.getEdgeAttributes(edgeId) as GraphEdge
    expect(edge.type).toBe(EdgeType.CALLS)
    expect(edge.provenance).toBe(Provenance.EXTRACTED)
    // verified-call-site grade — a recognised client shape matched to a parsed
    // route on both ends.
    expect(edge.confidence).toBeCloseTo(0.85, 2)

    // The client call-site edge carries the method + path-template it named.
    expect(edge.evidence?.file).toBe('index.js')
    expect(edge.evidence?.line).toBeGreaterThan(0)
    expect(edge.evidence?.method).toBe('GET')
    expect(edge.evidence?.pathTemplate).toBe('/users/:param')
  })

  it('matches the POST body-method call and the axios method-call form', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, FIXTURES)

    const clientFile = fileId('web-client', 'index.js')

    const post = extractedEdgeId(
      clientFile,
      routeId('api-server', 'POST', '/users'),
      EdgeType.CALLS,
    )
    expect(graph.hasEdge(post)).toBe(true)
    expect((graph.getEdgeAttributes(post) as GraphEdge).evidence?.method).toBe('POST')

    const health = extractedEdgeId(
      clientFile,
      routeId('api-server', 'GET', '/health'),
      EdgeType.CALLS,
    )
    expect(graph.hasEdge(health)).toBe(true)
    expect((graph.getEdgeAttributes(health) as GraphEdge).evidence?.method).toBe('GET')
  })

  it('is idempotent — a second pass adds no nodes or edges', async () => {
    const graph = getGraph()
    const first = await extractFromDirectory(graph, FIXTURES)
    const second = await extractFromDirectory(graph, FIXTURES)
    expect(second.nodesAdded).toBe(0)
    expect(second.edgesAdded).toBe(0)
    expect(first.nodesAdded).toBeGreaterThan(0)
  })
})

// The fusion key for a Next.js route is the normalized template: a Next span
// names its route in bracket syntax (`/api/products/[productId]`), the declared
// RouteNode in `:param` (`/api/products/:productId`). They fuse only if both
// reduce to the same key. `isDynamicSegment` already treats a `[`-leading
// segment as dynamic, which covers all three Next forms — these lock that.
describe('normalizePathTemplate collapses Next.js bracket syntax (#1043)', () => {
  it('reduces a dynamic [param] to the same key as :param', () => {
    expect(normalizePathTemplate('/api/products/[productId]')).toBe('/api/products/:param')
    expect(normalizePathTemplate('/api/products/[productId]')).toBe(
      normalizePathTemplate('/api/products/:productId'),
    )
  })

  it('reduces a catch-all [...param] to :param', () => {
    expect(normalizePathTemplate('/api/files/[...slug]')).toBe('/api/files/:param')
    expect(normalizePathTemplate('/api/files/[...slug]')).toBe(
      normalizePathTemplate('/api/files/:slug'),
    )
  })

  it('reduces an optional-catch-all [[...param]] to :param', () => {
    expect(normalizePathTemplate('/api/files/[[...slug]]')).toBe('/api/files/:param')
    expect(normalizePathTemplate('/api/files/[[...slug]]')).toBe(
      normalizePathTemplate('/api/files/:slug'),
    )
  })

  it('collapses a multi-segment mix of Next brackets and colon params identically', () => {
    expect(normalizePathTemplate('/orgs/[orgId]/repos/[...path]')).toBe(
      normalizePathTemplate('/orgs/:orgId/repos/:path'),
    )
  })
})
