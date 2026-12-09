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
import { tracingDisabled, addSpanProcessor, addSpanProcessorFirst } from '../src/wire.js'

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

  // An exporter that copies each span's attributes when it exports, as the
  // OTLP exporter does when it serialises. A later mutation can't reach the copy.
  function copyingExporter(seen: Array<Record<string, unknown>>) {
    return {
      export(spans: Array<{ attributes: Record<string, unknown> }>, cb: (r: { code: number }) => void) {
        for (const sp of spans) seen.push(JSON.parse(JSON.stringify(sp.attributes)))
        cb({ code: 0 })
      },
      shutdown: async () => {},
    }
  }

  // A batch processor serialises the span that fills a batch inside its own
  // onEnd; a Simple processor stands in for that worst case.
  async function exportLateAttribute(add: typeof addSpanProcessorFirst) {
    const seen: Array<Record<string, unknown>> = []
    const provider = new tracing.BasicTracerProvider({
      spanProcessors: [new tracing.SimpleSpanProcessor(copyingExporter(seen) as never)],
    } as never)
    const placed = add(new NeatQueryStripSpanProcessor(), { getTracerProvider: () => provider })
    const span = provider.getTracer('t').startSpan('GET', { kind: 1 })
    span.setAttribute('http.target', '/p?email=late@example.com')
    span.setAttribute('http.client_ip', '203.0.113.7')
    span.end()
    await provider.forceFlush()
    return { placed, exported: seen[0] }
  }

  it('catches an attribute set after start when it runs ahead of the exporter', async () => {
    const { placed, exported } = await exportLateAttribute(addSpanProcessorFirst)
    expect(placed).toBe(true)
    expect(exported).toEqual({ 'http.target': '/p' })
  })

  it('misses that attribute when appended after the exporter (why the order matters)', async () => {
    const { exported } = await exportLateAttribute(addSpanProcessor)
    expect(exported).toMatchObject({ 'http.target': '/p?email=late@example.com' })
  })

  it('reports false when the provider keeps no processor list', () => {
    const added: unknown[] = []
    const host = { addSpanProcessor: (p: unknown) => added.push(p) }
    expect(addSpanProcessorFirst({}, { getTracerProvider: () => host })).toBe(false)
    expect(added).toHaveLength(1)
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

async function exportedSpans(entry: string, extraEnv: Record<string, string>): Promise<WireSpan[]> {
  const spans: WireSpan[] = []
  sink = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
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
    expect(all).not.toContain('someone@example.com')
    expect(all).not.toContain('private-term')
    expect(all).not.toContain('url.query')
    // The path survives, so route joins and peer resolution are untouched.
    const client = spans.find((s) => s.kind === 3 && attr(s, 'http.url'))
    expect(attr(client!, 'http.url')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/rest\/v1\/users$/)
    const fetchSpan = spans.find((s) => s.kind === 3 && attr(s, 'url.full'))
    expect(attr(fetchSpan!, 'url.full')).toMatch(/\/search$/)
    const servers = spans.filter((s) => s.kind === 2)
    expect(servers.map((s) => attr(s, 'http.target')).sort()).toEqual(['/rest/v1/users', '/search'])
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
    expect(JSON.stringify(spans)).toContain('email=eq.someone@example.com')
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

describe('addSpanProcessor', () => {
  it('adds to the started provider behind the global proxy', async () => {
    const { addSpanProcessor } = await import('../src/wire.js')
    const added: unknown[] = []
    const provider = { getDelegate: () => ({ addSpanProcessor: (p: unknown) => added.push(p) }) }
    const p = {}
    expect(addSpanProcessor(p, { getTracerProvider: () => provider })).toBe(true)
    expect(added).toEqual([p])
  })

  it('returns false and does nothing when no SDK provider is started', async () => {
    const { addSpanProcessor } = await import('../src/wire.js')
    // The API's own proxy over its no-op provider: what an app sees without the preload.
    expect(addSpanProcessor({})).toBe(false)
  })
})
