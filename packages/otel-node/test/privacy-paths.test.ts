import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import { spawn, execSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { tracing } from '@opentelemetry/sdk-node'
import {
  NeatQueryStripSpanProcessor,
  stripClientAttributes,
  stripPathEnabled,
  stripPushPath,
  stripRedisArguments,
  stripRedisEnabled,
  templateServerPath,
} from '../src/privacy.js'
import { loadRedactor } from '../src/env.js'
import { addSpanProcessorFirst } from '../src/wire.js'

// #1978: what the query and client strips of #1966 left behind. Secrets in URL
// paths, Redis command arguments, and a hook for an app's own rules.

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))
const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url))

// Always rebuild: these tests run the preload from dist, and it must be this source.
beforeAll(() => {
  execSync('npm run build', { cwd: PKG_ROOT, stdio: 'ignore' })
}, 120000)

describe('templateServerPath', () => {
  it('replaces the concrete path with the route template once the route is known', () => {
    const attrs: Record<string, unknown> = {
      'http.route': '/v1/claims/:token',
      'http.target': '/v1/claims/abc123',
      'url.path': '/v1/claims/abc123',
      'http.url': 'http://api.example.com:8080/v1/claims/abc123',
      'url.full': 'https://api.example.com/v1/claims/abc123',
      'http.method': 'GET',
    }
    expect(templateServerPath(attrs)).toBe(true)
    expect(attrs).toEqual({
      'http.route': '/v1/claims/:token',
      'http.target': '/v1/claims/:token',
      'url.path': '/v1/claims/:token',
      'http.url': 'http://api.example.com:8080/v1/claims/:token',
      'url.full': 'https://api.example.com/v1/claims/:token',
      'http.method': 'GET',
    })
    // Running it again changes nothing.
    expect(templateServerPath(attrs)).toBe(false)
  })

  it('leaves a span with no route as it is, and adds no attribute', () => {
    const none = { 'http.target': '/v1/claims/abc123' }
    expect(templateServerPath(none)).toBe(false)
    expect(none).toEqual({ 'http.target': '/v1/claims/abc123' })
    for (const route of ['', 'claims', 7, null]) {
      const attrs: Record<string, unknown> = { 'http.route': route, 'url.path': '/v1/claims/abc123' }
      expect(templateServerPath(attrs)).toBe(false)
      expect(attrs['url.path']).toBe('/v1/claims/abc123')
    }
    const routeOnly: Record<string, unknown> = { 'http.route': '/a/:b' }
    templateServerPath(routeOnly)
    expect(routeOnly).toEqual({ 'http.route': '/a/:b' })
    expect(templateServerPath(undefined)).toBe(false)
  })
})

describe('stripPushPath', () => {
  it('drops the per-device path on calls to push services and keeps the host', () => {
    const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [
        { 'url.full': 'https://fcm.googleapis.com/fcm/send/device-token-123', 'server.address': 'fcm.googleapis.com' },
        { 'url.full': 'https://fcm.googleapis.com/', 'server.address': 'fcm.googleapis.com' },
      ],
      [
        { 'http.url': 'https://web.push.apple.com/QGuO-device', 'http.target': '/QGuO-device', 'net.peer.name': 'web.push.apple.com' },
        { 'http.url': 'https://web.push.apple.com/', 'http.target': '/', 'net.peer.name': 'web.push.apple.com' },
      ],
      // The host read from the URL alone, with a port.
      [{ 'url.full': 'https://updates.push.services.mozilla.com:443/wpush/v2/gAAA' }, { 'url.full': 'https://updates.push.services.mozilla.com:443/' }],
      [{ 'http.host': 'db5p.notify.windows.com:443', 'url.path': '/w/?token=AwY' }, { 'http.host': 'db5p.notify.windows.com:443', 'url.path': '/' }],
    ]
    for (const [attrs, want] of cases) {
      expect(stripPushPath(attrs)).toBe(true)
      expect(attrs).toEqual(want)
    }
  })

  it('touches no other host, including one that only looks like a push service', () => {
    for (const url of ['https://api.mapbox.com/directions/v5/driving/1,2', 'https://evil-fcm.googleapis.com.example.org/fcm/send/x', 'https://notfcm.googleapis.com/x', 'https://push.apple.com.example.org/x']) {
      const attrs = { 'url.full': url }
      expect(stripPushPath(attrs)).toBe(false)
      expect(attrs['url.full']).toBe(url)
    }
  })
})

describe('stripRedisArguments', () => {
  it('keeps the command name only, on either database convention', () => {
    const old: Record<string, unknown> = { 'db.system': 'redis', 'db.statement': 'EVALSHA 3f2a 9 bull:sms:wait {"to":"+447700900123","body":"hi"}' }
    expect(stripRedisArguments(old)).toBe(true)
    expect(old).toEqual({ 'db.system': 'redis', 'db.statement': 'EVALSHA' })
    const stable: Record<string, unknown> = { 'db.system.name': 'redis', 'db.query.text': 'get session:user-4411', 'db.operation.name': 'get' }
    expect(stripRedisArguments(stable)).toBe(true)
    expect(stable).toEqual({ 'db.system.name': 'redis', 'db.query.text': 'get', 'db.operation.name': 'get' })
    // A bare command is already clean, and a statement with no command name is dropped whole.
    expect(stripRedisArguments({ 'db.system': 'redis', 'db.statement': 'PING' })).toBe(false)
    const odd: Record<string, unknown> = { 'db.system': 'redis', 'db.statement': '{"to":"+447700900123"}' }
    stripRedisArguments(odd)
    expect(odd).toEqual({ 'db.system': 'redis' })
  })

  it('leaves SQL statements alone: NEAT reads tables and columns from them', () => {
    const sql = { 'db.system': 'postgresql', 'db.statement': 'select * from orders where id = $1' }
    expect(stripRedisArguments(sql)).toBe(false)
    expect(sql['db.statement']).toBe('select * from orders where id = $1')
    expect(stripRedisArguments({ 'db.statement': 'GET k' })).toBe(false)
  })
})

describe('the caller fields older tracers use', () => {
  it("drops peer.ipv4, peer.ipv6 and the caller's port from server spans", () => {
    const attrs: Record<string, unknown> = { 'peer.ipv4': '203.0.113.7', 'peer.ipv6': '2001:db8::1', 'net.peer.port': 51234, 'net.sock.peer.port': 51234, 'network.peer.port': 51234, 'client.port': 51234, 'server.port': 443 }
    expect(stripClientAttributes(attrs)).toBe(true)
    expect(attrs).toEqual({ 'server.port': 443 })
  })
})

describe('the switches', () => {
  it('are on unless switched off, each on its own', () => {
    expect(stripPathEnabled({})).toBe(true)
    expect(stripRedisEnabled({})).toBe(true)
    expect(stripPathEnabled({ NEAT_OTEL_STRIP_PATH: '0', NEAT_OTEL_STRIP_REDIS: '1' })).toBe(false)
    expect(stripRedisEnabled({ NEAT_OTEL_STRIP_PATH: '0' })).toBe(true)
    expect(stripRedisEnabled({ NEAT_OTEL_STRIP_REDIS: 'off' })).toBe(false)
  })

  it('apply by span kind: the route on server spans, push paths on client spans, Redis on any', () => {
    const p = new NeatQueryStripSpanProcessor()
    const server = { kind: 1, attributes: { 'http.route': '/c/:t', 'http.target': '/c/tok', 'url.full': 'https://fcm.googleapis.com/fcm/send/x' } as Record<string, unknown> }
    const client = { kind: 2, attributes: { 'http.route': '/c/:t', 'http.target': '/c/tok' } as Record<string, unknown> }
    const push = { kind: 2, attributes: { 'url.full': 'https://fcm.googleapis.com/fcm/send/x' } as Record<string, unknown> }
    const redis = { kind: 2, attributes: { 'db.system': 'redis', 'db.statement': 'DEL session:1' } as Record<string, unknown> }
    for (const s of [server, client, push, redis]) p.onEnd(s)
    expect(server.attributes['http.target']).toBe('/c/:t')
    expect(client.attributes['http.target']).toBe('/c/tok')
    expect(push.attributes['url.full']).toBe('https://fcm.googleapis.com/')
    expect(redis.attributes['db.statement']).toBe('DEL')

    const off = new NeatQueryStripSpanProcessor({ path: false, redis: false })
    const s2 = { kind: 1, attributes: { 'http.route': '/c/:t', 'http.target': '/c/tok?x=1' } as Record<string, unknown> }
    const r2 = { kind: 2, attributes: { 'db.system': 'redis', 'db.statement': 'DEL session:1' } as Record<string, unknown> }
    off.onEnd(s2)
    off.onEnd(r2)
    expect(s2.attributes['http.target']).toBe('/c/tok')
    expect(r2.attributes['db.statement']).toBe('DEL session:1')
  })

  it('templates a route set after the span started, before an exporter that copies as it exports', async () => {
    const seen: Array<Record<string, unknown>> = []
    const exporter = {
      export(spans: Array<{ attributes: Record<string, unknown> }>, cb: (r: { code: number }) => void) {
        for (const sp of spans) seen.push(JSON.parse(JSON.stringify(sp.attributes)))
        cb({ code: 0 })
      },
      shutdown: async () => {},
    }
    const provider = new tracing.BasicTracerProvider({ spanProcessors: [new tracing.SimpleSpanProcessor(exporter as never)] } as never)
    expect(addSpanProcessorFirst(new NeatQueryStripSpanProcessor(), { getTracerProvider: () => provider })).toBe(true)
    const span = provider.getTracer('t').startSpan('GET', { kind: 1, attributes: { 'http.target': '/v1/claims/secret-token' } })
    // The router sets the route when it matches, after the span has started.
    span.setAttribute('http.route', '/v1/claims/:token')
    span.end()
    await provider.forceFlush()
    expect(seen[0]).toEqual({ 'http.target': '/v1/claims/:token', 'http.route': '/v1/claims/:token' })
  })
})

describe('loadRedactor (NEAT_OTEL_REDACT_MODULE)', () => {
  it('is nothing when unset', () => {
    expect(loadRedactor(undefined, FIXTURES)).toBeUndefined()
    expect(loadRedactor('  ', FIXTURES)).toBeUndefined()
  })

  it('loads a function from a path and runs it at start and at end', () => {
    const warnings: string[] = []
    const r = loadRedactor('./redact-rules.cjs', FIXTURES, (m) => warnings.push(m))!
    expect(warnings).toEqual([])
    const span = { attributes: { 'http.target': '/storage/v1/object/sign/documents/passport-jane.pdf' } }
    r.onStart(span)
    expect(span.attributes['http.target']).toBe('/storage/v1/:object')
    span.attributes['http.target'] = '/storage/v1/object/documents/late.pdf'
    r.onEnd(span)
    expect(span.attributes['http.target']).toBe('/storage/v1/:object')
  })

  it('warns that nothing is redacted, and returns nothing, when the module will not load or exports the wrong thing', () => {
    for (const spec of ['./no-such-rules.cjs', './short.cjs']) {
      const warnings: string[] = []
      expect(loadRedactor(spec, FIXTURES, (m) => warnings.push(m))).toBeUndefined()
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('its redaction is NOT applied')
    }
  })

  it('never lets a throwing rule reach the app', () => {
    const r = loadRedactor(path.join(FIXTURES, 'redact-rules.cjs'), FIXTURES)!
    expect(() => r.onEnd(null)).not.toThrow()
  })
})

// The real preload, exporting OTLP/JSON to a local sink.
interface WireSpan { name: string; kind: number; attributes: Array<{ key: string; value: Record<string, unknown> }> }
let sink: Server | undefined
afterEach(() => new Promise<void>((r) => (sink ? sink.close(() => r()) : r())))

async function exportedSpans(entry: string, extraEnv: Record<string, string>): Promise<WireSpan[]> {
  const spans: WireSpan[] = []
  sink = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      try {
        const json = JSON.parse(body) as { resourceSpans?: Array<{ scopeSpans?: Array<{ spans?: WireSpan[] }> }> }
        for (const rs of json.resourceSpans ?? []) for (const ss of rs.scopeSpans ?? []) spans.push(...(ss.spans ?? []))
      } catch {
        // not a trace payload
      }
      res.end('{}')
    })
  })
  await new Promise<void>((r) => sink!.listen(0, '127.0.0.1', () => r()))
  const port = (sink.address() as { port: number }).port
  const child = spawn(process.execPath, ['--require', path.join(PKG_ROOT, 'register.cjs'), path.join(FIXTURES, entry)], {
    cwd: FIXTURES,
    env: {
      ...process.env,
      OTEL_SERVICE_NAME: 'neat-path-test',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${port}/v1/traces`,
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
      OTEL_BSP_SCHEDULE_DELAY: '100',
      OTEL_TRACES_EXPORTER: '',
      OTEL_LOG_LEVEL: 'error',
      ...extraEnv,
    },
    stdio: 'ignore',
  })
  await new Promise((r) => child.on('exit', r))
  return spans
}

const attr = (s: WireSpan, k: string) => s.attributes.find((a) => a.key === k)?.value.stringValue
const servers = (spans: WireSpan[]) => spans.filter((s) => s.kind === 2)

// Koa, because its instrumentation templates the route. Express 5 gets no `http.route` from the bundled
// instrumentation (0.47.1), so its server spans keep their path: that is a path NEAT can't template yet.
describe('the preload, on a real koa app with a token in its route', () => {
  it('exports the route template in place of the token on the server span, by default', async () => {
    const spans = await exportedSpans('path-app.cjs', {})
    const claim = servers(spans).find((s) => attr(s, 'http.route') === '/v1/claims/:token')
    expect(claim).toBeDefined()
    expect(attr(claim!, 'http.target')).toBe('/v1/claims/:token')
    expect(JSON.stringify(servers(spans))).not.toContain('secret-capability-token')
    // A path the router did not template is not NEAT's to guess: it is still there for the app's own rules.
    expect(JSON.stringify(servers(spans))).toContain('passport-jane.pdf')
  }, 60000)

  it('keeps the concrete path when NEAT_OTEL_STRIP_PATH=0', async () => {
    const spans = await exportedSpans('path-app.cjs', { NEAT_OTEL_STRIP_PATH: '0' })
    expect(JSON.stringify(servers(spans))).toContain('secret-capability-token')
  }, 60000)

  it("applies the app's own rules from NEAT_OTEL_REDACT_MODULE ahead of the exporter", async () => {
    const spans = await exportedSpans('path-app.cjs', { NEAT_OTEL_REDACT_MODULE: './redact-rules.cjs' })
    const all = JSON.stringify(spans)
    expect(all).not.toContain('passport-jane.pdf')
    expect(all).toContain('/storage/v1/:object')
    expect(JSON.stringify(servers(spans))).not.toContain('secret-capability-token')
  }, 60000)
})
