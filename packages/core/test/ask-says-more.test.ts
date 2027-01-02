import { describe, expect, it } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, Provenance, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { askGraph } from '../src/ask.js'

// `ask` shows at most six facts a section. When there are more, the section says so and names the call that returns
// them all, so a short list never reads as the whole answer (#2679).

function graphWith(redisCount: number): NeatGraph {
  const g = new MultiDirectedGraph() as unknown as NeatGraph
  const node = (n: Record<string, unknown>) => g.addNode(n.id as string, n as unknown as GraphNode)
  const edge = (source: string, target: string, type: string) => {
    const id = `${type}:${source}->${target}`
    g.addEdgeWithKey(id, source, target, { id, source, target, type, provenance: Provenance.EXTRACTED, confidence: 0.85 } as unknown as GraphEdge)
  }
  node({ id: 'service:gateway', type: NodeType.ServiceNode, name: 'gateway', language: 'go' })
  for (let i = 1; i <= redisCount; i++) {
    node({ id: `infra:redis:shard-${i}`, type: NodeType.InfraNode, name: `shard-${i}`, kind: 'redis' })
    edge('service:gateway', `infra:redis:shard-${i}`, EdgeType.CALLS)
  }
  return g
}

const section = async (g: NeatGraph, q: string, heading: string) =>
  (await askGraph(g, q)).sections.find((s) => s.heading.startsWith(heading))

describe('ask says when a list is cut', () => {
  it('names how many more there are and the call that returns them all', async () => {
    const deps = await section(graphWith(7), 'what does gateway depend on?', 'Dependencies')
    expect(deps!.facts).toHaveLength(7)
    expect(deps!.facts.at(-1)!.text).toBe('...and 1 more (6 of 7 shown). For the full list, call `query` with op "dependencies", nodeId "service:gateway" and depth 2.')
  })

  it('says nothing more when the whole list fits', async () => {
    const deps = await section(graphWith(6), 'what does gateway depend on?', 'Dependencies')
    expect(deps!.facts).toHaveLength(6)
    expect(deps!.facts.some((f) => f.text.includes('more ('))).toBe(false)
  })

  it('does the same for what depends on a node', async () => {
    const g = graphWith(1)
    for (let i = 1; i <= 8; i++) {
      g.addNode(`service:caller-${i}`, { id: `service:caller-${i}`, type: NodeType.ServiceNode, name: `caller-${i}`, language: 'go' } as unknown as GraphNode)
      const id = `CALLS:service:caller-${i}->service:gateway`
      g.addEdgeWithKey(id, `service:caller-${i}`, 'service:gateway', { id, source: `service:caller-${i}`, target: 'service:gateway', type: EdgeType.CALLS, provenance: Provenance.EXTRACTED, confidence: 0.85 } as unknown as GraphEdge)
    }
    const answer = await askGraph(g, 'what breaks if I change gateway?')
    const facts = answer.sections.flatMap((s) => s.facts.map((f) => f.text))
    expect(facts.some((t) => /^\.\.\.and 2 more \(6 of 8 shown\)\. .*`query` with op "dependents" and nodeId "service:gateway"/.test(t))).toBe(true)
  })
})
