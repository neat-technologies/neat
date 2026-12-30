import { describe, it, expect } from 'vitest'
import { tracing } from '@opentelemetry/sdk-node'
import { SpanKind, SpanStatusCode } from '@opentelemetry/api'
import { DB_ERROR_REDACTED, NeatQueryStripSpanProcessor, redactGrpcErrorText } from '../src/privacy.js'

// The preload takes the ingest stack rule (otel-ingest.md): every line of a stack
// that is not a frame is message text, so text after the first frame goes too,
// not only the header. A Node stack carries such text when a library or the app
// prints a cause or an AggregateError's errors into it.

const VALUE = 'canary-7f3a@example.com'
const MESSAGE = `invalid input syntax for type integer: "${VALUE}"`

function exportOne(record: (span: import('@opentelemetry/api').Span) => void) {
  const exporter = new tracing.InMemorySpanExporter()
  const provider = new tracing.BasicTracerProvider({
    spanProcessors: [new NeatQueryStripSpanProcessor() as never, new tracing.SimpleSpanProcessor(exporter)],
  } as never)
  const span = provider.getTracer('t').startSpan('load', { kind: SpanKind.INTERNAL })
  record(span)
  span.end()
  const [out] = exporter.getFinishedSpans()
  return out!
}

function frames(stack: string): string[] {
  return stack.split('\n').filter((l) => /^\s+at\s/.test(l) || /^\s+\.\.\. \d+ more/.test(l))
}

describe('the stack rule: every non-frame line', () => {
  it('a cause printed after the first frame loses its text, every frame stays', () => {
    const err = Object.assign(new Error(`load failed: ${MESSAGE}`), { code: '22P02' })
    const cause = Object.assign(new Error(MESSAGE), { name: 'PostgresError' })
    err.stack = `${err.stack}\nCaused by: ${cause.stack}`
    const out = exportOne((span) => {
      span.recordException(err)
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message })
    })
    const ev = out.events.find((e) => e.name === 'exception')!.attributes!
    expect(JSON.stringify(out.events)).not.toContain(VALUE)
    expect(out.status.message).toBe(DB_ERROR_REDACTED)
    const stack = String(ev['exception.stacktrace'])
    expect(frames(stack)).toEqual(frames(err.stack!))
    expect(stack).toContain(`Caused by: PostgresError: ${DB_ERROR_REDACTED}`)
  })

  it('an AggregateError with its errors printed into the stack', () => {
    const inner = [Object.assign(new Error(MESSAGE), { name: 'PostgresError', code: '22P02' }), new Error(`duplicate key value (email)=(${VALUE})`)]
    const agg = Object.assign(new AggregateError(inner, 'batch insert failed'), { code: '23505' })
    agg.stack = [agg.stack, ...inner.map((e) => `    [errors]: ${e.stack!.split('\n').join('\n    ')}`)].join('\n')
    const out = exportOne((span) => span.recordException(agg))
    const ev = out.events.find((e) => e.name === 'exception')!.attributes!
    expect(JSON.stringify(ev)).not.toContain(VALUE)
    expect(String(ev['exception.stacktrace'])).toMatch(/^AggregateError: database error text redacted/)
  })

  it('reads a failed gRPC call on semconv 1.45 (rpc.system.name, named rpc.status_code)', () => {
    const span = { kind: 3, attributes: { 'rpc.system.name': 'grpc', 'rpc.status_code': 'UNKNOWN' } as Record<string, unknown>, status: { code: 2, message: MESSAGE } }
    expect(redactGrpcErrorText(span)).toBe(true)
    expect(span.status.message).toBe('2 UNKNOWN')
  })
})
