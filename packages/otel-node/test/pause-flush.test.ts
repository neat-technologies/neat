import { afterEach, describe, expect, it, vi } from 'vitest'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { context, diag, ROOT_CONTEXT, SpanKind, trace, type Context } from '@opentelemetry/api'
import { tracing } from '@opentelemetry/sdk-node'
import { NeatPauseFlushProcessor } from '../src/pause-flush.js'
import { buildSpanProcessors } from '../src/wire.js'
import { exporterProcessorsFromEnv, NeatExportGate } from '../src/exporter.js'

const CONTEXT = Symbol.for('@vercel/request-context')
const g = globalThis as unknown as Record<symbol, unknown>
const req = createRequire(import.meta.url)
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))

// The platform: records every promise it is asked to wait for.
function platform() {
  const held: Array<Promise<unknown>> = []
  g[CONTEXT] = { get: () => ({ waitUntil: (p: Promise<unknown>) => void held.push(p) }) }
  return held
}

async function settled(p: Promise<unknown>, ms = 0): Promise<boolean> {
  return Promise.race([p.then(() => true), tick(ms).then(() => false)])
}

function tracerWith(processor: NeatPauseFlushProcessor) {
  return new tracing.BasicTracerProvider({ spanProcessors: [processor as never] } as never).getTracer('t')
}

const under = (span: unknown): Context => trace.setSpan(ROOT_CONTEXT, span as never)
const server = { kind: SpanKind.SERVER }

afterEach(() => {
  delete g[CONTEXT]
  vi.restoreAllMocks()
  diag.disable()
})

describe('flush before the platform pauses (sdk-install.md, Platforms that pause)', () => {
  it('asks when the request starts, and lets go once its spans are sent', async () => {
    const held = platform()
    let sent!: () => void
    const flush = vi.fn(() => new Promise<void>((r) => (sent = r)))
    const span = tracerWith(new NeatPauseFlushProcessor(flush)).startSpan('GET', server)
    expect(held).toHaveLength(1)
    expect(flush).not.toHaveBeenCalled()
    span.end()
    // Never in the turn that ends the span, which may still have the response to write.
    expect(flush).not.toHaveBeenCalled()
    expect(await settled(held[0]!, 20)).toBe(false)
    expect(flush).toHaveBeenCalledTimes(1)
    sent()
    expect(await settled(held[0]!, 20)).toBe(true)
  })

  it('does nothing without the context, or when any part of it is not as expected', async () => {
    const flush = vi.fn(async () => {})
    const warn = vi.spyOn(console, 'warn')
    const error = vi.spyOn(console, 'error')
    const shapes: unknown[] = [
      undefined,
      null,
      {},
      { get: 'no' },
      { get: () => undefined },
      { get: () => null },
      { get: () => ({}) },
      { get: () => ({ waitUntil: 'no' }) },
      {
        get: () => {
          throw new Error('gone')
        },
      },
      {
        get: () => ({
          waitUntil: () => {
            throw new Error('refused')
          },
        }),
      },
    ]
    delete g[CONTEXT]
    const tracer = tracerWith(new NeatPauseFlushProcessor(flush))
    tracer.startSpan('GET', server).end()
    for (const shape of shapes) {
      g[CONTEXT] = shape
      tracer.startSpan('GET', server).end()
    }
    await tick(20)
    expect(flush).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })

  it('counts nested server spans as one request and flushes after the last of them', async () => {
    const held = platform()
    const flush = vi.fn(async () => {})
    const tracer = tracerWith(new NeatPauseFlushProcessor(flush))
    const outer = tracer.startSpan('http', server)
    const between = tracer.startSpan('middleware', {}, under(outer))
    const inner = tracer.startSpan('next', server, under(between))
    inner.end()
    between.end()
    await tick(20)
    expect(flush).not.toHaveBeenCalled()
    outer.end()
    await tick(20)
    expect(flush).toHaveBeenCalledTimes(1)
    expect(held).toHaveLength(1)
  })

  it('asks at the inner server span when the context is set only after the outer one starts', async () => {
    const reader = { get: () => undefined as unknown }
    g[CONTEXT] = reader
    const flush = vi.fn(async () => {})
    const tracer = tracerWith(new NeatPauseFlushProcessor(flush))
    const outer = tracer.startSpan('http', server)
    const held = platform()
    const inner = tracer.startSpan('next', server, under(outer))
    expect(held).toHaveLength(1)
    inner.end()
    await tick(20)
    expect(flush).not.toHaveBeenCalled()
    outer.end()
    await tick(20)
    expect(flush).toHaveBeenCalledTimes(1)
  })

  it('leaves spans outside a request alone', async () => {
    const held = platform()
    const flush = vi.fn(async () => {})
    const tracer = tracerWith(new NeatPauseFlushProcessor(flush))
    tracer.startSpan('query', { kind: SpanKind.CLIENT }).end()
    tracer.startSpan('job').end()
    await tick(20)
    expect(held).toHaveLength(0)
    expect(flush).not.toHaveBeenCalled()
  })

  it('lets go at the limit when the send never finishes, and when it fails', async () => {
    const held = platform()
    tracerWith(new NeatPauseFlushProcessor(() => new Promise(() => {}), 50)).startSpan('GET', server).end()
    expect(await settled(held[0]!, 20)).toBe(false)
    expect(await settled(held[0]!, 100)).toBe(true)

    const reported = vi.fn()
    diag.setLogger({ error: reported, warn() {}, info() {}, debug() {}, verbose() {} })
    tracerWith(new NeatPauseFlushProcessor(() => Promise.reject(new Error('ECONNREFUSED')))).startSpan('GET', server).end()
    expect(await settled(held[1]!, 20)).toBe(true)
    expect(reported).toHaveBeenCalledTimes(1)
  })

  it('lets go of a request that stays open too long, and asks again when it ends', async () => {
    const held = platform()
    const flush = vi.fn(async () => {})
    const span = tracerWith(new NeatPauseFlushProcessor(flush, 2000, 30)).startSpan('GET', server)
    expect(await settled(held[0]!, 80)).toBe(true)
    expect(flush).not.toHaveBeenCalled()
    span.end()
    expect(held).toHaveLength(2)
    expect(await settled(held[1]!, 20)).toBe(true)
    expect(flush).toHaveBeenCalledTimes(1)
  })

  it('shares one flush between requests that end while another is running', async () => {
    const held = platform()
    const finish: Array<() => void> = []
    const flush = vi.fn(() => new Promise<void>((r) => finish.push(r)))
    const tracer = tracerWith(new NeatPauseFlushProcessor(flush))
    tracer.startSpan('first', server).end()
    await tick(10)
    for (let i = 0; i < 50; i++) tracer.startSpan('later', server).end()
    await tick(10)
    expect(flush).toHaveBeenCalledTimes(1)
    finish[0]!()
    await tick(10)
    expect(flush).toHaveBeenCalledTimes(2)
    expect(await settled(held[50]!, 10)).toBe(false)
    finish[1]!()
    await tick(10)
    expect(await settled(Promise.all(held), 10)).toBe(true)
    tracer.startSpan('last', server).end()
    await tick(10)
    expect(flush).toHaveBeenCalledTimes(3)
  })
})

describe('the pause flush in the real pipeline', () => {
  let collector: Server | undefined
  const env = { ...process.env }
  afterEach(async () => {
    process.env = { ...env }
    collector?.closeAllConnections()
    await new Promise<void>((r) => (collector ? collector.close(() => r()) : r()))
    collector = undefined
  })

  async function collect(answerAfterMs = 0) {
    const bodies: string[] = []
    collector = createServer((q, res) => {
      const chunks: Buffer[] = []
      q.on('data', (c: Buffer) => chunks.push(c))
      q.on('end', () =>
        setTimeout(() => {
          bodies.push(Buffer.concat(chunks).toString())
          res.end('{}')
        }, answerAfterMs),
      )
    })
    await new Promise<void>((r) => collector!.listen(0, '127.0.0.1', r))
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `http://127.0.0.1:${(collector!.address() as AddressInfo).port}/v1/traces`
    process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL = 'http/json'
    process.env.OTEL_BSP_SCHEDULE_DELAY = '60000'
    return bodies
  }

  it('sends an error request and its child, and reads only waitUntil off the context', async () => {
    const bodies = await collect()
    const logged: unknown[] = []
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a) => void logged.push(...a))
    const read: PropertyKey[] = []
    const held: Array<Promise<unknown>> = []
    const secret = 'synthetic-platform-token'
    const requestContext = new Proxy(
      { waitUntil: (p: Promise<unknown>) => void held.push(p), headers: { 'x-vercel-oidc-token': secret }, url: `/?t=${secret}` } as Record<PropertyKey, unknown>,
      {
        get: (t, k) => (read.push(k), t[k]),
        ownKeys: (t) => (read.push('ownKeys'), Reflect.ownKeys(t)),
      },
    )
    const als = new AsyncLocalStorage<unknown>()
    g[CONTEXT] = { get: () => als.getStore() }
    const provider = new tracing.BasicTracerProvider({ spanProcessors: buildSpanProcessors(req).processors as never } as never)
    const tracer = provider.getTracer('t')
    als.run(requestContext, () => {
      const span = tracer.startSpan('GET /boom', server)
      tracer.startSpan('query', { kind: SpanKind.CLIENT }, under(span)).end()
      span.recordException(new Error('boom'))
      span.setStatus({ code: 2, message: 'boom' })
      span.end()
    })
    expect(held).toHaveLength(1)
    await held[0]
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).toContain('GET /boom')
    expect(bodies[0]).toContain('"query"')
    expect(new Set(read)).toEqual(new Set(['waitUntil']))
    expect(bodies.join() + logged.map(String).join()).not.toContain(secret)
    await provider.shutdown()
  })

  it('sends background spans that ended before the request did, and never holds for later ones', async () => {
    const bodies = await collect()
    const held = platform()
    const provider = new tracing.BasicTracerProvider({ spanProcessors: buildSpanProcessors(req).processors as never } as never)
    const tracer = provider.getTracer('t')
    tracer.startSpan('boot job').end()
    expect(held).toHaveLength(0)
    tracer.startSpan('GET /', server).end()
    await held[0]
    expect(bodies.join()).toContain('boot job')
    tracer.startSpan('later job').end()
    await tick(50)
    expect(held).toHaveLength(1)
    expect(bodies.join()).not.toContain('later job')
    await provider.shutdown()
  })

  it('the pause flush waits for a batch the timer already started sending', async () => {
    const bodies = await collect(150)
    process.env.OTEL_BSP_SCHEDULE_DELAY = '1'
    const [batch] = exporterProcessorsFromEnv(req)
    const provider = new tracing.BasicTracerProvider({ spanProcessors: [batch as never] } as never)
    context.with(ROOT_CONTEXT, () => provider.getTracer('t').startSpan('early').end())
    await tick(50)
    expect(bodies).toHaveLength(0)
    await new NeatExportGate([batch!]).flushForPause()
    expect(bodies).toHaveLength(1)
    await provider.shutdown()
  })

  // Review of #2667: only the pause flush waits longer. An app or wrapper calling provider.forceFlush(), on any host,
  // gets what a stock BatchSpanProcessor gives, in time and in result.
  async function appFlush(make: () => unknown): Promise<{ ms: number; sent: number; threw: boolean }> {
    const batch = make() as { forceFlush(): Promise<void> }
    const provider = new tracing.BasicTracerProvider({ spanProcessors: [batch as never] } as never)
    context.with(ROOT_CONTEXT, () => provider.getTracer('t').startSpan('early').end())
    await tick(50)
    const t0 = Date.now()
    let threw = false
    await provider.forceFlush().catch(() => (threw = true))
    const out = { ms: Date.now() - t0, sent: 0, threw }
    void provider.shutdown().catch(() => {})
    return out
  }
  const stock = () => {
    const { OTLPTraceExporter } = req('@opentelemetry/exporter-trace-otlp-http') as { OTLPTraceExporter: new () => unknown }
    return new tracing.BatchSpanProcessor(new OTLPTraceExporter() as never, { scheduledDelayMillis: 1 } as never)
  }

  it("leaves an app's provider.forceFlush() as a stock batch processor's, in time and in result", async () => {
    const bodies = await collect(300)
    process.env.OTEL_BSP_SCHEDULE_DELAY = '1'
    const ours = await appFlush(() => exporterProcessorsFromEnv(req)[0])
    const sentOurs = bodies.length
    await tick(400)
    bodies.length = 0
    const theirs = await appFlush(stock)
    const sentTheirs = bodies.length
    // Neither waits for the batch the timer is already sending: it lands later, the same for both.
    expect(sentOurs).toBe(sentTheirs)
    expect(ours.threw).toBe(theirs.threw)
    expect(ours.ms).toBeLessThan(200)
    expect(Math.abs(ours.ms - theirs.ms)).toBeLessThan(150)
  })

  it('and the same with NEAT unreachable', async () => {
    const closed = createServer()
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r))
    const port = (closed.address() as AddressInfo).port
    await new Promise<void>((r) => closed.close(() => r()))
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `http://127.0.0.1:${port}/v1/traces`
    process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL = 'http/json'
    process.env.OTEL_BSP_SCHEDULE_DELAY = '1'
    const ours = await appFlush(() => exporterProcessorsFromEnv(req)[0])
    const theirs = await appFlush(stock)
    expect(ours.threw).toBe(theirs.threw)
    expect(Math.abs(ours.ms - theirs.ms)).toBeLessThan(150)
  })
})
