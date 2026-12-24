// #2376: wires the real NodeSDK with its real OTLP exporter, then makes and
// ends spans the way an app would. FAIL_CLOSED picks how attaching fails:
//   1      a trace API whose provider can't take a processor at all;
//   strip  the real provider, except that the privacy strip never lands in its
//          processor list (merge of #2378 and #2383: the strip is confirmed too).
// With NEAT's processors unattached, nothing may reach the exporter's endpoint.
// FIRST_SPAN_DB_ERROR=1 makes the first span a database client span failing
// with a pg-shaped 22P02 error that carries a canary, right after startup.
const { NodeSDK } = require('@opentelemetry/sdk-node')
const api = require('@opentelemetry/api')
const { wire, warnInactive } = require('../../dist/index.cjs')

function withoutStrip() {
  return {
    getTracerProvider() {
      const real = api.trace.getTracerProvider().getDelegate()
      return {
        addSpanProcessor(p) {
          if (p && p.constructor && p.constructor.name === 'NeatQueryStripSpanProcessor') return
          real.addSpanProcessor(p)
        },
        get _registeredSpanProcessors() {
          return real._registeredSpanProcessors
        },
      }
    },
  }
}
const mode = process.env.FAIL_CLOSED
const traceApi = mode === '1' ? { getTracerProvider: () => ({}) } : mode === 'strip' ? withoutStrip() : api.trace
try {
  wire({ NodeSDK, getNodeAutoInstrumentations: () => [], trace: traceApi })
} catch (err) {
  warnInactive(err)
}
const tracer = api.trace.getTracer('fail-closed')
if (process.env.FIRST_SPAN_DB_ERROR === '1') {
  const span = tracer.startSpan('SELECT postgres', { kind: api.SpanKind.CLIENT, attributes: { 'db.system': 'postgresql' } })
  const err = Object.assign(new Error('invalid input syntax for type integer: "user@example.com-CANARY-5521"'), { name: 'DatabaseError', code: '22P02' })
  span.recordException(err)
  span.setStatus({ code: api.SpanStatusCode.ERROR, message: err.message })
  span.end()
}
for (let i = 0; i < 3; i++) tracer.startActiveSpan('work-' + i, (s) => s.end())
// Past the batch delay, so an exporter still running would have sent.
setTimeout(() => process.exit(0), 600)
