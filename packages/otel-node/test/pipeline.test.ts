import { describe, it, expect, afterEach, vi } from 'vitest'
import { createRequire } from 'node:module'
import { tracing } from '@opentelemetry/sdk-node'
import { NeatQueryStripSpanProcessor } from '../src/privacy.js'
import { NeatExportGate, exporterProcessorsFromEnv, otlpProtocol, traceExporterNames } from '../src/exporter.js'
import { addSpanProcessor, addSpanProcessorFirst, buildSpanProcessors, wire } from '../src/wire.js'

const req = createRequire(import.meta.url)

// An exporter that copies each span's attributes when it exports, as the OTLP
// exporter does when it serialises. A later mutation can't reach the copy.
function copyingExporter(seen: Array<Record<string, unknown>>) {
  return {
    export(spans: Array<{ attributes: Record<string, unknown> }>, cb: (r: { code: number }) => void) {
      for (const sp of spans) seen.push(JSON.parse(JSON.stringify(sp.attributes)))
      cb({ code: 0 })
    },
    shutdown: async () => {},
  }
}

// A Simple processor exports inside its own onEnd: the worst case a batch
// processor reaches when a span fills its batch.
function simple(seen: Array<Record<string, unknown>>) {
  return new tracing.SimpleSpanProcessor(copyingExporter(seen) as never) as never
}

const SLOT = Symbol.for('neat.otel.processor-slot')
const REGISTERED = Symbol.for('neat.otel.registered')
afterEach(() => {
  const g = globalThis as unknown as Record<symbol, unknown>
  delete g[SLOT]
  delete g[REGISTERED]
  vi.restoreAllMocks()
})

describe('the preload processor list (sdk-install.md, Preload span processors)', () => {
  it('puts the privacy strip first and the exporter gate last', () => {
    const { processors, gate } = buildSpanProcessors(req)
    expect(processors[0]).toBeInstanceOf(NeatQueryStripSpanProcessor)
    expect(processors[processors.length - 1]).toBe(gate)
    expect(processors[processors.length - 2]).toBe(gate.admit)
  })

  it('strips an attribute set after start before the exporter serialises the span', async () => {
    const seen: Array<Record<string, unknown>> = []
    const gate = new NeatExportGate([simple(seen)])
    const provider = new tracing.BasicTracerProvider({
      spanProcessors: [new NeatQueryStripSpanProcessor() as never, gate.admit as never, gate as never],
    } as never)
    const span = provider.getTracer('t').startSpan('GET', { kind: 1 })
    span.setAttribute('url.path', '/p?email=user@example.com')
    span.setAttribute('client.address', '203.0.113.7')
    span.end()
    await provider.forceFlush()
    expect(seen).toEqual([{ 'url.path': '/p' }])
  })

  it('exports nothing that did not pass through NEAT processors first', async () => {
    const seen: Array<Record<string, unknown>> = []
    const gate = new NeatExportGate([simple(seen)])
    // The gate without its admit step: what a provider that skipped NEAT's
    // processors would hand the exporter.
    const provider = new tracing.BasicTracerProvider({ spanProcessors: [gate as never] } as never)
    const span = provider.getTracer('t').startSpan('GET', { kind: 1, attributes: { 'url.full': 'http://h/p?token=synthetic' } })
    span.end()
    await provider.forceFlush()
    expect(seen).toEqual([])
  })

  it('tells whether a started provider routes spans through the processors', () => {
    const gate = new NeatExportGate([])
    const routed = new tracing.BasicTracerProvider({ spanProcessors: [gate.admit as never, gate as never] } as never)
    expect(gate.routesThrough(routed.getTracer('t'))).toBe(true)
    const rival = new tracing.BasicTracerProvider({ spanProcessors: [] } as never)
    expect(gate.routesThrough(rival.getTracer('t'))).toBe(false)
    // A sampled-out probe proves nothing, and exports nothing either.
    const off = new tracing.BasicTracerProvider({ sampler: new tracing.AlwaysOffSampler(), spanProcessors: [] } as never)
    expect(gate.routesThrough(off.getTracer('t'))).toBe(true)
  })
})

describe('wire() fails closed', () => {
  it('shuts the SDK down and exports nothing when it does not route spans through NEAT', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let shutdowns = 0
    const seen: Array<Record<string, unknown>> = []
    // An SDK that ignores the processors it is handed and exports on its own.
    const rival = new tracing.BasicTracerProvider({ spanProcessors: [simple(seen)] } as never)
    wire({
      NodeSDK: class {
        start() {}
        async shutdown() {
          shutdowns++
        }
      },
      getNodeAutoInstrumentations: () => [],
      trace: { getTracer: (n: string) => rival.getTracer(n) },
      require: req,
    })
    expect(shutdowns).toBe(1)
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('nothing is exported')
    expect(addSpanProcessor({})).toBe(false)
    // The probe was never ended, so even the rival exported nothing.
    await rival.forceFlush()
    expect(seen).toEqual([])
  })

  it('does not start the SDK when the processors cannot be built', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let starts = 0
    wire({
      NodeSDK: class {
        start() {
          starts++
        }
      },
      getNodeAutoInstrumentations: () => [],
      trace: { getTracer: () => ({ startSpan: () => ({ isRecording: () => false }) }) },
      require: () => {
        throw new Error('no sdk-trace')
      },
    })
    expect(starts).toBe(0)
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('nothing is exported')
  })
})

describe('addSpanProcessor / addSpanProcessorFirst', () => {
  function startWired(seen: Array<Record<string, unknown>>) {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    let provider: InstanceType<typeof tracing.BasicTracerProvider> | undefined
    wire({
      // Builds a real provider from the processors it is handed, as NodeSDK
      // does, with a copying exporter in place of the env-built one.
      NodeSDK: class {
        constructor(config: { spanProcessors: unknown[] }) {
          const list = config.spanProcessors as Array<{ exporters?: unknown[] }>
          const gate = list[list.length - 1] as unknown as { exporters: unknown[] }
          gate.exporters.splice(0, gate.exporters.length, simple(seen))
          provider = new tracing.BasicTracerProvider({ spanProcessors: list } as never)
        }
        start() {}
      },
      getNodeAutoInstrumentations: () => [],
      trace: { getTracer: (n: string) => provider!.getTracer(n) },
      require: req,
    })
    return provider!
  }

  it('returns false when the preload is not running', () => {
    expect(addSpanProcessor({})).toBe(false)
    expect(addSpanProcessorFirst({})).toBe(false)
  })

  it('runs an added processor after the strip and before the exporter', async () => {
    const seen: Array<Record<string, unknown>> = []
    const provider = startWired(seen)
    const order: string[] = []
    const scrub = {
      onStart: () => {},
      onEnd: (span: { attributes: Record<string, unknown> }) => {
        // The strip already ran: the query is gone before the app's rule sees it.
        order.push(String(span.attributes['url.path']))
        delete span.attributes['app.secret']
      },
    }
    expect(addSpanProcessor({ onStart: () => order.push('second'), onEnd: () => {} })).toBe(true)
    expect(addSpanProcessorFirst({ onStart: () => order.push('first'), onEnd: scrub.onEnd })).toBe(true)
    const span = provider.getTracer('t').startSpan('GET', { kind: 1 })
    span.setAttribute('url.path', '/p?token=synthetic')
    span.setAttribute('app.secret', 'synthetic-secret')
    span.end()
    await provider.forceFlush()
    expect(order).toEqual(['first', 'second', '/p'])
    expect(seen).toEqual([{ 'url.path': '/p' }])
  })
})

describe('the exporter, rebuilt from the OTEL_* environment', () => {
  it('reads OTEL_TRACES_EXPORTER the way the SDK does', () => {
    expect(traceExporterNames({})).toEqual(['otlp'])
    expect(traceExporterNames({ OTEL_TRACES_EXPORTER: 'none' })).toEqual([])
    expect(traceExporterNames({ OTEL_TRACES_EXPORTER: 'console, otlp' })).toEqual(['console', 'otlp'])
    expect(traceExporterNames({ OTEL_TRACES_EXPORTER: 'console,none' })).toEqual(['otlp'])
  })

  it('takes the traces protocol over the generic one', () => {
    expect(otlpProtocol({})).toBe('http/protobuf')
    expect(otlpProtocol({ OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json' })).toBe('http/json')
    expect(otlpProtocol({ OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json', OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'grpc' })).toBe('grpc')
  })

  it('loads only the exporter package the protocol names', () => {
    const loaded: string[] = []
    const spy = (id: string) => {
      loaded.push(id)
      return req(id)
    }
    const procs = exporterProcessorsFromEnv(spy, { OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json', OTEL_BSP_SCHEDULE_DELAY: '200' })
    expect(procs).toHaveLength(1)
    expect(loaded).toEqual(['@opentelemetry/sdk-trace', '@opentelemetry/exporter-trace-otlp-http'])
    expect(exporterProcessorsFromEnv(spy, { OTEL_TRACES_EXPORTER: 'none' })).toEqual([])
  })

  it('skips an unknown protocol with a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(exporterProcessorsFromEnv(req, { OTEL_EXPORTER_OTLP_PROTOCOL: 'carrier-pigeon' })).toEqual([])
    expect(String(warn.mock.calls[0]?.[0])).toContain('carrier-pigeon')
  })
})

// @fastify/otel's `request` span is INTERNAL under the http SERVER span and sets
// url.path to the raw request URL, query included (captured from fastify 4 and 5
// under the preload, #2372).
describe("the strip on @fastify/otel's request span", () => {
  function fastifyRequestSpan(strip: NeatQueryStripSpanProcessor) {
    const seen: Array<Record<string, unknown>> = []
    const provider = new tracing.BasicTracerProvider({ spanProcessors: [strip as never, simple(seen)] } as never)
    const span = provider.getTracer('@fastify/otel').startSpan('request', {
      kind: 0,
      attributes: {
        'fastify.root': '@fastify/otel',
        'http.route': '/orders/:id',
        'url.path': '/orders/61?token=synthetic-token',
        'http.request.method': 'GET',
      },
    })
    span.setAttribute('http.response.status_code', 200)
    span.end()
    return seen[0]
  }

  it('drops the query and templates the path', () => {
    expect(fastifyRequestSpan(new NeatQueryStripSpanProcessor())).toMatchObject({ 'url.path': '/orders/:id' })
  })

  it('still drops the query with the path strip off', () => {
    expect(fastifyRequestSpan(new NeatQueryStripSpanProcessor({ path: false }))).toMatchObject({ 'url.path': '/orders/61' })
  })
})

describe('the old second argument to addSpanProcessor / addSpanProcessorFirst', () => {
  it('is accepted and ignored, with one warning per process', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const legacyApi = { getTracerProvider: () => ({}) }
    expect(addSpanProcessor({}, legacyApi)).toBe(false)
    expect(addSpanProcessorFirst({}, legacyApi)).toBe(false)
    const warnings = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('second argument'))
    expect(warnings).toHaveLength(1)
  })
})
