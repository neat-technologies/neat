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

async function ingest(g: NeatGraph, spans: ParsedSpan[], scanPath?: string): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-2647-'))
  dirs.push(dir)
  const ctx: IngestContext = { graph: g, errorsPath: path.join(dir, 'errors.ndjson'), ...(scanPath ? { scanPath } : {}) }
  for (const s of spans) await handleSpan(ctx, s)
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
    // The app doesn't come to own the package's file.
    expect(g.edges('service:a', 'file:b:src/x.ts')).toEqual([])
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
})
