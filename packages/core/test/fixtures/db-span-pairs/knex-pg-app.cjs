const { NodeSDK } = require('@opentelemetry/sdk-node')
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http')
const { KnexInstrumentation } = require('@opentelemetry/instrumentation-knex')
const { PgInstrumentation } = require('@opentelemetry/instrumentation-pg')
const sdk = new NodeSDK({
  serviceName: 'dbspan-node',
  traceExporter: new OTLPTraceExporter({ url: 'http://127.0.0.1:4399/v1/traces' }),
  instrumentations: [new KnexInstrumentation(), new PgInstrumentation()],
})
sdk.start()
const api = require('@opentelemetry/api')
const knex = require('knex')({ client: 'pg', connection: 'postgresql://postgres:pw@127.0.0.1:55499/shop' })
const tracer = api.trace.getTracer('dbspan-app')
;(async () => {
  await tracer.startActiveSpan('GET /users/:id', { kind: api.SpanKind.SERVER }, async (span) => {
    await knex('users').where({ id: 1 }).select('id', 'name')
    await knex('users').where({ id: 1 }).select('id', 'name')
    await knex.raw('SELECT count(*) FROM users')
    await knex.raw('SELECT count(*) FROM users')
    span.end()
  })
  await knex.destroy()
  await sdk.shutdown()
})()
