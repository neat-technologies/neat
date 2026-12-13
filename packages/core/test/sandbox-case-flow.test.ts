import { describe, it, expect } from 'vitest'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, Provenance, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { caseFlow } from '../src/sandbox/case-flow.js'

// A case's flow (sandbox-qa.md §7, neat#1987).

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const COMPOSE = path.join(__dirname, 'fixtures', 'infra', 'compose')

const newGraph = (): NeatGraph => new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })

describe('caseFlow on an extracted compose project', () => {
  it("is the case's service plus the compose services it depends on", async () => {
    const g = newGraph()
    await extractFromDirectory(g, COMPOSE)
    const compose = [{ name: 'web' }, { name: 'postgres' }, { name: 'cache' }]
    // The web package is `fixture-web`; the compose name `web` reaches it through its aliases.
    expect(caseFlow(g, { rootService: 'web', composeServices: compose })).toEqual({ ok: true, services: ['cache', 'postgres', 'web'] })
    // A case on the database alone reaches nothing further.
    expect(caseFlow(g, { service: 'postgres', rootService: 'web', composeServices: compose })).toEqual({ ok: true, services: ['postgres'] })
  })
})

describe('caseFlow on a graph with runtime edges', () => {
  function graph(): NeatGraph {
    const g = newGraph()
    const node = (id: string, type: string, name: string, aliases?: string[]) =>
      g.addNode(id, { id, type, name, ...(aliases ? { aliases } : {}) } as unknown as GraphNode)
    node('service:shop-api', NodeType.ServiceNode, 'shop-api', ['api'])
    node('file:shop-api:index.js', NodeType.FileNode, 'index.js')
    node('service:shop-pay', NodeType.ServiceNode, 'shop-pay', ['pay'])
    node('file:shop-pay:charge.js', NodeType.FileNode, 'charge.js')
    node('service:shop-mail', NodeType.ServiceNode, 'shop-mail', ['mail'])
    node('database:redis:queue', NodeType.DatabaseNode, 'queue')
    const edge = (id: string, source: string, target: string, type: string, provenance: string) =>
      g.addEdgeWithKey(id, source, target, { id, source, target, type, provenance } as unknown as GraphEdge)
    edge('c1', 'service:shop-api', 'file:shop-api:index.js', EdgeType.CONTAINS, Provenance.EXTRACTED)
    edge('c2', 'service:shop-pay', 'file:shop-pay:charge.js', EdgeType.CONTAINS, Provenance.EXTRACTED)
    // api's file calls pay's file at runtime; pay's file reaches the queue.
    edge('o1', 'file:shop-api:index.js', 'file:shop-pay:charge.js', EdgeType.CALLS, Provenance.OBSERVED)
    edge('o2', 'file:shop-pay:charge.js', 'database:redis:queue', EdgeType.CONNECTS_TO, Provenance.OBSERVED)
    // A call production stopped making is not on the flow.
    edge('s1', 'file:shop-api:index.js', 'service:shop-mail', EdgeType.CALLS, Provenance.STALE)
    return g
  }
  const compose = [
    { name: 'api' },
    { name: 'pay' },
    { name: 'mail' },
    { name: 'queue', aliases: ['queue.internal'] },
  ]

  it('follows OBSERVED edges file to file, matching each file through its owning service', () => {
    expect(caseFlow(graph(), { rootService: 'api', composeServices: compose })).toEqual({ ok: true, services: ['api', 'pay', 'queue'] })
  })

  it('leaves out what only a STALE edge reaches', () => {
    const r = caseFlow(graph(), { rootService: 'api', composeServices: compose })
    expect(r.ok && r.services.includes('mail')).toBe(false)
  })

  it('reaches every service however long the chain, not the default depth of 3', () => {
    const g = newGraph()
    const names = ['s0', 's1', 's2', 's3', 's4', 's5']
    for (const n of names) g.addNode(`service:${n}`, { id: `service:${n}`, type: NodeType.ServiceNode, name: n } as unknown as GraphNode)
    for (let i = 0; i < names.length - 1; i++) {
      const id = `d${i}`
      g.addEdgeWithKey(id, `service:${names[i]}`, `service:${names[i + 1]}`, { id, source: `service:${names[i]}`, target: `service:${names[i + 1]}`, type: EdgeType.DEPENDS_ON, provenance: Provenance.EXTRACTED } as unknown as GraphEdge)
    }
    expect(caseFlow(g, { rootService: 's0', composeServices: names.map((name) => ({ name })) })).toEqual({ ok: true, services: names })
  })

  it("is unknown when the case's service is not booted or not in the head graph", () => {
    expect(caseFlow(graph(), { service: 'web', rootService: 'api', composeServices: compose })).toEqual({
      ok: false,
      reason: "the case's service web is not a compose service the run boots",
    })
    expect(caseFlow(graph(), { service: 'new', rootService: 'api', composeServices: [...compose, { name: 'new' }] })).toEqual({
      ok: false,
      reason: "the case's service new is not in the head graph",
    })
  })
})
