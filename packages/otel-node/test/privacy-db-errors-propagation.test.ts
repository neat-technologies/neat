import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createRequire } from 'node:module'
import http from 'node:http'
import { context, ROOT_CONTEXT, SpanStatusCode, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express'
import { tracing } from '@opentelemetry/sdk-node'
import { DB_ERROR_REDACTED, DbErrorMessages, NeatQueryStripSpanProcessor, redactDbErrorText, redactGrpcErrorText } from '../src/privacy.js'
import { addSpanProcessorFirst } from '../src/wire.js'

// otel-ingest.md, NEAT's Node preload redacts database error text before
// export (#2370): a database error the app doesn't catch is recorded again on
// whatever span it lands on. Two paths, tested apart: the exception type
// (primary, any span, any trace, any order) and the per-trace memory (extra,
// for a wrapped message whose type says nothing).

const VALUE = 'user@example.com'
const MESSAGE = `invalid input syntax for type integer: "${VALUE}"`
const pgError = () => Object.assign(new Error(MESSAGE), { name: 'PostgresError', code: '22P02' })

// A provider whose exporter serialises each span as it ends (the batch
// processor's worst case), with the strip placed first as wire() places it.
function harness() {
  const seen: Array<{ name: string; kind: number; body: string }> = []
  const exporter = {
    export(spans: Array<{ name: string; kind: number; status: unknown; events: unknown; attributes: unknown }>, cb: (r: { code: number }) => void) {
      for (const sp of spans) seen.push({ name: sp.name, kind: sp.kind, body: JSON.stringify({ s: sp.status, e: sp.events, a: sp.attributes }) })
      cb({ code: 0 })
    },
    shutdown: async () => {},
  }
  const provider = new tracing.BasicTracerProvider({ spanProcessors: [new tracing.SimpleSpanProcessor(exporter as never)] } as never)
  expect(addSpanProcessorFirst(new NeatQueryStripSpanProcessor(), { getTracerProvider: () => provider })).toBe(true)
  return { provider, tracer: provider.getTracer('t'), seen }
}

function fail(span: { recordException: (e: Error) => void; setStatus: (s: { code: number; message?: string }) => void }, err: Error, status = err.message) {
  span.recordException(err)
  span.setStatus({ code: SpanStatusCode.ERROR, message: status })
}

describe('primary: the exception type, with no help from the memory', () => {
  it('redacts a database error in another trace (a queued job)', () => {
    const { tracer, seen } = harness()
    const client = tracer.startSpan('select', { kind: 2, attributes: { 'db.system': 'postgresql' } })
    fail(client, pgError())
    client.end()
    // The job runs later, in a trace of its own.
    const job = tracer.startSpan('job', {}, ROOT_CONTEXT)
    expect(job.spanContext().traceId).not.toBe(client.spanContext().traceId)
    fail(job, pgError(), 'job failed: ' + MESSAGE)
    job.end()
    for (const s of seen) expect(s.body).not.toContain(VALUE)
    expect(seen.find((s) => s.name === 'job')!.body).toContain('22P02')
  })

  it("redacts a span that ends before the database span does (nothing remembered yet)", () => {
    const { tracer, seen } = harness()
    const parent = tracer.startSpan('handler')
    const ctx = trace.setSpan(context.active(), parent)
    const client = tracer.startSpan('select', { kind: 2, attributes: { 'db.system': 'postgresql' } }, ctx)
    const early = tracer.startSpan('early', {}, ctx)
    fail(early, pgError())
    early.end()
    fail(client, pgError())
    client.end()
    parent.end()
    expect(seen.map((s) => s.name)).toEqual(['early', 'select', 'handler'])
    for (const s of seen) expect(s.body).not.toContain(VALUE)
  })

  it('works with an empty memory, called directly', () => {
    const span = { kind: 1, attributes: {}, status: { code: 2, message: 'load failed: ' + MESSAGE }, events: [{ name: 'exception', attributes: { 'exception.type': '22P02', 'exception.message': MESSAGE } as Record<string, unknown> }] }
    redactDbErrorText(span, [])
    expect(JSON.stringify(span)).not.toContain(VALUE)
  })
})

describe('extra: the per-trace memory, for a wrapped message typed Error', () => {
  const wrapped = () => new Error('Query failed: ' + MESSAGE)

  it('redacts the wrapped message on a later span of the same trace', () => {
    const { tracer, seen } = harness()
    const parent = tracer.startSpan('handler')
    const ctx = trace.setSpan(context.active(), parent)
    const client = tracer.startSpan('select', { kind: 2, attributes: { 'db.system': 'postgresql' } }, ctx)
    fail(client, pgError())
    client.end()
    fail(parent, wrapped())
    parent.end()
    for (const s of seen) expect(s.body).not.toContain(VALUE)
    expect(seen.find((s) => s.name === 'handler')!.body).toContain('"exception.type":"Error"')
  })

  it("can't help in another trace (why the type is the primary rule)", () => {
    const { tracer, seen } = harness()
    const client = tracer.startSpan('select', { kind: 2, attributes: { 'db.system': 'postgresql' } })
    fail(client, pgError())
    client.end()
    const job = tracer.startSpan('job', {}, ROOT_CONTEXT)
    fail(job, wrapped())
    job.end()
    expect(seen.find((s) => s.name === 'job')!.body).toContain(VALUE)
  })

  it('is bounded: per-trace cap, trace cap, local root end and TTL', () => {
    let now = 0
    const m = new DbErrorMessages(2, 2, 1000, () => now)
    m.started('t1', 'root')
    m.remember('t1', ['a'.repeat(20), 'b'.repeat(20), 'c'.repeat(20)])
    expect([...m.known('t1')]).toHaveLength(2)
    m.ended('t1', 'child')
    expect(m.size).toBe(1)
    m.ended('t1', 'root')
    expect(m.size).toBe(0)
    m.remember('t1', ['x'.repeat(20)])
    m.remember('t2', ['x'.repeat(20)])
    m.remember('t3', ['x'.repeat(20)])
    expect(m.size).toBe(2)
    expect([...m.known('t1')]).toEqual([])
    now = 2000
    expect([...m.known('t3')]).toEqual([])
  })

  it('ignores remembered text too short to match safely', () => {
    const span = { kind: 1, attributes: {}, status: { code: 2, message: 'id 42 failed' }, events: [] }
    redactDbErrorText(span, ['42'])
    expect(span.status.message).toBe('id 42 failed')
  })
})

// c7's repro on #2383: a real express 4 with the real express instrumentation;
// a middleware hands the driver's error to next(err), and the instrumentation
// records it on the middleware's INTERNAL span. The aliased package (express-4)
// isn't hooked by name, so it is patched through the instrumentation's module
// definition, as in server-route.test.ts.
const requireCjs = createRequire(import.meta.url)
/* eslint-disable @typescript-eslint/no-explicit-any */
describe('a real express 4 middleware passing the error to next()', () => {
  const express = requireCjs('express-4')
  const instrumentation = new ExpressInstrumentation()
  let definition: any
  beforeAll(() => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
    definition = (instrumentation as any).init()[0]
    definition.patch(express)
  })
  afterAll(() => definition.unpatch(express))

  async function serve(handler: (req: any, res: any, next: (e?: unknown) => void) => void, strip: boolean) {
    const seen: Array<{ name: string; kind: number; body: string }> = []
    const exporter = {
      export(spans: any[], cb: (r: { code: number }) => void) {
        for (const sp of spans) seen.push({ name: sp.name, kind: sp.kind, body: JSON.stringify({ s: sp.status, e: sp.events }) })
        cb({ code: 0 })
      },
      shutdown: async () => {},
    }
    const provider = new tracing.BasicTracerProvider({ spanProcessors: [new tracing.SimpleSpanProcessor(exporter as never)] } as never)
    if (strip) expect(addSpanProcessorFirst(new NeatQueryStripSpanProcessor(), { getTracerProvider: () => provider })).toBe(true)
    instrumentation.setTracerProvider(provider)
    const tracer = provider.getTracer('http-stand-in')
    const app = express()
    app.use('/orders', handler)
    const server = http.createServer((rq, rs) => {
      const span = tracer.startSpan('GET', { kind: 1 })
      rs.on('finish', () => span.end())
      context.with(trace.setSpan(context.active(), span), () => app(rq, rs))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    try {
      await fetch(`http://127.0.0.1:${(server.address() as any).port}/orders`)
      await new Promise((r) => setTimeout(r, 50))
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
    return seen
  }

  it('leaks the value on the middleware span without the strip (the repro)', async () => {
    const seen = await serve((_q, _r, next) => next(pgError()), false)
    const mw = seen.find((s) => s.name === 'middleware - <anonymous>')!
    expect(seen.map((s) => s.name)).toContain('middleware - <anonymous>')
    expect(mw.kind).toBe(0)
    expect(mw.body).toContain(VALUE)
  })

  it('redacts it with the strip placed first, keeping the code', async () => {
    const seen = await serve((_q, _r, next) => next(pgError()), true)
    const mw = seen.find((s) => s.name === 'middleware - <anonymous>')!
    expect(seen.map((s) => s.name)).toContain('middleware - <anonymous>')
    expect(mw.body).not.toContain(VALUE)
    expect(mw.body).toContain('22P02')
    expect(mw.body).toContain(DB_ERROR_REDACTED)
  })
})

// c7's second review on #2383: a status message that isn't a plain copy of
// the redacted exception message.
describe('the status message on a span whose database error was redacted', () => {
  const event = () => ({ name: 'exception', attributes: { 'exception.type': '22P02', 'exception.message': MESSAGE } as Record<string, unknown> })

  it('is replaced when truncated by the app', () => {
    const span = { kind: 1, attributes: {}, status: { code: 2, message: MESSAGE.slice(0, 46) }, events: [event()] }
    expect(span.status.message).toContain('user@e')
    redactDbErrorText(span)
    expect(span.status.message).toBe(DB_ERROR_REDACTED)
  })

  it("is replaced when the app wrote its own wording around the value: 'Query failed (22P02): <value>'", () => {
    const span = { kind: 1, attributes: {}, status: { code: 2, message: `Query failed (22P02): ${VALUE}` }, events: [event()] }
    redactDbErrorText(span)
    expect(span.status.message).toBe(DB_ERROR_REDACTED)
  })

  it('is replaced when the status was set before recordException', () => {
    const { tracer, seen } = harness()
    const span = tracer.startSpan('handler')
    span.setStatus({ code: SpanStatusCode.ERROR, message: `Query failed (22P02): ${VALUE}` })
    span.recordException(pgError())
    span.end()
    expect(seen[0]!.body).not.toContain(VALUE)
  })

  it('matches a truncated copy of a remembered message on a span with no exception event (memory path)', () => {
    const span = { kind: 1, attributes: {}, status: { code: 2, message: MESSAGE.slice(0, 46) }, events: [] }
    redactDbErrorText(span, [MESSAGE])
    expect(span.status.message).toBe(DB_ERROR_REDACTED)
  })
})

// c7's (a): numeric exception types.
describe('numeric exception types', () => {
  const numeric = (type: string, attributes: Record<string, unknown>, message: string) => ({
    kind: 2,
    attributes,
    status: { code: 2, message },
    events: [{ name: 'exception', attributes: { 'exception.type': type, 'exception.message': message } as Record<string, unknown> }],
  })

  it('redacts a MongoDB code that reached an HTTP server span', () => {
    const msg = `E11000 duplicate key error collection: probe.users index: email_1 dup key: { email: "${VALUE}" }`
    const span = { ...numeric('11000', { 'http.request.method': 'POST', 'http.route': '/users' }, msg), kind: 1 }
    redactDbErrorText(span)
    expect(JSON.stringify(span)).not.toContain(VALUE)
  })

  // A native gRPC failure keeps only `<code> <NAME>`: grpc-js passes a server
  // handler's message to the caller as the details (review of #2383).
  it("keeps only '<code> <NAME>' of a native gRPC failure: rpc.system set and its own status code equals the type", () => {
    const msg = `2 UNKNOWN: invalid input syntax for type integer: "${VALUE}"`
    const span = numeric('2', { 'rpc.system': 'grpc', 'rpc.grpc.status_code': 2, 'grpc.error_message': msg }, msg)
    redactDbErrorText(span)
    redactGrpcErrorText(span)
    expect(JSON.stringify(span)).not.toContain(VALUE)
    expect(span.status.message).toBe('2 UNKNOWN')
    expect(span.events[0]!.attributes['exception.message']).toBe('2 UNKNOWN')
    expect(span.attributes['grpc.error_message']).toBe('2 UNKNOWN')
  })

  // A server span's rpc.grpc.status_code is the handler error's raw code. Only
  // a known gRPC code (0 to 16) keeps anything, and that is its name.
  it.each(['22P02', 'EREQUEST', 'ERR_SOMETHING'])('redacts a gRPC server span whose status code is %s', (code) => {
    const msg = `Conversion failed when converting the nvarchar value '${VALUE}' to data type int.`
    const span = { kind: 1, attributes: { 'rpc.system': 'grpc', 'rpc.grpc.status_code': code, 'grpc.error_message': msg } as Record<string, unknown>, status: { code: 2, message: msg }, events: [] }
    redactGrpcErrorText(span)
    expect(JSON.stringify(span)).not.toContain(VALUE)
    expect(span.attributes['grpc.error_message']).toBe(DB_ERROR_REDACTED)
    expect(span.status.message).toBe(DB_ERROR_REDACTED)
  })

  it('has no keep-the-text result for a non-zero code outside 0 to 16', () => {
    for (const code of ['17', '99', '11000', 'X', 'ECONNREFUSED', 'ERR_HTTP2', '22P02', '', ' ']) {
      const span = { kind: 3, attributes: { 'rpc.system': 'grpc', 'rpc.grpc.status_code': code, 'grpc.error_message': VALUE } as Record<string, unknown>, status: { code: 2, message: VALUE }, events: [] }
      redactGrpcErrorText(span)
      expect(span.attributes['grpc.error_message'], code).toBe(DB_ERROR_REDACTED)
      expect(span.status.message, code).toBe(DB_ERROR_REDACTED)
    }
    for (let code = 1; code <= 16; code++) {
      const span = { kind: 3, attributes: { 'rpc.system': 'grpc', 'rpc.grpc.status_code': code, 'grpc.error_message': VALUE } as Record<string, unknown>, status: { code: 2, message: VALUE }, events: [] }
      redactGrpcErrorText(span)
      expect(span.attributes['grpc.error_message']).toMatch(new RegExp(`^${code} [A-Z_]+$`))
      expect(span.status.message).toMatch(new RegExp(`^${code} [A-Z_]+$`))
    }
  })

  it('still redacts a numeric type on an RPC span when it is not that span\'s gRPC status', () => {
    const span = numeric('11000', { 'rpc.system': 'grpc', 'rpc.grpc.status_code': 2 }, `dup key: { email: "${VALUE}" }`)
    redactDbErrorText(span)
    expect(JSON.stringify(span)).not.toContain(VALUE)
  })
})
