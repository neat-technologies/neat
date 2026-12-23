// Starts the NodeSDK with NEAT's span processors. The OTel modules are
// injected (not imported here) so the CJS entry can load them synchronously
// (`--require` needs init ordering preserved) and the ESM entry can `await
// import` them (top-level await), without this file having to be built twice.
import { NeatCallSiteSpanProcessor } from './processor.js'
import { installFacades } from './facades/index.js'
import type { ModuleLoaders } from './facades/kit.js'
import { applyNeatEnv, loadExtraInstrumentations, loadRedactor } from './env.js'
import { warnOnFirstExportFailure } from './export-warning.js'
import { PostgresJsInstrumentation } from './instrumentations/postgres-js.js'
import { MongodbCoreInstrumentation } from './instrumentations/mongodb-core.js'
import { OpenFeatureInstrumentation } from './instrumentations/openfeature.js'
import { flushOnExit } from './exit.js'
import { exporterProcessorsFromEnv, NeatExportGate, type OtelRequire, type SpanProcessorLike } from './exporter.js'
import { NeatQueryStripSpanProcessor, stripClientEnabled, stripPathEnabled, stripQueryEnabled, stripRedisEnabled } from './privacy.js'
import { NeatSessionIdSpanProcessor } from './session.js'

// Shared with the processor's context wraps; keeps a double `--require` +
// `--import` (or a leftover injected init) from registering twice in one process.
const REGISTERED = Symbol.for('neat.otel.registered')

export interface WireDeps {
  NodeSDK: new (config: { instrumentations: unknown[]; spanProcessors: unknown[] }) => {
    start: () => void
    shutdown?: () => Promise<unknown>
  }
  getNodeAutoInstrumentations: () => unknown
  trace: { getTracer: (name: string) => { startSpan: (name: string) => unknown } }
  // Loads the OpenTelemetry exporters and the Fastify instrumentation. The ESM
  // entry passes a createRequire of its own URL; their CJS builds work from both.
  require: OtelRequire
  // How the handler-entry and off-stack facades hook the app's modules. The
  // ESM entry must pass these: its build has no `require`, and an ESM `import`
  // is visible only to import-in-the-middle.
  loaders?: ModuleLoaders
}

// The processors an app adds through addSpanProcessor / addSpanProcessorFirst.
// It sits in the provider's list after NEAT's own processors and before the
// exporter, so an app's processor sees each span after the privacy strip and
// can still change it before it is exported. Kept on globalThis so the copy of
// this module the app imports finds the one the preload started, even when
// one is the CJS build and the other the ESM build.
const SLOT = Symbol.for('neat.otel.processor-slot')

class NeatProcessorSlot implements SpanProcessorLike {
  readonly processors: SpanProcessorLike[] = []
  onStart(span: unknown, parentContext: unknown): void {
    for (const p of this.processors) p.onStart(span, parentContext)
  }
  onEnd(span: unknown): void {
    for (const p of this.processors) p.onEnd(span)
  }
  async forceFlush(): Promise<void> {
    await Promise.all(this.processors.map((p) => p.forceFlush()))
  }
  async shutdown(): Promise<void> {
    await Promise.all(this.processors.map((p) => p.shutdown()))
  }
}

function activeSlot(): NeatProcessorSlot | undefined {
  return (globalThis as unknown as Record<symbol, NeatProcessorSlot | undefined>)[SLOT]
}

function asProcessor(p: unknown): SpanProcessorLike {
  const q = p as Partial<SpanProcessorLike>
  return {
    onStart: (s, c) => q.onStart?.call(p, s, c),
    onEnd: (s) => q.onEnd?.call(p, s),
    forceFlush: () => (q.forceFlush ? q.forceFlush.call(p) : Promise.resolve()),
    shutdown: () => (q.shutdown ? q.shutdown.call(p) : Promise.resolve()),
  }
}

// Before 0.13.10 both functions took the OpenTelemetry API (or a stand-in) as
// a second argument, to find the started provider. The slot needs no provider,
// so the argument is accepted and ignored, with one warning per process, and
// goes in a later minor release.
let warnedIgnoredApi = false
function warnIgnoredApi(api: unknown): void {
  if (api === undefined || warnedIgnoredApi) return
  warnedIgnoredApi = true
  console.warn('[neat] addSpanProcessor/addSpanProcessorFirst ignore their second argument; it will be removed in a later minor release')
}

// Adds a span processor to the pipeline the preload started, so a second
// consumer of the same spans (Sentry's SentrySpanProcessor under
// `skipOpenTelemetrySetup: true`, #1965) can share one OpenTelemetry setup
// instead of registering a rival provider. It runs after NEAT's own processors
// and before the exporter. Returns false, and changes nothing, when the
// preload is not running.
export function addSpanProcessor(processor: unknown, api?: unknown): boolean {
  warnIgnoredApi(api)
  const slot = activeSlot()
  if (!slot) return false
  slot.processors.push(asProcessor(processor))
  return true
}

// Like addSpanProcessor, but ahead of every processor added that way. Use this
// for an app's own redaction: it can change or remove attributes and events
// set at any point in a span's life before the exporter serialises the span.
// NEAT's privacy strip still runs first. Returns false when the preload is not
// running.
export function addSpanProcessorFirst(processor: unknown, api?: unknown): boolean {
  warnIgnoredApi(api)
  const slot = activeSlot()
  if (!slot) return false
  slot.processors.unshift(asProcessor(processor))
  return true
}

// The off switch: NEAT_OTEL_DISABLED=1 (or OTEL_SDK_DISABLED=true, the
// standard OpenTelemetry one) leaves the preload in NODE_OPTIONS but starts
// nothing: no SDK, no exporter, no module hooks.
export function tracingDisabled(env: Record<string, string | undefined> = process.env): boolean {
  const on = (v: string | undefined) => ['1', 'true', 'yes', 'on'].includes((v ?? '').trim().toLowerCase())
  return on(env.NEAT_OTEL_DISABLED) || on(env.OTEL_SDK_DISABLED)
}

// Fastify's own OpenTelemetry instrumentation (the bundle dropped the old
// one). It hooks fastify through the `fastify.initialization` diagnostics
// channel, so it needs no plugin registration in the app. Skipped when it
// won't load.
function fastifyInstrumentation(req: OtelRequire): unknown[] {
  try {
    const mod = req('@fastify/otel') as { FastifyOtelInstrumentation?: new (c: unknown) => unknown }
    return mod.FastifyOtelInstrumentation ? [new mod.FastifyOtelInstrumentation({ registerOnInitialization: true })] : []
  } catch {
    return []
  }
}

// Every processor goes to the SDK's constructor, in the order sdk-install.md
// fixes: the privacy strip, the app's redaction, session.id, the call site,
// the app's added processors, then the exporter behind a gate that passes only
// spans those processors saw.
export function buildSpanProcessors(req: OtelRequire): { processors: SpanProcessorLike[]; gate: NeatExportGate; slot: NeatProcessorSlot } {
  // Query strings off HTTP spans, the end user's address and user agent off
  // server spans, the templated route in place of a server span's concrete
  // path, no path on calls to push services, and Redis commands without their
  // arguments, each unless its NEAT_OTEL_STRIP_* switch is 0 (#1965, #1978).
  // Built even with every strip off: it also checks each server span's route
  // against the request it served (route.ts, #2271).
  const strip = new NeatQueryStripSpanProcessor({
    query: stripQueryEnabled(),
    client: stripClientEnabled(),
    path: stripPathEnabled(),
    redis: stripRedisEnabled(),
  })
  const processors: SpanProcessorLike[] = [strip]
  // The app's own redaction (NEAT_OTEL_REDACT_MODULE, #1978).
  const redactor = loadRedactor()
  if (redactor) processors.push(asProcessor(redactor))
  // session.id from baggage onto each span, the one key a Recon flow is tied
  // by (recon-flows.md section 1).
  processors.push(new NeatSessionIdSpanProcessor() as unknown as SpanProcessorLike)
  processors.push(new NeatCallSiteSpanProcessor() as unknown as SpanProcessorLike)
  const slot = new NeatProcessorSlot()
  processors.push(slot)
  const gate = new NeatExportGate(exporterProcessorsFromEnv(req))
  processors.push(gate.admit, gate)
  return { processors, gate, slot }
}

const FAIL_CLOSED = '[neat] NEAT\'s span processors could not be attached, so tracing is off and nothing is exported; the app is running without OBSERVED tracing: '

export function wire(deps: WireDeps): void {
  const g = globalThis as unknown as Record<symbol, unknown>
  if (g[REGISTERED]) return
  g[REGISTERED] = true

  if (tracingDisabled()) {
    console.warn('[neat] tracing is switched off (NEAT_OTEL_DISABLED or OTEL_SDK_DISABLED); the app is running without OBSERVED tracing.')
    return
  }

  // Endpoint, auth header and protocol, set before the exporter reads them.
  applyNeatEnv()
  // Fail closed: if NEAT's processors can't be built, the SDK never starts.
  let built: ReturnType<typeof buildSpanProcessors>
  try {
    built = buildSpanProcessors(deps.require)
  } catch (err) {
    console.warn(FAIL_CLOSED + String((err as Error)?.message ?? err))
    return
  }
  const sdk = new deps.NodeSDK({
    // postgres.js and the pre-3.3 mongodb lines have no upstream instrumentation;
    // NEAT ships its own. The
    // OpenFeature hook records flag evaluations, only in apps that load the SDK.
    instrumentations: [
      deps.getNodeAutoInstrumentations(),
      ...fastifyInstrumentation(deps.require),
      new PostgresJsInstrumentation(),
      // mongodb 2.x / 3.0-3.2 (mongodb-core); the upstream instrumentation starts at 3.3.
      new MongodbCoreInstrumentation(),
      new OpenFeatureInstrumentation(),
      ...loadExtraInstrumentations(),
    ],
    spanProcessors: built.processors,
  })
  sdk.start()
  // A started SDK that doesn't route spans through NEAT's processors (it built
  // its own pipeline, or another provider won the global) is shut down: the
  // gate would export nothing, and its own exporter, if any, must not run.
  if (!built.gate.routesThrough(deps.trace.getTracer('@neat.is/otel-node'))) {
    console.warn(FAIL_CLOSED + 'the started SDK does not send spans through them')
    if (typeof sdk.shutdown === 'function') sdk.shutdown().catch(() => {})
    return
  }
  g[SLOT] = built.slot
  // One line on the first failed export, instead of silence (#1993).
  warnOnFirstExportFailure()
  // Export what's pending when the process ends, bounded (#1353).
  if (typeof sdk.shutdown === 'function') flushOnExit({ shutdown: () => sdk.shutdown!() })

  try {
    installFacades(deps.loaders)
  } catch {
    // Facade install is best-effort: the stack-walk + handler-entry floor still
    // attributes the sync-wrapper majority even if an off-stack wrap fails.
  }
}

// Instrumentation is ambient — it must never break the host app. The entry
// shims call this when SDK setup throws, so a missing OTel dep or a wiring fault
// degrades to running WITHOUT observed tracing rather than crashing the process.
export function warnInactive(err: unknown): void {
  const msg = String((err as { message?: string } | undefined)?.message ?? err)
  if (/Cannot find (?:module|package)|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND/.test(msg)) {
    console.warn(
      '[neat] OpenTelemetry is not active: its packages are not installed, so this app is running without OBSERVED tracing.',
    )
  } else {
    console.warn('[neat] OpenTelemetry failed to start; the app is running without OBSERVED tracing: ' + msg)
  }
}
