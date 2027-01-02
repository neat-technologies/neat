// The exporter end of the preload's span pipeline (sdk-install.md, Preload span
// processors). The SDK builds its exporter from the OTEL_* environment only when
// it is handed no span processors; NEAT hands it all of them, so the exporter is
// rebuilt here from the same variables, with public OpenTelemetry packages only.
// The OpenTelemetry modules are loaded through the `require` the entry passes in,
// so the package's main entry never loads them and an unused exporter (gRPC) is
// never loaded at all.

export type OtelRequire = (id: string) => unknown

type Env = Record<string, string | undefined>

interface SpanLike {
  isRecording?: () => boolean
}

export interface SpanProcessorLike {
  onStart(span: unknown, parentContext: unknown): void
  onEnd(span: unknown): void
  forceFlush(): Promise<void>
  shutdown(): Promise<void>
}

type Ctor = new (...args: unknown[]) => unknown

function pickCtor(mod: unknown, name: string): Ctor {
  const m = mod as Record<string, unknown> & { default?: Record<string, unknown> }
  const c = (m && m[name]) ?? (m && m.default && m.default[name])
  if (typeof c !== 'function') throw new Error(`[neat] ${name} is not exported by its OpenTelemetry package`)
  return c as Ctor
}

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0)
}

function nonNegative(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

// The exporter names OTEL_TRACES_EXPORTER asks for, read the way the SDK reads
// it: empty means otlp; `none` first means no exporter; `none` beside others is
// ignored in favour of otlp.
export function traceExporterNames(env: Env = process.env): string[] {
  const names = Array.from(new Set(list(env.OTEL_TRACES_EXPORTER))).filter((n) => n !== 'null')
  if (names[0] === 'none') return []
  if (names.length === 0) return ['otlp']
  if (names.length > 1 && names.includes('none')) return ['otlp']
  return names
}

export function otlpProtocol(env: Env = process.env): string {
  return (env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL || env.OTEL_EXPORTER_OTLP_PROTOCOL || 'http/protobuf').trim()
}

const OTLP_PACKAGE: Record<string, string> = {
  'http/json': '@opentelemetry/exporter-trace-otlp-http',
  'http/protobuf': '@opentelemetry/exporter-trace-otlp-proto',
  grpc: '@opentelemetry/exporter-trace-otlp-grpc',
}

// One processor per exporter: a batch processor (OTEL_BSP_* settings) for
// otlp and zipkin, a simple one for console, as the SDK does. An exporter name
// or OTLP protocol it doesn't know is skipped with a warning.
export function exporterProcessorsFromEnv(req: OtelRequire, env: Env = process.env): SpanProcessorLike[] {
  const trace = req('@opentelemetry/sdk-trace')
  const Batch = pickCtor(trace, 'BatchSpanProcessor')
  const Simple = pickCtor(trace, 'SimpleSpanProcessor')
  const out: SpanProcessorLike[] = []
  const batch = (exporter: unknown): SpanProcessorLike => {
    const processor = new Batch({
      exporter,
      maxQueueSize: nonNegative(env.OTEL_BSP_MAX_QUEUE_SIZE),
      scheduledDelayMillis: nonNegative(env.OTEL_BSP_SCHEDULE_DELAY),
      exportTimeoutMillis: nonNegative(env.OTEL_BSP_EXPORT_TIMEOUT),
      maxExportBatchSize: nonNegative(env.OTEL_BSP_MAX_EXPORT_BATCH_SIZE),
    }) as SpanProcessorLike
    // The batch processor's own forceFlush doesn't wait for a batch its timer
    // already handed to the exporter; the exporter's does (#2665). Only the
    // pause flush waits for that (flushForPause): the processor's forceFlush,
    // which an app or a wrapper may call on any host, is left exactly as it was.
    const sending = exporter as { forceFlush?: () => Promise<void> }
    Object.defineProperty(processor, FLUSH_FOR_PAUSE, {
      value: async () => {
        await Promise.all([processor.forceFlush(), sending.forceFlush?.()])
      },
    })
    return processor
  }
  for (const name of traceExporterNames(env)) {
    if (name === 'otlp') {
      const protocol = otlpProtocol(env)
      const pkg = OTLP_PACKAGE[protocol]
      if (!pkg) {
        console.warn(`[neat] unknown OTLP protocol "${protocol}"; no OTLP exporter is set up`)
        continue
      }
      out.push(batch(new (pickCtor(req(pkg), 'OTLPTraceExporter'))()))
    } else if (name === 'zipkin') {
      out.push(batch(new (pickCtor(req('@opentelemetry/exporter-zipkin'), 'ZipkinExporter'))()))
    } else if (name === 'console') {
      out.push(new Simple({ exporter: new (pickCtor(trace, 'ConsoleSpanExporter'))() }) as SpanProcessorLike)
    } else {
      console.warn(`[neat] unknown OTEL_TRACES_EXPORTER value "${name}"; skipped`)
    }
  }
  return out
}

// The fail-closed gate (sdk-install.md, Preload span processors). NEAT's
// required processors (the privacy strip, and the app's NEAT_OTEL_REDACT_MODULE
// when set) are each wrapped with `require`, which records, per span, that the
// processor's onStart and onEnd ran to completion. The gate sits last and hands
// a span to the exporters only when every required processor finished its
// onEnd for it, so a span that skipped the strip, or reached the end of the
// list before the strip's onEnd ran, or whose stripping threw, is never
// exported. A throw is caught there and never reaches the app. The same records answer the startup check (`check`).
// The pause flush's own flush on a batch processor: its queue and the batch its
// exporter is already sending (#2665). Not part of the processor's interface.
const FLUSH_FOR_PAUSE = Symbol('neat.flushForPause')

export class NeatExportGate implements SpanProcessorLike {
  private readonly required: string[] = []
  private readonly started = new WeakMap<object, Set<string>>()
  private readonly ended = new WeakMap<object, Set<string>>()
  private probe: object | undefined
  // What the gate's own onEnd found missing for the probe, or undefined when
  // the probe never reached the gate.
  private probeEndMissing: string[] | undefined
  constructor(private readonly exporters: SpanProcessorLike[]) {}

  require(name: string, processor: SpanProcessorLike): SpanProcessorLike {
    this.required.push(name)
    const mark = (map: WeakMap<object, Set<string>>, span: unknown) => {
      if (!span || typeof span !== 'object') return
      let set = map.get(span)
      if (!set) map.set(span, (set = new Set()))
      set.add(name)
    }
    // A required processor that throws leaves the span unmarked, so the gate
    // never sends it, and the error stays here: it must not reach the app
    // through span.start() or span.end().
    return {
      onStart: (span, ctx) => {
        try {
          processor.onStart(span, ctx)
        } catch {
          return
        }
        mark(this.started, span)
      },
      onEnd: (span) => {
        try {
          processor.onEnd(span)
        } catch {
          return
        }
        mark(this.ended, span)
      },
      forceFlush: () => processor.forceFlush(),
      shutdown: () => processor.shutdown(),
    }
  }

  private missing(map: WeakMap<object, Set<string>>, span: unknown): string[] {
    const seen = span && typeof span === 'object' ? map.get(span) : undefined
    return this.required.filter((n) => !seen || !seen.has(n))
  }

  onStart(span: unknown, parentContext: unknown): void {
    if (span === this.probe || this.missing(this.started, span).length > 0) return
    for (const p of this.exporters) p.onStart(span, parentContext)
  }
  onEnd(span: unknown): void {
    if (span === this.probe) {
      this.probeEndMissing = this.missing(this.ended, span)
      return
    }
    if (this.missing(this.ended, span).length > 0) return
    for (const p of this.exporters) p.onEnd(span)
  }
  async forceFlush(): Promise<void> {
    await Promise.all(this.exporters.map((p) => p.forceFlush()))
  }
  // The pause flush (pause-flush.ts): each exporter's queue and the batch it is
  // already sending, so what a request made leaves before the platform pauses.
  async flushForPause(): Promise<void> {
    await Promise.all(
      this.exporters.map((p) => {
        const own = (p as unknown as Record<symbol, (() => Promise<void>) | undefined>)[FLUSH_FOR_PAUSE]
        return own ? own() : p.forceFlush()
      }),
    )
  }
  async shutdown(): Promise<void> {
    await Promise.all(this.exporters.map((p) => p.shutdown()))
  }

  // The startup check: whether spans from the started SDK's global tracer pass
  // every required processor, start and end, before reaching this gate.
  // Returns undefined when they do, or the reason they don't. A probe the
  // sampler drops proves nothing either way and exports nothing, so it passes.
  // The probe is never exported: the gate holds it back, and a probe that
  // skipped the required processors at start is not ended at all.
  check(tracer: { startSpan: (name: string) => unknown }): string | undefined {
    const span = tracer.startSpan('neat.wiring-probe') as (SpanLike & { end?: () => void }) | undefined
    if (!span || typeof span !== 'object') return undefined
    this.probe = span
    const recording = typeof span.isRecording === 'function' ? span.isRecording() : false
    if (!recording) return undefined
    const notStarted = this.missing(this.started, span)
    if (notStarted.length > 0) return `${notStarted.join(' and ')} did not attach to the started TracerProvider`
    this.probeEndMissing = undefined
    if (typeof span.end === 'function') span.end()
    // Read at the gate's own onEnd: a required processor whose onEnd ran only
    // after the gate's is not ahead of the exporter.
    const notEnded = this.probeEndMissing ?? this.required
    if (notEnded.length > 0) return `${notEnded.join(' and ')} could not be placed ahead of the exporter`
    return undefined
  }

  // Readable for tests: how many required processors the gate waits on.
  get requiredNames(): readonly string[] {
    return this.required
  }
}
