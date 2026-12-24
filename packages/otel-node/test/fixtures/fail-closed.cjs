// #2376: wires the real NodeSDK with its real OTLP exporter, but hands wire() a
// trace API whose provider can't take a processor (FAIL_CLOSED=1), then makes
// and ends spans the way an app would. With the processors unattached, nothing
// may reach the exporter's endpoint.
const { NodeSDK } = require('@opentelemetry/sdk-node')
const api = require('@opentelemetry/api')
const { wire, warnInactive } = require('../../dist/index.cjs')

const unattachable = { getTracerProvider: () => ({}) }
try {
  wire({ NodeSDK, getNodeAutoInstrumentations: () => [], trace: process.env.FAIL_CLOSED === '1' ? unattachable : api.trace })
} catch (err) {
  warnInactive(err)
}
const tracer = api.trace.getTracer('fail-closed')
for (let i = 0; i < 3; i++) tracer.startActiveSpan('work-' + i, (s) => s.end())
// Past the batch delay, so an exporter still running would have sent.
setTimeout(() => process.exit(0), 600)
