// The app: five manual spans on whatever provider is global, then a flush.
const api = require('@opentelemetry/api')
const tracer = api.trace.getTracer('app')
for (let i = 0; i < 5; i++) tracer.startSpan('job-' + i).end()
setTimeout(() => globalThis.__appProvider.forceFlush().then(() => process.exit(0)), 300)
