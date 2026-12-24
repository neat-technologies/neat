import { describe, it, expect, afterEach, vi } from 'vitest'
import { createRequire } from 'node:module'
import { tracing } from '@opentelemetry/sdk-node'
import { ProxyTracerProvider } from '@opentelemetry/api'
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
    expect(gate.requiredNames).toEqual(['the privacy strip'])
    expect(processors[processors.length - 1]).toBe(gate)
    // The first entry is the strip, wrapped so the gate can see it finish.
    const span = { kind: 1, attributes: { 'url.path': '/p?token=synthetic' }, spanContext: () => ({ traceId: 't', spanId: 's' }) }
    processors[0]!.onStart(span, undefined)
    expect(span.attributes['url.path']).toBe('/p')
  })

  it('strips an attribute set after start before the exporter serialises the span', async () => {
    const seen: Array<Record<string, unknown>> = []
    const gate = new NeatExportGate([simple(seen)])
    const strip = gate.require('the privacy strip', new NeatQueryStripSpanProcessor() as never)
    const provider = new tracing.BasicTracerProvider({ spanProcessors: [strip as never, gate as never] } as never)
    const span = provider.getTracer('t').startSpan('GET', { kind: 1 })
    span.setAttribute('url.path', '/p?email=user@example.com')
    span.setAttribute('client.address', '203.0.113.7')
    span.end()
    await provider.forceFlush()
    expect(seen).toEqual([{ 'url.path': '/p' }])
  })

  it('exports nothing that did not pass through the strip', async () => {
    const seen: Array<Record<string, unknown>> = []
    const gate = new NeatExportGate([simple(seen)])
    // The strip is required but never lands in the provider's list: what a
    // pipeline that skipped it would hand the exporter.
    gate.require('the privacy strip', new NeatQueryStripSpanProcessor() as never)
    const provider = new tracing.BasicTracerProvider({ spanProcessors: [gate as never] } as never)
    const span = provider.getTracer('t').startSpan('GET', { kind: 1, attributes: { 'url.full': 'http://h/p?token=synthetic' } })
    span.end()
    await provider.forceFlush()
    expect(seen).toEqual([])
  })

  it('exports nothing when the strip sits after the exporter', async () => {
    const seen: Array<Record<string, unknown>> = []
    const gate = new NeatExportGate([simple(seen)])
    const strip = gate.require('the privacy strip', new NeatQueryStripSpanProcessor() as never)
    const provider = new tracing.BasicTracerProvider({ spanProcessors: [gate as never, strip as never] } as never)
    provider.getTracer('t').startSpan('GET', { kind: 1, attributes: { 'url.full': 'http://h/p?token=synthetic' } }).end()
    await provider.forceFlush()
    expect(seen).toEqual([])
  })

  it('checks at startup whether the strip runs ahead of the exporter', () => {
    const routed = new NeatExportGate([])
    const strip = routed.require('the privacy strip', new NeatQueryStripSpanProcessor() as never)
    const ok = new tracing.BasicTracerProvider({ spanProcessors: [strip as never, routed as never] } as never)
    expect(routed.check(ok.getTracer('t'))).toBeUndefined()

    const skipped = new NeatExportGate([])
    skipped.require('the privacy strip', new NeatQueryStripSpanProcessor() as never)
    const rival = new tracing.BasicTracerProvider({ spanProcessors: [] } as never)
    expect(skipped.check(rival.getTracer('t'))).toBe('the privacy strip did not attach to the started TracerProvider')

    const late = new NeatExportGate([])
    const lateStrip = late.require('the privacy strip', new NeatQueryStripSpanProcessor() as never)
    const after = new tracing.BasicTracerProvider({ spanProcessors: [late as never, lateStrip as never] } as never)
    // The strip's onEnd runs after the gate's, so it can't count for that span.
    expect(late.check(after.getTracer('t'))).toBe('the privacy strip could not be placed ahead of the exporter')

    // A sampled-out probe proves nothing, and exports nothing either.
    const off = new tracing.BasicTracerProvider({ sampler: new tracing.AlwaysOffSampler(), spanProcessors: [] } as never)
    expect(new NeatExportGate([]).check(off.getTracer('t'))).toBeUndefined()
  })
})

describe('wire() fails closed', () => {
  it('shuts the SDK down and exports nothing when it does not route spans through NEAT', async () => {
    let shutdowns = 0
    const seen: Array<Record<string, unknown>> = []
    // An SDK that ignores the processors it is handed and exports on its own.
    const rival = new tracing.BasicTracerProvider({ spanProcessors: [simple(seen)] } as never)
    const deps = {
      NodeSDK: class {
        start() {}
        async shutdown() {
          shutdowns++
        }
      },
      getNodeAutoInstrumentations: () => [],
      trace: { getTracer: (n: string) => rival.getTracer(n), getTracerProvider: () => new ProxyTracerProvider() },
      require: req,
    }
    expect(() => wire(deps)).toThrow('the privacy strip did not attach to the started TracerProvider, so tracing is off and nothing is exported')
    expect(shutdowns).toBe(1)
    expect(addSpanProcessor({})).toBe(false)
    // The probe was never ended, so even the rival exported nothing.
    await rival.forceFlush()
    expect(seen).toEqual([])
  })

  it('does not start the SDK when the processors cannot be built', () => {
    let starts = 0
    expect(() =>
      wire({
        NodeSDK: class {
          start() {
            starts++
          }
        },
        getNodeAutoInstrumentations: () => [],
        trace: { getTracer: () => ({ startSpan: () => ({ isRecording: () => false }) }), getTracerProvider: () => new ProxyTracerProvider() },
        require: () => {
          throw new Error('no sdk-trace')
        },
      }),
    ).toThrow('no sdk-trace')
    expect(starts).toBe(0)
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
      trace: { getTracer: (n: string) => provider!.getTracer(n), getTracerProvider: () => new ProxyTracerProvider() },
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

describe('a required processor that throws', () => {
  it('drops that span without throwing into the app, and exports the rest', async () => {
    const seen: Array<Record<string, unknown>> = []
    const gate = new NeatExportGate([simple(seen)])
    const throwing = {
      onStart: () => {},
      onEnd: (span: { name?: string }) => {
        if (span.name === 'boom') throw new Error('strip failed')
      },
      forceFlush: async () => {},
      shutdown: async () => {},
    }
    const strip = gate.require('the privacy strip', throwing)
    const provider = new tracing.BasicTracerProvider({ spanProcessors: [strip as never, gate as never] } as never)
    const tracer = provider.getTracer('t')
    expect(() => tracer.startSpan('boom', { attributes: { 'url.full': 'http://h/p?token=synthetic' } }).end()).not.toThrow()
    tracer.startSpan('ok').end()
    await provider.forceFlush()
    expect(seen).toHaveLength(1)
    expect(JSON.stringify(seen)).not.toContain('synthetic')
  })
})
