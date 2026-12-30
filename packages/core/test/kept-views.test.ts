import { describe, expect, it } from 'vitest'
import { EdgeType, NodeType, Provenance, extractedEdgeId, observedEdgeId, type GraphEdge, type GraphNode } from '@neat.is/types'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { envView, narrowToEnv } from '../src/env-view.js'
import { composeView, resolveView } from '../src/extract/ref-view.js'
import { RefRegistry, ViewLease, changesSince, commitKey, trackChanges } from '../src/ref-registry.js'

// #2079: a view kept between requests is brought up to date from what changed, and then
// equals the copy it stands in for, order included. A view a request holds is never written.

const REPO = 'acme/app'
const node = (i: number, extra: object = {}): GraphNode =>
  ({ id: `service:s${i}`, type: NodeType.ServiceNode, name: `s${i}`, language: 'javascript', ...extra }) as unknown as GraphNode
const id = (i: number): string => `service:s${i}`

function observed(graph: NeatGraph, a: number, b: number, env: string, callCount = 1): string {
  const key = observedEdgeId(id(a), id(b), EdgeType.CALLS, env)
  if (!graph.hasEdge(key)) {
    graph.addEdgeWithKey(key, id(a), id(b), {
      id: key, source: id(a), target: id(b), type: EdgeType.CALLS, provenance: Provenance.OBSERVED, env, callCount,
    } as unknown as GraphEdge)
  }
  return key
}

function extracted(graph: NeatGraph, a: number, b: number, declaredBy?: string[]): void {
  const key = extractedEdgeId(id(a), id(b), EdgeType.CALLS)
  if (graph.hasEdge(key)) return
  graph.addEdgeWithKey(key, id(a), id(b), {
    id: key, source: id(a), target: id(b), type: EdgeType.CALLS, provenance: Provenance.EXTRACTED, ...(declaredBy ? { declaredBy } : {}),
  } as unknown as GraphEdge)
}

function world(nodes = 12): NeatGraph {
  const g = makeGraph()
  for (let i = 0; i < nodes; i++) g.addNode(id(i), node(i, { declaredBy: [REPO] }))
  for (let i = 0; i + 1 < nodes; i++) extracted(g, i, i + 1, [REPO])
  for (let i = 0; i + 1 < nodes; i++) observed(g, i, i + 1, i % 2 ? 'staging' : 'production')
  return g
}

// Everything a read can tell two graphs apart by: contents, order, and each node's own edge order.
function shape(g: NeatGraph): unknown {
  return {
    nodes: g.mapNodes((k, a) => [k, a]),
    edges: g.mapEdges((k, a, s, t) => [k, s, t, a]),
    out: g.mapNodes((k) => g.outboundEdges(k)),
    in: g.mapNodes((k) => g.inboundEdges(k)),
  }
}

// Seeded, so a failure replays.
function rng(seed: number): (n: number) => number {
  let s = seed
  return (n) => {
    s = (s * 1103515245 + 12345) % 2147483648
    return Math.floor((s / 2147483648) * n)
  }
}

function mutate(g: NeatGraph, r: (n: number) => number): void {
  const n = g.order
  const a = r(n)
  const b = (a + 1 + r(n - 1)) % n
  const env = ['production', 'staging', 'dev'][r(3)]!
  const keys = g.filterEdges((_k, e) => e.provenance === Provenance.OBSERVED)
  switch (r(12)) {
    case 0: case 1: observed(g, a, b, env); break
    case 2: if (keys.length) g.dropEdge(keys[r(keys.length)]!); break
    case 3: {
      // Dropped and minted again: it moves to the end of the graph's order.
      const k = keys[r(keys.length)]
      if (!k) break
      const attrs = g.getEdgeAttributes(k)
      const [s, t] = g.extremities(k) as [string, string]
      g.dropEdge(k)
      g.addEdgeWithKey(k, s, t, { ...attrs })
      break
    }
    case 4: g.mergeNodeAttributes(g.nodes()[a]!, { lastObserved: `t${r(1000)}` } as never); break
    case 5: if (r(6) === 0) g.addNode(id(g.order), node(g.order, { discoveredVia: 'otel' })); break
    case 6: if (r(6) === 0) extracted(g, a, b, r(2) ? [REPO] : ['acme/other']); break
    case 7: {
      const k = keys[r(keys.length)]
      if (k) g.mergeEdgeAttributes(k, { provenance: Provenance.STALE } as never)
      break
    }
    default: {
      const k = keys[r(keys.length)]
      if (k) g.replaceEdgeAttributes(k, { ...g.getEdgeAttributes(k), callCount: r(1000) } as never)
    }
  }
}

const read = <T>(fn: (lease: ViewLease) => T): T => {
  const lease = new ViewLease()
  try { return fn(lease) } finally { lease.release() }
}

function layered(live: NeatGraph): { registry: RefRegistry; entry: ReturnType<RefRegistry['request']>; layer: NeatGraph } {
  const layer = makeGraph()
  // The ref lacks the last two nodes, so runtime edges onto them are hidden.
  for (let i = 0; i < live.order - 2; i++) layer.addNode(id(i), node(i, { declaredBy: [REPO], name: `ref-s${i}` }))
  for (let i = 0; i + 1 < live.order - 2; i++) extracted(layer, i, i + 1, [REPO])
  const registry = new RefRegistry()
  const entry = registry.request('p', REPO, commitKey('a'.repeat(40)), async () => ({ graph: layer, extractionErrors: 0, skippedFiles: 0 }))
  return { registry, entry, layer }
}

describe('a kept view equals a fresh copy after any run of changes', () => {
  it('an environment view', () => {
    let reused = 0
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed)
      const g = world()
      let last: NeatGraph | undefined
      for (let step = 0; step < 60; step++) {
        for (let k = r(5); k >= 0; k--) mutate(g, r)
        const kept = read((l) => envView(g, 'production', l))
        const fresh = narrowToEnv(g, 'production')
        expect(kept.otherEnvEdges, `seed ${seed} step ${step}`).toBe(fresh.otherEnvEdges)
        expect(shape(kept.graph), `seed ${seed} step ${step}`).toEqual(shape(fresh.graph))
        if (kept.graph === last && kept.graph !== g) reused++
        last = kept.graph
      }
    }
    // Most reads were answered without a copy; otherwise this proved nothing.
    expect(reused).toBeGreaterThan(60 * 60 * 0.6)
  })

  it('a ref view, and an environment view of it', async () => {
    let reused = 0
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed + 1000)
      const live = world()
      const { registry, entry, layer } = layered(live)
      await entry.settled
      const layerBefore = shape(layer)
      let last: NeatGraph | undefined
      for (let step = 0; step < 60; step++) {
        for (let k = r(5); k >= 0; k--) mutate(live, r)
        const fresh = composeView(layer, live, REPO)
        read((l) => {
          const view = resolveView(registry, entry, live, l)
          expect(view.ref.hiddenRuntimeEdges, `seed ${seed} step ${step}`).toBe(fresh.hiddenRuntimeEdges)
          expect(shape(view.graph), `seed ${seed} step ${step}`).toEqual(shape(fresh.graph))
          const env = envView(view.graph, 'production', l)
          expect(shape(env.graph), `seed ${seed} step ${step}`).toEqual(shape(narrowToEnv(fresh.graph, 'production').graph))
          if (view.graph === last) reused++
          last = view.graph
        })
      }
      expect(shape(layer)).toEqual(layerBefore)
    }
    expect(reused).toBeGreaterThan(60 * 60 * 0.6)
  })
})

describe('a view somebody is reading is never written', () => {
  it('a second read during the first gets its own, and the first still reads what it resolved', () => {
    const g = world()
    const key = observedEdgeId(id(0), id(1), EdgeType.CALLS, 'production')
    const first = new ViewLease()
    const a = envView(g, 'production', first)
    const before = shape(a.graph)
    g.mergeEdgeAttributes(key, { callCount: 99 } as never)
    const b = read((l) => envView(g, 'production', l))
    expect(b.graph).not.toBe(a.graph)
    expect(b.graph.getEdgeAttribute(key, 'callCount' as never)).toBe(99)
    expect(shape(a.graph)).toEqual(before)
    first.release()
    // The one that replaced it is free, so it is the one brought up to date.
    g.mergeEdgeAttributes(key, { callCount: 100 } as never)
    expect(read((l) => envView(g, 'production', l)).graph).toBe(b.graph)
  })

  it('two requests on one view both hold it, and releasing one twice frees only its own', () => {
    const g = world()
    const [one, two] = [new ViewLease(), new ViewLease()]
    const a = envView(g, 'production', one)
    expect(envView(g, 'production', two).graph).toBe(a.graph)
    one.release()
    one.release()
    g.mergeNodeAttributes(id(0), { lastObserved: 'now' } as never)
    expect(read((l) => envView(g, 'production', l)).graph).not.toBe(a.graph)
  })

  it('a caller without a lease keeps its view for good', () => {
    const g = world()
    const a = envView(g, 'production')
    g.mergeNodeAttributes(id(0), { lastObserved: 'now' } as never)
    expect(envView(g, 'production').graph).not.toBe(a.graph)
    expect(a.graph.getNodeAttribute(id(0), 'lastObserved' as never)).toBeUndefined()
  })
})

describe('the change journal', () => {
  it('holds one entry for a hot edge however often it changes, and does not outgrow the graph', () => {
    const g = world()
    const from = trackChanges(g)
    const key = observedEdgeId(id(0), id(1), EdgeType.CALLS, 'production')
    for (let i = 0; i < 5000; i++) g.mergeEdgeAttributes(key, { callCount: i } as never)
    expect(changesSince(g, from)).toEqual({ nodes: [], edges: [{ key, readded: false }] })

    // 5,000 edges that came and went: a reader far behind is told to copy.
    for (let i = 0; i < 5000; i++) g.dropEdge(observed(g, 0, 2, `e${i}`))
    changesSince(g, from)
    expect(changesSince(g, from)).toBeNull()
  })

  it('answers nothing across a node coming or going, or a bulk change', () => {
    const g = world()
    for (const change of [
      () => g.addNode('service:new', node(99)),
      () => g.dropNode('service:new'),
      () => g.setAttribute('x' as never, 1 as never),
      () => g.updateEachNodeAttributes((_k, a) => a),
    ]) {
      const from = trackChanges(g)
      change()
      expect(changesSince(g, from)).toBeNull()
    }
  })
})
