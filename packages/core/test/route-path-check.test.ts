import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { resetGraph, getGraph } from '../src/graph.js'
import { parseOtlpRequest, type OtlpTracesRequest } from '../src/otel.js'
import { handleSpan, type IngestContext } from '../src/ingest.js'
import { upsertRouteNode } from '../src/extract/route-node.js'
import { templateProducesPath } from '../src/identity/route.js'
import { EdgeType, GraphEdgeSchema, NodeType, observedEdgeId, routeId, serviceId, type GraphEdge, type RouteNode } from '@neat.is/types'

// #2271, otel-ingest.md: a serving span's route template that can't produce the
// span's own request path is set aside, the span joins by its path, and the edge
// it lands on carries routeUnverified. The span attributes are the ones the
// Express instrumentation bundled with @neat.is/otel-node (0.47.1) exported for a
// real express 4.18 app with its routers mounted under `/api`, captured with the
// path strip off (packages/otel-node/test/fixtures/express4-mounted-routers.*).

const SERVICE = 'realworld'

let dir: string
let ctx: IngestContext

beforeEach(async () => {
  resetGraph()
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-route-path-'))
  ctx = { graph: getGraph(), errorsPath: path.join(dir, 'errors.ndjson') }
  for (const [method, template] of [
    ['GET', '/api/articles'],
    ['GET', '/api/articles/feed'],
    ['GET', '/api/articles/:slug'],
    ['POST', '/api/users/login'],
    ['GET', '/'],
  ] as const) {
    upsertRouteNode(getGraph(), {
      id: routeId(SERVICE, method, template),
      type: NodeType.RouteNode,
      name: `${method} ${template}`,
      service: SERVICE,
      method,
      pathTemplate: template,
      path: 'src/app/routes/routes.ts',
      discoveredVia: 'static',
    } as RouteNode)
  }
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

let spanSeq = 0
// The server span exactly as captured: legacy http.* semconv, the concrete path
// in http.target and http.url, the route the express instrumentation computed.
function capturedServerSpan(method: string, target: string, route: string, status: number): OtlpTracesRequest {
  spanSeq++
  const attrs: Record<string, string | number> = {
    'http.url': `http://127.0.0.1:4398${target}`,
    'http.host': '127.0.0.1:4398',
    'net.host.name': '127.0.0.1',
    'http.method': method,
    'http.scheme': 'http',
    'http.target': target,
    'http.flavor': '1.1',
    'net.transport': 'ip_tcp',
    'net.host.ip': '::ffff:127.0.0.1',
    'net.host.port': 4398,
    'http.status_code': status,
    'http.status_text': status === 200 ? 'OK' : 'NOT FOUND',
    'http.route': route,
  }
  return {
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: SERVICE } }] },
        scopeSpans: [
          {
            scope: { name: '@opentelemetry/instrumentation-http' },
            spans: [
              {
                traceId: 'aabbccddeeff00112233445566778899',
                spanId: spanSeq.toString(16).padStart(16, '0'),
                name: `${method} ${route}`,
                kind: 2,
                startTimeUnixNano: '1000000000000000000',
                endTimeUnixNano: '1000000000050000000',
                attributes: Object.entries(attrs).map(([key, value]) =>
                  typeof value === 'number' ? { key, value: { intValue: String(value) } } : { key, value: { stringValue: value } },
                ),
                status: { code: 0 },
              },
            ],
          },
        ],
      },
    ],
  }
}

async function serve(method: string, target: string, route: string, status = 200): Promise<void> {
  for (const span of parseOtlpRequest(capturedServerSpan(method, target, route, status))) await handleSpan(ctx, span)
}

const edgeTo = (method: string, template: string): GraphEdge | undefined => {
  const id = observedEdgeId(serviceId(SERVICE), routeId(SERVICE, method, template), EdgeType.CONTAINS)
  return getGraph().hasEdge(id) ? (getGraph().getEdgeAttributes(id) as GraphEdge) : undefined
}
const routeIds = () => getGraph().filterNodes((_id, a) => (a as { type?: string }).type === NodeType.RouteNode).sort()

describe('a route that cannot produce its own path', () => {
  it('loses to the path: /articles served at /api/articles lands on the declared route, marked unverified', async () => {
    const before = routeIds()
    await serve('GET', '/api/articles', '/articles')
    const edge = edgeTo('GET', '/api/articles')
    expect(edge?.routeUnverified).toBe(true)
    expect(GraphEdgeSchema.safeParse(edge).success).toBe(true)
    // The wrong template mints nothing.
    expect(routeIds()).toEqual(before)
  })

  it('a 404 carrying the middleware path joins nothing, and never the declared GET /', async () => {
    const before = routeIds()
    await serve('GET', '/api/nope', '/', 404)
    expect(edgeTo('GET', '/')).toBeUndefined()
    expect(routeIds()).toEqual(before)
  })

  it('a path two declared routes could serve joins neither', async () => {
    // /articles/feed loses its prefix; by path, /api/articles/feed and /api/articles/:slug both match.
    await serve('GET', '/api/articles/feed', '/articles/feed')
    expect(edgeTo('GET', '/api/articles/feed')).toBeUndefined()
    expect(edgeTo('GET', '/api/articles/:slug')).toBeUndefined()
  })
})

describe('a route that produces its own path', () => {
  it('still wins over the path, unmarked', async () => {
    // By path alone this would be ambiguous (feed and :slug); the template decides.
    await serve('GET', '/api/articles/feed', '/api/articles/:slug')
    const edge = edgeTo('GET', '/api/articles/:slug')
    expect(edge).toBeDefined()
    expect(edge?.routeUnverified).toBeUndefined()
    await serve('POST', '/api/users/login', '/api/users/login')
    expect(edgeTo('POST', '/api/users/login')?.routeUnverified).toBeUndefined()
  })

  it('clears the mark a previous unverified span left on the same edge', async () => {
    await serve('GET', '/api/articles', '/articles')
    expect(edgeTo('GET', '/api/articles')?.routeUnverified).toBe(true)
    await serve('GET', '/api/articles', '/api/articles')
    expect(edgeTo('GET', '/api/articles')?.routeUnverified).toBeUndefined()
  })

  it('a span whose path is already templated by the preload still matches', async () => {
    await serve('GET', '/api/articles/:slug', '/api/articles/:slug')
    expect(edgeTo('GET', '/api/articles/:slug')?.routeUnverified).toBeUndefined()
  })
})

describe('templateProducesPath', () => {
  it('matches a parameter to exactly one non-empty segment, a literal without case, ignoring a trailing slash', () => {
    expect(templateProducesPath('/api/articles/:slug', '/API/Articles/dragon/')).toBe(true)
    expect(templateProducesPath('/a/{id}/<int:n>/[slug]', '/a/1/2/s')).toBe(true)
    expect(templateProducesPath('/a/:id', '/a')).toBe(false)
    expect(templateProducesPath('/a/:id', '/a//')).toBe(false)
    expect(templateProducesPath('/articles', '/api/articles')).toBe(false)
    expect(templateProducesPath('/', '/api/nope')).toBe(false)
    expect(templateProducesPath('/', '/')).toBe(true)
  })

  it('matches an optional parameter to zero or one segment', () => {
    expect(templateProducesPath('/u/:id?', '/u')).toBe(true)
    expect(templateProducesPath('/u/:id?', '/u/7')).toBe(true)
    expect(templateProducesPath('/u/:id?', '/u/7/8')).toBe(false)
    expect(templateProducesPath('/u/:id?/edit', '/u/edit')).toBe(true)
  })

  it('matches a wildcard to the rest of the path', () => {
    for (const t of ['/files/*', '/files/*rest', '/files/:rest*', '/files/{*rest}', '/files/[...slug]', '/files/[[...slug]]']) {
      expect(templateProducesPath(t, '/files/a/b/c')).toBe(true)
      expect(templateProducesPath(t, '/other/a')).toBe(false)
    }
  })

  it("doesn't judge a template it can't read, so that template still wins", () => {
    expect(templateProducesPath('/u/:id(\\d+)', '/x')).toBeUndefined()
    expect(templateProducesPath('/^\\/api/', '/x')).toBeUndefined()
    expect(templateProducesPath('/v1:batch', '/x')).toBeUndefined()
    expect(templateProducesPath('relative', '/x')).toBeUndefined()
  })

  it('believes a wrong route that still fits the path; only the preload catches that one', () => {
    expect(templateProducesPath('/:lang/users', '/api/users')).toBe(true)
  })
})
