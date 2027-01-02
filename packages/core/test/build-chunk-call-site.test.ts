import { describe, it, expect, afterEach } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, observedEdgeId, type ErrorEvent, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { parseOtlpRequest } from '../src/otel.js'
import { handleSpan, readErrorEvents, resetParentSpanCache } from '../src/ingest.js'
import { incidentAffectedNode } from '../src/ingest/error-events.js'
import { noteSpan, resetTraceRoutes, routeHintForSpan, traceRouteCounts } from '../src/trace-routes.js'
import { isBuildOutputPath, mergeEdgeRecords, withoutBuildOutputFiles, withoutBuildOutputLocus } from '../src/build-output.js'
import { computeDivergences } from '../src/divergences.js'
import { loadGraphFromDisk, saveGraphToDisk } from '../src/persist.js'

// neat#2674: on Vercel a Next.js span's call site names the built chunk (`.next/server/chunks/ssr/...js`), a file that
// exists only in the build. It never becomes a file node, an evidence file or a mismatch; the call is still recorded,
// on the route's source file when the trace names the route, else on the service.

const dirs: string[] = []
afterEach(async () => {
  resetParentSpanCache()
  resetTraceRoutes()
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})

const CHUNK = '/var/task/apps/web/.next/server/chunks/ssr/_1kzb70-l7o_mw._.js'
const T0 = 1767225600000000000n // 2027-01-01T00:00:00Z

async function repo(): Promise<{ root: string; g: NeatGraph }> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-2674-')))
  dirs.push(root)
  const write = async (rel: string, body: string) => {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fs.writeFile(path.join(root, rel), body)
  }
  await write('package.json', JSON.stringify({ name: 'mono', private: true, workspaces: ['apps/*'] }))
  await write('apps/web/package.json', JSON.stringify({ name: 'web', version: '1.0.0', dependencies: { next: '15.5.4', pg: '8.13.0' } }))
  await write(
    'apps/web/app/api/runs/route.ts',
    "import { Pool } from 'pg'\nconst pool = new Pool()\n\nexport async function GET() {\n  const r = await pool.query('select * from observation_runs')\n  return Response.json(r.rows)\n}\n",
  )
  await write(
    'apps/web/app/api/users/route.ts',
    "import { Pool } from 'pg'\nconst pool = new Pool()\n\nexport async function GET() {\n  const r = await pool.query('select * from users')\n  return Response.json(r.rows)\n}\n",
  )
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  await extractFromDirectory(g, root)
  return { root, g }
}

type Attr = { key: string; value: { stringValue?: string; intValue?: string } }
const s = (key: string, v: string): Attr => ({ key, value: { stringValue: v } })
const n = (key: string, v: number): Attr => ({ key, value: { intValue: String(v) } })

// One OTLP request as the Vercel function sends it: the calls end, and so come, before the spans that name the route.
function request(trace: string, opts: { route?: boolean; error?: boolean } = {}) {
  const span = (id: string, parent: string | undefined, name: string, kind: number, attributes: Attr[], error = false) => ({
    traceId: trace,
    spanId: id,
    ...(parent ? { parentSpanId: parent } : {}),
    name,
    kind,
    startTimeUnixNano: T0.toString(),
    endTimeUnixNano: (T0 + 2_000_000n).toString(),
    attributes,
    ...(error ? { status: { code: 2, message: 'relation "observation_runs" does not exist' } } : {}),
  })
  const spans = [
    span('00000000000000d1', '00000000000000b1', 'pg.query:SELECT shop', 3, [
      s('db.system', 'postgresql'),
      s('db.name', 'shop'),
      s('server.address', 'db.internal'),
      s('db.statement', 'select * from observation_runs'),
      s('code.file.path', CHUNK),
      n('code.line.number', 1),
    ], opts.error),
  ]
  if (opts.route !== false) {
    spans.push(
      span('00000000000000b1', '00000000000000a1', 'executing api route (app) /api/runs', 1, [s('next.span_name', 'executing api route (app) /api/runs')]),
      span('00000000000000a1', undefined, 'GET /api/runs', 2, [s('http.request.method', 'GET'), s('http.route', '/api/runs'), s('url.path', '/api/runs'), n('http.response.status_code', 200)]),
    )
  }
  return { resourceSpans: [{ resource: { attributes: [s('service.name', 'web'), s('deployment.environment.name', 'production')] }, scopeSpans: [{ spans }] }] }
}

async function ingest(g: NeatGraph, root: string, req: ReturnType<typeof request>): Promise<string> {
  const errorsPath = path.join(root, 'errors.ndjson')
  for (const span of parseOtlpRequest(req as never)) await handleSpan({ graph: g, errorsPath, scanPath: root }, span)
  return errorsPath
}

const buildNodes = (g: NeatGraph) => g.filterNodes((id) => id.includes('.next/'))
const dbEdges = (g: NeatGraph) =>
  g.filterEdges((_e, a) => (a as GraphEdge).type === EdgeType.CONNECTS_TO && (a as GraphEdge).target.startsWith('database:')).map((e) => g.getEdgeAttributes(e) as GraphEdge)

describe('a call site in a build chunk (neat#2674)', () => {
  it('knows build output from source', () => {
    expect(isBuildOutputPath('.next/server/chunks/ssr/_1kzb70-l7o_mw._.js')).toBe(true)
    expect(isBuildOutputPath('apps/web/.next/server/app/api/runs/route.js')).toBe(true)
    expect(isBuildOutputPath('.vercel/output/functions/api.func/index.js')).toBe(true)
    expect(isBuildOutputPath('app/api/runs/route.ts')).toBe(false)
    expect(isBuildOutputPath('src/next/config.ts')).toBe(false)
  })

  it('lands on the route\'s source file, marked approximate, when the trace names the route; no chunk becomes a file', async () => {
    const { root, g } = await repo()
    await ingest(g, root, request('aaaa0000000000000000000000000001'))
    expect(buildNodes(g)).toEqual([])
    const edges = dbEdges(g)
    expect(edges).toHaveLength(1)
    expect(edges[0]!.source).toMatch(/^(?:file|symbol):web:app\/api\/runs\/route\.ts/)
    expect(edges[0]!.evidence).toMatchObject({ file: 'app/api/runs/route.ts', approximate: true, reason: 'build-chunk' })
  })

  it('stays on the service when the trace names no route, and still records the call', async () => {
    const { root, g } = await repo()
    await ingest(g, root, request('aaaa0000000000000000000000000002', { route: false }))
    expect(buildNodes(g)).toEqual([])
    const edges = dbEdges(g)
    expect(edges).toHaveLength(1)
    expect(g.getNodeAttributes(edges[0]!.source).type).toBe(NodeType.ServiceNode)
    expect(edges[0]!.evidence).toBeUndefined()
  })

  it('a failure in a chunk is recorded against the route\'s file, never the chunk', async () => {
    const { root, g } = await repo()
    const errorsPath = await ingest(g, root, request('aaaa0000000000000000000000000003', { error: true }))
    const failing = parseOtlpRequest(request('aaaa0000000000000000000000000003', { error: true }) as never)[0]!
    expect(incidentAffectedNode(failing, g, root)).toMatch(/^(?:file|symbol):web:app\/api\/runs\/route\.ts/)
    const recorded = await readErrorEvents(errorsPath)
    expect(recorded.length).toBeGreaterThan(0)
    for (const ev of recorded) expect(ev.affectedNode).not.toContain('.next/')
  })

  it('an incident recorded against a chunk before the fix reads as its service', () => {
    const old = { id: 'e1', service: 'web', affectedNode: 'file:web:.next/server/chunks/ssr/_1kzb70-l7o_mw._.js', codeFilepath: '.next/server/chunks/ssr/_1kzb70-l7o_mw._.js', codeLineno: 1 } as unknown as ErrorEvent
    const read = withoutBuildOutputLocus(old) as ErrorEvent & { codeFilepath?: string }
    expect(read.affectedNode).toBe('service:web')
    expect(read.codeFilepath).toBeUndefined()
    const fine = { id: 'e2', service: 'web', affectedNode: 'file:web:app/api/runs/route.ts' } as unknown as ErrorEvent
    expect(withoutBuildOutputLocus(fine)).toBe(fine)
  })

  it('an older snapshot loses its chunk file nodes but not what was seen through them: counts and dates move to the service', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-2674-snap-'))
    dirs.push(dir)
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    const add = (id: string, attrs: Record<string, unknown>) => g.addNode(id, { id, ...attrs } as unknown as GraphNode)
    add('service:web', { type: NodeType.ServiceNode, name: 'web', language: 'typescript' })
    const chunk = 'file:web:.next/server/chunks/ssr/_1kzb70-l7o_mw._.js'
    add(chunk, { type: NodeType.FileNode, name: '_1kzb70-l7o_mw._.js', path: '.next/server/chunks/ssr/_1kzb70-l7o_mw._.js', service: 'web', discoveredVia: 'otel' })
    add('database:postgresql:db.internal', { type: NodeType.DatabaseNode, name: 'db.internal', engine: 'postgresql', engineVersion: 'unknown' })
    add('frontier:api.stripe.com', { type: NodeType.FrontierNode, name: 'api.stripe.com', host: 'api.stripe.com' })
    const edge = (id: string, source: string, target: string, type: string, extra: Record<string, unknown> = {}) =>
      g.addEdgeWithKey(id, source, target, { id, source, target, type, provenance: 'OBSERVED', env: 'production', ...extra } as unknown as GraphEdge)
    edge('c', 'service:web', chunk, EdgeType.CONTAINS)
    edge('db-chunk', chunk, 'database:postgresql:db.internal', EdgeType.CONNECTS_TO, { callCount: 5, firstObserved: '2026-12-31T10:00:00.000Z', lastObserved: '2026-12-31T12:00:00.000Z', signal: { errorCount: 1, spanCount: 5 }, evidence: { file: '.next/server/chunks/ssr/_1kzb70-l7o_mw._.js', line: 1 } })
    const serviceDb = observedEdgeId('service:web', 'database:postgresql:db.internal', EdgeType.CONNECTS_TO, 'production')
    edge(serviceDb, 'service:web', 'database:postgresql:db.internal', EdgeType.CONNECTS_TO, { callCount: 2, firstObserved: '2026-12-30T09:00:00.000Z', lastObserved: '2026-12-31T13:00:00.000Z', signal: { errorCount: 0, spanCount: 2 } })
    edge('stripe-chunk', chunk, 'frontier:api.stripe.com', EdgeType.CALLS, { callCount: 3, firstObserved: '2026-12-31T11:00:00.000Z', lastObserved: '2026-12-31T11:30:00.000Z' })
    const out = path.join(dir, 'graph.json')
    await saveGraphToDisk(g, out)

    const loaded: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    await loadGraphFromDisk(loaded, out)
    expect(buildNodes(loaded)).toEqual([])
    const fromService = loaded.outboundEdges('service:web').map((e) => loaded.getEdgeAttributes(e) as GraphEdge & { callCount?: number; firstObserved?: string; signal?: { errorCount?: number; spanCount?: number } })
    // The chunk's database calls merge into the service's own edge to the database: one edge, counts added.
    const db = fromService.filter((e) => e.type === EdgeType.CONNECTS_TO && e.target === 'database:postgresql:db.internal')
    expect(db).toHaveLength(1)
    expect(db[0]).toMatchObject({ id: serviceDb, callCount: 7, firstObserved: '2026-12-30T09:00:00.000Z', lastObserved: '2026-12-31T13:00:00.000Z' })
    expect(db[0]!.signal).toMatchObject({ errorCount: 1, spanCount: 7 })
    expect((db[0] as { evidence?: unknown }).evidence).toBeUndefined()
    // A call the service had no edge of its own for moves over whole.
    const stripe = fromService.find((e) => e.type === EdgeType.CALLS && e.target === 'frontier:api.stripe.com')
    expect(stripe).toMatchObject({ callCount: 3, firstObserved: '2026-12-31T11:00:00.000Z', lastObserved: '2026-12-31T11:30:00.000Z' })
    // Saved back once, so the file at rest is clean too.
    expect(await fs.readFile(out, 'utf8')).not.toContain('.next/server/chunks')
  })

  // Review of #2683.
  it('two requests in one trace each land on their own route', async () => {
    const { root, g } = await repo()
    const trace = 'aaaa0000000000000000000000000009'
    const span = (id: string, parent: string | undefined, name: string, kind: number, attributes: Attr[]) => ({
      traceId: trace, spanId: id, ...(parent ? { parentSpanId: parent } : {}), name, kind,
      startTimeUnixNano: T0.toString(), endTimeUnixNano: (T0 + 2_000_000n).toString(), attributes,
    })
    const db = (id: string, parent: string, host: string) =>
      span(id, parent, 'pg.query', 3, [s('db.system', 'postgresql'), s('db.name', host), s('server.address', host), s('code.file.path', CHUNK), n('code.line.number', 1)])
    const req = {
      resourceSpans: [{ resource: { attributes: [s('service.name', 'web'), s('deployment.environment.name', 'production')] }, scopeSpans: [{ spans: [
        db('00000000000000d1', '00000000000000b1', 'runs-db.internal'),
        db('00000000000000d2', '00000000000000b2', 'users-db.internal'),
        span('00000000000000b1', '00000000000000a1', 'executing api route (app) /api/runs', 1, [s('next.span_name', 'executing api route (app) /api/runs')]),
        span('00000000000000b2', '00000000000000a2', 'executing api route (app) /api/users', 1, [s('next.span_name', 'executing api route (app) /api/users')]),
        span('00000000000000a1', undefined, 'GET /api/runs', 2, [s('http.request.method', 'GET'), s('http.route', '/api/runs')]),
        span('00000000000000a2', undefined, 'GET /api/users', 2, [s('http.request.method', 'GET'), s('http.route', '/api/users')]),
      ] }] }],
    }
    await ingest(g, root, req as never)
    const to = (host: string) => dbEdges(g).find((e) => e.target.includes(host))!
    expect(to('runs-db').source).toMatch(/app\/api\/runs\/route\.ts/)
    expect(to('users-db').source).toMatch(/app\/api\/users\/route\.ts/)
  })

  it('a new incident with no route keeps no chunk path in its attributes', async () => {
    const { root, g } = await repo()
    const errorsPath = await ingest(g, root, request('aaaa0000000000000000000000000010', { route: false, error: true }))
    for (const ev of await readErrorEvents(errorsPath)) {
      const attrs = (ev as { attributes?: Record<string, unknown> }).attributes ?? {}
      expect(JSON.stringify(attrs)).not.toContain('.next/')
    }
  })

  it('an old incident loses the chunk in its attributes, and keeps the graph\'s own service name', () => {
    const old = {
      id: 'e3', service: 'WEB', affectedNode: 'file:web:.next/server/chunks/ssr/_1kzb70-l7o_mw._.js',
      attributes: { 'code.file.path': '/var/task/apps/web/.next/server/chunks/ssr/_1kzb70-l7o_mw._.js', 'code.line.number': 1, 'db.system': 'postgresql' },
    } as unknown as ErrorEvent
    const read = withoutBuildOutputLocus(old) as ErrorEvent & { attributes: Record<string, unknown> }
    expect(read.affectedNode).toBe('service:web')
    expect(read.attributes).toEqual({ 'db.system': 'postgresql' })
  })

  describe('merging a chunk\'s edge into the service\'s own', () => {
    const base = { type: EdgeType.CONNECTS_TO, provenance: 'OBSERVED', env: 'production' }
    it('keeps the latest failure, so a live failure never reads as recovered', () => {
      const svc = { ...base, callCount: 9, lastObserved: '2027-01-01T08:00:00.000Z', signal: { spanCount: 9, errorCount: 1, lastErrorAt: '2027-01-01T01:00:00.000Z', okSinceError: 8, lastError: { message: 'old' } } }
      const chunk = { ...base, callCount: 1, lastObserved: '2027-01-01T09:00:00.000Z', signal: { spanCount: 1, errorCount: 1, lastErrorAt: '2027-01-01T09:00:00.000Z', okSinceError: 0, lastError: { message: 'live' } } }
      const m = mergeEdgeRecords(svc, chunk) as { signal: Record<string, unknown>; lastObserved: string }
      expect(m.signal).toMatchObject({ spanCount: 10, errorCount: 2, lastErrorAt: '2027-01-01T09:00:00.000Z', okSinceError: 0, lastError: { message: 'live' } })
      expect(m.lastObserved).toBe('2027-01-01T09:00:00.000Z')
    })
    it('adds latency histograms and works out the percentiles again', () => {
      const m = mergeEdgeRecords({ ...base, signal: { spanCount: 2, errorCount: 0, latencyHist: { '10': 2 } } }, { ...base, signal: { spanCount: 3, errorCount: 0, latencyHist: { '10': 1, '20': 2 } } }) as { signal: { latencyHist: Record<string, number>; latencyMs?: unknown } }
      expect(m.signal.latencyHist).toEqual({ '10': 3, '20': 2 })
      expect(m.signal.latencyMs).toBeDefined()
    })
    it('a live chunk edge makes a STALE service edge live, with its confidence graded again', () => {
      const m = mergeEdgeRecords({ ...base, provenance: 'STALE', confidence: 0.3, signal: { spanCount: 50, errorCount: 0 } }, { ...base, signal: { spanCount: 5, errorCount: 0 } }) as { provenance: string; confidence: number }
      expect(m.provenance).toBe('OBSERVED')
      expect(m.confidence).toBeGreaterThan(0.3)
    })
    it('counts an edge with no signal block by its callCount', () => {
      const m = mergeEdgeRecords({ ...base, callCount: 100 }, { ...base, callCount: 7, signal: { spanCount: 7, errorCount: 0 } }) as { callCount: number; signal: { spanCount: number } }
      expect(m.callCount).toBe(107)
      expect(m.signal.spanCount).toBe(107)
    })
    it('leaves out the first sighting when either side doesn\'t know it, and combines how it was observed', () => {
      const m = mergeEdgeRecords({ ...base, observedVia: ['otel'] }, { ...base, firstObserved: '2027-01-01T00:00:00.000Z', observedVia: ['connector'] }) as { firstObserved?: string; observedVia: string[] }
      expect(m.firstObserved).toBeUndefined()
      expect(m.observedVia.sort()).toEqual(['connector', 'otel'])
    })
  })

  it('a chunk with no CONTAINS edge moves to the service its id names, and is kept when that service is not in the graph', () => {
    const chunk = 'file:web:.next/server/chunks/ssr/x.js'
    const graph = (withService: boolean) => ({
      nodes: [
        ...(withService ? [{ key: 'service:web', attributes: { type: NodeType.ServiceNode, name: 'web' } }] : []),
        { key: chunk, attributes: { type: NodeType.FileNode, path: '.next/server/chunks/ssr/x.js', discoveredVia: 'otel' } },
        { key: 'database:postgresql:db', attributes: { type: NodeType.DatabaseNode, name: 'db' } },
      ],
      edges: [{ key: 'e', source: chunk, target: 'database:postgresql:db', attributes: { type: EdgeType.CONNECTS_TO, provenance: 'OBSERVED', env: 'production', callCount: 5, grain: 'file' } }],
    })
    const moved = withoutBuildOutputFiles(graph(true))
    expect(moved.dropped).toBe(1)
    expect(moved.graph.edges).toMatchObject([{ source: 'service:web', target: 'database:postgresql:db', attributes: { callCount: 5, grain: 'service' } }])
    const kept = withoutBuildOutputFiles(graph(false))
    expect(kept.dropped).toBe(0)
    expect(kept.graph.edges).toHaveLength(1)
  })
})

// Review of #2683: a request never takes another request's route, however many share a trace.
describe('many requests in one trace (neat#2674)', () => {
  const TRACE = 'bbbb0000000000000000000000000001'
  const ROUTES = ['runs', 'users', 'orders', 'carts', 'items', 'plans', 'teams', 'tasks']
  const hex = (kind: string, i: number) => `${kind}${i.toString(16).padStart(16 - kind.length, '0')}`

  async function app(): Promise<{ root: string; g: NeatGraph }> {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-2683-')))
    dirs.push(root)
    const write = async (rel: string, body: string) => {
      await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
      await fs.writeFile(path.join(root, rel), body)
    }
    await write('package.json', JSON.stringify({ name: 'mono', private: true, workspaces: ['apps/*'] }))
    await write('apps/web/package.json', JSON.stringify({ name: 'web', version: '1.0.0', dependencies: { next: '15.5.4' } }))
    for (const r of ROUTES) await write(`apps/web/app/api/${r}/route.ts`, 'export async function GET() {\n  return Response.json([])\n}\n\nexport async function POST() {\n  return Response.json([])\n}\n')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    await extractFromDirectory(g, root)
    return { root, g }
  }

  const raw = (id: string, parent: string | undefined, name: string, kind: number, attributes: Attr[] = [], more = {}) => ({
    traceId: TRACE, spanId: id, ...(parent ? { parentSpanId: parent } : {}), name, kind,
    startTimeUnixNano: T0.toString(), endTimeUnixNano: (T0 + 2_000_000n).toString(), attributes, ...more,
  })
  type Raw = ReturnType<typeof raw>
  const call = (i: number, parent = hex('b', i), host = `db${i}.internal`) =>
    raw(hex('d', i), parent, 'pg.query', 3, [s('db.system', 'postgresql'), s('server.address', host), s('code.file.path', CHUNK), n('code.line.number', 1)])
  const routeSpan = (i: number, r: string) => raw(hex('b', i), hex('a', i), `executing api route (app) /api/${r}`, 1, [s('next.span_name', `executing api route (app) /api/${r}`)])
  const server = (i: number, r: string | undefined, parent?: string, method = 'GET') =>
    raw(hex('a', i), parent, method, 2, [s('http.request.method', method), ...(r ? [s('http.route', `/api/${r}`)] : [])])

  async function send(g: NeatGraph, root: string, batches: Raw[][], service = 'web'): Promise<string> {
    const errorsPath = path.join(root, 'errors.ndjson')
    for (const spans of batches) {
      const req = { resourceSpans: [{ resource: { attributes: [s('service.name', service)] }, scopeSpans: [{ spans }] }] }
      for (const span of parseOtlpRequest(req as never)) await handleSpan({ graph: g, errorsPath, scanPath: root }, span)
    }
    return errorsPath
  }
  const landed = (g: NeatGraph, i: number) => {
    const e = dbEdges(g).filter((x) => x.target.endsWith(`:db${i}.internal`))
    expect(e).toHaveLength(1)
    return /app\/api\/(\w+)\/route\.ts/.exec(e[0]!.source)?.[1] ?? e[0]!.source
  }
  /** A fixed shuffle, the same on every run. */
  const shuffled = <T,>(list: T[], seed: number): T[] => {
    const out = [...list]
    for (let i = out.length - 1; i > 0; i--) {
      seed = (seed * 1103515245 + 12345) % 2147483648
      const j = seed % (i + 1)
      ;[out[i], out[j]] = [out[j]!, out[i]!]
    }
    return out
  }

  it('lands 40 requests to 8 routes each on its own, in any order', async () => {
    for (const seed of [1, 2, 3]) {
      resetTraceRoutes()
      resetParentSpanCache()
      const { root, g } = await app()
      const all = Array.from({ length: 40 }, (_, i) => [call(i), routeSpan(i, ROUTES[i % 8]!), server(i, ROUTES[i % 8])]).flat()
      await send(g, root, [shuffled(all, seed)])
      for (let i = 0; i < 40; i++) expect([i, landed(g, i)]).toEqual([i, ROUTES[i % 8]])
    }
  })

  it('never names another route when the spans come one batch at a time, in any order', async () => {
    let own = 0
    for (const seed of [1, 2, 3, 4]) {
      resetTraceRoutes()
      resetParentSpanCache()
      const { root, g } = await app()
      const all = Array.from({ length: 24 }, (_, i) => [call(i), routeSpan(i, ROUTES[i % 8]!), server(i, ROUTES[i % 8])]).flat()
      await send(g, root, shuffled(all, seed).map((x) => [x]))
      for (let i = 0; i < 24; i++) {
        const at = landed(g, i)
        expect([ROUTES[i % 8], 'service:web']).toContain(at)
        if (at !== 'service:web') own++
      }
    }
    expect(own).toBeGreaterThan(0)
  })

  it('gives no route to a call whose parents come later, though the trace names one so far', async () => {
    const { root, g } = await app()
    await send(g, root, [[call(1), routeSpan(1, 'runs'), server(1, 'runs')], [call(2)], [routeSpan(2, 'users'), server(2, 'users')]])
    expect(landed(g, 1)).toBe('runs')
    expect(landed(g, 2)).toBe('service:web')
  })

  it('never takes the route of the request that called it', async () => {
    const { root, g } = await app()
    const fetchFrom = (i: number) => raw(hex('c', i), hex('b', i), 'fetch', 3)
    await send(g, root, [[
      routeSpan(1, 'runs'), server(1, 'runs'), fetchFrom(1),
      // 2 names no route, and its server span is the boundary.
      server(2, undefined, hex('c', 1)), call(2, hex('a', 2)),
      // 3 starts with a span that isn't a server span.
      raw(hex('e', 3), hex('c', 1), 'handler', 1), call(3, hex('e', 3)),
      // 4 is a queue message the first request sent.
      raw(hex('e', 4), hex('b', 1), 'process', 5), call(4, hex('e', 4)),
      // 5 names its own.
      server(5, 'users', hex('c', 1)), call(5, hex('a', 5)),
      // 6 is a driver's query under an ORM's, in the first request.
      raw(hex('c', 6), hex('b', 1), 'prisma:client:db_query', 3), call(6, hex('c', 6)),
    ]])
    expect([2, 3, 4, 5, 6].map((i) => landed(g, i))).toEqual(['service:web', 'service:web', 'service:web', 'users', 'runs'])
  })

  it("puts a failing request's incident on its own route or its service, never its caller's", async () => {
    const { root, g } = await app()
    const failed = { status: { code: 2, message: 'boom' } }
    const failing = raw(hex('a', 2), hex('c', 1), 'GET', 2, [s('http.request.method', 'GET'), s('code.file.path', CHUNK), n('code.line.number', 1)], failed)
    const errorsPath = await send(g, root, [[routeSpan(1, 'runs'), server(1, 'runs'), raw(hex('c', 1), hex('b', 1), 'fetch', 3), failing]])
    const events = await readErrorEvents(errorsPath)
    expect(events.length).toBeGreaterThan(0)
    expect(events.map((e) => e.affectedNode).filter((id) => id.includes('runs'))).toEqual([])
  })

  it("lands on the request method's handler, and on the file alone when the method isn't known", async () => {
    const { root, g } = await app()
    await send(g, root, [[call(1), routeSpan(1, 'runs'), server(1, undefined, undefined, 'POST')]])
    const e1 = dbEdges(g).find((e) => e.target.endsWith(':db1.internal'))!
    expect(e1.evidence).toMatchObject({ file: 'app/api/runs/route.ts', line: 5 })
    await send(g, root, [[call(2), routeSpan(2, 'runs')]])
    const e2 = dbEdges(g).find((e) => e.target.endsWith(':db2.internal'))!
    expect(e2.source).toBe('file:web:app/api/runs/route.ts')
    expect(e2.evidence?.line).toBeUndefined()
  })

  it('gives no route for a span id two different spans share, and one for a span sent twice', async () => {
    const { root, g } = await app()
    await send(g, root, [[call(1), routeSpan(1, 'runs'), server(1, 'runs'), routeSpan(1, 'runs')], [{ ...routeSpan(2, 'runs') }, { ...routeSpan(2, 'users') }, call(2)]])
    expect(landed(g, 1)).toBe('runs')
    expect(landed(g, 2)).toBe('service:web')
  })

  it('keeps its limits, and a request past one gets no route', () => {
    const route = (service: string, i: number) => ({ service, spanId: `r${i}`, kind: 2, httpRoute: `/api/${i}`, httpMethod: 'GET' })
    for (let i = 0; i < 600; i++) noteSpan('one', route('web', i))
    expect(traceRouteCounts()).toEqual({ traces: 1, spans: 512, routes: 512 })
    expect(routeHintForSpan('one', 'r511', 'web')?.httpRoute).toBe('/api/511')
    for (let i = 512; i < 600; i++) expect(routeHintForSpan('one', `r${i}`, 'web')).toBeUndefined()
    for (let t = 0; t < 300; t++) for (let i = 0; i < 400; i++) noteSpan(`t${t}`, route('web', i))
    expect(traceRouteCounts().routes).toBeLessThanOrEqual(80_000)
    for (let t = 0; t < 30_000; t++) noteSpan(`u${t}`, { service: 'web', spanId: 'x', kind: 1 })
    expect(traceRouteCounts().traces).toBeLessThanOrEqual(20_000)
    for (let t = 0; t < 500; t++) for (let i = 0; i < 500; i++) noteSpan(`v${t}`, { service: 'web', spanId: `s${i}`, parentSpanId: `s${i + 1}`, kind: 1 })
    expect(traceRouteCounts().spans).toBeLessThanOrEqual(200_000)
    resetTraceRoutes()
    noteSpan('old', route('web', 1), 0)
    expect(routeHintForSpan('old', 'r1', 'web', 1_000)?.httpRoute).toBe('/api/1')
    expect(routeHintForSpan('old', 'r1', 'web', 5 * 60_000)).toBeUndefined()
  })

  // #2712: a call that starts in a named function is compared with the code. Moving a call off its chunk and onto the
  // route's handler must not lose a true warning on the way.
  it('still warns about a database and a table the code does not name, once the call is on the handler', async () => {
    const { root, g } = await app()
    const query = call(1)
    query.attributes.push(s('db.statement', 'select * from ledger'))
    await send(g, root, [[query, routeSpan(1, 'runs'), server(1, 'runs')]])
    expect(dbEdges(g).map((e) => e.source)).toEqual([expect.stringMatching(/^symbol:web:app\/api\/runs\/route\.ts#GET/)])
    const found = computeDivergences(g, {}).divergences.filter((d) => d.type === 'missing-extracted').map((d) => [d.source, d.target])
    expect(found).toEqual(
      expect.arrayContaining([
        ['service:web', 'database:postgresql:db1.internal'],
        ['file:web:app/api/runs/route.ts', 'infra:sql-table:ledger'],
      ]),
    )
    expect(JSON.stringify(found)).not.toContain('.next')
  })
})
