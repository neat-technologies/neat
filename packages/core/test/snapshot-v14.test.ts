import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import type { FileNode, GraphEdge, GraphNode } from '@neat.is/types'
import { computeDivergences } from '../src/divergences.js'
import type { NeatGraph } from '../src/graph.js'
import { handleSpan, mergeSnapshot, readErrorEventById, readErrorEvents, replaceStaticLayer, resetParentSpanCache } from '../src/ingest.js'
import type { ParsedSpan } from '../src/otel.js'
import { loadGraphFromDisk, migrateSnapshot, saveGraphToDisk, SCHEMA_VERSION, type PersistedGraph } from '../src/persist.js'
import { getObservedDependencies } from '../src/traverse.js'
import { followMovedFiles, mergeRuntimeEdges } from '../src/workspace-file-migration.js'

// Snapshot v13 to v14 (#2647). fixtures/snapshot-v13 was written by the last v13 code: `a` and `c` ran
// packages/b/src/x.js, `a` from two deployed paths and in two environments, with one failure.
const FIXTURE = path.join(__dirname, 'fixtures', 'snapshot-v13')
const DB = 'database:postgresql:db.internal'
const SHARED = 'file:b:src/x.js'
const ID = (who: string, env = 'production') => `CONNECTS_TO:OBSERVED@${env}~service%3A${who}:${SHARED}->${DB}`

const dirs: string[] = []
afterEach(async () => {
  resetParentSpanCache()
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})

const empty = (): NeatGraph => new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
const edge = (g: NeatGraph, id: string): GraphEdge => g.getEdgeAttributes(id) as GraphEdge
const old = async (): Promise<PersistedGraph> => JSON.parse(await fs.readFile(path.join(FIXTURE, 'graph.json'), 'utf8')) as PersistedGraph

async function project(): Promise<{ g: NeatGraph; snapshot: string; errorsPath: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-v14-'))
  dirs.push(dir)
  await fs.cp(FIXTURE, dir, { recursive: true })
  const g = empty()
  const p = { g, snapshot: path.join(dir, 'graph.json'), errorsPath: path.join(dir, 'errors.ndjson') }
  await loadGraphFromDisk(g, p.snapshot)
  followMovedFiles(g, p.errorsPath)
  return p
}

const span = (service: string, at: string): ParsedSpan => ({
  service, traceId: `n${at}`, spanId: `n${at}`, name: 'SELECT', kind: 3, env: 'production', durationNanos: 4_000_000n, startTimeIso: at,
  startTimeUnixNano: String(BigInt(Date.parse(at)) * 1_000_000n), endTimeUnixNano: String(BigInt(Date.parse(at)) * 1_000_000n + 4_000_000n),
  attributes: { 'db.system': 'postgresql', 'db.name': 'shop', 'server.address': 'db.internal', 'code.file.path': '/app/packages/b/src/x.js', 'code.line.number': 2 },
  dbSystem: 'postgresql', dbName: 'shop', statusCode: 0,
}) as ParsedSpan

describe('a v13 snapshot with runs of a shared file', () => {
  it('moves each service’s runs onto the package’s file, adding up the counts', async () => {
    const before = await old()
    expect(before.schemaVersion).toBe(13)
    const { g } = await project()

    // `a` ran it 4 times from /srv/repo and twice from /app; `c` and staging keep their own.
    const a = edge(g, ID('a'))
    expect(a).toMatchObject({ source: SHARED, target: DB, ranBy: 'service:a', env: 'production', provenance: 'OBSERVED', callCount: 6, firstObserved: '2026-12-01T10:00:01.000Z', lastObserved: '2026-12-05T10:00:02.000Z' })
    expect(a.signal).toMatchObject({ spanCount: 6, errorCount: 1, lastError: { message: 'connection refused' } })
    expect(Object.values(a.signal!.latencyHist!).reduce((x, y) => x + y, 0)).toBe(6)
    expect(a.evidence).toEqual({ file: 'src/x.js', line: 2 })
    expect(edge(g, ID('a', 'staging')).callCount).toBe(1)
    expect(edge(g, ID('c')).callCount).toBe(1)
    expect((g.getNodeAttributes(SHARED) as FileNode).runtimeServices).toEqual(['service:a', 'service:c'])
    for (const s of ['a', 'c']) expect(edge(g, `CONTAINS:OBSERVED:service:${s}->${SHARED}`).ran).toBe(true)

    // No call is lost, and no node or edge names a former file.
    const calls = (list: { attributes?: unknown }[]) => list.reduce((n, e) => n + ((e.attributes as GraphEdge).callCount ?? 0), 0)
    expect(calls(g.export().edges)).toBe(calls(before.graph.edges))
    for (const was of (g.getNodeAttributes(SHARED) as FileNode).movedFrom!) {
      expect(g.hasNode(was)).toBe(false)
      expect(g.edges().filter((id) => id.includes(was))).toEqual([])
    }
  })

  it('leaves a published package and a one-segment folder where they are', async () => {
    const { g } = await project()
    for (const [file, db] of [['file:a:app/node_modules/dep/packages/b/src/x.js', 'dep.internal'], ['file:a:app/utils/log.js', 'log.internal']]) {
      expect(edge(g, `CONNECTS_TO:OBSERVED@production:${file}->database:postgresql:${db}`).callCount).toBe(1)
    }
  })

  it('counts new runs on the same edge, so a service names the database once', async () => {
    const { g, errorsPath } = await project()
    await handleSpan({ graph: g, errorsPath }, span('a', '2026-12-20T10:00:00.000Z'))
    expect(edge(g, ID('a'))).toMatchObject({ callCount: 7, firstObserved: '2026-12-01T10:00:01.000Z', lastObserved: '2026-12-20T10:00:00.000Z', evidence: { file: 'src/x.js', line: 2 } })
    expect(g.filterOutboundEdges(SHARED, (id, e) => e.target === DB && e.ranBy === 'service:a' && e.env === 'production')).toEqual([ID('a')])
    expect(JSON.stringify(getObservedDependencies(g, 'service:a'))).not.toContain('file:a:app/packages/b')
  })

  it('takes the incidents along, without touching the ledger', async () => {
    const { errorsPath } = await project()
    const ledger = await fs.readFile(errorsPath, 'utf8')
    expect(ledger).toContain('"affectedNode":"file:a:srv/repo/packages/b/src/x.js"')
    const events = await readErrorEvents(errorsPath)
    expect(events.map((e) => [e.service, e.affectedNode])).toEqual([['a', SHARED]])
    expect((await readErrorEventById(errorsPath, events[0]!.id))?.affectedNode).toBe(SHARED)
    expect(await fs.readFile(errorsPath, 'utf8')).toBe(ledger)
  })

  it('still reads them that way after a save, a restart and a push from a laptop', async () => {
    const { g, snapshot, errorsPath } = await project()
    await saveGraphToDisk(g, snapshot)
    expect((JSON.parse(await fs.readFile(snapshot, 'utf8')) as PersistedGraph).schemaVersion).toBe(SCHEMA_VERSION)
    const again = empty()
    await loadGraphFromDisk(again, snapshot)
    expect(again.size).toBe(g.size)
    expect(edge(again, ID('a')).callCount).toBe(6)

    const fresh = (await old()).graph
    const kept = new Set(fresh.nodes.filter((n) => (n.attributes as FileNode).discoveredVia !== 'otel').map((n) => n.key))
    const pushed = { ...fresh, nodes: fresh.nodes.filter((n) => kept.has(n.key)), edges: fresh.edges.filter((e) => kept.has(e.source) && kept.has(e.target)) }
    replaceStaticLayer(again, migrateSnapshot({ schemaVersion: 13, exportedAt: '2026-12-20T10:00:00.000Z', graph: pushed }), 'shop')
    followMovedFiles(again, errorsPath)
    expect((await readErrorEvents(errorsPath)).map((e) => e.affectedNode)).toEqual([SHARED])
    expect(edge(again, ID('a')).callCount).toBe(6)
  })

  it('no longer warns about the long path', async () => {
    const stale = empty()
    mergeSnapshot(stale, await old())
    const named = (g: NeatGraph) => computeDivergences(g, {}).divergences.filter((d) => /file:[ac]:(app|srv\/repo)\/packages\/b/.test(JSON.stringify(d)))
    expect(named(stale).length).toBeGreaterThan(0)
    expect(named((await project()).g)).toEqual([])
  })

  it('changes nothing the second time', async () => {
    const once = migrateSnapshot(await old())
    expect(migrateSnapshot({ ...structuredClone(once), schemaVersion: 13 })).toEqual(once)
  })

  it('refuses a snapshot from a newer NEAT', () => {
    expect(() => migrateSnapshot({ schemaVersion: SCHEMA_VERSION + 1, exportedAt: '', graph: empty().export() })).toThrow(/unsupported snapshot schemaVersion/)
  })
})

it('merges two runtime edges: counts added, live over quiet, the latest failure, and an unknown start stays unknown', () => {
  const base = { id: 'x', source: 's', target: 't', type: 'CALLS' }
  const quiet = { ...base, provenance: 'STALE', confidence: 0.3, callCount: 5, lastObserved: '2026-12-09T00:00:00.000Z', observedVia: ['otel'], signal: { spanCount: 5, errorCount: 2, lastErrorAt: '2026-12-08T00:00:00.000Z', okSinceError: 1, lastError: { message: 'new' } } } as unknown as GraphEdge
  const live = { ...base, provenance: 'OBSERVED', confidence: 0.9, callCount: 2, firstObserved: '2026-12-01T00:00:00.000Z', lastObserved: '2026-12-02T00:00:00.000Z', observedVia: ['connector:k8s'], signal: { spanCount: 2, errorCount: 1, lastErrorAt: '2026-12-01T00:00:00.000Z', okSinceError: 1, lastError: { message: 'old' } } } as unknown as GraphEdge
  for (const out of [mergeRuntimeEdges(quiet, live), mergeRuntimeEdges(live, quiet)]) {
    expect(out).toMatchObject({ provenance: 'OBSERVED', confidence: 0.9, callCount: 7, lastObserved: '2026-12-09T00:00:00.000Z', observedVia: ['connector:k8s', 'otel'], signal: { spanCount: 7, errorCount: 3, lastErrorAt: '2026-12-08T00:00:00.000Z', okSinceError: 1, lastError: { message: 'new' } } })
    expect(out.firstObserved).toBeUndefined()
  }
})
