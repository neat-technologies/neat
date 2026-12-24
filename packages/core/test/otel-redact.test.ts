import { describe, it, expect } from 'vitest'
import { DB_ERROR_REDACTED, DbErrorMessages } from '@neat.is/types/redact'
import { parseOtlpRequest, type OtlpTracesRequest } from '../src/otel.js'
import { ingestRedactionEnabled } from '../src/otel-redact.js'

// The ingest adapter around @neat.is/types/redact (otel-ingest.md, #2384).

const CANARY = 'canary-7f3a@example.com'
const PG_MSG = `invalid input syntax for type integer: "${CANARY}"`

const str = (stringValue: string) => ({ stringValue })
// ParsedSpan carries a bigint duration.
const text = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? String(x) : x))

function span(traceId: string, spanId: string, over: Record<string, unknown>) {
  return { traceId, spanId, name: 'x', startTimeUnixNano: '1', endTimeUnixNano: '2', ...over }
}

function body(...spans: unknown[]): OtlpTracesRequest {
  return { resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: str('svc') }] }, scopeSpans: [{ spans }] }] } as OtlpTracesRequest
}

const dbClient = (traceId: string) =>
  span(traceId, 'c1', { kind: 3, attributes: [{ key: 'db.system', value: str('postgresql') }], status: { code: 2, message: PG_MSG } })

// An app span that wrapped the driver's message under a type that says nothing.
const wrapped = (traceId: string) =>
  span(traceId, 's1', {
    kind: 2,
    status: { code: 2, message: 'request failed' },
    events: [
      {
        name: 'exception',
        attributes: [
          { key: 'exception.type', value: str('Error') },
          { key: 'exception.message', value: str(`load failed: ${PG_MSG}`) },
          { key: 'exception.stacktrace', value: str(`Error: load failed: ${PG_MSG}\n    at load (/app/app.js:4:11)`) },
        ],
      },
    ],
  })

describe('ingest redaction adapter', () => {
  it('is order-free within one body: a wrapped message before its client span still goes', () => {
    const spans = parseOtlpRequest(body(wrapped('t1'), dbClient('t1')), { memory: new DbErrorMessages() })
    expect(text(spans)).not.toContain(CANARY)
    expect(spans[0]!.exception?.type).toBe('Error')
    expect(spans[0]!.exception?.stacktrace).toBe(`Error: ${DB_ERROR_REDACTED}\n    at load (/app/app.js:4:11)`)
    expect(spans[0]!.errorMessage).toBe(DB_ERROR_REDACTED)
  })

  it('remembers a trace across bodies, and only that trace', () => {
    const memory = new DbErrorMessages()
    parseOtlpRequest(body(dbClient('t2')), { memory })
    expect(text(parseOtlpRequest(body(wrapped('t2')), { memory }))).not.toContain(CANARY)
    expect(text(parseOtlpRequest(body(wrapped('t3')), { memory }))).toContain(CANARY)
  })

  it('never writes to the request body it was handed', () => {
    const b = body(dbClient('t4'), wrapped('t4'))
    const before = JSON.stringify(b)
    parseOtlpRequest(b, { memory: new DbErrorMessages() })
    expect(JSON.stringify(b)).toBe(before)
  })

  it('NEAT_INGEST_REDACT_DB: on unless explicitly off', () => {
    expect(ingestRedactionEnabled({})).toBe(true)
    expect(ingestRedactionEnabled({ NEAT_INGEST_REDACT_DB: '1' })).toBe(true)
    for (const off of ['0', 'false', 'OFF', ' no ']) expect(ingestRedactionEnabled({ NEAT_INGEST_REDACT_DB: off })).toBe(false)
  })
})

describe('failed gRPC calls at ingest (#2383 rule)', () => {
  it('keeps only the status code and name, in the status and grpc.error_message', () => {
    const grpcClient = span('t5', 'g1', {
      kind: 3,
      attributes: [
        { key: 'rpc.system', value: str('grpc') },
        { key: 'rpc.grpc.status_code', value: { intValue: '2' } },
        { key: 'grpc.error_message', value: str(PG_MSG) },
      ],
      status: { code: 2, message: PG_MSG },
    })
    const [s] = parseOtlpRequest(body(grpcClient), { memory: new DbErrorMessages() })
    expect(text(s)).not.toContain(CANARY)
    expect(s!.attributes['grpc.error_message']).toBe('2 UNKNOWN')
    expect(s!.errorMessage).toBe('2 UNKNOWN')
  })

  it('rewrites rpc.grpc.status_message too', () => {
    const grpcServer = span('t6', 'g2', {
      kind: 2,
      attributes: [
        { key: 'rpc.system', value: str('grpc') },
        { key: 'rpc.grpc.status_code', value: { intValue: '13' } },
        { key: 'rpc.grpc.status_message', value: str(PG_MSG) },
      ],
      status: { code: 2 },
    })
    const [s] = parseOtlpRequest(body(grpcServer), { memory: new DbErrorMessages() })
    expect(text(s)).not.toContain(CANARY)
    expect(s!.attributes['rpc.grpc.status_message']).toBe('13 INTERNAL')
  })
})
