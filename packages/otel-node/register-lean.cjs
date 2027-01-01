'use strict'
// The Next.js entry's start (neat#2687): register.cjs's gate and one-copy claim, then the SDK from dist/lean.cjs, one
// bundled file, instead of @opentelemetry/sdk-node and every instrumentation package. Same span processors, the same
// instrumentations, the same privacy gate; a cold serverless start reads one file rather than hundreds.

function skipPreload() {
  try {
    return require('./dist/gate.cjs').skipPreload() !== undefined
  } catch (_e) {
    return false
  }
}

function claimCopy() {
  try {
    let version = 'unknown'
    try {
      version = require('./package.json').version
    } catch (_e) {}
    const plan = require('./copies.cjs').claim({ path: __filename, version, entry: 'register-lean.cjs' })
    return plan.sdk ? { claimed: plan.marker } : false
  } catch (_e) {
    return {}
  }
}

const claim = skipPreload() ? false : claimCopy()
if (claim) {
  try {
    const lean = require('./dist/lean.cjs')
    const { trace } = require('@opentelemetry/api')
    require('./dist/index.cjs').wire({
      NodeSDK: lean.LeanSDK,
      getNodeAutoInstrumentations: lean.leanInstrumentations,
      trace,
      require: lean.leanRequire(require),
      loaders: { require },
      ...claim,
    })
  } catch (err) {
    try {
      require('./dist/index.cjs').warnInactive(err)
    } catch (_e) {
      console.warn('[neat] OpenTelemetry failed to start; running without OBSERVED tracing: ' + err)
    }
  }
}
