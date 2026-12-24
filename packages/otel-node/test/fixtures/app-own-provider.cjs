// Loaded with --require BEFORE the preload: the app's own OpenTelemetry setup,
// as a vendor SDK does it. Its provider exports to APP_SINK with a Simple
// processor and exposes addSpanProcessor but no processor list, so NEAT can't
// place anything ahead of its exporter.
const api = require('@opentelemetry/api')
const { tracing } = require('@opentelemetry/sdk-node')
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http')
const real = new tracing.BasicTracerProvider({
  spanProcessors: [new tracing.SimpleSpanProcessor(new OTLPTraceExporter({ url: process.env.APP_SINK }))],
})
api.trace.setGlobalTracerProvider({
  getTracer: (name, version, options) => real.getTracer(name, version, options),
  addSpanProcessor: (p) => real.addSpanProcessor(p),
})
globalThis.__appProvider = real
