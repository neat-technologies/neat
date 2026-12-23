import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import http from 'node:http'
import { context, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { RPCType, setRPCMetadata, type RPCMetadata } from '@opentelemetry/core'
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express'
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
  it('keeps router mounts per trace, hands them over once, and stays bounded', () => {
    const m = new MountTemplates(2)
    m.record('t1', { 'express.type': 'router', 'http.route': '/api' })
    m.record('t1', { 'express.type': 'router', 'http.route': '/' })
    m.record(undefined, { 'express.type': 'router', 'http.route': '/x' })
    expect(m.take('t1')).toEqual({ mounts: new Set(['/api']), opaque: false })
    expect(m.take('t1')).toEqual({ mounts: new Set(), opaque: false })
    m.record('a', { 'express.type': 'router', 'http.route': '/a' })
    m.record('b', { 'express.type': 'router', 'http.route': '/b' })
    m.record('c', { 'express.type': 'router', 'http.route': '/c' })
    expect(m.size).toBe(2)
    expect(m.take('a').mounts.size).toBe(0)
  })

  it("records no request handler or middleware, and marks a mount it can't compare", () => {
    const m = new MountTemplates()
    m.record('t', { 'express.type': 'request_handler', 'http.route': '/:id' })
    m.record('t', { 'express.type': 'middleware', 'http.route': '/api' })
    m.record('t', { 'http.route': '/api' })
    expect(m.size).toBe(0)
    m.record('t', { 'express.type': 'router', 'http.route': '/^\\/api/' })
    m.record('t', { 'express.type': 'router', 'http.route': '/:lang' })
    expect(m.take('t')).toEqual({ mounts: new Set(['/:lang']), opaque: true })
  })
})

// The real @opentelemetry/instrumentation-express the preload bundles, patched
// onto a real express 4. The aliased package (express-4) isn't hooked by name,
// so it is patched through the instrumentation's own module definition. The
// server span stands in for the http instrumentation's: it carries the RPC
// metadata express writes the route to, and takes that route just before it ends.
const requireCjs = createRequire(import.meta.url)
/* eslint-disable @typescript-eslint/no-explicit-any */
describe('the real express instrumentation, with and without the check', () => {
  const express = requireCjs('express-4')
  const instrumentation = new ExpressInstrumentation()
  let definition: any
  beforeAll(() => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
    definition = (instrumentation as any).init()[0]
    definition.patch(express)
  })
  afterAll(() => definition.unpatch(express))

  async function serve(
    build: (app: any) => void,
    method: string,
    target: string,
    withNeat: boolean,
  ): Promise<Record<string, unknown>> {
    const seen: Array<{ kind: number; attributes: Record<string, unknown> }> = []
    const exporter = {
      export(spans: Array<{ kind: number; attributes: Record<string, unknown> }>, cb: (r: { code: number }) => void) {
        for (const sp of spans) seen.push({ kind: sp.kind, attributes: { ...sp.attributes } })
        cb({ code: 0 })
      },
      shutdown: async () => {},
    }
    const provider = new tracing.BasicTracerProvider({ spanProcessors: [new tracing.SimpleSpanProcessor(exporter as never)] } as never)
    if (withNeat) expect(addSpanProcessorFirst(new NeatQueryStripSpanProcessor({ path: false }), { getTracerProvider: () => provider })).toBe(true)
    instrumentation.setTracerProvider(provider)
    const tracer = provider.getTracer('http-stand-in')
    const app = express()
    build(app)
    const server = http.createServer((rq, rs) => {
      const span = tracer.startSpan(`${rq.method}`, { kind: 1, attributes: { 'http.method': rq.method!, 'http.target': rq.url! } })
      const rpc: RPCMetadata = { type: RPCType.HTTP, span }
      rs.on('finish', () => {
        if (rpc.route) span.setAttribute('http.route', rpc.route)
        span.end()
      })
      context.with(setRPCMetadata(trace.setSpan(context.active(), span), rpc), () => app(rq, rs))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    try {
      await fetch(`http://127.0.0.1:${(server.address() as any).port}${target}`, { method })
      await new Promise((r) => setTimeout(r, 50))
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
    return seen.find((s) => s.kind === 1)!.attributes
  }

  const ok = (_req: any, res: any) => res.send('ok')
  const group = (...routers: any[]) => routers.reduce((r, x) => r.use(x), express.Router())
  const tags = () => express.Router().get('/tags', ok)

  // Both cases below are what a wrong restore looked like: the route described
  // the path's shape, so ingest would have believed it.
  it('drops the route when the real mount is a regex and another mount would fit', async () => {
    const build = (app: any) => {
      app.use('/:lang', express.Router().get('/nothing', ok))
      app.use(/^\/api/, group(tags(), express.Router().get('/users', ok)))
    }
    expect((await serve(build, 'GET', '/api/users', false))['http.route']).toBe('/users')
    const after = await serve(build, 'GET', '/api/users', true)
    expect(after['http.route']).toBeUndefined()
    expect(after['http.target']).toBe('/api/users')
  })

  it("never joins a request handler's route to itself, under a regex or an optional mount", async () => {
    for (const mount of [/^\/api/, '/:v?']) {
      const build = (app: any) => app.use(mount, group(tags(), express.Router().get('/:id', ok)))
      expect((await serve(build, 'GET', '/api/5', false))['http.route']).toBe('/:id')
      const after = await serve(build, 'GET', '/api/5', true)
      expect(after['http.route']).toBeUndefined()
      expect(after['http.target']).toBe('/api/5')
    }
  })

  it('restores the prefix a plain mount lost, and leaves a 404 with no route', async () => {
    const build = (app: any) => {
      app.use(express.Router().use('/api', group(tags(), express.Router().get('/articles', ok).get('/:id', ok))))
      app.get('/', ok)
    }
    expect((await serve(build, 'GET', '/api/articles', false))['http.route']).toBe('/articles')
    expect((await serve(build, 'GET', '/api/articles', true))['http.route']).toBe('/api/articles')
    expect((await serve(build, 'GET', '/api/5', true))['http.route']).toBe('/api/:id')
    expect((await serve(build, 'GET', '/api/no/such', false))['http.route']).toBe('/')
    expect((await serve(build, 'GET', '/api/no/such', true))['http.route']).toBeUndefined()
    expect((await serve(build, 'GET', '/', true))['http.route']).toBe('/')
  })
})
