import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EdgeType, Provenance, type GraphEdge } from '@neat.is/types'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { mergeSnapshot, replaceStaticLayer } from '../src/ingest.js'
import { SCHEMA_VERSION, type PersistedGraph } from '../src/persist.js'

// ADR-300 (Deniz, 2026-12-07, ruling C on #1930): `neat sync` replaces the synced
// project's static layer instead of merging into it. The shop is #1930's: service-b
// on pg 8.11.3, then a commit pins pg 7.4.0 and drops a file.

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

async function shop(pg: string, withOld: boolean): Promise<string> {
  const dir = dirs[0] ?? (await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sync-replace-')))
  if (!dirs.includes(dir)) dirs.push(dir)
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'service-b', dependencies: { pg } }))
  await fs.writeFile(
    path.join(dir, 'index.js'),
    "const { Pool } = require('pg')\nconst pool = new Pool({ host: 'payments-db', database: 'payments' })\nmodule.exports = () => pool.query('select 1')\n",
  )
  if (withOld) await fs.writeFile(path.join(dir, 'old.js'), "require('./index')\n")
  else await fs.rm(path.join(dir, 'old.js'), { force: true })
  return dir
}

// The daemon's live graph: extracted under the project's name, as neatd does.
async function live(): Promise<NeatGraph> {
  const g = makeGraph()
  await extractFromDirectory(g, await shop('8.11.3', true), { source: 'shop', announce: false })
  return g
}

// What `neat sync` pushes: a sourceless extraction of the moved tree.
async function syncSnapshot(): Promise<PersistedGraph> {
  const g = makeGraph()
  await extractFromDirectory(g, await shop('7.4.0', false), { announce: false })
  return { schemaVersion: SCHEMA_VERSION, exportedAt: new Date().toISOString(), graph: g.export() }
}

const def = (v: string) => ({ state: 'ENABLED', defaultVariant: v, variants: { on: true, off: false } })
const deps = (g: NeatGraph) => g.filterNodes((id) => id.startsWith('dep:'))

describe('neat sync replaces the static layer (ADR-300)', () => {
  it('the old merge keeps the old pin: the gap #1930 found', async () => {
    const g = await live()
    mergeSnapshot(g, await syncSnapshot())
    expect((g.getNodeAttributes('service:service-b') as { dependencies: Record<string, string> }).dependencies).toEqual({ pg: '8.11.3' })
    expect(deps(g).sort()).toEqual(['dep:npm:pg@7.4.0', 'dep:npm:pg@8.11.3'])
    expect(g.hasNode('file:service-b:old.js')).toBe(true)
  })

  it('a replacing push lands the new pin, retires the old dependency and the removed file', async () => {
    const g = await live()
    const r = replaceStaticLayer(g, await syncSnapshot(), 'shop')
    expect((g.getNodeAttributes('service:service-b') as { dependencies: Record<string, string> }).dependencies).toEqual({ pg: '7.4.0' })
    expect(deps(g)).toEqual(['dep:npm:pg@7.4.0'])
    expect(g.hasNode('file:service-b:old.js')).toBe(false)
    expect(r.nodesRemoved).toBeGreaterThan(0)
    expect(r.edgesRemoved).toBeGreaterThan(0)
    // Re-pushing the same snapshot changes nothing.
    const again = replaceStaticLayer(g, await syncSnapshot(), 'shop')
    expect(again).toMatchObject({ nodesAdded: 0, edgesAdded: 0, nodesUpdated: 0, edgesUpdated: 0, nodesRemoved: 0, edgesRemoved: 0 })
  })

  it('keeps what runtime wrote on a node it restates, and the OBSERVED side of columns and flags', async () => {
    const g = await live()
    g.mergeNodeAttributes('service:service-b', { discoveredVia: 'merged', observedDeployContext: { env: 'prod' } } as never)
    const table = 'infra:sql-table:payments.orders'
    const tableAttrs = (columns: unknown) => ({ id: table, type: 'InfraNode', name: 'orders', provider: 'postgres', kind: 'sql-table', discoveredVia: 'static', columns })
    g.addNode(table, tableAttrs([
      { name: 'id', provenances: [Provenance.EXTRACTED, Provenance.OBSERVED], confidence: 0.9 },
      { name: 'legacy', provenances: [Provenance.EXTRACTED], confidence: 0.85 },
      { name: 'seen_only', provenances: [Provenance.OBSERVED], confidence: 0.9 },
    ]) as never)
    const store = 'infra:flag-store:flags'
    const storeAttrs = (flags: unknown) => ({ id: store, type: 'InfraNode', name: 'flags', provider: 'flagd', kind: 'flag-store', discoveredVia: 'static', flags })
    g.addNode(store, storeAttrs([
      { key: 'dark', provenances: [Provenance.EXTRACTED, Provenance.OBSERVED], declared: def('off'), observed: def('on') },
      { key: 'gone', provenances: [Provenance.EXTRACTED], declared: def('off') },
    ]) as never)
    const snap = await syncSnapshot()
    const nodes = (snap.graph as { nodes: Array<{ key: string; attributes: unknown }> }).nodes
    nodes.push({ key: table, attributes: tableAttrs([{ name: 'id', provenances: [Provenance.EXTRACTED], confidence: 0.85 }, { name: 'added', provenances: [Provenance.EXTRACTED], confidence: 0.85 }]) })
    nodes.push({ key: store, attributes: storeAttrs([{ key: 'dark', provenances: [Provenance.EXTRACTED], declared: def('on') }]) })

    replaceStaticLayer(g, snap, 'shop')
    const svc = g.getNodeAttributes('service:service-b') as Record<string, unknown>
    expect(svc.dependencies).toEqual({ pg: '7.4.0' })
    expect(svc.discoveredVia).toBe('merged')
    expect(svc.observedDeployContext).toEqual({ env: 'prod' })
    const cols = (g.getNodeAttributes(table) as { columns: Array<{ name: string; provenances: string[] }> }).columns
    expect(Object.fromEntries(cols.map((c) => [c.name, c.provenances]))).toEqual({
      id: [Provenance.EXTRACTED, Provenance.OBSERVED],
      seen_only: [Provenance.OBSERVED],
      added: [Provenance.EXTRACTED],
    })
    const flags = (g.getNodeAttributes(store) as { flags: Array<Record<string, unknown>> }).flags
    expect(flags).toEqual([
      { key: 'dark', provenances: [Provenance.EXTRACTED, Provenance.OBSERVED], declared: def('on'), observed: def('on') },
    ])
  })

  it('leaves runtime edges, the nodes they hold, and another source\'s declarations alone', async () => {
    const g = await live()
    // An OBSERVED call into the file the sync removes keeps that file.
    g.addNode('service:service-a', { id: 'service:service-a', type: 'ServiceNode', name: 'service-a', language: 'javascript', discoveredVia: 'otel' } as never)
    const observed = 'CALLS:OBSERVED:service:service-a->file:service-b:old.js'
    g.addEdgeWithKey(observed, 'service:service-a', 'file:service-b:old.js', {
      id: observed, source: 'service:service-a', target: 'file:service-b:old.js', type: EdgeType.CALLS, provenance: Provenance.OBSERVED,
    } as GraphEdge)
    // An EXTRACTED edge a bound repo also declares stays.
    const shared = g.filterEdges((_id, a) => (a as GraphEdge).provenance === Provenance.EXTRACTED && (a as GraphEdge).target === 'file:service-b:old.js')
    const other = g.filterEdges((_id, a) => (a as GraphEdge).provenance === Provenance.EXTRACTED && (a as GraphEdge).target === 'dep:npm:pg@8.11.3')[0]!
    g.mergeEdgeAttributes(other, { declaredBy: ['org/other', 'shop'] })

    replaceStaticLayer(g, await syncSnapshot(), 'shop')
    expect(g.hasEdge(observed)).toBe(true)
    expect(g.hasNode('file:service-b:old.js')).toBe(true)
    expect(g.hasNode('service:service-a')).toBe(true)
    expect(g.hasEdge(other)).toBe(true)
    expect((g.getEdgeAttributes(other) as GraphEdge).declaredBy).toEqual(['org/other'])
    expect(g.hasNode('dep:npm:pg@8.11.3')).toBe(true)
    for (const e of shared) expect(g.hasEdge(e)).toBe(false)
  })
})

describe('POST /projects/:project/snapshot replaces the static layer', () => {
  it('serves the new pin after a sync push, with no POST /graph/scan', async () => {
    const { buildApi } = await import('../src/api.js')
    const { Projects, pathsForProject } = await import('../src/projects.js')
    const g = await live()
    g.addNode('service:service-a', { id: 'service:service-a', type: 'ServiceNode', name: 'service-a', language: 'javascript', discoveredVia: 'otel' } as never)
    const registry = new Projects()
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sync-api-'))
    dirs.push(base)
    registry.set('shop', { graph: g, paths: pathsForProject('shop', base) })
    const app = await buildApi({ projects: registry })
    try {
      const res = await app.inject({ method: 'POST', url: '/projects/shop/snapshot', payload: { snapshot: await syncSnapshot() } })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toMatchObject({ project: 'shop', nodesRemoved: expect.any(Number), edgesRemoved: expect.any(Number) })
      expect(res.json().nodesRemoved).toBeGreaterThan(0)
      const graphRes = await app.inject({ method: 'GET', url: '/projects/shop/graph' })
      const nodes = graphRes.json().nodes as Array<{ id: string; dependencies?: Record<string, string> }>
      expect(nodes.find((n) => n.id === 'service:service-b')?.dependencies).toEqual({ pg: '7.4.0' })
      expect(nodes.map((n) => n.id)).not.toContain('dep:npm:pg@8.11.3')
      expect(nodes.map((n) => n.id)).toContain('service:service-a')
    } finally {
      await app.close()
    }
  })
})
