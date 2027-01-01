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
import { resetTraceRoutes } from '../src/trace-routes.js'
import { isBuildOutputPath, withoutBuildOutputLocus } from '../src/build-output.js'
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
})
