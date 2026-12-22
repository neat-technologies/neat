import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { context, trace } from '@opentelemetry/api'
import { tracing } from '@opentelemetry/sdk-node'
import { honestServerRoute, isPlainTemplate, MountTemplates, templateDescribesPath } from '../src/route.js'
import { NeatQueryStripSpanProcessor } from '../src/privacy.js'
import { addSpanProcessorFirst } from '../src/wire.js'

// #2271. The Express instrumentation's http.route, checked against the request
// the span served. The replay below uses spans captured from a real express 4
// app with the preload attached (fixtures/express4-mounted-routers.app.cjs).

interface Captured {
  scope: string
  traceId: string
  kind: number // OTLP: 1 internal, 2 server
  name: string
  attributes: Record<string, unknown>
}
const CAPTURED = JSON.parse(
  readFileSync(new URL('./fixtures/express4-mounted-routers.spans.json', import.meta.url), 'utf8'),
) as Captured[]

describe('the captured spans show the two wrong routes', () => {
  const servers = CAPTURED.filter((s) => s.kind === 2)
  const routeOf = (target: string, method = 'GET') =>
    servers.find((s) => s.attributes['http.target'] === target && s.attributes['http.method'] === method)?.attributes['http.route']

  it('a router mounted after a sibling loses the /api prefix; the first one keeps it', () => {
    expect(routeOf('/api/tags')).toBe('/api/tags')
    expect(routeOf('/api/articles')).toBe('/articles')
    expect(routeOf('/api/users/login', 'POST')).toBe('/users/login')
  })

  it('a request no route matched carries the root route', () => {
    expect(routeOf('/api/nope')).toBe('/')
    expect(routeOf('/api')).toBe('/')
  })
})

// Replays each captured request through a real tracer provider with NEAT's
// processor ahead of the exporter: the server span starts without its route,
// the framework spans start under it carrying theirs, and the route lands on
// the server span just before it ends, as the http instrumentation sets it.
async function replay(): Promise<Array<Record<string, unknown>>> {
  const seen: Array<Record<string, unknown>> = []
  const exporter = {
    export(spans: Array<{ kind: number; attributes: Record<string, unknown> }>, cb: (r: { code: number }) => void) {
      for (const sp of spans) if (sp.kind === 1) seen.push(JSON.parse(JSON.stringify(sp.attributes)))
      cb({ code: 0 })
    },
    shutdown: async () => {},
  }
  const provider = new tracing.BasicTracerProvider({ spanProcessors: [new tracing.SimpleSpanProcessor(exporter as never)] } as never)
  expect(addSpanProcessorFirst(new NeatQueryStripSpanProcessor(), { getTracerProvider: () => provider })).toBe(true)
  const tracer = provider.getTracer('replay')
  const traces = [...new Set(CAPTURED.map((s) => s.traceId))]
  for (const id of traces) {
    const spans = CAPTURED.filter((s) => s.traceId === id)
    const server = spans.find((s) => s.kind === 2)!
    const { 'http.route': route, ...startAttrs } = server.attributes
    const serverSpan = tracer.startSpan(server.name, { kind: 1, attributes: startAttrs as never })
    const ctx = trace.setSpan(context.active(), serverSpan)
    for (const s of spans.filter((x) => x.kind === 1)) tracer.startSpan(s.name, { kind: 0, attributes: s.attributes as never }, ctx).end()
    if (route !== undefined) serverSpan.setAttribute('http.route', route as string)
    serverSpan.end()
  }
  await provider.forceFlush()
  return seen
}

describe('the preload, replaying the captured express 4 requests', () => {
  it('exports every routed request under its full mounted template', async () => {
    const seen = await replay()
    const routes = seen.map((a) => `${a['http.method']} ${a['http.route'] ?? '(none)'}`)
    expect(routes).toEqual([
      'GET /api/tags',
      'GET /api/articles',
      'GET /api/articles/feed',
      'GET /api/articles/:slug',
      'GET /api/user',
      'GET (none)',
      'GET (none)',
      'GET /',
      'POST /api/articles',
      'POST /api/users/login',
    ])
    // A routed request's path is still replaced by its template.
    const slug = seen.find((a) => a['http.route'] === '/api/articles/:slug')!
    expect(slug['http.target']).toBe('/api/articles/:slug')
    // A request no route matched keeps its concrete path, for ingest's path join.
    expect(seen.filter((a) => a['http.route'] === undefined).map((a) => a['http.target'])).toEqual(['/api/nope', '/api'])
  })
})

describe('honestServerRoute', () => {
  it('keeps a route that describes the path', () => {
    const attrs: Record<string, unknown> = { 'http.route': '/api/articles/:slug', 'http.target': '/api/articles/hello%20world?x=1' }
    expect(honestServerRoute(attrs, ['/api'])).toBe(false)
    expect(attrs['http.route']).toBe('/api/articles/:slug')
    // A path already templated is described by its own template.
    expect(honestServerRoute({ 'http.route': '/a/:b', 'http.target': '/a/:b' })).toBe(false)
    expect(honestServerRoute({ 'http.route': '/Users', 'url.path': '/users/' })).toBe(false)
    expect(honestServerRoute({ 'http.route': '/', 'url.full': 'http://h:1/?q=1' })).toBe(false)
  })

  it('joins a lost prefix only when exactly one mount fits, parameters and all', () => {
    const one: Record<string, unknown> = { 'http.route': '/users/:id', 'url.full': 'https://h/orgs/acme/users/7' }
    expect(honestServerRoute(one, ['/orgs/:org', '/orgs', '/'])).toBe(true)
    expect(one['http.route']).toBe('/orgs/:org/users/:id')
    // Two mounts that both fit the path: not guessed at.
    const two: Record<string, unknown> = { 'http.route': '/x', 'http.target': '/a/x' }
    expect(honestServerRoute(two, ['/a', '/:p'])).toBe(true)
    expect(two['http.route']).toBeUndefined()
  })

  it('drops a route that describes nothing, and never joins the root route', () => {
    const notFound: Record<string, unknown> = { 'http.route': '/', 'http.target': '/api' }
    expect(honestServerRoute(notFound, ['/api'])).toBe(true)
    expect(notFound).toEqual({ 'http.target': '/api' })
    const mountOnly: Record<string, unknown> = { 'http.route': '/api', 'http.target': '/api/nope' }
    expect(honestServerRoute(mountOnly, ['/api'])).toBe(true)
    expect(mountOnly['http.route']).toBeUndefined()
  })

  it('leaves what it cannot compare, and spans with no route or no path', () => {
    for (const route of ['/files/*', '/u/:id?', '/u/:id(\\d+)', '/v1/{*rest}', '/docs/[...slug]', 'relative']) {
      const attrs: Record<string, unknown> = { 'http.route': route, 'http.target': '/something/else/entirely' }
      expect(honestServerRoute(attrs, ['/api'])).toBe(false)
      expect(attrs['http.route']).toBe(route)
    }
    expect(honestServerRoute({ 'http.target': '/a' })).toBe(false)
    expect(honestServerRoute({ 'http.route': '/a' })).toBe(false)
    expect(honestServerRoute(undefined)).toBe(false)
  })

  it('reads the template shapes ingest reads', () => {
    expect(isPlainTemplate('/a/{id}/<int:n>/[slug]/:x')).toBe(true)
    expect(templateDescribesPath('/a/{id}/<int:n>/[slug]/:x', '/A/1/2/s/x')).toBe(true)
    expect(templateDescribesPath('/a/b', '/a')).toBe(false)
  })
})

describe('MountTemplates', () => {
  it('keeps mount templates per trace, hands them over once, and stays bounded', () => {
    const m = new MountTemplates(2)
    m.record('t1', '/api')
    m.record('t1', '/')
    m.record('t1', 7)
    m.record(undefined, '/api')
    expect([...m.take('t1')]).toEqual(['/api'])
    expect(m.take('t1').size).toBe(0)
    m.record('a', '/a')
    m.record('b', '/b')
    m.record('c', '/c')
    expect(m.size).toBe(2)
    expect(m.take('a').size).toBe(0)
  })
})
