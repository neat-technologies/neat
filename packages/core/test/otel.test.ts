import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { DB_ERROR_REDACTED } from '@neat.is/types/redact'
import {
  buildOtelReceiver,
  parseOtlpRequest,
  type OtlpTracesRequest,
  type ParsedSpan,
} from '../src/otel.js'

// Canned OTLP/HTTP JSON body: one trace, one root span on service-a calling
// service-b, plus a child span on service-b that errored against the database.
const SAMPLE_BODY: OtlpTracesRequest = {
  resourceSpans: [
    {
      resource: {
        attributes: [
          { key: 'service.name', value: { stringValue: 'service-a' } },
          { key: 'telemetry.sdk.language', value: { stringValue: 'nodejs' } },
        ],
      },
      scopeSpans: [
        {
          spans: [
            {
              traceId: 'aabbccddeeff00112233445566778899',
              spanId: '1111111111111111',
              name: 'GET /data',
              kind: 2,
              startTimeUnixNano: '1000000000000000000',
              endTimeUnixNano: '1000000000050000000',
              attributes: [
                { key: 'http.method', value: { stringValue: 'GET' } },
                { key: 'http.status_code', value: { intValue: '500' } },
              ],
              status: { code: 0 },
            },
          ],
        },
      ],
    },
    {
      resource: {
        attributes: [{ key: 'service.name', value: { stringValue: 'service-b' } }],
      },
      scopeSpans: [
        {
          spans: [
            {
              traceId: 'aabbccddeeff00112233445566778899',
              spanId: '2222222222222222',
              parentSpanId: '1111111111111111',
              name: 'pg.query',
              kind: 3,
              startTimeUnixNano: '1000000000010000000',
              endTimeUnixNano: '1000000000040000000',
              attributes: [
                { key: 'db.system', value: { stringValue: 'postgresql' } },
                { key: 'db.name', value: { stringValue: 'neatdemo' } },
                { key: 'db.statement', value: { stringValue: 'SELECT now()' } },
              ],
              status: { code: 2, message: 'SASL: SCRAM-SERVER-FIRST-MESSAGE' },
            },
          ],
        },
      ],
    },
  ],
}

describe('parseOtlpRequest', () => {
  it('flattens resource + scope + span into ParsedSpan list', () => {
    const spans = parseOtlpRequest(SAMPLE_BODY)
    expect(spans).toHaveLength(2)
  })

  it('extracts service.name from resource attributes', () => {
    const spans = parseOtlpRequest(SAMPLE_BODY)
    expect(spans[0].service).toBe('service-a')
    expect(spans[1].service).toBe('service-b')
  })

  it('keeps parent/child span linkage', () => {
    const spans = parseOtlpRequest(SAMPLE_BODY)
    expect(spans[0].parentSpanId).toBeUndefined()
    expect(spans[1].parentSpanId).toBe('1111111111111111')
  })

  it('hoists db.system and db.name onto the parsed span', () => {
    const spans = parseOtlpRequest(SAMPLE_BODY)
    expect(spans[0].dbSystem).toBeUndefined()
    expect(spans[1].dbSystem).toBe('postgresql')
    expect(spans[1].dbName).toBe('neatdemo')
  })

  // The stable semconv names (instrumentation-pg 0.76: db.system.name, db.namespace) (#2379).
  function dbSpanBody(attributes: { key: string; value: { stringValue: string } }[]): OtlpTracesRequest {
    return {
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'service-a' } }] },
          scopeSpans: [{ spans: [{ traceId: 't', spanId: 's', name: 'pg.query:SELECT orders', kind: 3, attributes }] }],
        },
      ],
    }
  }

  it('carries db.namespace as sent beside db.name (#2379)', () => {
    const [span] = parseOtlpRequest(
      dbSpanBody([
        { key: 'db.system.name', value: { stringValue: 'postgresql' } },
        { key: 'db.namespace', value: { stringValue: 'orders' } },
      ]),
    )
    expect(span!.dbSystem).toBe('postgresql')
    expect(span!.dbName).toBeUndefined()
    expect(span!.dbNamespace).toBe('orders')
  })

  it('keeps db.name and db.namespace apart when a span carries both (#2379)', () => {
    const [span] = parseOtlpRequest(
      dbSpanBody([
        { key: 'db.system', value: { stringValue: 'postgresql' } },
        { key: 'db.name', value: { stringValue: 'legacy' } },
        { key: 'db.namespace', value: { stringValue: 'stable' } },
      ]),
    )
    expect(span!.dbName).toBe('legacy')
    expect(span!.dbNamespace).toBe('stable')
  })

  it('hoists messaging.system and the canonical destination onto the parsed span', () => {
    const spans = parseOtlpRequest({
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'orders-worker' } }],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: 't',
                  spanId: 's',
                  name: 'orders process',
                  kind: 5,
                  startTimeUnixNano: '0',
                  endTimeUnixNano: '0',
                  attributes: [
                    { key: 'messaging.system', value: { stringValue: 'kafka' } },
                    { key: 'messaging.destination.name', value: { stringValue: 'orders' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })
    expect(spans[0].messagingSystem).toBe('kafka')
    expect(spans[0].messagingDestination).toBe('orders')
  })

  it('falls back to the legacy messaging.destination when the canonical name is absent', () => {
    const spans = parseOtlpRequest({
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'orders-worker' } }],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: 't',
                  spanId: 's',
                  name: 'orders send',
                  kind: 4,
                  startTimeUnixNano: '0',
                  endTimeUnixNano: '0',
                  attributes: [
                    { key: 'messaging.system', value: { stringValue: 'kafka' } },
                    { key: 'messaging.destination', value: { stringValue: 'orders' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })
    expect(spans[0].messagingDestination).toBe('orders')
  })

  it('leaves messaging fields undefined on a non-messaging span', () => {
    const spans = parseOtlpRequest(SAMPLE_BODY)
    expect(spans[0].messagingSystem).toBeUndefined()
    expect(spans[0].messagingDestination).toBeUndefined()
  })

  it('hoists peer.service and peer.hostname onto the parsed span (#1415)', () => {
    const [span] = parseOtlpRequest({
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'profile' } }] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: 't',
                  spanId: 's',
                  name: 'memcached_get_profile',
                  kind: 3,
                  startTimeUnixNano: '0',
                  endTimeUnixNano: '0',
                  attributes: [
                    { key: 'peer.service', value: { stringValue: 'memcached' } },
                    { key: 'peer.hostname', value: { stringValue: 'memcached-profile' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })
    expect(span.peerService).toBe('memcached')
    expect(span.peerHostname).toBe('memcached-profile')
  })

  it('derives rpc service/method from a Jaeger gRPC span name when rpc.* attrs are absent (#1427)', () => {
    // Opentracing / Jaeger-converted gRPC: component=gRPC, name /pkg.Service/Method,
    // no rpc.* attributes (DeathStarBench hotelReservation).
    const [span] = parseOtlpRequest({
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'geo' } }] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: 't',
                  spanId: 's',
                  name: '/geo.Geo/Nearby',
                  kind: 3,
                  startTimeUnixNano: '0',
                  endTimeUnixNano: '0',
                  attributes: [{ key: 'component', value: { stringValue: 'gRPC' } }],
                },
              ],
            },
          ],
        },
      ],
    })
    expect(span.rpcSystem).toBe('grpc')
    expect(span.rpcService).toBe('geo.Geo')
    expect(span.rpcMethod).toBe('Nearby')
  })

  it('does not derive rpc identity from a non-gRPC component or a non-method name (#1427)', () => {
    const body = (component: string, name: string) => ({
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'svc' } }] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: 't',
                  spanId: 's',
                  name,
                  kind: 3,
                  startTimeUnixNano: '0',
                  endTimeUnixNano: '0',
                  attributes: [{ key: 'component', value: { stringValue: component } }],
                },
              ],
            },
          ],
        },
      ],
    })
    // Not gRPC — a /a/b name must not be read as a gRPC method.
    const [httpish] = parseOtlpRequest(body('net/http', '/geo.Geo/Nearby'))
    expect(httpish.rpcSystem).toBeUndefined()
    expect(httpish.rpcService).toBeUndefined()
    // gRPC but the name is not exactly /service/method (extra segment).
    const [weird] = parseOtlpRequest(body('gRPC', '/a/b/c'))
    expect(weird.rpcService).toBeUndefined()
    expect(weird.rpcMethod).toBeUndefined()
  })

  it('keeps the rpc.* attributes when present, ignoring the span-name fallback (#1427)', () => {
    const [span] = parseOtlpRequest({
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'currency' } }] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: 't',
                  spanId: 's',
                  name: '/wrong.Name/Ignored',
                  kind: 3,
                  startTimeUnixNano: '0',
                  endTimeUnixNano: '0',
                  attributes: [
                    { key: 'component', value: { stringValue: 'gRPC' } },
                    { key: 'rpc.system', value: { stringValue: 'grpc' } },
                    { key: 'rpc.service', value: { stringValue: 'oteldemo.CurrencyService' } },
                    { key: 'rpc.method', value: { stringValue: 'Convert' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })
    expect(span.rpcService).toBe('oteldemo.CurrencyService')
    expect(span.rpcMethod).toBe('Convert')
  })

  it('derives the WebSocket channel from an HTTP upgrade span (#617)', () => {
    // A real upgrade handshake: SERVER `GET` with `Upgrade: websocket` (captured
    // as an array-valued request header) and the templated route.
    const spans = parseOtlpRequest({
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'chat-api' } }],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: 't',
                  spanId: 's',
                  name: 'GET /chat',
                  kind: 2,
                  startTimeUnixNano: '0',
                  endTimeUnixNano: '0',
                  attributes: [
                    { key: 'http.request.method', value: { stringValue: 'GET' } },
                    {
                      key: 'http.request.header.upgrade',
                      value: { arrayValue: { values: [{ stringValue: 'websocket' }] } },
                    },
                    { key: 'http.route', value: { stringValue: '/chat' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })
    expect(spans[0].websocketChannel).toBe('/chat')
  })

  it('leaves websocketChannel undefined on a plain HTTP span with no upgrade header', () => {
    // The SAMPLE_BODY GET /data span is a normal route, not a handshake.
    const spans = parseOtlpRequest(SAMPLE_BODY)
    expect(spans[0].websocketChannel).toBeUndefined()
  })

  it('preserves the full attribute bag', () => {
    const spans = parseOtlpRequest(SAMPLE_BODY, { redact: false })
    expect(spans[0].attributes['http.method']).toBe('GET')
    expect(spans[0].attributes['http.status_code']).toBe(500)
    expect(spans[1].attributes['db.statement']).toBe('SELECT now()')
  })

  it('masks the statement at ingest, after reading its table and columns (#2384)', () => {
    const spans = parseOtlpRequest(SAMPLE_BODY)
    // No literal in it, so the mask leaves it as written.
    expect(spans[1].attributes['db.statement']).toBe('SELECT now()')
    expect(spans[1].dbColumns).toEqual([])
    expect(spans[1].dbStatementKey).toBe(parseOtlpRequest(SAMPLE_BODY, { redact: false })[1].dbStatementKey)
  })

  it('parses dbTable + dbColumns off a SQL db.statement (ADR-152 / ADR-157)', () => {
    const spans = parseOtlpRequest({
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'orders-api' } }],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: 't',
                  spanId: 's',
                  name: 'SELECT orders-api',
                  kind: 3,
                  startTimeUnixNano: '0',
                  endTimeUnixNano: '0',
                  attributes: [
                    {
                      key: 'db.statement',
                      value: {
                        stringValue: 'SELECT "id", "amount" FROM "public"."orders" WHERE "id" = $1',
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })
    expect(spans[0].dbTable).toBe('orders')
    expect((spans[0].dbColumns ?? []).slice().sort()).toEqual(['amount', 'id'])
  })

  it('strips the SQLAlchemy `<table>.<col> AS <table>_<col>` alias to the real column (ADR-157)', () => {
    // The alias (orders_id) must never leak as a column — the declared and observed
    // sides fuse on the real column name, so a leaked alias is a silent phantom drift.
    const spans = parseOtlpRequest({
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'orders-api' } }],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: 't',
                  spanId: 's',
                  name: 'SELECT orders-api',
                  kind: 3,
                  startTimeUnixNano: '0',
                  endTimeUnixNano: '0',
                  attributes: [
                    {
                      key: 'db.statement',
                      value: {
                        stringValue:
                          'SELECT orders.id AS orders_id, orders.amount AS orders_amount FROM orders WHERE orders.id = $1',
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })
    expect(spans[0].dbTable).toBe('orders')
    expect((spans[0].dbColumns ?? []).slice().sort()).toEqual(['amount', 'id'])
  })

  it('leaves dbColumns empty on a no-column statement (SELECT now())', () => {
    const spans = parseOtlpRequest(SAMPLE_BODY)
    expect(spans[1].dbColumns).toEqual([])
  })

  it('captures status.code = 2 as the error signal', () => {
    const spans = parseOtlpRequest(SAMPLE_BODY)
    expect(spans[0].statusCode).toBe(0)
    expect(spans[1].statusCode).toBe(2)
    // A database client span's status is database error text: redacted at
    // ingest unless NEAT_INGEST_REDACT_DB is off (#2384).
    expect(spans[1].errorMessage).toBe(DB_ERROR_REDACTED)
    expect(parseOtlpRequest(SAMPLE_BODY, { redact: false })[1].errorMessage).toMatch(/SCRAM/)
  })

  it('computes durationNanos as endTime - startTime', () => {
    const spans = parseOtlpRequest(SAMPLE_BODY)
    expect(spans[0].durationNanos).toBe(50_000_000n)
    expect(spans[1].durationNanos).toBe(30_000_000n)
  })

  it('returns [] for an empty body', () => {
    expect(parseOtlpRequest({})).toEqual([])
    expect(parseOtlpRequest({ resourceSpans: [] })).toEqual([])
  })

  it('falls back to "unidentified" + resourceServiceNamePresent=false when service.name is missing (issue #374)', () => {
    const spans = parseOtlpRequest({
      resourceSpans: [
        {
          scopeSpans: [
            { spans: [{ traceId: 'a', spanId: 'b', name: 'x' }] },
          ],
        },
      ],
    })
    expect(spans[0].service).toBe('unidentified')
    expect(spans[0].resourceServiceNamePresent).toBe(false)
  })
})

describe('buildOtelReceiver', () => {
  let app: FastifyInstance
  let collected: ParsedSpan[]

  beforeEach(async () => {
    collected = []
    app = await buildOtelReceiver({
      onSpan: (s) => {
        collected.push(s)
      },
    })
  })

  afterEach(async () => {
    await app.close()
  })

  it('POST /v1/traces accepts JSON OTLP and dispatches each span', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/traces',
      headers: { 'content-type': 'application/json' },
      payload: SAMPLE_BODY,
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ partialSuccess: {} })
    expect(collected).toHaveLength(2)
    expect(collected[0].service).toBe('service-a')
    expect(collected[1].service).toBe('service-b')
  })

  it('GET /health returns ok', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true })
  })

  it('handles an empty payload without erroring', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/traces',
      headers: { 'content-type': 'application/json' },
      payload: {},
    })
    expect(res.statusCode).toBe(200)
    expect(collected).toEqual([])
  })

  it('returns 200 before slow handlers complete and drains them after (ADR-033 non-blocking ingest)', async () => {
    await app.close()
    const observed: string[] = []
    const HANDLER_DELAY_MS = 250
    app = await buildOtelReceiver({
      onSpan: async (s) => {
        await new Promise((r) => setTimeout(r, HANDLER_DELAY_MS))
        observed.push(s.spanId)
      },
    })
    const start = Date.now()
    const res = await app.inject({
      method: 'POST',
      url: '/v1/traces',
      headers: { 'content-type': 'application/json' },
      payload: SAMPLE_BODY,
    })
    const replyMs = Date.now() - start
    expect(res.statusCode).toBe(200)
    // 2 spans × 30ms each = 60ms if blocking. Reply must come back well under
    // that — pick a generous bound to avoid CI flakiness.
    expect(replyMs).toBeLessThan(HANDLER_DELAY_MS)
    expect(observed).toEqual([])
    // After the queue drains, both spans land.
    await (app as unknown as { flushPending: () => Promise<void> }).flushPending()
    expect(observed).toEqual(['1111111111111111', '2222222222222222'])
  })

  it('rejects unsupported content types with 415', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/traces',
      headers: { 'content-type': 'application/xml' },
      payload: '<not-otlp/>',
    })
    expect(res.statusCode).toBe(415)
  })

  it('#881 — 404s a project-scoped POST for a project the receiver does not serve', async () => {
    await app.close()
    collected = []
    app = await buildOtelReceiver({
      onSpan: (s) => {
        collected.push(s)
      },
      isProjectRegistered: (p) => p === 'known',
    })

    // Unknown (or wrong-cased) project → honest 404, not a 200 that drops the
    // batch. The exporter can now discover it is misconfigured.
    const miss = await app.inject({
      method: 'POST',
      url: '/projects/unknown/v1/traces',
      headers: { 'content-type': 'application/json' },
      payload: SAMPLE_BODY,
    })
    expect(miss.statusCode).toBe(404)
    expect(miss.json()).toEqual({ error: 'project not found', project: 'unknown' })
    await (app as unknown as { flushPending: () => Promise<void> }).flushPending()
    expect(collected).toEqual([])

    // A project this receiver serves is accepted and dispatched as before.
    const hit = await app.inject({
      method: 'POST',
      url: '/projects/known/v1/traces',
      headers: { 'content-type': 'application/json' },
      payload: SAMPLE_BODY,
    })
    expect(hit.statusCode).toBe(200)
    await (app as unknown as { flushPending: () => Promise<void> }).flushPending()
    expect(collected.length).toBeGreaterThan(0)
  })

  it('#881 — bare /v1/traces reports rejectedSpans when the batch routes to no project', async () => {
    await app.close()
    collected = []
    // Classifier stands in for the daemon's routability check: reject any span
    // whose service is not `service-a`. SAMPLE_BODY carries service-a +
    // service-b, so one span in the batch lands nowhere.
    app = await buildOtelReceiver({
      onSpan: (s) => {
        collected.push(s)
      },
      classifyBareRoutability: (spans) => {
        const rejected = spans.filter((s) => s.service !== 'service-a').length
        return rejected > 0
          ? { rejected, message: `${rejected} span(s) matched no project` }
          : { rejected: 0 }
      },
    })

    // The batch has an unroutable span, so the reply must NOT be a bare 200 +
    // empty partialSuccess — the exporter has to be able to see the drop.
    const miss = await app.inject({
      method: 'POST',
      url: '/v1/traces',
      headers: { 'content-type': 'application/json' },
      payload: SAMPLE_BODY,
    })
    expect(miss.statusCode).toBe(200)
    expect(miss.json()).toEqual({
      partialSuccess: { rejectedSpans: 1, errorMessage: '1 span(s) matched no project' },
    })
    // Spans stay enqueued regardless — the async onSpan path owns the drop and
    // the unrouted ledger, not the receiver.
    await (app as unknown as { flushPending: () => Promise<void> }).flushPending()
    expect(collected).toHaveLength(2)

    // A fully routable batch keeps the historical empty partialSuccess, so
    // correctly-routed spans are unaffected.
    const hit = await app.inject({
      method: 'POST',
      url: '/v1/traces',
      headers: { 'content-type': 'application/json' },
      payload: {
        resourceSpans: [
          {
            resource: {
              attributes: [{ key: 'service.name', value: { stringValue: 'service-a' } }],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: 'aabbccddeeff00112233445566778899',
                    spanId: '3333333333333333',
                    name: 'op',
                    startTimeUnixNano: '1000000000000000000',
                    endTimeUnixNano: '1000000000010000000',
                  },
                ],
              },
            ],
          },
        ],
      },
    })
    expect(hit.statusCode).toBe(200)
    expect(hit.json()).toEqual({ partialSuccess: {} })
  })

  it('#881 — bare /v1/traces stays a plain 200 + empty partialSuccess with no routability classifier', async () => {
    // The beforeEach receiver is wired without classifyBareRoutability — the
    // ad-hoc / single-consumer case. Every batch keeps the lenient empty reply.
    const res = await app.inject({
      method: 'POST',
      url: '/v1/traces',
      headers: { 'content-type': 'application/json' },
      payload: SAMPLE_BODY,
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ partialSuccess: {} })
  })

  it('returns 400 for malformed protobuf bodies', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/traces',
      headers: { 'content-type': 'application/x-protobuf' },
      payload: Buffer.from([0xff, 0xff, 0xff]),
    })
    expect(res.statusCode).toBe(400)
  })

  it('decodes a valid application/x-protobuf body via the bundled .proto', async () => {
    const protobuf = (await import('protobufjs')).default
    const path = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const here = path.dirname(fileURLToPath(import.meta.url))
    const protoRoot = path.resolve(here, '..', 'proto')
    const root = new protobuf.Root()
    root.resolvePath = (_o, t) => path.resolve(protoRoot, t)
    root.loadSync(
      'opentelemetry/proto/collector/trace/v1/trace_service.proto',
      { keepCase: true },
    )
    const Type = root.lookupType(
      'opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest',
    )
    // Full-shape fixture: hex IDs as raw bytes, an explicitly CLIENT kind, and
    // 9-digit-nanos timestamps that overflow Number precision. These are the
    // fields the .toJSON() decode silently mangled (base64 IDs, string-name
    // kind, see #468) — service+name alone false-passed.
    const traceIdHex = 'aabbccddeeff00112233445566778899'
    const spanIdHex = '1122334455667788'
    const startNano = '1717777777123456789'
    const endNano = '1717777777987654321'
    const buf = Buffer.from(
      Type.encode(
        Type.fromObject({
          resource_spans: [
            {
              resource: {
                attributes: [
                  { key: 'service.name', value: { string_value: 'service-pb' } },
                ],
              },
              scope_spans: [
                {
                  spans: [
                    {
                      trace_id: Buffer.from(traceIdHex, 'hex'),
                      span_id: Buffer.from(spanIdHex, 'hex'),
                      name: 'op-pb',
                      kind: 3,
                      start_time_unix_nano: startNano,
                      end_time_unix_nano: endNano,
                      attributes: [
                        { key: 'server.address', value: { string_value: 'service-b' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      ).finish(),
    )

    const res = await app.inject({
      method: 'POST',
      url: '/v1/traces',
      headers: { 'content-type': 'application/x-protobuf' },
      payload: buf,
    })
    expect(res.statusCode).toBe(200)
    await (app as unknown as { flushPending: () => Promise<void> }).flushPending()
    const span = collected.find((s) => s.service === 'service-pb' && s.name === 'op-pb')
    expect(span).toBeDefined()
    // IDs must come out as lowercase hex — the JSON wire form downstream
    // consumers (parent-span cache keys, trace stitching) expect.
    expect(span!.traceId).toBe(traceIdHex)
    expect(span!.spanId).toBe(spanIdHex)
    // Kind must stay numeric (wire CLIENT = 3) or spanMintsObservedEdge never
    // matches and every protobuf span is dropped from the OBSERVED layer.
    expect(span!.kind).toBe(3)
    // Nano timestamps must survive as full-precision decimal strings.
    expect(span!.startTimeUnixNano).toBe(startNano)
    expect(span!.endTimeUnixNano).toBe(endNano)
    expect(span!.durationNanos).toBe(BigInt(endNano) - BigInt(startNano))
    expect(span!.startTimeIso).toBe(new Date(Number(BigInt(startNano) / 1_000_000n)).toISOString())
    // Attributes ride through the snake_case→camelCase reshape.
    expect(span!.attributes['server.address']).toBe('service-b')
  })

  it('replies with protobuf-encoded ExportTraceServiceResponse for protobuf requests', async () => {
    const protobuf = (await import('protobufjs')).default
    const path = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const here = path.dirname(fileURLToPath(import.meta.url))
    const protoRoot = path.resolve(here, '..', 'proto')
    const root = new protobuf.Root()
    root.resolvePath = (_o, t) => path.resolve(protoRoot, t)
    root.loadSync(
      'opentelemetry/proto/collector/trace/v1/trace_service.proto',
      { keepCase: true },
    )
    const RequestType = root.lookupType(
      'opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest',
    )
    const ResponseType = root.lookupType(
      'opentelemetry.proto.collector.trace.v1.ExportTraceServiceResponse',
    )
    const reqBuf = Buffer.from(
      RequestType.encode({
        resource_spans: [
          {
            resource: {
              attributes: [
                { key: 'service.name', value: { string_value: 'svc-resp-pb' } },
              ],
            },
            scope_spans: [
              { spans: [{ name: 'op', start_time_unix_nano: '0', end_time_unix_nano: '0' }] },
            ],
          },
        ],
      }).finish(),
    )

    const res = await app.inject({
      method: 'POST',
      url: '/v1/traces',
      headers: { 'content-type': 'application/x-protobuf' },
      payload: reqBuf,
    })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('application/x-protobuf')
    // Body decodes cleanly against the OTLP response schema; partial_success
    // either unset or with no rejected spans means "all accepted".
    const body = res.rawPayload
    expect(Buffer.isBuffer(body)).toBe(true)
    const decoded = ResponseType.decode(body).toJSON() as {
      partial_success?: { rejected_spans?: number | string; error_message?: string }
    }
    const rejected = decoded.partial_success?.rejected_spans
    expect(rejected === undefined || rejected === 0 || rejected === '0').toBe(true)
  })

  it('replies with JSON for JSON requests', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/traces',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify(SAMPLE_BODY),
    })
    expect(res.statusCode).toBe(200)
    expect((res.headers['content-type'] ?? '').toString()).toMatch(/application\/json/)
    expect(JSON.parse(res.payload)).toEqual({ partialSuccess: {} })
  })

  // #597 (a) — a fault while ingesting a span (a handler throw, a rejected
  // promise) must be contained, not fatal. The drain loop catches it, the
  // receiver keeps serving, and a subsequent good span still lands. Without
  // this containment one bad span would silently dark the whole OBSERVED layer.
  it('contains a throwing onSpan handler — the receiver stays up and later spans still land', async () => {
    await app.close()
    const seen: string[] = []
    let first = true
    app = await buildOtelReceiver({
      onSpan: (s) => {
        if (first) {
          first = false
          throw new Error('boom — simulated ingest fault')
        }
        seen.push(s.spanId)
      },
    })

    // The span that throws — the receiver still replies 200 (OTLP non-blocking)
    // and flushPending resolves rather than rejecting the drain cycle.
    const bad = await app.inject({
      method: 'POST',
      url: '/v1/traces',
      headers: { 'content-type': 'application/json' },
      payload: SAMPLE_BODY,
    })
    expect(bad.statusCode).toBe(200)
    await expect(
      (app as unknown as { flushPending: () => Promise<void> }).flushPending(),
    ).resolves.toBeUndefined()

    // The daemon is still serving: a follow-up span processes normally.
    const good = await app.inject({
      method: 'POST',
      url: '/v1/traces',
      headers: { 'content-type': 'application/json' },
      payload: SAMPLE_BODY,
    })
    expect(good.statusCode).toBe(200)
    await (app as unknown as { flushPending: () => Promise<void> }).flushPending()
    expect(seen.length).toBeGreaterThan(0)
  })
})

// A token-secured receiver that drops a span for a missing or wrong bearer must
// not do so silently. The sender gets its 401, but the operator also gets one
// server-side line explaining that telemetry is being rejected — rate-limited so
// a retrying exporter can't flood the log.
describe('buildOtelReceiver — rejected-span visibility', () => {
  let app: FastifyInstance
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(async () => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    app = await buildOtelReceiver({
      onSpan: () => {},
      authToken: 'right-token',
    })
  })

  afterEach(async () => {
    await app.close()
    warnSpy.mockRestore()
  })

  const rejectionWarnings = (): string[] =>
    warnSpy.mock.calls
      .map((c) => String(c[0]))
      .filter((line) => line.includes('rejecting OTLP spans on /v1/traces'))

  it('warns once when spans arrive with no bearer, still replying 401', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/traces',
      headers: { 'content-type': 'application/json' },
      payload: SAMPLE_BODY,
    })
    expect(res.statusCode).toBe(401)
    const warnings = rejectionWarnings()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('NEAT_OTEL_TOKEN')
  })

  it('warns once when spans arrive with the wrong bearer', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/traces',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer wrong-token',
      },
      payload: SAMPLE_BODY,
    })
    expect(res.statusCode).toBe(401)
    expect(rejectionWarnings()).toHaveLength(1)
  })

  it('rate-limits the warning — a retrying exporter gets one line, not one per batch', async () => {
    for (let i = 0; i < 5; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/traces',
        headers: { 'content-type': 'application/json' },
        payload: SAMPLE_BODY,
      })
      expect(res.statusCode).toBe(401)
    }
    expect(rejectionWarnings()).toHaveLength(1)
  })

  it('stays quiet and accepts the span when the bearer is correct', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/traces',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer right-token',
      },
      payload: SAMPLE_BODY,
    })
    expect(res.statusCode).toBe(200)
    expect(rejectionWarnings()).toHaveLength(0)
  })
})

// The OTel DB semconv renamed db.statement→db.query.text, db.sql.table→
// db.collection.name, and db.system→db.system.name (≥ v1.30). Modern ORM
// plugins (the current GORM plugin) emit the new keys; ingest must read both.
describe('parseOtlpRequest — DB semconv (old + new keys)', () => {
  const dbSpan = (attrs: Array<{ key: string; value: { stringValue: string } }>): OtlpTracesRequest => ({
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'svc' } }] },
        scopeSpans: [
          {
            spans: [
              {
                traceId: 'a'.repeat(32),
                spanId: '1'.repeat(16),
                name: 'db',
                kind: 3,
                startTimeUnixNano: '1000000000000000000',
                endTimeUnixNano: '1000000000050000000',
                attributes: attrs,
                status: { code: 0 },
              },
            ],
          },
        ],
      },
    ],
  })
  const first = (body: OtlpTracesRequest): ParsedSpan => parseOtlpRequest(body)[0]!

  it('reads the table from db.query.text (new semconv) as it does from db.statement', () => {
    expect(first(dbSpan([{ key: 'db.query.text', value: { stringValue: 'SELECT id FROM orders WHERE id = 1' } }])).dbTable).toBe('orders')
  })

  it('prefers the direct db.sql.table attribute (old semconv) over parsing', () => {
    expect(first(dbSpan([{ key: 'db.sql.table', value: { stringValue: 'orders' } }])).dbTable).toBe('orders')
  })

  it('routes a relational span\'s db.collection.name into the table (new semconv)', () => {
    const span = first(dbSpan([
      { key: 'db.system.name', value: { stringValue: 'postgresql' } },
      { key: 'db.collection.name', value: { stringValue: 'orders' } },
    ]))
    expect(span.dbTable).toBe('orders')
  })

  it('keeps a mongodb span\'s db.collection.name as a collection, never a table (new semconv)', () => {
    const span = first(dbSpan([
      { key: 'db.system.name', value: { stringValue: 'mongodb' } },
      { key: 'db.collection.name', value: { stringValue: 'events' } },
    ]))
    expect(span.dbTable).toBeUndefined()
    expect(span.dbCollection).toBe('events')
  })
})
