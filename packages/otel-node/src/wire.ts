// Wires NEAT's call-site processor onto a started NodeSDK. The OTel modules are
// injected (not imported here) so the CJS entry can load them synchronously
// (`--require` needs init ordering preserved) and the ESM entry can `await
// import` them (top-level await), without this file having to be built twice.
import { trace } from '@opentelemetry/api'
import { NeatCallSiteSpanProcessor } from './processor.js'
import { stripStatementsEnabled } from './privacy.js'
import { installFacades } from './facades/index.js'
import type { ModuleLoaders } from './facades/kit.js'
import { applyNeatEnv, loadExtraInstrumentations, loadRedactor } from './env.js'
import { warnOnFirstExportFailure } from './export-warning.js'
import { PostgresJsInstrumentation } from './instrumentations/postgres-js.js'
import { MongodbCoreInstrumentation } from './instrumentations/mongodb-core.js'
import { OpenFeatureInstrumentation } from './instrumentations/openfeature.js'
import { flushOnExit } from './exit.js'
import {
  NeatQueryStripSpanProcessor,
  stripClientEnabled,
  stripDbErrorsEnabled,
  stripPathEnabled,
  stripQueryEnabled,
  stripRedisEnabled,
} from './privacy.js'
import { NeatSessionIdSpanProcessor } from './session.js'
import { tracingDisabled } from './gate.js'

// Shared with the processor's context wraps; keeps a double `--require` +
// `--import` (or a leftover injected init) from registering twice in one process.
// The register entries claim the same key first, with a record of the copy
// (copies.cjs, sdk-install.md One copy per process); copies before that set
// `true` here.
const REGISTERED = Symbol.for('neat.otel.registered')

export interface WireDeps {
  NodeSDK: new (config: { instrumentations: unknown[] }) => { start: () => void; shutdown?: () => Promise<unknown> }
  getNodeAutoInstrumentations: () => unknown
  trace: { getTracerProvider: () => unknown }
  // How the handler-entry and off-stack facades hook the app's modules. The
  // ESM entry must pass these: its build has no `require`, and an ESM `import`
  // is visible only to import-in-the-middle.
  loaders?: ModuleLoaders
  // The record this copy's register entry set under the one-copy key, when it
  // claimed the SDK start. Any other value there means another copy did.
  claimed?: unknown
}

interface ProcessorHost {
  addSpanProcessor: (p: unknown) => void
  _registeredSpanProcessors?: unknown[]
}

// The started SDK provider behind the global proxy, if it can take a processor.
function resolveProvider(api: { getTracerProvider: () => unknown }): ProcessorHost | undefined {
  const provider = api.getTracerProvider() as { getDelegate?: () => unknown } | undefined
  const delegate = (provider && typeof provider.getDelegate === 'function' ? provider.getDelegate() : provider) as
    | Partial<ProcessorHost>
    | undefined
  return delegate && typeof delegate.addSpanProcessor === 'function' ? (delegate as ProcessorHost) : undefined
}

// Adds a span processor to the provider the preload started, so a second
// consumer of the same spans (Sentry's SentrySpanProcessor under
// `skipOpenTelemetrySetup: true`, #1965) can share one OpenTelemetry setup
// instead of registering a rival provider. Returns false, and changes nothing,
// when no started provider is found (the preload is not active).
export function addSpanProcessor(processor: unknown, api: { getTracerProvider: () => unknown } = trace): boolean {
  const host = resolveProvider(api)
  if (!host) return false
  host.addSpanProcessor(processor)
  return true
}

// Like addSpanProcessor, but the processor runs before the exporter, so it can
// change or remove attributes and events set at any point in a span's life
// before they are serialised. Use this for an app's own redaction. Returns
// false when no started provider is found, or when the processor couldn't be
// placed first (it is still added; it then only sees a span's start reliably).
export function addSpanProcessorFirst(processor: unknown, api: { getTracerProvider: () => unknown } = trace): boolean {
  const host = resolveProvider(api)
  if (!host) return false
  return placeFirst(host, processor)
}

// The off switch: NEAT_OTEL_DISABLED=1 (or OTEL_SDK_DISABLED=true, the
// standard OpenTelemetry one) leaves the preload in NODE_OPTIONS but starts
// nothing: no SDK, no exporter, no module hooks. The register entries check it
// before loading the SDK (gate.ts); wire() checks again for direct callers.
export { tracingDisabled }

// Adds a processor and moves it to the front of the provider's list, so it runs
// before the exporter's batch processor. The batch processor can serialise a
// span inside its own onEnd (when that span fills a batch), so a strip that runs
// after it would miss attributes and events set during the span's life. The
// provider's MultiSpanProcessor iterates this same array, so reordering it in
// place takes effect. Returns whether the processor ended up first.
function placeFirst(host: ProcessorHost, processor: unknown): boolean {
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

// Attaches NEAT's processors to the started provider, and throws when they
// aren't attached: no provider, a throwing addSpanProcessor, or a readable
// processor list that lacks the strip or the call-site processor. On the
// provider NEAT's own SDK registered (`ours`), it also throws when the strip or
// the app's redaction can't be placed ahead of the exporter: their onEnd work
// (database error text, late attributes) would run after export.
function attachProcessors(deps: WireDeps, ours: boolean): void {
  // NodeSDK keeps its env-configured OTLP exporter; add the call-site processor
  // to the started provider via addSpanProcessor (passing spanProcessors to the
  // constructor would replace the exporter). Assert it attached — a silent
  // wiring miss would ship service-level-only spans (file-awareness.md §4).
  const delegate = resolveProvider(deps.trace)
  if (!delegate) {
    throw new Error(
      '[neat] could not resolve a TracerProvider to attach the call-site processor; file-first OBSERVED capture would be silent',
    )
  }
  // Query strings off HTTP spans, and the end user's address and user agent off
  // server spans, before export, unless NEAT_OTEL_STRIP_QUERY=0 or
  // NEAT_OTEL_STRIP_CLIENT=0 (#1965). It strips in onStart and again in onEnd,
  // and goes first in the processor list so its onEnd runs before the exporter's.
  // session.id from baggage onto each span, the one key a Recon flow is tied by
  // (recon-flows.md section 1). It sets the attribute at start, so it needs no place
  // ahead of the exporter.
  delegate.addSpanProcessor(new NeatSessionIdSpanProcessor())
  // The app's own redaction (NEAT_OTEL_REDACT_MODULE, #1978) goes ahead of the
  // exporter too. It is placed first here and the built-in strip is placed
  // first after it, so the order is: built-in strip, the app's rules, exporter.
  const redactor = loadRedactor()
  const redactorFirst = redactor ? placeFirst(delegate, redactor) : true
  const query = stripQueryEnabled()
  const client = stripClientEnabled()
  // Also on by default (#1978): the templated route in place of a server span's
  // concrete path, no path on calls to push services (NEAT_OTEL_STRIP_PATH=0),
  // and Redis commands without their arguments (NEAT_OTEL_STRIP_REDIS=0).
  const pathStrip = stripPathEnabled()
  const redis = stripRedisEnabled()
  // A database server's error text, which can echo a bound value, off database
  // client spans (NEAT_OTEL_STRIP_DB_ERRORS=0 keeps it, #2370).
  const dbErrors = stripDbErrorsEnabled()
  // Literals in database statements read `?` (NEAT_OTEL_STRIP_STATEMENTS=0
  // keeps them, #2386).
  const statements = stripStatementsEnabled()
  // Placed even with every strip off: it also checks each server span's route
  // against the request it served (route.ts, #2271).
  const strip = new NeatQueryStripSpanProcessor({ query, client, path: pathStrip, redis, dbErrors, statements })
  const stripFirst = placeFirst(delegate, strip)
  const processor = new NeatCallSiteSpanProcessor()
  delegate.addSpanProcessor(processor)
  const registered = delegate._registeredSpanProcessors
  if (Array.isArray(registered) && registered.indexOf(strip) === -1) {
    throw new Error('[neat] the privacy strip did not attach to the active TracerProvider')
  }
  if (Array.isArray(registered) && registered.indexOf(processor) === -1) {
    throw new Error('[neat] call-site processor did not attach to the active TracerProvider')
  }
  // Attached but not first. On NEAT's own SDK that fails closed like an
  // unattached strip. On a provider the app or a vendor registered, NEAT
  // leaves it exporting as it would without NEAT, and says so once.
  const unplaced = [!stripFirst && 'the privacy strip', !redactorFirst && 'NEAT_OTEL_REDACT_MODULE'].filter(Boolean).join(' and ')
  if (!unplaced) return
  if (ours) {
    throw new Error(
      `[neat] ${unplaced} could not be placed ahead of the exporter, so tracing is off to keep database error text and other stripped values from leaving. The started TracerProvider exposes no processor list NEAT can reorder, which points to an @opentelemetry/sdk-trace-base other than the 1.x line @neat.is/otel-node is built against (often an override or dedupe); let @neat.is/otel-node resolve its own OpenTelemetry versions, or set NEAT_OTEL_DISABLED=1 to stop this message.`,
    )
  }
  console.warn(
    `[neat] the app's own TracerProvider was registered before the preload, and ${unplaced} could not be placed ahead of its exporter. NEAT leaves that provider exporting as it is, so text set after a span starts (database error text included) may leave unredacted. Remove the app's own provider setup to let the preload own the SDK, or redact in a processor the app places ahead of its exporter.`,
  )
}

export function wire(deps: WireDeps): void {
  const g = globalThis as unknown as Record<symbol, unknown>
  if (g[REGISTERED] && (deps.claimed === undefined || g[REGISTERED] !== deps.claimed)) return
  if (!g[REGISTERED]) g[REGISTERED] = true

  if (tracingDisabled()) {
    console.warn('[neat] tracing is switched off (NEAT_OTEL_DISABLED or OTEL_SDK_DISABLED); the app is running without OBSERVED tracing.')
    return
  }

  // Endpoint, auth header and protocol, set before the SDK reads them.
  applyNeatEnv()
  const sdk = new deps.NodeSDK({
    // postgres.js and the pre-3.3 mongodb lines have no upstream instrumentation;
    // NEAT ships its own. The
    // OpenFeature hook records flag evaluations, only in apps that load the SDK.
    instrumentations: [
      deps.getNodeAutoInstrumentations(),
      new PostgresJsInstrumentation(),
      // mongodb 2.x / 3.0-3.2 (mongodb-core); the upstream instrumentation starts at 3.3.
      new MongodbCoreInstrumentation(),
      new OpenFeatureInstrumentation(),
      ...loadExtraInstrumentations(),
    ],
  })
  // A provider already registered globally is the app's or a vendor's, not
  // the one this SDK is about to register (the API keeps the first).
  const ours = resolveProvider(deps.trace) === undefined
  sdk.start()

  // NEAT's processors attach to the provider the started SDK registered, so the
  // exporter is already live. If they don't attach, fail closed: shut the SDK
  // down before the app runs, so no span leaves without passing the strip
  // (sdk-install.md, NEAT's processors attach, or nothing exports; #2376).
  // Wiring is synchronous, so no app span exists yet for the shutdown to flush.
  try {
    attachProcessors(deps, ours)
  } catch (err) {
    if (typeof sdk.shutdown === 'function') {
      try {
        sdk.shutdown()!.catch(() => {})
      } catch {
        // Shutting down is best-effort; the throw below still reports the fault.
      }
    }
    throw err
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
