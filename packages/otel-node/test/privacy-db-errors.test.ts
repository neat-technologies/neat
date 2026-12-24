import { describe, it, expect } from 'vitest'
import { tracing } from '@opentelemetry/sdk-node'
import { SpanStatusCode } from '@opentelemetry/api'
import { DB_ERROR_REDACTED, isDbErrorType, NeatQueryStripSpanProcessor, redactDbErrorText, stripDbErrorsEnabled } from '../src/privacy.js'
import { addSpanProcessor, addSpanProcessorFirst } from '../src/wire.js'

// otel-ingest.md, NEAT's Node preload redacts database error text before export (#2370).

const VALUE = 'user@example.com'
const MESSAGE = `invalid input syntax for type integer: "${VALUE}"`
const FRAMES = ['    at ErrorResponse (/app/node_modules/postgres/cjs/src/connection.js:818:30)', '    at chargeCard (/app/src/orders.js:12:5)']

function dbSpan(over: Record<string, unknown> = {}) {
  return {
    kind: 2,
    attributes: { 'db.system': 'postgresql', 'db.statement': 'select $1::int' } as Record<string, unknown>,
    status: { code: 2, message: MESSAGE },
    events: [
      {
        name: 'exception',
        attributes: {
          'exception.type': '22P02',
          'exception.message': MESSAGE,
          'exception.stacktrace': [`PostgresError: ${MESSAGE}`, ...FRAMES].join('\n'),
        } as Record<string, unknown>,
      },
    ],
    ...over,
  }
}

describe('redactDbErrorText', () => {
  it('replaces the message in status, exception.message and the stack header, keeping type, code and frames', () => {
    const span = dbSpan()
    expect(redactDbErrorText(span).length).toBeGreaterThan(0)
    expect(JSON.stringify(span)).not.toContain(VALUE)
    expect(span.status).toEqual({ code: 2, message: DB_ERROR_REDACTED })
    const a = span.events[0]!.attributes
    expect(a['exception.type']).toBe('22P02')
    expect(a['exception.message']).toBe(DB_ERROR_REDACTED)
    expect(a['exception.stacktrace']).toBe([`PostgresError: ${DB_ERROR_REDACTED}`, ...FRAMES].join('\n'))
    expect(span.attributes['db.statement']).toBe('select $1::int')
  })

  it('drops a multi-line message header whole', () => {
    const span = dbSpan()
    span.events[0]!.attributes['exception.stacktrace'] = [`error: duplicate key value`, `DETAIL: Key (email)=(${VALUE}) already exists.`, ...FRAMES].join('\n')
    redactDbErrorText(span)
    expect(span.events[0]!.attributes['exception.stacktrace']).toBe([`error: ${DB_ERROR_REDACTED}`, ...FRAMES].join('\n'))
  })

  it('reads db.system.name too, and redacts a status-only span (pg, mysql2, mongodb)', () => {
    const span = dbSpan({ attributes: { 'db.system.name': 'mysql' }, events: [] })
    expect(redactDbErrorText(span).length).toBeGreaterThan(0)
    expect(span.status.message).toBe(DB_ERROR_REDACTED)
  })

  it('keeps the text of a Node network error, which names the peer and no value', () => {
    const msg = 'connect ECONNREFUSED 127.0.0.1:5432'
    const span = dbSpan({
      status: { code: 2, message: msg },
      events: [{ name: 'exception', attributes: { 'exception.type': 'ECONNREFUSED', 'exception.message': msg, 'exception.stacktrace': `Error: ${msg}\n${FRAMES[0]}` } }],
    })
    expect(redactDbErrorText(span)).toEqual([])
    expect(span.status.message).toBe(msg)
  })

  // Outside a database client span, only an exception typed as a database
  // error is touched (next block); an app's own error keeps its text.
  it.each([
    ['a server span', { kind: 1 }],
    ['a span with no db.system', { attributes: { 'http.method': 'GET' } }],
  ])('leaves an app error on %s alone', (_label, over) => {
    const span = dbSpan(over)
    span.events[0]!.attributes['exception.type'] = 'TypeError'
    expect(redactDbErrorText(span)).toEqual([])
    expect(span.status.message).toBe(MESSAGE)
  })

  it('is on unless NEAT_OTEL_STRIP_DB_ERRORS switches it off', () => {
    expect(stripDbErrorsEnabled({})).toBe(true)
    expect(stripDbErrorsEnabled({ NEAT_OTEL_STRIP_DB_ERRORS: '0' })).toBe(false)
    expect(stripDbErrorsEnabled({ NEAT_OTEL_STRIP_DB_ERRORS: 'off' })).toBe(false)
  })
})

// A driver's error recorded on a span that isn't the database span: a
// framework's request-handler span (fastify records the handler's error), or
// the app's own span. Shapes as captured from real postgres.js and pg errors.
describe('a database error recorded on another span', () => {
  it.each([
    ['fastify request handler (INTERNAL)', 1, { 'fastify.type': 'request_handler' }],
    ["the app's own span (INTERNAL)", 1, {}],
    ['an HTTP server span', 2, { 'http.route': '/orders' }],
  ])('%s loses the text and keeps type and frames', (_label, kind, attributes) => {
    const span = dbSpan({ kind, attributes })
    expect(redactDbErrorText(span).length).toBeGreaterThan(0)
    expect(JSON.stringify(span)).not.toContain(VALUE)
    expect(span.status.message).toBe(DB_ERROR_REDACTED)
    expect(span.events[0]!.attributes['exception.type']).toBe('22P02')
    expect(span.events[0]!.attributes['exception.stacktrace']).toBe([`PostgresError: ${DB_ERROR_REDACTED}`, ...FRAMES].join('\n'))
  })

  // The exception.type values captured from real driver errors (@neat.is/types/redact, db-error-types.json).
  it.each(['22P02', '23505', '42601', '42P01', 'P2010', 'P2002', 'PrismaClientValidationError', '11000', '121', 'ER_DUP_ENTRY', 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', 'ER_PARSE_ERROR'])(
    'treats %s as a database error type',
    (t) => expect(isDbErrorType(t)).toBe(true),
  )

  it.each(['Error', 'TypeError', 'EPIPE', 'EPERM', 'ECONNREFUSED', 'ERR_HTTP_HEADERS_SENT', 'abc12', undefined])('does not treat %s as one', (t) =>
    expect(isDbErrorType(t)).toBe(false),
  )

  // The status is replaced outright once a database error on the span was
  // redacted and the span failed (c7's second review on #2383).
  it("leaves another error's text, and replaces the failed span's status", () => {
    const span = {
      kind: 1,
      attributes: {},
      status: { code: 2, message: 'handler failed' },
      events: [
        { name: 'exception', attributes: { 'exception.type': 'TypeError', 'exception.message': 'x is undefined' } as Record<string, unknown> },
        { name: 'exception', attributes: { 'exception.type': '22P02', 'exception.message': MESSAGE } as Record<string, unknown> },
      ],
    }
    expect(redactDbErrorText(span).length).toBeGreaterThan(0)
    expect(span.status.message).toBe(DB_ERROR_REDACTED)
    expect(span.events[0]!.attributes['exception.message']).toBe('x is undefined')
    expect(span.events[1]!.attributes['exception.message']).toBe(DB_ERROR_REDACTED)
  })
})

// The exception and status are set after the span starts. A Simple processor
// exports inside its own onEnd, the batch processor's worst case.
describe('ordering ahead of the exporter', () => {
  async function exportFailedQuery(add: typeof addSpanProcessorFirst, opts = {}) {
    const exporter = new tracing.InMemorySpanExporter()
    const seen: string[] = []
    const copying = {
      export(spans: unknown[], cb: (r: { code: number }) => void) {
        for (const sp of spans) {
          const s = sp as { status: unknown; events: unknown }
          seen.push(JSON.stringify({ status: s.status, events: s.events }))
        }
        exporter.export(spans as never, cb as never)
      },
      shutdown: async () => {},
    }
    const provider = new tracing.BasicTracerProvider({ spanProcessors: [new tracing.SimpleSpanProcessor(copying as never)] } as never)
    add(new NeatQueryStripSpanProcessor(opts), { getTracerProvider: () => provider })
    const span = provider.getTracer('t').startSpan('select', { kind: 2, attributes: { 'db.system': 'postgresql' } })
    const err = Object.assign(new Error(MESSAGE), { code: '22P02', name: 'PostgresError' })
    span.recordException(err)
    span.setStatus({ code: SpanStatusCode.ERROR, message: err.message })
    span.end()
    await provider.forceFlush()
    return seen[0] ?? ''
  }

  it('redacts what the exporter serialises when placed first', async () => {
    const out = await exportFailedQuery(addSpanProcessorFirst)
    expect(out).not.toContain(VALUE)
    expect(out).toContain('22P02')
    expect(out).toContain(DB_ERROR_REDACTED)
  })

  it('is too late when appended after the exporter (why the order matters)', async () => {
    expect(await exportFailedQuery(addSpanProcessor)).toContain(VALUE)
  })

  it('keeps the text when switched off', async () => {
    expect(await exportFailedQuery(addSpanProcessorFirst, { dbErrors: false })).toContain(VALUE)
  })
})

// The network carve-out needs Node's own message shape, not only an E-code:
// tedious reports a server error as EREQUEST with the server's text.
describe('the Node network error carve-out on a database client span', () => {
  it('does not keep a server error typed with an E-code (tedious EREQUEST)', () => {
    const msg = `Conversion failed when converting the nvarchar value '${VALUE}' to data type int.`
    const span = dbSpan({
      attributes: { 'db.system': 'mssql' },
      status: { code: 2, message: msg },
      events: [{ name: 'exception', attributes: { 'exception.type': 'EREQUEST', 'exception.message': msg } }],
    })
    redactDbErrorText(span)
    expect(JSON.stringify(span)).not.toContain(VALUE)
  })
})
