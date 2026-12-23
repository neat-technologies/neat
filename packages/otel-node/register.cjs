'use strict'
// Attachment entry: `node --require @neat.is/otel-node/register`.
// Loads the OTel SDK synchronously so init ordering is preserved before the app
// module runs, then starts it with NEAT's span processors. Ambient-safe: a missing
// dep or a wiring fault degrades to running without OBSERVED tracing, never a
// crash of the host app.

// A package manager or task runner that inherited NODE_OPTIONS starts nothing
// here; the app it launches still does (sdk-install.md, Node tooling skip list).
function isToolingProcess() {
  try {
    return require('./dist/tooling.cjs').skipToolingProcess()
  } catch (_e) {
    // The check is best-effort: without it, the process starts as before.
    return false
  }
}

if (!isToolingProcess()) {
  try {
    const { NodeSDK } = require('@opentelemetry/sdk-node')
    const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node')
    const { trace } = require('@opentelemetry/api')
    require('./dist/index.cjs').wire({ NodeSDK, getNodeAutoInstrumentations, trace, require, loaders: { require } })
  } catch (err) {
    try {
      require('./dist/index.cjs').warnInactive(err)
    } catch (_e) {
      console.warn('[neat] OpenTelemetry failed to start; running without OBSERVED tracing: ' + err)
    }
  }
}
