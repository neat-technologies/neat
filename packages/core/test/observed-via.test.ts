import { describe, expect, it } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, GraphEdgeSchema, NodeType, ObservedViaSchema, type GraphEdge, type GraphNode, type ObservedVia } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { upsertObservedEdge } from '../src/ingest.js'
import { mergeObservedVia } from '../src/ingest/edges.js'

// #1979: an OBSERVED edge names the plane that observed it, `otel` or `connector:<name>`.

function graph(): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  for (const name of ['api', 'worker']) {
    g.addNode(`service:${name}`, { id: `service:${name}`, type: NodeType.ServiceNode, name, language: 'javascript' })
  }
  return g
}

const TS = '2026-12-09T10:00:00.000Z'

describe('observedVia on OBSERVED edges', () => {
  it('is otel for a span-derived edge, with nothing passed', () => {
    const g = graph()
    const r = upsertObservedEdge(g, EdgeType.CALLS, 'service:api', 'service:worker', TS)
    expect(r?.edge.observedVia).toEqual(['otel'])
    expect(GraphEdgeSchema.parse(r!.edge).observedVia).toEqual(['otel'])
  })

  it('names the connector for a connector-observed edge', () => {
    const g = graph()
    const r = upsertObservedEdge(g, EdgeType.CALLS, 'service:api', 'service:worker', TS, false, { via: 'connector:gcp-lb' })
    expect(r?.edge.observedVia).toEqual(['connector:gcp-lb'])
  })

  it('lists both planes once both have seen the edge, sorted and without repeats', () => {
    const g = graph()
    const via = (v?: ObservedVia) => upsertObservedEdge(g, EdgeType.CALLS, 'service:api', 'service:worker', TS, false, { via: v })
    via('connector:k8s')
    via(undefined)
    via('connector:k8s')
    const r = via('connector:gcp-lb')
    expect(r?.created).toBe(false)
    expect(r?.edge.observedVia).toEqual(['connector:gcp-lb', 'connector:k8s', 'otel'])
    // Observing doesn't change anything else about the edge: four calls, one edge.
    expect(r?.edge.callCount).toBe(4)
    expect(g.size).toBe(1)
  })

  it('starts from what an edge written before the field had: nothing, then the plane that sees it next', () => {
    const g = graph()
    const r = upsertObservedEdge(g, EdgeType.CALLS, 'service:api', 'service:worker', TS)
    const legacy = { ...r!.edge }
    delete legacy.observedVia
    g.replaceEdgeAttributes(r!.edge.id, legacy)
    expect(upsertObservedEdge(g, EdgeType.CALLS, 'service:api', 'service:worker', TS, false, { via: 'connector:supabase' })?.edge.observedVia).toEqual(['connector:supabase'])
  })
})

describe('mergeObservedVia', () => {
  it('unions, sorts, drops empties and caps at the schema limit', () => {
    expect(mergeObservedVia(['otel'], ['connector:k8s', 'otel'])).toEqual(['connector:k8s', 'otel'])
    expect(mergeObservedVia(undefined, undefined)).toEqual([])
    expect(mergeObservedVia(['' as ObservedVia], ['otel'])).toEqual(['otel'])
    const many = Array.from({ length: 20 }, (_, i): ObservedVia => `connector:c${String(i).padStart(2, '0')}`)
    const capped = mergeObservedVia(many, ['otel'])
    expect(capped).toHaveLength(16)
    // otel is never the one dropped, even though it sorts after every connector.
    expect(capped).toContain('otel')
    expect(GraphEdgeSchema.shape.observedVia.safeParse(capped).success).toBe(true)
  })
})

describe('ObservedViaSchema', () => {
  it('admits otel and connector:<provider>, and no other spelling of a plane', () => {
    for (const ok of ['otel', 'connector:kubernetes', 'connector:gcp-lb', 'connector:supabase-postgres']) {
      expect(ObservedViaSchema.safeParse(ok).success, ok).toBe(true)
    }
    for (const bad of ['', 'OTel', 'otlp', 'recon', 'sniper', 'connector:', 'connector:GCP', 'kubernetes', 'connector: k8s']) {
      expect(ObservedViaSchema.safeParse(bad).success, bad).toBe(false)
    }
  })
})
