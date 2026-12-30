import { describe, it, expect, afterEach } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, type FileNode, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import type { ParsedSpan } from '../src/otel.js'
import { ensureFileNode } from '../src/extract/calls/shared.js'
import { handleSpan, resetParentSpanCache, type IngestContext } from '../src/ingest.js'
import { serviceCoverage } from '../src/service-coverage.js'
import { getBlastRadius, getObservedDependencies, getRootCause } from '../src/traverse.js'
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
