import { describe, expect, it } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, type EdgeTypeValue, type GraphEdge, type GraphNode } from '@neat.is/types'
import { buildApi } from '../src/api.js'
import { envView } from '../src/env-view.js'
import type { NeatGraph } from '../src/graph.js'
import { upsertObservedEdge } from '../src/ingest/edges.js'
import { notCounted } from '../src/not-counted.js'

// An answer for one environment says what it left out because nothing names its environment (env-dimension.md §7).

const WHY = 'Set `deployment.environment.name` where that code runs.'
const at = '2026-12-08T10:00:00.000Z'

function graphOf(edges: Array<[string, EdgeTypeValue, string, string?]>): NeatGraph {
  const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  for (const [from, type, to, env] of edges) {
    for (const id of [from, to]) if (!graph.hasNode(id)) graph.addNode(id, { id, type: NodeType.ServiceNode, name: id.slice(8) } as GraphNode)
    upsertObservedEdge(graph, type, from, to, at, false, env ? { env } : {})
  }
  return graph
}

async function said(graph: NeatGraph, url: string): Promise<{ status: number; notCounted?: string }> {
  const api = await buildApi({ graph })
  try {
    const res = await api.inject(url)
    return { status: res.statusCode, notCounted: (res.json() as { notCounted?: string }).notCounted }
  } finally {
    await api.close()
  }
}

const CALLS = EdgeType.CALLS
describe('what an answer could not count', () => {
  const graph = () =>
    graphOf([
      ['service:web', CALLS, 'service:orders', 'production'],
      ['service:cron', CALLS, 'service:orders'],
      ['service:report', CALLS, 'service:cron'],
      ['service:orders', CALLS, 'service:mail'],
      ['service:far', CALLS, 'service:away'],
    ])
  const two = `2 parts aren't counted here, because the traffic that shows them doesn't say which environment they belong to. ${WHY}`
  const one = `1 part isn't counted here, because the traffic that shows it doesn't say which environment it belongs to. ${WHY}`

  it.each([
    ['blast radius, as far as the links go', '/graph/blast-radius/service:orders', two],
    ['blast radius, no further than it was asked', '/graph/blast-radius/service:orders?depth=1', one],
    ['the incident card', '/graph/incident-card/service:orders', two],
    ['dependencies', '/graph/dependencies/service:orders', one],
  ])('is said by %s', async (_what, url, sentence) => {
    expect(await said(graph(), url)).toEqual({ status: 200, notCounted: sentence })
  })

  it('is said by divergences, for the node asked about', async () => {
    expect((await said(graph(), '/graph/divergences')).notCounted).toMatch(/^5 parts aren't counted here/)
    expect((await said(graph(), '/graph/divergences?node=service:mail')).notCounted).toBe(one)
    expect((await said(graph(), '/graph/divergences?node=service:web')).notCounted).toBeUndefined()
  })

  it('leaves the graph and the kept view as they were, also when the question fails', () => {
    const live = graph()
    const { graph: view } = envView(live, 'production')
    const before = JSON.stringify([live.export(), view.export()])
    expect(notCounted(live, view, (g) => g.inNeighbors('service:orders'))).toBe(one)
    expect(() => notCounted(live, view, (g) => { if (g.hasNode('service:cron') && g.outDegree('service:cron') > 0) throw new Error('failed'); return [] })).toThrow('failed')
    expect(JSON.stringify([live.export(), view.export()])).toBe(before)
    expect(envView(live, 'production').graph).toBe(view)
  })

  it('is not said when the answer already counts the part', async () => {
    const g = graphOf([['service:web', CALLS, 'service:orders', 'production'], ['service:web', CALLS, 'service:orders']])
    expect((await said(g, '/graph/blast-radius/service:orders')).notCounted).toBeUndefined()
  })

  it('is not said of another environment, or when the answer is for what names none', async () => {
    const g = graphOf([['service:web', CALLS, 'service:orders', 'production'], ['service:cron', CALLS, 'service:orders', 'staging']])
    // What only staging has gets its own sentence (#2759), never this one.
    const onlyStaging = (await said(g, '/graph/blast-radius/service:orders')).notCounted
    expect(onlyStaging).not.toContain('counted here, because')
    expect(onlyStaging).toBe('1 part was only seen in staging and isn\'t in this answer, which is for production. To ask about staging, name it in ask: "… in staging".')
    expect((await said(graph(), '/graph/blast-radius/service:orders?env=unknown')).notCounted).toBeUndefined()
  })
})
