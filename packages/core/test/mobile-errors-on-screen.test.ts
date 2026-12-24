import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import protobuf from 'protobufjs'
import { SpanStatusCode } from '@opentelemetry/api'
import { Resource } from '@opentelemetry/resources'
import { BasicTracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto'
import { fileId, routeId, symbolId, type ErrorEvent, type FileNode, type GraphEdge, type GraphNode } from '@neat.is/types'
import { DB_ERROR_REDACTED } from '@neat.is/types/redact'
import type { NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract/index.js'
import { buildOtelReceiver } from '../src/otel.js'
import { handleSpan, makeErrorSpanWriter, readErrorEvents } from '../src/ingest.js'
import { buildIncidentCard } from '../src/goodybag.js'
import { getScreenBackendCalls, incidentMatchesNode } from '../src/traverse.js'
import { mobileErrorsFromLogs } from '../src/otel-logs.js'

// A mobile app's crashes and handled errors land on the screen they happened on
// (otel-ingest.md §Mobile errors land on their screen, neat#2337). Every event goes
// through the real receiver over a graph extracted from test/fixtures/expo-screens.
// The span shapes are the ones the SDKs named in each test send.

const FIXTURE = path.join(__dirname, 'fixtures', 'expo-screens')
const APP = 'shop-mobile'
const ORDER = fileId(APP, 'app/orders/[id].tsx')
const HOME = fileId(APP, 'app/(tabs)/index.tsx')

// What Metro's symbolicated stack looks like: absolute paths on the developer's machine.
const at = (fn: string, file: string, line: number): string => `  at ${fn} (/Users/dev/shop/mobile/${file}:${line}:12)`
const VENDOR = '  at renderWithHooks (/Users/dev/shop/mobile/node_modules/react-native/Libraries/Renderer/ReactFabric-dev.js:9000:1)'
const HERMES = '    at readTotal (address at index.android.bundle:1:894210)\n    at OrderScreen (address at index.android.bundle:1:894400)'

type Attrs = Record<string, string | boolean>
const kv = (attrs: Attrs) =>
  Object.entries(attrs).map(([key, v]) => ({ key, value: typeof v === 'boolean' ? { boolValue: v } : { stringValue: v } }))

let baseGraph: NeatGraph
beforeAll(async () => {
  baseGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  await extractFromDirectory(baseGraph, FIXTURE)
})

describe('mobile errors onto their screen', () => {
  let dir: string
  let graph: NeatGraph
  let app: Awaited<ReturnType<typeof buildOtelReceiver>>
  let n = 0

  const errorsPath = (): string => path.join(dir, 'errors.ndjson')
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-mobile-'))
    graph = baseGraph.copy() as NeatGraph
    app = await buildOtelReceiver({
      onSpan: (span) => handleSpan({ graph, errorsPath: errorsPath(), scanPath: FIXTURE, writeErrorEventInline: false }, span),
      onErrorSpanSync: makeErrorSpanWriter(errorsPath(), graph, FIXTURE),
    })
  })
  afterEach(async () => {
    await app.close()
    await fs.rm(dir, { recursive: true, force: true })
  })

  async function send(
    attributes: Attrs,
    opts: { resource?: Attrs; status?: number; events?: object[]; spanId?: string } = {},
  ): Promise<ErrorEvent[]> {
    n++
    const res = await app.inject({
      method: 'POST',
      url: '/v1/traces',
      payload: {
        resourceSpans: [
          {
            resource: { attributes: kv({ 'service.name': APP, 'os.name': 'ios', ...opts.resource }) },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: '5b8aa5a2d2c872e8321cf37308d69df2',
                    spanId: opts.spanId ?? n.toString(16).padStart(16, '0'),
                    name: 'crash.TypeError',
                    kind: 1,
                    startTimeUnixNano: String(1_797_000_000_000_000_000n + BigInt(n) * 1_000_000_000n),
                    endTimeUnixNano: String(1_797_000_000_000_000_000n + BigInt(n) * 1_000_000_000n),
                    attributes: kv(attributes),
                    status: { code: opts.status ?? 2 },
                    ...(opts.events ? { events: opts.events } : {}),
                  },
                ],
              },
            ],
          },
        ],
      },
    })
    expect(res.statusCode).toBe(200)
    await app.flushPending()
    return readErrorEvents(errorsPath())
  }
  const crash = (stack?: string, more: Attrs = {}): Attrs => ({
    'exception.type': 'TypeError',
    'exception.message': "Cannot read property 'cents' of undefined",
    ...(stack ? { 'exception.stacktrace': stack } : {}),
    ...more,
  })

  describe('placed', () => {
    it('by the stack, when the SDK names no screen (react-native-otel crash span)', async () => {
      const [ev] = await send(crash([at('readTotal', 'app/orders/[id].tsx', 7), VENDOR].join('\n'), { 'crash.is_fatal': true }))
      expect(ev!.screen).toEqual({ status: 'placed', node: ORDER, name: '/orders/[id]', by: 'stack-frame' })
      expect(ev!.affectedNode).toBe(symbolId(APP, 'app/orders/[id].tsx', 'readTotal'))
      expect(ev!.exceptionType).toBe('TypeError')

      const card = buildIncidentCard(graph, ev!, [ev!], [])
      expect(card.locus).toMatchObject({ file: 'app/orders/[id].tsx', lineStart: 7, symbol: 'readTotal', provenance: 'OBSERVED' })
      expect(card.screen).toEqual(ev!.screen)
      expect(card.headline).toContain('on screen /orders/[id]')
      expect(card.blastRadius!.backendCalls).toEqual({
        total: 1,
        nearest: [{ node: routeId('shop-api', 'GET', '/orders/:id'), distance: 2, provenance: 'EXTRACTED' }],
      })
    })

    it('by the reported screen when a helper threw, keeping the stack line and staying findable from the helper', async () => {
      const [ev] = await send(crash(at('Total', 'components/Total.tsx', 4), { 'app.screen.name': '/orders/[id]' }))
      expect(ev!.affectedNode).toBe(ORDER)
      expect(ev!.screen).toMatchObject({ status: 'placed', by: 'screen-attribute' })
      const card = buildIncidentCard(graph, ev!, [ev!], [])
      expect(card.locus).toMatchObject({ file: 'components/Total.tsx', lineStart: 4 })
      expect(incidentMatchesNode(ev!, fileId(APP, 'components/Total.tsx'))).toBe(true)
      expect(incidentMatchesNode(ev!, fileId(APP, 'lib/api.ts'))).toBe(false)
    })

    it.each([
      ['/orders/42', ORDER, 'a concrete path takes the template'],
      ['/orders/new', fileId(APP, 'app/orders/new.tsx'), 'the literal route beats the template'],
      ['/orders/[id]?ref=push', ORDER, 'the query is not the route'],
      ['/', HOME, 'the root, through its group'],
      ['[id]', ORDER, 'a relative route name only one screen ends with'],
    ])('reads screen.name %s', async (name, node) => {
      const [ev] = await send(crash(undefined, { 'screen.name': name }))
      expect(ev!.screen).toMatchObject({ status: 'placed', node })
      expect(ev!.affectedNode).toBe(node)
    })

    it('by the reported screen when the stack is unsymbolicated: the locus is the screen file, with no line', async () => {
      const [ev] = await send(crash(HERMES, { 'screen.name': '/orders/42' }), { resource: { 'os.name': 'Android' } })
      expect(ev!.affectedNode).toBe(ORDER)
      expect(ev!.attributes!['code.filepath']).toBeUndefined()
      const card = buildIncidentCard(graph, ev!, [ev!], [])
      expect(card.locus).toEqual({ file: 'app/orders/[id].tsx', service: APP, provenance: 'INFERRED' })
    })

    it('a handled error recorded as an exception event, on a span whose status is unset', async () => {
      const [ev] = await send(
        { 'app.screen.name': '/orders/[id]' },
        { status: 0, events: [{ name: 'exception', attributes: kv(crash()) }] },
      )
      expect(ev!.screen).toMatchObject({ status: 'placed', node: ORDER })
    })

    it('an app that names itself by its bundle identifier (expo-observe)', async () => {
      const [ev] = await send(crash(undefined, { 'app.screen.name': '/' }), { resource: { 'service.name': 'com.acme.shop' } })
      expect(ev).toMatchObject({ service: APP, affectedNode: HOME })
    })
  })

  it("redacts a database error's text a mobile SDK put on the span itself (neat#2384)", async () => {
    const secret = 'jane@example.com'
    const [ev] = await send({
      ...crash(),
      'exception.type': '23505',
      'exception.message': `duplicate key value: Key (email)=(${secret}) already exists.`,
      'exception.stacktrace': `error: Key (email)=(${secret}) already exists.\n${at('b', 'app/orders/[id].tsx', 7)}`,
    })
    expect(ev!.errorMessage).toBe(DB_ERROR_REDACTED)
    expect(ev!.screen).toMatchObject({ status: 'placed', node: ORDER })
    expect(await fs.readFile(errorsPath(), 'utf8')).not.toContain(secret)
  })

  it("leaves a mobile error that isn't a database's as the app sent it", async () => {
    const [ev] = await send(crash(at('b', 'app/orders/[id].tsx', 7)))
    expect(ev!.errorMessage).not.toBe(DB_ERROR_REDACTED)
  })

  describe('unknown, with a reason, and still an incident', () => {
    it.each<[string, Attrs, string]>([
      ['no screen and no stack', crash(), 'no-screen-reported'],
      ['a Hermes release stack', crash(HERMES), 'stack-not-symbolicated'],
      ['a Metro bundle stack', crash('    at readTotal (http://localhost:8081/index.bundle?platform=ios&dev=true:1200:9)'), 'stack-not-symbolicated'],
      ['a stack that touches no screen', crash(at('Total', 'components/Total.tsx', 4)), 'stack-not-on-a-screen'],
      ['a stack through two screens', crash([at('a', 'app/orders/new.tsx', 4), at('b', 'app/orders/[id].tsx', 7)].join('\n')), 'screen-ambiguous'],
      ['a screen the code does not have', crash(undefined, { 'screen.name': '/users/jane@example.com' }), 'screen-not-in-graph'],
      ['a layout group, which is no screen', crash(undefined, { 'app.screen.name': '(tabs)' }), 'screen-not-in-graph'],
      ['a reported screen the code lacks, even when the stack names one', crash(at('b', 'app/orders/[id].tsx', 7), { 'screen.name': 'Checkout' }), 'screen-not-in-graph'],
    ])('%s', async (_what, attrs, reason) => {
      const [ev] = await send(attrs)
      expect(ev!.screen).toEqual({ status: 'unknown', reason })
      expect(buildIncidentCard(graph, ev!, [ev!], []).screen).toEqual({ status: 'unknown', reason })
    })

    it('an app the graph has never read', async () => {
      const [ev] = await send(crash(at('f', 'App.tsx', 3)), { resource: { 'service.name': 'other-app' } })
      expect(ev!.screen).toEqual({ status: 'unknown', reason: 'screen-not-in-graph' })
    })

    it('one screen name on two files: the OS picks its own file, and without one it stays ambiguous', async () => {
      const twin = fileId(APP, 'app/orders/[id].android.tsx')
      graph.addNode(twin, { ...(graph.getNodeAttributes(ORDER) as FileNode), id: twin, path: 'app/orders/[id].android.tsx' })
      const reported = crash(undefined, { 'app.screen.name': '/orders/[id]' })
      const android = await send(reported, { resource: { 'os.name': 'android' } })
      const ios = await send(reported)
      const none = await send(reported, { resource: { 'os.name': 'linux' } })
      expect([android, ios, none].map((evs) => evs[evs.length - 1]!.screen)).toEqual([
        { status: 'placed', node: twin, name: '/orders/[id]', by: 'screen-attribute' },
        { status: 'placed', node: ORDER, name: '/orders/[id]', by: 'screen-attribute' },
        { status: 'unknown', reason: 'screen-ambiguous' },
      ])
    })
  })

  it('reads what the real OTel JS SDK exports for recordException on a screen, over http/protobuf', async () => {
    const base = await app.listen({ port: 0, host: '127.0.0.1' })
    const provider = new BasicTracerProvider({ resource: new Resource({ 'service.name': APP, 'os.name': 'Android' }) })
    provider.addSpanProcessor(new SimpleSpanProcessor(new OTLPTraceExporter({ url: `${base}/v1/traces` })))
    const err = new TypeError("Cannot read property 'cents' of undefined")
    err.stack = `TypeError: ${err.message}\n${at('readTotal', 'app/orders/[id].tsx', 7)}`
    const span = provider.getTracer('shop').startSpan('tap', { attributes: { 'app.screen.name': '/orders/42' } })
    span.recordException(err)
    span.setStatus({ code: SpanStatusCode.ERROR })
    span.end()
    await provider.forceFlush()
    await provider.shutdown()
    await app.flushPending()

    const [ev] = await readErrorEvents(errorsPath())
    expect(ev).toMatchObject({
      exceptionType: 'TypeError',
      affectedNode: symbolId(APP, 'app/orders/[id].tsx', 'readTotal'),
      attributes: { 'code.filepath': 'app/orders/[id].tsx', 'code.lineno': 7 },
      screen: { status: 'placed', node: ORDER, name: '/orders/[id]', by: 'screen-attribute' },
    })
  })

  it('a backend error span carries no screen', async () => {
    const [ev] = await send(crash('    at handler (/srv/api/src/index.js:5:3)'), {
      resource: { 'service.name': 'shop-api', 'os.name': 'linux' },
    })
    expect(ev!.screen).toBeUndefined()
    expect(ev!.affectedNode).toBe(fileId('shop-api', 'src/index.js'))
  })

  it('a crash sent raw and then symbolicated under the same span id reads as the placed one', async () => {
    await send(crash(HERMES), { spanId: 'aaaaaaaaaaaaaaaa' })
    const events = await send(crash(at('readTotal', 'app/orders/[id].tsx', 7)), { spanId: 'aaaaaaaaaaaaaaaa' })
    expect(events).toHaveLength(1)
    expect(events[0]!.screen).toMatchObject({ status: 'placed', node: ORDER })
  })

  it('a screen that calls nothing has no backend calls', () => {
    expect(getScreenBackendCalls(graph, HOME)).toEqual([])
  })

  describe('/v1/logs', () => {
    const record = (attrs: Attrs, more: object = {}) => ({
      timeUnixNano: '1797000000000000000',
      attributes: kv(attrs),
      ...more,
    })
    const body = (records: object[], os = 'iOS') => ({
      resourceLogs: [
        { resource: { attributes: kv({ 'service.name': APP, 'os.name': os }) }, scopeLogs: [{ logRecords: records }] },
      ],
    })
    const js = crash(at('readTotal', 'app/orders/[id].tsx', 7), { 'event.name': 'js.exception', 'expo.error.is_fatal': true })

    it('places an Expo js.exception record, once however often it is delivered, and touches no graph', async () => {
      const before = JSON.stringify(graph.export())
      for (let i = 0; i < 2; i++) {
        const res = await app.inject({ method: 'POST', url: '/v1/logs', payload: body([record(js, { observedTimeUnixNano: String(i) })]) })
        expect(res.json()).toEqual({ partialSuccess: {} })
      }
      await app.flushPending()
      const events = await readErrorEvents(errorsPath())
      expect(events).toHaveLength(1)
      expect(events[0]!.screen).toMatchObject({ status: 'placed', node: ORDER })
      expect(JSON.stringify(graph.export())).toBe(before)
    })

    it('carries the error on an exception event, never as span attributes, so a rule on those events covers it', () => {
      const [span] = mobileErrorsFromLogs(body([record(js)])).traces.resourceSpans![0]!.scopeSpans![0]!.spans!
      expect(span!.attributes!.filter((x) => x.key.startsWith('exception.'))).toEqual([])
      expect(span!.events).toHaveLength(1)
      expect(span!.events![0]!.name).toBe('exception')
      expect(span!.events![0]!.attributes!.map((x) => x.key)).toEqual(['exception.type', 'exception.message', 'exception.stacktrace'])
    })

    it("redacts a database error's text before it is stored (neat#2384)", async () => {
      const db = { ...js, 'exception.type': '23505', 'exception.message': 'Key (email)=(jane@example.com) already exists.', 'exception.stacktrace': 'error: Key (email)=(jane@example.com) already exists.' }
      await app.inject({ method: 'POST', url: '/v1/logs', payload: body([record(db)]) })
      const [ev] = await readErrorEvents(errorsPath())
      expect(ev!.errorMessage).toBe(DB_ERROR_REDACTED)
      expect(await fs.readFile(errorsPath(), 'utf8')).not.toContain('jane@example.com')
    })

    it('keeps two errors logged inside one span apart', async () => {
      const span = { traceId: '5b8aa5a2d2c872e8321cf37308d69df2', spanId: '1111111111111111' }
      await app.inject({
        method: 'POST',
        url: '/v1/logs',
        payload: body([record(js, span), record({ ...js, 'exception.message': 'another' }, span)]),
      })
      const events = await readErrorEvents(errorsPath())
      expect(events.map((e) => e.traceId)).toEqual([span.traceId, span.traceId])
    })

    it('keeps a native app.crash with nothing else on it as an unknown', async () => {
      await app.inject({ method: 'POST', url: '/v1/logs', payload: body([record({}, { eventName: 'app.crash' })], 'Android') })
      const [ev] = await readErrorEvents(errorsPath())
      expect(ev).toMatchObject({ errorMessage: 'app.crash', screen: { status: 'unknown', reason: 'no-screen-reported' } })
    })

    it('refuses every other record, and says so', async () => {
      const plain = await app.inject({ method: 'POST', url: '/v1/logs', payload: body([record({ level: 'info' })]) })
      expect(plain.json().partialSuccess).toMatchObject({ rejectedLogRecords: 1, errorMessage: expect.stringContaining('mobile') })
      const server = await app.inject({ method: 'POST', url: '/v1/logs', payload: body([record(js)], 'linux') })
      expect(server.json().partialSuccess.rejectedLogRecords).toBe(1)
      expect(await readErrorEvents(errorsPath())).toEqual([])
    })

    it('reads protobuf and answers in protobuf', async () => {
      const root = new protobuf.Root()
      const protoRoot = path.resolve(__dirname, '..', 'proto')
      root.resolvePath = (_origin, target) => path.resolve(protoRoot, target)
      root.loadSync('opentelemetry/proto/collector/logs/v1/logs_service.proto', { keepCase: true })
      const type = (t: string) => root.lookupType(`opentelemetry.proto.collector.logs.v1.${t}`)
      const attrs = (a: Attrs) => Object.entries(a).map(([key, v]) => ({ key, value: { string_value: String(v) } }))
      const payload = type('ExportLogsServiceRequest').encode(
        type('ExportLogsServiceRequest').fromObject({
          resource_logs: [
            {
              resource: { attributes: attrs({ 'service.name': APP, 'os.name': 'Android' }) },
              scope_logs: [
                {
                  log_records: [
                    { time_unix_nano: '1797000000000000000', event_name: 'app.crash', attributes: attrs({ 'app.screen.name': '/orders/7' }) },
                    { time_unix_nano: '1797000000000000000', body: { string_value: 'hello' } },
                  ],
                },
              ],
            },
          ],
        }),
      ).finish()
      const res = await app.inject({
        method: 'POST',
        url: '/projects/shop/v1/logs',
        headers: { 'content-type': 'application/x-protobuf' },
        payload: Buffer.from(payload),
      })
      expect(res.headers['content-type']).toBe('application/x-protobuf')
      const reply = type('ExportLogsServiceResponse').toObject(type('ExportLogsServiceResponse').decode(res.rawPayload), { longs: String })
      expect(reply.partial_success).toMatchObject({ rejected_log_records: '1' })
      const [ev] = await readErrorEvents(errorsPath())
      expect(ev).toMatchObject({ affectedNode: ORDER, screen: { status: 'placed' } })
    })
  })
})
