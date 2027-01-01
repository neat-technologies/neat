'use strict'
// Next.js entry (sdk-install.md, Framework hooks): the app's instrumentation
// file calls registerNeat() from its register(). It names the service, then
// starts the SDK through register.cjs, so the gate, the one-copy claim and the
// span processors are the preload's own. No ESM loader hook: Next bundles the
// app's code, and the packages it leaves external load through require.

const SERVICE_NAME_ATTR = /(?:^|,)\s*service\.name\s*=/

// Next.js loads an ES-module package it keeps external (postgres.js, among others) with `import()`, which only
// import-in-the-middle's loader hook sees; a bundled `require` hook never does. So once the SDK has started, the hook
// is registered for the copy that started it, as register.mjs does at boot. Never a second hook: two stop an ESM app,
// and an older copy that left no record may have registered one (copies.cjs).
function registerEsmHook(g) {
  try {
    const { KEY, hookRegistered } = require('./copies.cjs')
    const owner = g[KEY]
    if (!owner || typeof owner !== 'object' || owner.hook) return false
    const { register } = require('node:module')
    if (typeof register !== 'function') return false
    const { pathToFileURL } = require('node:url')
    const path = require('node:path')
    // A literal require.resolve, so Next's file tracing carries the hook and import-in-the-middle into a standalone
    // or Vercel build (measured: without it a standalone build had neither, and postgres.js went untraced).
    // Resolved from the copy that started the SDK when that is another one, whose instrumentations listen on it.
    const own = !owner.path || path.dirname(owner.path) === __dirname
    const hook = own
      ? require.resolve('@opentelemetry/instrumentation/hook.mjs')
      : require.resolve('@opentelemetry/instrumentation/hook.mjs', { paths: [path.dirname(owner.path)] })
    register(pathToFileURL(hook).href)
    let version = 'unknown'
    try {
      version = require('./package.json').version
    } catch (_e) {}
    hookRegistered({ path: __filename, version }, g)
    return true
  } catch (_e) {
    // Without the hook, `import()`ed packages go untraced; everything else is as before.
    return false
  }
}

// Another tracer already in this process: a preload on the command line or in NODE_OPTIONS (OpenTelemetry's own
// \`--require @opentelemetry/auto-instrumentations-node/register\`, dd-trace, Sentry...), or a global tracer
// provider some SDK registered. A second SDK and a second loader hook can stop an ESM app, so NEAT then starts
// nothing. NEAT's own preload is not another tracer: register.cjs then finds its copy and starts nothing twice.
const OTHER_TRACER = /(?:^|\/)(?:@opentelemetry\/|dd-trace|@sentry\/|newrelic|@vercel\/otel|@splunk\/otel|@honeycombio\/|@highlight-run\/|@azure\/monitor-opentelemetry|@google-cloud\/opentelemetry|@traceloop\/)/
const PRELOAD = /^(?:--require|-r|--import|--loader|--experimental-loader)(?:=(.+))?$/

function preloadedSpecs(argv, nodeOptions) {
  const tokens = [...argv, ...String(nodeOptions || '').split(/\s+/).filter(Boolean)]
  const specs = []
  for (let i = 0; i < tokens.length; i++) {
    const m = PRELOAD.exec(tokens[i])
    if (!m) continue
    const spec = m[1] !== undefined ? m[1] : tokens[++i]
    if (spec) specs.push(spec.replace(/^['"]|['"]$/g, ''))
  }
  return specs
}

function otherTracer(proc, g) {
  const KEY = Symbol.for('neat.otel.registered')
  if (g[KEY]) return undefined
  const preload = preloadedSpecs(proc.execArgv || [], proc.env.NODE_OPTIONS).find(
    (spec) => !/@neat\.is\//.test(spec) && OTHER_TRACER.test(spec),
  )
  if (preload) return preload
  const api = g[Symbol.for('opentelemetry.js.api.1')]
  if (api && api.trace) return 'a global tracer provider another SDK registered'
  return undefined
}

function registerNeat(options) {
  const env = process.env
  // The Node SDK doesn't run in the edge runtime.
  if (env.NEXT_RUNTIME === 'edge') return
  const opts = options || {}
  // Explicit env wins, as it does for the preload (applyNeatEnv).
  if (typeof opts.serviceName === 'string' && opts.serviceName.trim() && !(env.OTEL_SERVICE_NAME || '').trim() && !SERVICE_NAME_ATTR.test(env.OTEL_RESOURCE_ATTRIBUTES || '')) {
    env.OTEL_SERVICE_NAME = opts.serviceName.trim()
  }
  if (Array.isArray(opts.instrumentations) && opts.instrumentations.length > 0 && !(env.NEAT_OTEL_INSTRUMENTATIONS || '').trim()) {
    env.NEAT_OTEL_INSTRUMENTATIONS = opts.instrumentations.join(',')
  }
  const other = otherTracer(process, globalThis)
  if (other) {
    console.warn(`[neat] tracing not started: another OpenTelemetry tracer is already running in this process (${other}). Point its exporter at NEAT instead (OTEL_EXPORTER_OTLP_TRACES_ENDPOINT).`)
    return
  }
  // The lean start: one bundled file with the same SDK behaviour, for a fast cold start (neat#2687).
  require('./register-lean.cjs')
  registerEsmHook(globalThis)
}

module.exports = { registerNeat, registerEsmHook, otherTracer, preloadedSpecs }
