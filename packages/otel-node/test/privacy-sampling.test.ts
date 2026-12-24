import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import { spawn, execSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { tracing } from '@opentelemetry/sdk-node'
import {
  NeatQueryStripSpanProcessor,
  stripQuery,
  stripQueryAttributes,
  stripQueryEnabled,
  stripClientAttributes,
  stripClientEnabled,
} from '../src/privacy.js'
import { tracingDisabled } from '../src/wire.js'

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))
const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url))

beforeAll(() => {
  if (!existsSync(path.join(PKG_ROOT, 'dist', 'index.cjs'))) {
    execSync('npm run build', { cwd: PKG_ROOT, stdio: 'ignore' })
  }
}, 60000)

describe('stripQuery', () => {
  it('cuts the query and fragment and keeps the rest', () => {
    expect(stripQuery('https://x.supabase.co/rest/v1/users?email=eq.a@b.c')).toBe('https://x.supabase.co/rest/v1/users')
    expect(stripQuery('/search?q=1#f')).toBe('/search')
    expect(stripQuery('/a#f?x')).toBe('/a')
    expect(stripQuery('/plain')).toBe('/plain')
  })

  it('trims url.full, http.url and http.target, and drops url.query', () => {
    const attrs: Record<string, unknown> = {
      'url.full': 'http://h/p?a=1',
      'http.url': 'http://h/p?a=1',
      'http.target': '/p?a=1',
      'url.query': '?a=1',
      'url.path': '/p',
      'http.method': 'GET',
    }
    expect(stripQueryAttributes(attrs)).toBe(true)
    expect(attrs).toEqual({
      'url.full': 'http://h/p',
      'http.url': 'http://h/p',
      'http.target': '/p',
      'url.path': '/p',
      'http.method': 'GET',
    })
  })

  it('is on unless switched off', () => {
    expect(stripQueryEnabled({})).toBe(true)
    expect(stripQueryEnabled({ NEAT_OTEL_STRIP_QUERY: '1' })).toBe(true)
    for (const off of ['0', 'false', 'off', 'no', 'FALSE']) {
      expect(stripQueryEnabled({ NEAT_OTEL_STRIP_QUERY: off })).toBe(false)
    }
  })
})

describe('stripClientAttributes', () => {
  it("drops the end user's address and user agent and keeps the rest", () => {
    const attrs: Record<string, unknown> = {
      'http.client_ip': '203.0.113.7',
      'client.address': '203.0.113.7',
      'net.peer.ip': '10.0.0.1',
      'network.peer.address': '10.0.0.1',
      'http.user_agent': 'Mozilla/5.0',
      'user_agent.original': 'Mozilla/5.0',
      'http.route': '/learners/:id',
      'http.method': 'GET',
    }
    expect(stripClientAttributes(attrs)).toBe(true)
    expect(attrs).toEqual({ 'http.route': '/learners/:id', 'http.method': 'GET' })
  })

  it('only touches server spans', () => {
    const client = { kind: 2, attributes: { 'network.peer.address': '10.0.0.9', 'url.full': 'http://h/p?x=1' } }
    const server = { kind: 1, attributes: { 'network.peer.address': '203.0.113.7', 'http.target': '/p?x=1' } }
    const p = new NeatQueryStripSpanProcessor()
    p.onStart(client)
    p.onStart(server)
    expect(client.attributes).toEqual({ 'network.peer.address': '10.0.0.9', 'url.full': 'http://h/p' })
    expect(server.attributes).toEqual({ 'http.target': '/p' })
  })

  it('is on unless switched off, separately from the query strip', () => {
    expect(stripClientEnabled({})).toBe(true)
    expect(stripClientEnabled({ NEAT_OTEL_STRIP_QUERY: '0' })).toBe(true)
    expect(stripClientEnabled({ NEAT_OTEL_STRIP_CLIENT: '0' })).toBe(false)
    const span = { kind: 1, attributes: { 'http.client_ip': '203.0.113.7', 'http.target': '/p?x=1' } }
    new NeatQueryStripSpanProcessor({ query: true, client: false }).onStart(span)
    expect(span.attributes).toEqual({ 'http.client_ip': '203.0.113.7', 'http.target': '/p' })
  })
})

describe('tracingDisabled', () => {
  it('reads NEAT_OTEL_DISABLED and OTEL_SDK_DISABLED', () => {
    expect(tracingDisabled({})).toBe(false)
    expect(tracingDisabled({ NEAT_OTEL_DISABLED: '0' })).toBe(false)
    expect(tracingDisabled({ NEAT_OTEL_DISABLED: '1' })).toBe(true)
    expect(tracingDisabled({ OTEL_SDK_DISABLED: 'true' })).toBe(true)
  })
})

describe('NeatQueryStripSpanProcessor with an in-memory exporter', () => {
  it('strips before a Simple exporter that runs ahead of it in onEnd', async () => {
    const exporter = new tracing.InMemorySpanExporter()
    // The exporter's processor goes first: the worst order for this processor,
    // since a Simple processor exports inside its own onEnd.
    const provider = new tracing.BasicTracerProvider({
      spanProcessors: [new tracing.SimpleSpanProcessor(exporter), new NeatQueryStripSpanProcessor() as never],
    } as never)
    const tracer = provider.getTracer('t')
    const span = tracer.startSpan('GET', { attributes: { 'url.full': 'http://h/p?email=x', 'url.query': '?email=x' } })
    span.end()
    await provider.forceFlush()
    const [out] = exporter.getFinishedSpans()
    // Copy the attributes so a later mutation of the live span can't pass this.
    const snapshot = JSON.parse(JSON.stringify(out!.attributes))
    expect(snapshot).toEqual({ 'url.full': 'http://h/p' })
  })
})

// Runs a fixture under the real preload, exporting OTLP/JSON to a local sink,
// and returns every span the sink received, as the wire carried it.
interface WireSpan {
  name: string
  kind: number
  attributes: Array<{ key: string; value: Record<string, unknown> }>
}
let sink: Server | undefined
afterEach(() => new Promise<void>((r) => (sink ? sink.close(() => r()) : r())))

// Every request body the sink received in the last exportedSpans run, raw.
let lastBodies: string[] = []

async function exportedSpans(entry: string, extraEnv: Record<string, string>): Promise<WireSpan[]> {
  const spans: WireSpan[] = []
  lastBodies = []
  sink = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      lastBodies.push(body)
      try {
        const json = JSON.parse(body) as {
          resourceSpans?: Array<{ scopeSpans?: Array<{ spans?: WireSpan[] }> }>
        }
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
    env: {
      ...process.env,
      OTEL_SERVICE_NAME: 'neat-privacy-test',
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

describe('the preload strips query strings from exported HTTP spans', () => {
  it('removes them from http client, fetch (undici) client and server spans by default', async () => {
    const spans = await exportedSpans('query-app.cjs', {})
    const all = JSON.stringify(spans)
    expect(spans.length).toBeGreaterThanOrEqual(4)
    expect(all).not.toContain('someone')
    expect(all).not.toContain('private-term')
    expect(all).not.toContain('url.query')
    // The path survives, so route joins and peer resolution are untouched.
    // Both clients (http and fetch) name the URL in url.full on the stable semconv.
    const clients = spans.filter((s) => s.kind === 3).map((s) => attr(s, 'url.full')).sort()
    expect(clients).toHaveLength(2)
    expect(clients[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/rest\/v1\/users$/)
    expect(clients[1]).toMatch(/\/search$/)
    const servers = spans.filter((s) => s.kind === 2)
    expect(servers.map((s) => attr(s, 'url.path')).sort()).toEqual(['/rest/v1/users', '/search'])
    // The end user's address and user agent are gone from server spans. (The
    // client span still records the user agent the caller itself sent.)
    expect(all).not.toContain('203.0.113.7')
    for (const s of servers) {
      for (const k of ['http.client_ip', 'net.peer.ip', 'http.user_agent', 'client.address', 'user_agent.original']) {
        expect(attr(s, k)).toBeUndefined()
      }
    }
  }, 60000)

  it('keeps the client details when NEAT_OTEL_STRIP_CLIENT=0', async () => {
    const spans = await exportedSpans('query-app.cjs', { NEAT_OTEL_STRIP_CLIENT: '0' })
    const all = JSON.stringify(spans)
    expect(all).toContain('203.0.113.7')
    expect(all).not.toContain('someone@example.com')
  }, 60000)

  it('sends nothing, and the app still runs, when NEAT_OTEL_DISABLED=1', async () => {
    const spans = await exportedSpans('query-app.cjs', { NEAT_OTEL_DISABLED: '1' })
    expect(spans).toEqual([])
  }, 60000)

  it('keeps them when NEAT_OTEL_STRIP_QUERY=0', async () => {
    const spans = await exportedSpans('query-app.cjs', { NEAT_OTEL_STRIP_QUERY: '0' })
    // The http client instrumentation percent-encodes the query on the new line.
    expect(JSON.stringify(spans)).toMatch(/email=eq\.someone(@|%40)example\.com/)
  }, 60000)
})

// The guard against the next instrumentation that puts a query string or a
// bound value somewhere new: drive every bundled instrumentation that runs here
// with a canary in each query string and bound parameter, and check that no
// exported OTLP body carries it, whatever key or span kind it landed on (#2372).
describe('no canary from a query string or a bound parameter is ever exported', () => {
  it('holds across http, fetch, express, fastify, pg, postgres.js and ioredis', async () => {
    const canary = 'neatcanary' + Math.random().toString(36).slice(2, 10)
    const spans = await exportedSpans('canary-app.cjs', { NEAT_CANARY: canary })
    const scopes = new Set<string>()
    for (const b of lastBodies) {
      try {
        const json = JSON.parse(b) as { resourceSpans?: Array<{ scopeSpans?: Array<{ scope?: { name?: string } }> }> }
        for (const rs of json.resourceSpans ?? []) for (const ss of rs.scopeSpans ?? []) scopes.add(ss.scope?.name ?? '')
      } catch {
        // not a trace payload
      }
    }
    // Each instrumentation the fixture drives exported at least one span, so
    // the absence below means something.
    for (const scope of [
      '@opentelemetry/instrumentation-http',
      '@opentelemetry/instrumentation-undici',
      '@opentelemetry/instrumentation-express',
      '@fastify/otel',
      '@opentelemetry/instrumentation-pg',
      '@neat.is/instrumentation-postgres-js',
      '@opentelemetry/instrumentation-ioredis',
    ]) {
      expect([...scopes]).toContain(scope)
    }
    expect(spans.length).toBeGreaterThan(0)
    for (const b of lastBodies) expect(b).not.toContain(canary)
  }, 60000)

  it('does reach the export with the strips off, so the run above exercises them', async () => {
    const canary = 'neatcanary' + Math.random().toString(36).slice(2, 10)
    await exportedSpans('canary-app.cjs', {
      NEAT_CANARY: canary,
      NEAT_OTEL_STRIP_QUERY: '0',
      NEAT_OTEL_STRIP_PATH: '0',
      NEAT_OTEL_STRIP_REDIS: '0',
    })
    expect(lastBodies.join('\n')).toContain(canary)
  }, 60000)
})

describe('the preload honours OTEL_TRACES_SAMPLER', () => {
  // 20 root requests, each a CLIENT span with a SERVER child: 40 spans unsampled.
  it('exports everything with no sampler set', async () => {
    const spans = await exportedSpans('sampled-app.cjs', {})
    expect(spans.length).toBe(40)
  }, 60000)

  it('exports nothing at parentbased_traceidratio with ratio 0', async () => {
    const spans = await exportedSpans('sampled-app.cjs', {
      OTEL_TRACES_SAMPLER: 'parentbased_traceidratio',
      OTEL_TRACES_SAMPLER_ARG: '0',
    })
    expect(spans.length).toBe(0)
  }, 60000)

  it('exports everything at parentbased_traceidratio with ratio 1', async () => {
    const spans = await exportedSpans('sampled-app.cjs', {
      OTEL_TRACES_SAMPLER: 'parentbased_traceidratio',
      OTEL_TRACES_SAMPLER_ARG: '1',
    })
    expect(spans.length).toBe(40)
  }, 60000)

  it('samples a fraction, and keeps each trace whole, at ratio 0.5', async () => {
    const spans = await exportedSpans('sampled-app.cjs', {
      OTEL_TRACES_SAMPLER: 'parentbased_traceidratio',
      OTEL_TRACES_SAMPLER_ARG: '0.5',
    })
    // Parent-based: a sampled root brings its server child along, so the count
    // is even. Random per trace id; 20 draws at 0.5 land strictly inside (0, 40)
    // except with probability 2 * 0.5^20.
    expect(spans.length % 2).toBe(0)
    expect(spans.length).toBeGreaterThan(0)
    expect(spans.length).toBeLessThan(40)
  }, 60000)
})
