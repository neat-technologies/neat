'use strict'
// Attachment entry: `node --require @neat.is/otel-node/register`.
// Loads the OTel SDK synchronously so init ordering is preserved before the app
// module runs, then starts it with NEAT's span processors. Ambient-safe: a missing
// dep or a wiring fault degrades to running without OBSERVED tracing, never a
// crash of the host app.

// Start nothing, before any OpenTelemetry module loads, in a package manager or
// task runner that inherited NODE_OPTIONS (the app it launches still starts),
// when tracing is switched off, or when no traces endpoint resolves
// (sdk-install.md, Tooling skip list and No endpoint, no SDK).
function skipPreload() {
  try {
    return require('./dist/gate.cjs').skipPreload() !== undefined
  } catch (_e) {
    // The check is best-effort: without it, the process starts as before.
    return false
  }
}

// One copy per process (copies.cjs): a copy loaded after another starts nothing.
// Returns this copy's claim for wire(), or false when another copy claimed it.
function claimCopy() {
  try {
    let version = 'unknown'
    try {
      version = require('./package.json').version
    } catch (_e) {}
    const plan = require('./copies.cjs').claim({ path: __filename, version, entry: 'register.cjs' })
    return plan.sdk ? { claimed: plan.marker } : false
  } catch (_e) {
    // The check is best-effort: without it, the copy starts as before.
    return {}
  }
}

// The tooling and endpoint checks come first: a process that starts nothing
// claims nothing, so the key always means a copy started.
const claim = skipPreload() ? false : claimCopy()
if (claim) {
  try {
    const { NodeSDK } = require('@opentelemetry/sdk-node')
    const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node')
    const { trace } = require('@opentelemetry/api')
    require('./dist/index.cjs').wire({ NodeSDK, getNodeAutoInstrumentations, trace, require, loaders: { require }, ...claim })
  } catch (err) {
    try {
      require('./dist/index.cjs').warnInactive(err)
    } catch (_e) {
      console.warn('[neat] OpenTelemetry failed to start; running without OBSERVED tracing: ' + err)
    }
  }
}
