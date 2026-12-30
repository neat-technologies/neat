// Starts the NodeSDK with NEAT's span processors. The OTel modules are
// injected (not imported here) so the CJS entry can load them synchronously
// (`--require` needs init ordering preserved) and the ESM entry can `await
// import` them (top-level await), without this file having to be built twice.
import { ProxyTracerProvider } from '@opentelemetry/api'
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
import {
  NeatQueryStripSpanProcessor,
  stripClientEnabled,
  stripDbErrorsEnabled,
  stripPathEnabled,
  stripQueryEnabled,
  stripRedisEnabled,
  stripStatementsEnabled,
} from './privacy.js'
import { NeatSessionIdSpanProcessor } from './session.js'
import { tracingDisabled } from './gate.js'

// Shared with the processor's context wraps; keeps a double `--require` +
// `--import` (or a leftover injected init) from registering twice in one process.
// The register entries claim the same key first, with a record of the copy
// (copies.cjs, sdk-install.md One copy per process); copies before that set
// `true` here.
const REGISTERED = Symbol.for('neat.otel.registered')

// Inside a Next.js server (NEXT_RUNTIME is set when the SDK starts from the app's instrumentation hook), Next makes
// a SERVER span for every request itself. The http instrumentation would make a second one around it, and only once
// something requires `http` after the SDK started (from then on, every request), so one request would count twice.
// There it leaves incoming requests to Next and still traces outgoing calls (sdk-install.md, Framework hooks).
// `disableIncomingRequestInstrumentation`, not `ignoreIncomingRequestHook`: an ignored request runs with tracing
// suppressed, which would silence Next's own spans for it.
export function nextServesItsOwnRequests(env: Record<string, string | undefined> = process.env): boolean {
  return env.NEXT_RUNTIME === 'nodejs'
}

export function autoInstrumentationConfig(env: Record<string, string | undefined> = process.env): Record<string, unknown> | undefined {
  if (!nextServesItsOwnRequests(env)) return undefined
  return { '@opentelemetry/instrumentation-http': { disableIncomingRequestInstrumentation: true } }
}

export interface WireDeps {
  NodeSDK: new (config: { instrumentations: unknown[]; spanProcessors: unknown[] }) => {
    start: () => void
    shutdown?: () => Promise<unknown>
  }
  getNodeAutoInstrumentations: (config?: Record<string, unknown>) => unknown
  trace: {
    getTracer: (name: string) => { startSpan: (name: string) => unknown }
    // Read before the SDK starts, to tell NEAT's own provider from one the app
    // or a vendor registered first.
    getTracerProvider?: () => unknown
  }
  // Loads the OpenTelemetry exporters and the Fastify instrumentation. The ESM
  // entry passes a createRequire of its own URL; their CJS builds work from both.
  require: OtelRequire
  // How the handler-entry and off-stack facades hook the app's modules. The
  // ESM entry must pass these: its build has no `require`, and an ESM `import`
  // is visible only to import-in-the-middle.
  loaders?: ModuleLoaders
  // The record this copy's register entry set under the one-copy key, when it
  // claimed the SDK start. Any other value there means another copy did.
  claimed?: unknown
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

// What addSpanProcessor / addSpanProcessorFirst reach: NEAT's slot on its own
// SDK, or, when the app's or a vendor's provider was registered first, that
// provider's own addSpanProcessor.
interface ProcessorHostSlot {
  push(p: SpanProcessorLike, raw: unknown): void
  unshift(p: SpanProcessorLike, raw: unknown): void
}

function activeSlot(): ProcessorHostSlot | undefined {
  return (globalThis as unknown as Record<symbol, ProcessorHostSlot | undefined>)[SLOT]
}

function setSlot(slot: ProcessorHostSlot): void {
  ;(globalThis as unknown as Record<symbol, unknown>)[SLOT] = slot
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
  slot.push(asProcessor(processor), processor)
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
  slot.unshift(asProcessor(processor), processor)
  return true
}

// The off switch: NEAT_OTEL_DISABLED=1 (or OTEL_SDK_DISABLED=true, the
// standard OpenTelemetry one) leaves the preload in NODE_OPTIONS but starts
// nothing: no SDK, no exporter, no module hooks. The register entries check it
// before loading the SDK (gate.ts); wire() checks again for direct callers.
export { tracingDisabled }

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

// NEAT's own processors: the strip and the app's redaction (the two that must
// finish before anything exports), then session.id and the call site.
function neatProcessors(): {
  strip: SpanProcessorLike
  redactor?: SpanProcessorLike
  session: SpanProcessorLike
  callSite: SpanProcessorLike
} {
  // Query strings off every URL-like attribute, the end user's address and
  // user agent off server spans, the templated route in place of a concrete
  // path, no path on calls to push services, Redis commands without their
  // arguments (#1965, #1978), a database server's or gRPC peer's error text
  // (#2370), and literals in database statements read `?` (#2386), each unless
  // its NEAT_OTEL_STRIP_* switch is 0. Built even with every strip off: it
  // also checks each server span's route against the request it served
  // (route.ts, #2271).
  const strip = new NeatQueryStripSpanProcessor({
    query: stripQueryEnabled(),
    client: stripClientEnabled(),
    path: stripPathEnabled(),
    redis: stripRedisEnabled(),
    dbErrors: stripDbErrorsEnabled(),
    statements: stripStatementsEnabled(),
  }) as unknown as SpanProcessorLike
  // The app's own redaction (NEAT_OTEL_REDACT_MODULE, #1978).
  const loaded = loadRedactor()
  // session.id from baggage onto each span, the one key a Recon flow is tied
  // by (recon-flows.md section 1).
  const session = new NeatSessionIdSpanProcessor() as unknown as SpanProcessorLike
  const callSite = new NeatCallSiteSpanProcessor() as unknown as SpanProcessorLike
  return { strip, redactor: loaded ? asProcessor(loaded) : undefined, session, callSite }
}

// Every processor goes to the SDK's constructor, in the order sdk-install.md
// fixes: the privacy strip, the app's redaction, session.id, the call site,
// the app's added processors, then the exporter behind a gate that passes only
// spans the strip and the app's redaction finished with.
export function buildSpanProcessors(req: OtelRequire): {
  processors: SpanProcessorLike[]
  gate: NeatExportGate
  slot: NeatProcessorSlot
} {
  const own = neatProcessors()
  const gate = new NeatExportGate(exporterProcessorsFromEnv(req))
  const processors: SpanProcessorLike[] = [gate.require('the privacy strip', own.strip)]
  if (own.redactor) processors.push(gate.require('NEAT_OTEL_REDACT_MODULE', own.redactor))
  processors.push(own.session, own.callSite)
  const slot = new NeatProcessorSlot()
  processors.push(slot, gate)
  return { processors, gate, slot }
}

// A provider the app or a vendor registered before the preload. The API keeps
// the first registration, so NEAT's SDK never becomes global and its own
// pipeline never sees a span. NEAT adds its processors to that provider where
// it takes them, and otherwise leaves it as it is: it never shuts that
// provider down or drops its spans. One line says what that means.
interface TheirHost {
  addSpanProcessor: (p: unknown) => void
  _registeredSpanProcessors?: unknown[]
}

function placeFirst(host: TheirHost, processor: unknown): boolean {
  host.addSpanProcessor(processor)
  const list = host._registeredSpanProcessors
  if (!Array.isArray(list)) return false
  const i = list.indexOf(processor)
  if (i > 0) {
    list.splice(i, 1)
    list.unshift(processor)
  }
  return list[0] === processor
}

const THEIRS_ADVICE =
  "NEAT leaves that provider exporting as it is, so text set after a span starts (database error text included) may leave unredacted. Remove the app's own provider setup to let the preload own the SDK, or redact in a processor the app places ahead of its exporter."

function attachToTheirs(delegate: unknown): void {
  const host = delegate as Partial<TheirHost> | undefined
  if (!host || typeof host.addSpanProcessor !== 'function') {
    console.warn(
      `[neat] the app's own TracerProvider was registered before the preload, and it takes no span processors from outside, so the privacy strip can't run on it. ${THEIRS_ADVICE}`,
    )
    return
  }
  const h = host as TheirHost
  const own = neatProcessors()
  h.addSpanProcessor(own.session)
  const redactorFirst = own.redactor ? placeFirst(h, own.redactor) : true
  const stripFirst = placeFirst(h, own.strip)
  h.addSpanProcessor(own.callSite)
  setSlot({ push: (p) => h.addSpanProcessor(p), unshift: (p) => void placeFirst(h, p) })
  const unplaced = [!stripFirst && 'the privacy strip', !redactorFirst && 'NEAT_OTEL_REDACT_MODULE'].filter(Boolean).join(' and ')
  if (!unplaced) return
  console.warn(
    `[neat] the app's own TracerProvider was registered before the preload, and ${unplaced} could not be placed ahead of its exporter. ${THEIRS_ADVICE}`,
  )
}

// The provider registered globally before the SDK starts, or undefined when
// none is (the API's proxy still delegates to its no-op provider).
function registeredBefore(api: { getTracerProvider?: () => unknown }): unknown {
  if (typeof api.getTracerProvider !== 'function') return undefined
  const provider = api.getTracerProvider() as { getDelegate?: () => unknown } | undefined
  if (!provider || typeof provider.getDelegate !== 'function') return undefined
  const delegate = provider.getDelegate()
  return delegate === new ProxyTracerProvider().getDelegate() ? undefined : delegate
}

export function wire(deps: WireDeps): void {
  const g = globalThis as unknown as Record<symbol, unknown>
  if (g[REGISTERED] && (deps.claimed === undefined || g[REGISTERED] !== deps.claimed)) return
  if (!g[REGISTERED]) g[REGISTERED] = true

  if (tracingDisabled()) {
    console.warn('[neat] tracing is switched off (NEAT_OTEL_DISABLED or OTEL_SDK_DISABLED); the app is running without OBSERVED tracing.')
    return
  }

  // Endpoint, auth header and protocol, set before the exporter reads them.
  applyNeatEnv()
  // Ours or theirs, decided before the SDK starts: the API keeps the first
  // registration, so a provider already there is the app's or a vendor's.
  const theirs = registeredBefore(deps.trace)
  // NEAT's processors are built before anything starts. If they can't be,
  // this throws and the SDK never starts, so nothing exports (#2376).
  const built = buildSpanProcessors(deps.require)
  const sdk = new deps.NodeSDK({
    // postgres.js and the pre-3.3 mongodb lines have no upstream instrumentation;
    // NEAT ships its own. The
    // OpenFeature hook records flag evaluations, only in apps that load the SDK.
    instrumentations: [
      deps.getNodeAutoInstrumentations(autoInstrumentationConfig()),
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

  if (theirs !== undefined) {
    // The instrumentations record onto the app's provider; NEAT's own SDK
    // never becomes global, so its gate never sees a span.
    attachToTheirs(theirs)
  } else {
    // On NEAT's own SDK, confirm once that spans from the global tracer pass
    // the strip (and the app's redaction) at start and at end, ahead of the
    // exporter. The gate already holds back every span that didn't; this is
    // the same rule checked up front, so a wiring fault is said out loud. On a
    // fault the SDK shuts down before the app runs and the entry prints its one
    // "OpenTelemetry failed to start" line.
    const fault = built.gate.check(deps.trace.getTracer('@neat.is/otel-node'))
    if (fault) {
      if (typeof sdk.shutdown === 'function') {
        try {
          sdk.shutdown()!.catch(() => {})
        } catch {
          // Shutting down is best-effort; the throw below still reports the fault.
        }
      }
      throw new Error(`[neat] ${fault}, so tracing is off and nothing is exported`)
    }
    const slot = built.slot
    setSlot({ push: (p) => void slot.processors.push(p), unshift: (p) => void slot.processors.unshift(p) })
  }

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

// Instrumentation is ambient: it must never break the host app. The entry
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
