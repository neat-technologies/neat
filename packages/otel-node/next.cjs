'use strict'
// Next.js entry (sdk-install.md, Framework hooks): the app's instrumentation
// file calls registerNeat() from its register(). It names the service, then
// starts the SDK through register.cjs, so the gate, the one-copy claim and the
// span processors are the preload's own. No ESM loader hook: Next bundles the
// app's code, and the packages it leaves external load through require.

const SERVICE_NAME_ATTR = /(?:^|,)\s*service\.name\s*=/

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
  require('./register.cjs')
}

module.exports = { registerNeat }
