// #2376 on the SDK 2.x line: wires the real NodeSDK with its real OTLP
// exporter, then makes and ends spans the way an app would. FAIL_CLOSED picks
// how NEAT's processors fail to run ahead of the exporter:
//   1          the SDK ignores the processors it is handed and builds its own
//              exporter from the environment;
//   strip      the privacy strip never lands in the SDK's processor list;
//   noreorder  the strip lands after the exporter, so its onEnd work (database
//              error text) would run after export.
// With NEAT's processors not ahead of the exporter, nothing may reach the
// exporter's endpoint.
// FIRST_SPAN_DB_ERROR=1 makes the first span a database client span failing
// with a pg-shaped 22P02 error that carries a canary, right after startup.
const { NodeSDK } = require('@opentelemetry/sdk-node')
const api = require('@opentelemetry/api')
const { wire, warnInactive } = require('../../dist/index.cjs')

const mode = process.env.FAIL_CLOSED
// throwing: the real wiring, with the strip's onEnd throwing for a span named
// "boom" only, so the startup check passes and app spans flow.
if (mode === 'throwing') {
  const { NeatQueryStripSpanProcessor } = require('../../dist/index.cjs')
  const onEnd = NeatQueryStripSpanProcessor.prototype.onEnd
  NeatQueryStripSpanProcessor.prototype.onEnd = function (span) {
    if (span && span.name === 'boom') throw new Error('strip failed for boom')
    return onEnd.call(this, span)
  }
}
function sdkFor(m) {
  if (m === '1') return class extends NodeSDK { constructor(c) { super({ ...c, spanProcessors: undefined }) } }
  if (m === 'strip') return class extends NodeSDK { constructor(c) { super({ ...c, spanProcessors: c.spanProcessors.slice(1) }) } }
  if (m === 'noreorder') {
    return class extends NodeSDK {
      constructor(c) {
        const [strip, ...rest] = c.spanProcessors
        super({ ...c, spanProcessors: [...rest, strip] })
      }
    }
  }
  return NodeSDK
}
try {
  wire({ NodeSDK: sdkFor(mode), getNodeAutoInstrumentations: () => [], trace: api.trace, require })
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
if (mode === 'throwing') {
  try {
    tracer.startSpan('boom', { attributes: { 'url.full': 'http://h/p?token=CANARY-9913' } }).end()
    console.log('boom ended without throwing')
  } catch (e) {
    console.error('APP SAW THROW ' + e.message)
  }
}
for (let i = 0; i < 3; i++) tracer.startActiveSpan('work-' + i, (s) => s.end())
// Past the batch delay, so an exporter still running would have sent.
setTimeout(() => process.exit(0), 600)
