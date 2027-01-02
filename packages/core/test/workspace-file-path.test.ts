import { describe, it, expect, afterEach } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, observedEdgeId, parseEdgeId, type ErrorEvent, type FileNode, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import type { ParsedSpan } from '../src/otel.js'
import { ensureFileNode } from '../src/extract/calls/shared.js'
import { handleSpan, resetParentSpanCache, type IngestContext } from '../src/ingest.js'
import { serviceCoverage } from '../src/service-coverage.js'
import { expandNode, getBlastRadius, getObservedDependencies, getRootCause, getTransitiveDependencies, incidentMatchesNode, nodeContext, relate } from '../src/traverse.js'
import { loadGraphFromDisk, saveGraphToDisk } from '../src/persist.js'
import { extractFromDirectory } from '../src/extract.js'
import { owningService } from '../src/traffic-source.js'
import { unlinkedWorkspaceImports } from '../src/pr-verdict.js'

// #2647: an app that runs a file of another workspace package (apps/a importing packages/b/src/x.ts through a
// workspace link) sends spans whose file is outside its own folder. They land on the package's file the extractor
// already has, recording the app that ran it, instead of a duplicate keyed by the machine's absolute path.

const dirs: string[] = []
afterEach(async () => {
  resetParentSpanCache()
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})

function graph(): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  for (const [name, repoPath] of [['a', 'apps/a'], ['b', 'packages/b'], ['c', 'packages/c']]) {
    g.addNode(`service:${name}`, { id: `service:${name}`, type: NodeType.ServiceNode, name, language: 'typescript', repoPath } as unknown as GraphNode)
  }
  ensureFileNode(g, 'a', 'service:a', 'main.mjs')
  ensureFileNode(g, 'b', 'service:b', 'src/x.ts')
  ensureFileNode(g, 'c', 'service:c', 'src/x.ts')
  return g
}

function dbSpan(file: string, n = 1): ParsedSpan {
  return {
    service: 'a',
    traceId: `t${n}`,
    spanId: `s${n}`,
    name: 'SELECT shop',
    kind: 3,
    startTimeUnixNano: '1767052800000000000',
    endTimeUnixNano: '1767052800001000000',
    durationNanos: 1000000n,
    env: 'production',
    attributes: { 'db.system': 'postgresql', 'db.name': 'shop', 'server.address': 'db.internal', 'code.file.path': file, 'code.line.number': 3 },
    dbSystem: 'postgresql',
    dbName: 'shop',
    statusCode: 0,
  } as ParsedSpan
}

async function ingest(g: NeatGraph, spans: ParsedSpan[], scanPath?: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-2647-'))
  dirs.push(dir)
  const ctx: IngestContext = { graph: g, errorsPath: path.join(dir, 'errors.ndjson'), ...(scanPath ? { scanPath } : {}) }
  for (const s of spans) await handleSpan(ctx, s)
  return ctx.errorsPath
}

const dbEdgeSources = (g: NeatGraph): string[] => {
  const out: string[] = []
  g.forEachEdge((_e, a) => {
    const e = a as GraphEdge
    if (e.type === EdgeType.CONNECTS_TO && e.target.startsWith('database:')) out.push(e.source)
  })
  return out.sort()
}
const absoluteFileNodes = (g: NeatGraph): string[] => g.filterNodes((id) => /^file:a:(?:repo|app|Users|private|tmp|var)\//.test(id))

describe('a span from another workspace package lands on its file (#2647)', () => {
  it('lands on the package file the extractor has, recording the app that ran it, with no duplicate', async () => {
    const g = graph()
    await ingest(g, [dbSpan('/repo/packages/b/src/x.ts')], '/repo')
    expect(dbEdgeSources(g)).toEqual(['file:b:src/x.ts'])
    expect((g.getNodeAttributes('file:b:src/x.ts') as FileNode).runtimeServices).toEqual(['service:a'])
    expect(absoluteFileNodes(g)).toEqual([])
    // The edge's evidence names the same file as its source, in the package's own folder.
    expect(g.mapEdges((_id, e) => e).find((e) => e.type === EdgeType.CONNECTS_TO)?.evidence).toEqual({ file: 'src/x.ts', line: 3 })
    // The app gets a `ran` link to the file, never ownership: the package's own CONTAINS is the only one without it.
    const links = g.edges('service:a', 'file:b:src/x.ts').map((id) => g.getEdgeAttributes(id) as GraphEdge)
    expect(links).toMatchObject([{ type: EdgeType.CONTAINS, provenance: 'OBSERVED', ran: true }])
    const owners = g.inboundEdges('file:b:src/x.ts').map((id) => g.getEdgeAttributes(id) as GraphEdge).filter((e) => e.type === EdgeType.CONTAINS && !e.ran)
    expect(owners.map((e) => e.source)).toEqual(['service:b'])
    // Owner lookups skip the ran link even when it is the first inbound CONTAINS they meet.
    const own = owners[0]!
    g.dropEdge(own.id)
    g.addEdgeWithKey(own.id, own.source, own.target, own)
    expect(owningService(g, 'file:b:src/x.ts')).toBe('service:b')
  })

  it('matches a deployed root that is not the repo root (/app/packages/...)', async () => {
    const g = graph()
    await ingest(g, [dbSpan('/app/packages/b/src/x.ts')], '/repo')
    expect(dbEdgeSources(g)).toEqual(['file:b:src/x.ts'])
    expect(absoluteFileNodes(g)).toEqual([])
  })

  it('tells two packages with the same relative path apart', async () => {
    const g = graph()
    await ingest(g, [dbSpan('/repo/packages/c/src/x.ts')], '/repo')
    expect(dbEdgeSources(g)).toEqual(['file:c:src/x.ts'])
    expect((g.getNodeAttributes('file:b:src/x.ts') as FileNode).runtimeServices).toBeUndefined()
  })

  it('follows a built dist file through its source map into the package source', async () => {
    const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-2647-repo-')))
    dirs.push(repo)
    const dist = path.join(repo, 'packages/b/dist')
    await fs.mkdir(dist, { recursive: true })
    await fs.writeFile(path.join(dist, 'x.js'), 'export async function q() { return 1 }\n')
    await fs.writeFile(path.join(dist, 'x.js.map'), JSON.stringify({ version: 3, file: 'x.js', sources: ['../src/x.ts'], names: [], mappings: 'AAAA' }))
    const g = graph()
    const span = dbSpan(path.join(dist, 'x.js'))
    span.attributes['code.line.number'] = 1
    await ingest(g, [span], repo)
    expect(dbEdgeSources(g)).toEqual(['file:b:src/x.ts'])
  })

  it('keeps today’s behaviour when the path matches no package file: never a guess', async () => {
    const g = graph()
    await ingest(g, [dbSpan('/repo/packages/zzz/src/q.ts')], '/repo')
    expect(dbEdgeSources(g)).toEqual(['file:a:repo/packages/zzz/src/q.ts'])
  })

  it('credits the app that ran it in coverage, and the package stays dark', async () => {
    const g = graph()
    await ingest(g, [dbSpan('/repo/packages/b/src/x.ts')], '/repo')
    const svc = Object.fromEntries(serviceCoverage(g, 'production', undefined).services.map((s) => [s.name, s]))
    expect(svc.a?.observed).toBe(true)
    expect(svc.b?.observed).toBe(false)
  })

  // Review of #2649: wrong matches with a one-segment root.
  const withService = (g: NeatGraph, name: string, repoPath: string, file: string) => {
    g.addNode(`service:${name}`, { id: `service:${name}`, type: NodeType.ServiceNode, name, language: 'typescript', repoPath } as unknown as GraphNode)
    ensureFileNode(g, name, `service:${name}`, file)
  }

  it('never lands a published package on a workspace folder of the same name', async () => {
    const g = graph()
    withService(g, 'utils', 'packages/utils', 'index.js')
    withService(g, 'shared', 'shared', 'index.js')
    await ingest(g, [dbSpan('/app/node_modules/utils/index.js'), dbSpan('/app/node_modules/shared/index.js', 2)], '/repo')
    expect(dbEdgeSources(g).filter((s) => s.startsWith('file:utils:') || s.startsWith('file:shared:'))).toEqual([])
    expect((g.getNodeAttributes('file:utils:index.js') as FileNode).runtimeServices).toBeUndefined()
    // A published package that ships its own packages/b tree matches a two-segment root, and is still not ours.
    await ingest(g, [dbSpan('/app/node_modules/legacy-mono/packages/b/src/x.ts', 3)], '/repo')
    expect(dbEdgeSources(g)).not.toContain('file:b:src/x.ts')
    expect((g.getNodeAttributes('file:b:src/x.ts') as FileNode).runtimeServices).toBeUndefined()
  })

  it('refuses a one-segment root while the running service\'s deployed root is unknown, and anchors on it once known', async () => {
    const g = graph()
    withService(g, 'app', 'app', 'src/lib/db.ts')
    withService(g, 'utils', 'utils', 'index.js')
    // a, deployed with WORKDIR /app, runs a file it has no static copy of: not the `app` service's file.
    await ingest(g, [dbSpan('/app/src/lib/db.ts')])
    expect(dbEdgeSources(g)).not.toContain('file:app:src/lib/db.ts')
    // a span of a's own file teaches ingest that a's repo root is /srv; then /app/... still isn't under it,
    await ingest(g, [dbSpan('/srv/apps/a/main.mjs', 2), dbSpan('/app/src/lib/db.ts', 3)])
    expect((g.getNodeAttributes('service:a') as { deployedRepoRoot?: string }).deployedRepoRoot).toBe('/srv')
    expect(dbEdgeSources(g)).not.toContain('file:app:src/lib/db.ts')
    // while /srv/utils/index.js, under that root, is the workspace `utils` package's file.
    await ingest(g, [dbSpan('/srv/utils/index.js', 4)])
    expect(dbEdgeSources(g)).toContain('file:utils:index.js')
  })

  it('reaches the shared file and the database behind it from the worker: observed dependencies, root cause, and the blast radius back to it', async () => {
    const g = graph()
    const failing = dbSpan('/repo/packages/b/src/x.ts')
    failing.statusCode = 2
    failing.attributes['error.type'] = 'ECONNREFUSED'
    const errorsPath = await ingest(g, [failing], '/repo')
    const incidents = (await fs.readFile(errorsPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
    // The worker's incident names the package's file, the same node its edges land on.
    expect(incidents.map((i: { affectedNode?: string }) => i.affectedNode)).toEqual(['file:b:src/x.ts'])
    const deps = getObservedDependencies(g, 'service:a')
    expect(deps.dependencies.map((e) => `${e.source} -> ${e.target}`)).toContain('file:b:src/x.ts -> database:postgresql:db.internal')
    // A change to the shared file, or to the database it calls, reaches the worker that runs it.
    expect(getBlastRadius(g, 'file:b:src/x.ts').affectedNodes.map((n) => n.nodeId)).toContain('service:a')
    expect(getBlastRadius(g, 'database:postgresql:db.internal').affectedNodes.map((n) => n.nodeId)).toContain('service:a')
    const rc = getRootCause(g, 'service:a', undefined, incidents)
    expect(rc).not.toBeNull()
    expect(rc!.rootCauseNode).toBe('database:postgresql:db.internal')
    expect(rc!.traversalPath).toEqual(['service:a', 'file:b:src/x.ts', 'database:postgresql:db.internal'])
    // and the package is still the file's owner for anything that asks.
    expect(serviceCoverage(g, 'production', undefined).services.find((s) => s.name === 'b')?.observed).toBe(false)
  })

  it('keeps runtimeServices and the ran link across a re-extract', async () => {
    const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-2647-x-')))
    dirs.push(repo)
    const write = async (rel: string, body: string) => {
      await fs.mkdir(path.dirname(path.join(repo, rel)), { recursive: true })
      await fs.writeFile(path.join(repo, rel), body)
    }
    await write('package.json', JSON.stringify({ name: 'mono', private: true, workspaces: ['apps/*', 'packages/*'] }))
    await write('apps/a/package.json', JSON.stringify({ name: 'a', version: '1.0.0', dependencies: { b: 'workspace:*' } }))
    await write('apps/a/main.mjs', "import { q } from 'b'\nawait q()\n")
    await write('packages/b/package.json', JSON.stringify({ name: 'b', version: '1.0.0', main: 'src/x.ts' }))
    await write('packages/b/src/x.ts', 'export async function q() {\n  return 1\n}\n')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    await extractFromDirectory(g, repo)
    const bFile = g.filterNodes((id, a) => (a as GraphNode).type === NodeType.FileNode && id.endsWith(':src/x.ts'))
    expect(bFile).toHaveLength(1)
    const span = dbSpan(path.join(repo, 'packages/b/src/x.ts'))
    span.attributes['code.line.number'] = 2
    await ingest(g, [span], repo)
    const ran = () => (g.getNodeAttributes(bFile[0]!) as FileNode).runtimeServices
    const aId = g.filterNodes((_id, a) => (a as GraphNode).type === NodeType.ServiceNode && (a as { name?: string }).name === 'a')[0]!
    expect(ran()).toEqual([aId])
    await extractFromDirectory(g, repo)
    expect(ran()).toEqual([aId])
    expect(g.edges(aId, bFile[0]!).map((id) => (g.getEdgeAttributes(id) as GraphEdge).ran)).toContain(true)
  })

  it("a file the app only ran never stands in for the app's own imports in the PR gate's unlinked-workspace note", async () => {
    const g = graph()
    g.mergeNodeAttributes('service:a', { dependencies: { b: 'workspace:*' } })
    ensureFileNode(g, 'b', 'service:b', 'src/y.ts')
    g.addEdgeWithKey('imp', 'file:b:src/x.ts', 'file:b:src/y.ts', { id: 'imp', source: 'file:b:src/x.ts', target: 'file:b:src/y.ts', type: EdgeType.IMPORTS, provenance: 'EXTRACTED' } as unknown as GraphEdge)
    expect(unlinkedWorkspaceImports(g, ['file:a:main.mjs'])).toEqual(['b'])
    await ingest(g, [dbSpan('/repo/packages/b/src/x.ts')], '/repo')
    // a ran b's file, and b's file imports b's own code; a's files still import nothing of b's.
    expect(unlinkedWorkspaceImports(g, ['file:a:main.mjs'])).toEqual(['b'])
  })
})

// Review of #2649: two services running one shared file each show only their own calls and failures.
describe('two services running the same workspace file (#2647)', () => {
  const X = 'file:b:src/x.ts'
  const db = (host: string) => `database:postgresql:${host}`

  /** One run of packages/b/src/x.ts by `service`, calling the database at `host`. */
  function run(service: string, host: string, n: number, failure?: string): ParsedSpan {
    const s = { ...dbSpan('/repo/packages/b/src/x.ts', n), service } as ParsedSpan
    s.attributes = { ...s.attributes, 'server.address': host }
    if (failure) {
      s.statusCode = 2
      s.attributes['error.type'] = failure
      s.exception = { type: failure, message: `${failure} on ${host}` }
    }
    return s
  }

  async function shared(spans: ParsedSpan[]): Promise<{ g: NeatGraph; incidents: ErrorEvent[] }> {
    const g = graph()
    g.addNode('service:d', { id: 'service:d', type: NodeType.ServiceNode, name: 'd', language: 'typescript', repoPath: 'apps/d' } as unknown as GraphNode)
    ensureFileNode(g, 'd', 'service:d', 'main.mjs')
    const errorsPath = await ingest(g, spans, '/repo')
    const raw = await fs.readFile(errorsPath, 'utf8').catch(() => '')
    return { g, incidents: raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as ErrorEvent) }
  }

  const targets = (g: NeatGraph, id: string) => getObservedDependencies(g, id).dependencies.map((e) => e.target).sort()
  const errorsOn = (g: NeatGraph, id: string) =>
    getObservedDependencies(g, id).dependencies.map((e) => [e.target, e.signal?.errorCount ?? 0, e.signal?.lastError?.exceptionType])
  const affected = (g: NeatGraph, id: string) => getBlastRadius(g, id).affectedNodes.map((n) => n.nodeId)

  it('keeps different failures on different databases apart', async () => {
    const { g, incidents } = await shared([run('a', 'one.internal', 1, 'ECONNREFUSED'), run('d', 'two.internal', 2, 'ETIMEDOUT')])
    expect(errorsOn(g, 'service:a')).toEqual([[db('one.internal'), 1, 'ECONNREFUSED']])
    expect(errorsOn(g, 'service:d')).toEqual([[db('two.internal'), 1, 'ETIMEDOUT']])
    for (const [svc, mine, other] of [['service:a', db('one.internal'), db('two.internal')], ['service:d', db('two.internal'), db('one.internal')]] as const) {
      expect(nodeContext(g, svc)).toMatchObject({ outboundVolume: 1 })
      expect(expandNode(g, svc, 'down').neighbours.map((n) => n.node)).toEqual([mine])
      expect(getTransitiveDependencies(g, svc).dependencies.map((d) => d.nodeId)).toEqual([mine])
      expect(relate(g, svc, mine).related).toBe(true)
      expect(relate(g, svc, other).related).toBe(false)
      expect(relate(g, other, svc).related).toBe(false)
      expect(getRootCause(g, svc, undefined, incidents)!.rootCauseNode).toBe(mine)
      expect(affected(g, mine)).toContain(svc)
      expect(affected(g, other)).not.toContain(svc)
      expect(incidents.filter((ev) => incidentMatchesNode(ev, svc)).map((ev) => `service:${ev.service}`)).toEqual([svc])
    }
    // The file itself shows both, and reaches both.
    expect(targets(g, X)).toEqual([db('one.internal'), db('two.internal')])
    expect(affected(g, X)).toEqual(expect.arrayContaining(['service:a', 'service:d', 'service:b']))
    // The package did neither.
    expect(targets(g, 'service:b')).toEqual([])
    expect(nodeContext(g, 'service:b')).toMatchObject({ outboundVolume: 0 })
  })

  it('keeps counts and errors apart on the same database, and blames only the one that failed', async () => {
    const { g, incidents } = await shared([run('a', 'db.internal', 1, 'ECONNREFUSED'), run('a', 'db.internal', 2, 'ECONNREFUSED'), run('d', 'db.internal', 3)])
    expect(errorsOn(g, 'service:a')).toEqual([[db('db.internal'), 2, 'ECONNREFUSED']])
    expect(errorsOn(g, 'service:d')).toEqual([[db('db.internal'), 0, undefined]])
    expect(nodeContext(g, 'service:a')).toMatchObject({ outboundVolume: 2, observedErroringDownstream: true })
    expect(nodeContext(g, 'service:d')).toMatchObject({ outboundVolume: 1, observedErroringDownstream: false })
    expect(getRootCause(g, 'service:a', undefined, incidents)!.rootCauseNode).toBe(db('db.internal'))
    expect(getRootCause(g, 'service:d', undefined, incidents)).toBeNull()
    expect(affected(g, db('db.internal'))).toEqual(expect.arrayContaining(['service:a', 'service:d']))
  })

  it("keeps the package's own run apart from an app's", async () => {
    const own = { ...run('b', 'own.internal', 1), attributes: { ...run('b', 'own.internal', 1).attributes, 'code.file.path': 'src/x.ts' } } as ParsedSpan
    const { g } = await shared([own, run('a', 'one.internal', 2, 'ECONNREFUSED')])
    expect(targets(g, 'service:b')).toEqual([db('own.internal')])
    expect(targets(g, 'service:a')).toEqual([db('one.internal')])
    expect(affected(g, db('own.internal'))).not.toContain('service:a')
    expect(g.edges(X, db('own.internal')).map((id) => (g.getEdgeAttributes(id) as GraphEdge).ranBy)).toEqual([undefined])
  })

  it('follows a failing call to another service only for the service that made it', async () => {
    const call = { ...run('a', 'c', 1, 'ECONNRESET'), dbSystem: undefined, dbName: undefined, name: 'GET' } as ParsedSpan
    call.attributes = { 'server.address': 'c', 'code.file.path': '/repo/packages/b/src/x.ts', 'code.line.number': 3, 'error.type': 'ECONNRESET' }
    const { g } = await shared([call, run('d', 'two.internal', 2)])
    expect(targets(g, 'service:a')).toEqual(['service:c'])
    expect(getRootCause(g, 'service:a')?.rootCauseNode).toBe('service:c')
    expect(getRootCause(g, 'service:d')).toBeNull()
    expect(affected(g, 'service:c')).toContain('service:a')
    expect(affected(g, 'service:c')).not.toContain('service:d')
  })

  it('shows what the code declares to every service that runs it, and its importers to none of them', async () => {
    const { g } = await shared([run('a', 'one.internal', 1), run('d', 'two.internal', 2)])
    ensureFileNode(g, 'c', 'service:c', 'uses.ts')
    const edge = (id: string, source: string, target: string, type: string, more = {}) =>
      g.addEdgeWithKey(id, source, target, { id, source, target, type, provenance: 'EXTRACTED', ...more } as unknown as GraphEdge)
    edge('decl', X, db('one.internal'), EdgeType.CONNECTS_TO)
    edge('imp', 'file:c:uses.ts', X, EdgeType.IMPORTS)
    edge('call', 'file:c:uses.ts', X, EdgeType.CALLS, { callCount: 5 })
    expect(expandNode(g, 'service:d', 'down').neighbours.map((n) => n.node)).toEqual([db('one.internal'), db('two.internal')])
    expect(affected(g, db('one.internal'))).toContain('service:d')
    expect(expandNode(g, 'service:a', 'up').neighbours).toEqual([])
    expect(nodeContext(g, 'service:a').callCount).toBe(0)
    expect(expandNode(g, 'service:b', 'up').neighbours.map((n) => n.node)).toEqual(['file:c:uses.ts'])
  })

  it('credits coverage only to a service whose own run was seen in that environment', async () => {
    const { g } = await shared([run('a', 'db.internal', 1), { ...run('d', 'db.internal', 2), env: 'staging' }])
    const observed = (env: string) => serviceCoverage(g, env, undefined).services.filter((s) => s.observed).map((s) => s.name)
    expect(observed('production')).toEqual(['a'])
    expect(observed('staging')).toEqual(['d'])
  })

  it('keeps what each one served from the shared file apart', async () => {
    const serve = (service: string, n: number, more: Partial<ParsedSpan>): ParsedSpan =>
      ({ ...run(service, 'x', n), dbSystem: undefined, dbName: undefined, kind: 2, attributes: { 'code.file.path': '/repo/packages/b/src/x.ts', 'code.line.number': 3 }, ...more }) as ParsedSpan
    const { g } = await shared([
      serve('a', 1, { websocketChannel: '/live' }),
      serve('d', 2, { rpcSystem: 'grpc', rpcService: 'shop.Cart', rpcMethod: 'Add' }),
    ])
    const ranBy = g.outboundEdges(X).map((id) => g.getEdgeAttributes(id) as GraphEdge).filter((e) => !e.target.startsWith('symbol:')).map((e) => [e.type, e.ranBy])
    expect(ranBy.sort()).toEqual([[EdgeType.CONNECTS_TO, 'service:a'], [EdgeType.CONTAINS, 'service:d']])
    expect(targets(g, 'service:a')).toHaveLength(1)
    expect(targets(g, 'service:d')).toEqual([])
  })

  it('keeps them apart across a save and a load', async () => {
    const { g } = await shared([run('a', 'db.internal', 1, 'ECONNREFUSED'), run('d', 'db.internal', 2)])
    const file = path.join(dirs.at(-1)!, 'graph.json')
    await saveGraphToDisk(g, file)
    const back: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    await loadGraphFromDisk(back, file)
    expect(errorsOn(back, 'service:a')).toEqual([[db('db.internal'), 1, 'ECONNREFUSED']])
    expect(errorsOn(back, 'service:d')).toEqual([[db('db.internal'), 0, undefined]])
  })

  it('names the running service in the edge id, and reads it back', () => {
    for (const env of [undefined, 'staging']) {
      const id = observedEdgeId(X, 'service:c', 'CALLS', env, 'service:a')
      expect(parseEdgeId(id)).toEqual({ type: 'CALLS', provenance: 'OBSERVED', source: X, target: 'service:c', env: env ?? 'unknown', ranBy: 'service:a' })
    }
    expect(parseEdgeId('CALLS:OBSERVED~%E0%A4%A:file:b:x->service:c')).toBeNull()
    expect(parseEdgeId('CALLS:OBSERVED~:file:b:x->service:c')).toBeNull()
  })
})
