// Loaded with --require BEFORE the preload: the app's own OpenTelemetry setup,
// as a vendor SDK does it. Its provider exports to APP_SINK with a Simple
// processor. It takes extra processors through addSpanProcessor (run ahead of
// its exporter) but exposes no processor list, so NEAT can't confirm anything
// is placed ahead of its exporter.
const api = require('@opentelemetry/api')
const { tracing } = require('@opentelemetry/sdk-node')
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http')
const extra = []
const forward = {
  onStart: (s, c) => extra.forEach((p) => p.onStart(s, c)),
  onEnd: (s) => extra.forEach((p) => p.onEnd(s)),
  forceFlush: async () => {},
  shutdown: async () => {},
}
const real = new tracing.BasicTracerProvider({
  spanProcessors: [forward, new tracing.SimpleSpanProcessor(new OTLPTraceExporter({ url: process.env.APP_SINK }))],
})
api.trace.setGlobalTracerProvider({
  getTracer: (name, version, options) => real.getTracer(name, version, options),
  addSpanProcessor: (p) => extra.push(p),
})
globalThis.__appProvider = real
