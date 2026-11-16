import { describe, it, expect } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { buildStaticLayer, composeView, type StaticLayer } from '../src/extract/ref-view.js'
import { RefRegistry, refKey, mutationCounter } from '../src/ref-registry.js'
import { extractFromDirectory } from '../src/extract.js'
import { EdgeType, NodeType, Provenance, type GraphEdge, type GraphNode } from '@neat.is/types'

// Ref views slice one (#1698, docs/contracts/ref-views.md).

const node = (id: string, type: string, extra: Record<string, unknown> = {}) => ({ id, type, name: id, ...extra }) as unknown as GraphNode
const edge = (id: string, source: string, target: string, provenance: string, extra: Partial<GraphEdge> = {}): GraphEdge =>
  ({ id, source, target, type: EdgeType.CALLS, provenance, ...extra }) as GraphEdge

function live(): NeatGraph {
  const g = makeGraph()
  g.addNode('service:shop', node('service:shop', NodeType.ServiceNode, { language: 'javascript', declaredBy: ['org/a', 'org/b'], env: 'prod' }))
  g.addNode('file:shop:a/old.js', node('file:shop:a/old.js', NodeType.FileNode, { service: 'shop', path: 'a/old.js', declaredBy: ['org/a'] }))
  g.addNode('file:shop:a/kept.js', node('file:shop:a/kept.js', NodeType.FileNode, { service: 'shop', path: 'a/kept.js', declaredBy: ['org/a'] }))
  g.addNode('file:shop:b/other.js', node('file:shop:b/other.js', NodeType.FileNode, { service: 'shop', path: 'b/other.js', declaredBy: ['org/b'] }))
  g.addNode('file:shop:legacy.js', node('file:shop:legacy.js', NodeType.FileNode, { service: 'shop', path: 'legacy.js' }))
  g.addNode('database:postgresql:db', node('database:postgresql:db', NodeType.DatabaseNode, { discoveredVia: 'otel' }))
  g.addEdgeWithKey('x-old', 'service:shop', 'file:shop:a/old.js', edge('x-old', 'service:shop', 'file:shop:a/old.js', Provenance.EXTRACTED, { type: EdgeType.CONTAINS, declaredBy: ['org/a'] }))
  g.addEdgeWithKey('x-b', 'service:shop', 'file:shop:b/other.js', edge('x-b', 'service:shop', 'file:shop:b/other.js', Provenance.EXTRACTED, { type: EdgeType.CONTAINS, declaredBy: ['org/b'] }))
  g.addEdgeWithKey('obs-old', 'file:shop:a/old.js', 'database:postgresql:db', edge('obs-old', 'file:shop:a/old.js', 'database:postgresql:db', Provenance.OBSERVED, { type: EdgeType.CONNECTS_TO }))
  g.addEdgeWithKey('obs-kept', 'file:shop:a/kept.js', 'database:postgresql:db', edge('obs-kept', 'file:shop:a/kept.js', 'database:postgresql:db', Provenance.OBSERVED, { type: EdgeType.CONNECTS_TO }))
  return g
}

function refLayer(): StaticLayer {
  const g = makeGraph()
  g.addNode('service:shop', node('service:shop', NodeType.ServiceNode, { language: 'typescript', declaredBy: ['org/a'] }))
  g.addNode('file:shop:a/kept.js', node('file:shop:a/kept.js', NodeType.FileNode, { service: 'shop', path: 'a/kept.js', declaredBy: ['org/a'] }))
  g.addNode('file:shop:a/new.js', node('file:shop:a/new.js', NodeType.FileNode, { service: 'shop', path: 'a/new.js', declaredBy: ['org/a'] }))
  g.addEdgeWithKey('x-new', 'service:shop', 'file:shop:a/new.js', edge('x-new', 'service:shop', 'file:shop:a/new.js', Provenance.EXTRACTED, { type: EdgeType.CONTAINS, declaredBy: ['org/a'] }))
  return { repository: 'org/a', graph: g, status: 'ready', extraction: { extractionErrors: 0, skippedFiles: 0 } }
}

describe('composeView', () => {
  it('swaps one repository\'s static layer for the ref\'s and hides runtime anchored to what the ref lacks', () => {
    const g = live()
    const before = JSON.stringify(g.export())
    const { view, hiddenRuntimeEdges } = composeView(g, refLayer())
    expect(JSON.stringify(g.export())).toBe(before)
    expect(view.hasNode('file:shop:a/old.js')).toBe(false)
    expect(view.hasEdge('x-old')).toBe(false)
    expect(view.hasEdge('obs-old')).toBe(false)
    expect(hiddenRuntimeEdges).toBe(1)
    expect(view.hasNode('file:shop:a/new.js')).toBe(true)
    expect(view.hasEdge('x-new')).toBe(true)
    expect(view.hasEdge('obs-kept')).toBe(true)
    // Another repository's code, an element with no recorded declarer, and a runtime-discovered node all stay.
    expect(view.hasNode('file:shop:b/other.js')).toBe(true)
    expect(view.hasEdge('x-b')).toBe(true)
    expect(view.hasNode('file:shop:legacy.js')).toBe(true)
    expect(view.hasNode('database:postgresql:db')).toBe(true)
    // The shared service takes the ref's declared fields and keeps its runtime fields and both declarers.
    const svc = view.getNodeAttributes('service:shop') as GraphNode & { language: string; env?: string }
    expect(svc.language).toBe('typescript')
    expect(svc.env).toBe('prod')
    expect(svc.declaredBy).toEqual(['org/a', 'org/b'])
  })
})

describe('RefRegistry', () => {
  const ready = (repository = 'org/a'): StaticLayer => ({ ...refLayer(), repository })
  const SHA = 'a'.repeat(40)

  it('keys commits and worktrees, and refuses malformed ones', () => {
    expect(refKey('org/a', { kind: 'commit', sha: SHA })).toBe(`org/a@commit:${SHA}`)
    expect(refKey('org/a', { kind: 'worktree', sha: SHA, dirtyDigest: 'c'.repeat(64) })).toBe(`org/a@worktree:${SHA}+${'c'.repeat(64)}`)
    expect(() => refKey('org/a', { kind: 'commit', sha: 'main' })).toThrow()
    expect(() => refKey('org/a', { kind: 'worktree', sha: SHA, dirtyDigest: 'x' })).toThrow()
  })

  it('shares one build between concurrent requests for a key', async () => {
    const reg = new RefRegistry<StaticLayer>({ maxLayers: 4, ttlMs: 60_000 })
    let builds = 0
    const build = async () => { builds++; return ready() }
    const a = reg.ensure('k', build), b = reg.ensure('k', build)
    expect(a).toBe(b)
    await a.build
    expect(builds).toBe(1)
    expect(reg.get('k')?.status).toBe('ready')
  })

  it('never serves an unknown, building, incomplete or failed ref, and never falls back to live', async () => {
    const reg = new RefRegistry<StaticLayer>({ maxLayers: 4, ttlMs: 60_000 })
    const g = live()
    expect(reg.view('nope', g, composeView)).toEqual({ refused: 'unknown' })
    let release!: () => void
    const pending = reg.ensure('slow', () => new Promise<StaticLayer>((r) => { release = () => r(ready()) }))
    expect(reg.view('slow', g, composeView)).toEqual({ refused: 'building' })
    release(); await pending.build
    await reg.ensure('partial', async () => ({ ...ready(), status: 'incomplete' as const })).build
    expect(reg.view('partial', g, composeView)).toEqual({ refused: 'incomplete' })
    await reg.ensure('broken', async () => { throw new Error('clone failed') }).build
    expect(reg.view('broken', g, composeView)).toEqual({ refused: 'failed' })
  })

  it('reuses a view until the live graph changes, and a held view never changes under its request', async () => {
    const reg = new RefRegistry<StaticLayer>({ maxLayers: 4, ttlMs: 60_000 })
    const g = live()
    await reg.ensure('k', async () => ready()).build
    let composes = 0
    const compose = (l: NeatGraph, layer: StaticLayer) => { composes++; return composeView(l, layer) }
    const first = reg.view('k', g, compose)
    const again = reg.view('k', g, compose)
    expect(composes).toBe(1)
    if (!('graph' in first) || !('graph' in again)) throw new Error('expected views')
    expect(again.graph).toBe(first.graph)
    // A span lands while a multi-step request still holds `first`.
    const before = mutationCounter(g)
    g.addNode('service:payments', node('service:payments', NodeType.ServiceNode, { discoveredVia: 'otel' }))
    g.addEdgeWithKey('obs-new', 'file:shop:a/kept.js', 'service:payments', edge('obs-new', 'file:shop:a/kept.js', 'service:payments', Provenance.OBSERVED))
    expect(mutationCounter(g)).toBeGreaterThan(before)
    expect(first.graph.hasEdge('obs-new')).toBe(false)
    const next = reg.view('k', g, compose)
    if (!('graph' in next)) throw new Error('expected a view')
    expect(composes).toBe(2)
    expect(next.graph.hasEdge('obs-new')).toBe(true)
  })

  it('evicts the least recently read unpinned layer past the count, and expires layers past the TTL', async () => {
    let t = 0
    const reg = new RefRegistry<StaticLayer>({ maxLayers: 2, ttlMs: 100, now: () => t })
    await reg.ensure('one', async () => ready()).build
    t = 1; await reg.ensure('two', async () => ready()).build
    const release = reg.pin('one')
    t = 2; await reg.ensure('three', async () => ready()).build
    expect(reg.list().map((e) => e.key).sort()).toEqual(['one', 'three'])
    t = 500
    expect(reg.list().map((e) => e.key)).toEqual(['one'])
    release(); t = 1000
    expect(reg.list()).toEqual([])
  })
})

describe('a ref view over two real repositories', () => {
  it('drops a file the ref deleted and keeps the other repository whole', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'neat-refview-'))
    try {
      const write = async (dir: string, files: Record<string, string>) => {
        for (const [rel, body] of Object.entries(files)) { await mkdir(path.dirname(path.join(dir, rel)), { recursive: true }); await writeFile(path.join(dir, rel), body) }
      }
      const pkg = (name: string) => JSON.stringify({ name, version: '1.0.0' })
      await write(path.join(root, 'a-live'), { 'svc-a/package.json': pkg('alpha'), 'svc-a/keep.js': 'function keep() { return 1 }\nmodule.exports = { keep }\n', 'svc-a/gone.js': 'function gone() { return 2 }\nmodule.exports = { gone }\n' })
      await write(path.join(root, 'a-ref'), { 'svc-a/package.json': pkg('alpha'), 'svc-a/keep.js': 'function keep() { return 1 }\nmodule.exports = { keep }\n' })
      await write(path.join(root, 'b'), { 'svc-b/package.json': pkg('beta'), 'svc-b/b.js': 'function b() { return 3 }\nmodule.exports = { b }\n' })
      const g = makeGraph()
      await extractFromDirectory(g, path.join(root, 'a-live'), { source: 'org/a', announce: false })
      await extractFromDirectory(g, path.join(root, 'b'), { source: 'org/b', announce: false })
      const layer = await buildStaticLayer(path.join(root, 'a-ref'), 'org/a')
      expect(layer.status).toBe('ready')
      const { view } = composeView(g, layer)
      const goneIds = g.filterNodes((id) => id.includes('gone.js'))
      expect(goneIds.length).toBeGreaterThan(0)
      for (const id of goneIds) expect(view.hasNode(id), id).toBe(false)
      g.forEachNode((id, a) => { if ((a as GraphNode).declaredBy?.includes('org/b')) expect(view.hasNode(id), id).toBe(true) })
      g.forEachEdge((id, a) => { if ((a as GraphEdge).declaredBy?.includes('org/b')) expect(view.hasEdge(id), id).toBe(true) })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
