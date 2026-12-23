import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import { SpanStatusCode } from '@opentelemetry/api'
import { Resource } from '@opentelemetry/resources'
import { BasicTracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto'
import { fileId, routeId, symbolId, type ErrorEvent, type FileNode, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract/index.js'
import { buildOtelReceiver } from '../src/otel.js'
import { handleSpan, makeErrorSpanWriter, readErrorEvents } from '../src/ingest.js'
import { buildIncidentCard } from '../src/goodybag.js'
import { getScreenBackendCalls, incidentMatchesNode } from '../src/traverse.js'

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
})
