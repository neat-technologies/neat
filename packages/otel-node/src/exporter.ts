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
  const batch = (exporter: unknown) =>
    new Batch({
      exporter,
      maxQueueSize: nonNegative(env.OTEL_BSP_MAX_QUEUE_SIZE),
      scheduledDelayMillis: nonNegative(env.OTEL_BSP_SCHEDULE_DELAY),
      exportTimeoutMillis: nonNegative(env.OTEL_BSP_EXPORT_TIMEOUT),
      maxExportBatchSize: nonNegative(env.OTEL_BSP_MAX_EXPORT_BATCH_SIZE),
    }) as SpanProcessorLike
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

// Sits at the end of the processor list and hands a span to the exporters only
// if NEAT's processors saw it start (`admit`, placed just before it). A span
// that skipped them, or whose processing threw part-way, is never exported.
export class NeatExportGate implements SpanProcessorLike {
  private readonly admitted = new WeakSet<object>()
  private probing = false
  private probeSeen = false
  private probe: object | undefined
  constructor(private readonly exporters: SpanProcessorLike[]) {}

  // Placed after NEAT's processors: a span reaches it only once they all ran.
  readonly admit: SpanProcessorLike = {
    onStart: (span) => {
      if (span && typeof span === 'object') {
        if (this.probing) this.probeSeen = true
        this.admitted.add(span)
      }
    },
    onEnd: () => {},
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  }

  onStart(span: unknown, parentContext: unknown): void {
    if (!span || typeof span !== 'object' || !this.admitted.has(span)) return
    for (const p of this.exporters) p.onStart(span, parentContext)
  }
  onEnd(span: unknown): void {
    if (!span || typeof span !== 'object' || !this.admitted.has(span) || span === this.probe) return
    for (const p of this.exporters) p.onEnd(span)
  }
  async forceFlush(): Promise<void> {
    await Promise.all(this.exporters.map((p) => p.forceFlush()))
  }
  async shutdown(): Promise<void> {
    await Promise.all(this.exporters.map((p) => p.shutdown()))
  }

  // Whether the started SDK routes spans through NEAT's processors. Starts a
  // span on the global tracer and checks that `admit` saw it. A span the
  // sampler dropped proves nothing either way (and exports nothing), so it
  // counts as routed. The probe is never ended, so it is never exported.
  routesThrough(tracer: { startSpan: (name: string) => unknown }): boolean {
    this.probeSeen = false
    this.probing = true
    let span: (SpanLike & object) | undefined
    try {
      span = tracer.startSpan('neat.wiring-probe') as SpanLike & object
    } finally {
      this.probing = false
    }
    this.probe = span
    const recording = typeof span?.isRecording === 'function' ? span.isRecording() : false
    return !recording || this.probeSeen
  }
}
