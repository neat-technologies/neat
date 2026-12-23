import { describe, it, expect } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import {
  EdgeType,
  NodeType,
  Provenance,
  type ErrorEvent,
  type GraphEdge,
  type GraphNode,
} from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import type { SearchIndex } from '../src/search.js'
import { askGraph, classifyIntent } from '../src/ask.js'

// A small fused graph: checkout calls payments (declared + observed), checkout
// connects to the orders database, and orders-db has a dependent (payments) so
// its blast radius is non-empty. Enough to exercise every route the ask router
// composes.
function makeGraph(): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  const node = (n: GraphNode): void => {
    g.addNode(n.id, n)
  }
  node({ id: 'service:checkout', type: NodeType.ServiceNode, name: 'checkout', language: 'javascript' })
  node({ id: 'service:payments', type: NodeType.ServiceNode, name: 'payments', language: 'javascript' })
  node({
    id: 'database:orders-db',
    type: NodeType.DatabaseNode,
    name: 'orders',
    engine: 'postgresql',
    engineVersion: '15',
  })

  const edge = (e: GraphEdge): void => {
    g.addEdgeWithKey(e.id, e.source, e.target, e)
  }
  edge({
    id: 'CALLS:extracted:checkout->payments',
    source: 'service:checkout',
    target: 'service:payments',
    type: EdgeType.CALLS,
    provenance: Provenance.EXTRACTED,
  })
  edge({
    id: 'CALLS:observed:checkout->payments',
    source: 'service:checkout',
    target: 'service:payments',
    type: EdgeType.CALLS,
    provenance: Provenance.OBSERVED,
    callCount: 240,
  })
  edge({
    id: 'CONNECTS_TO:extracted:checkout->orders-db',
    source: 'service:checkout',
    target: 'database:orders-db',
    type: EdgeType.CONNECTS_TO,
    provenance: Provenance.EXTRACTED,
  })
  edge({
    id: 'CONNECTS_TO:observed:payments->orders-db',
    source: 'service:payments',
    target: 'database:orders-db',
    type: EdgeType.CONNECTS_TO,
    provenance: Provenance.OBSERVED,
    callCount: 90,
  })
  return g
}

function incident(overrides: Partial<ErrorEvent> = {}): ErrorEvent {
  return {
    id: 'evt-1',
    timestamp: '2026-08-17T10:00:00.000Z',
    service: 'checkout',
    traceId: 'trace-1',
    spanId: 'span-1',
    errorMessage: 'TypeError: cannot read property total of undefined',
    affectedNode: 'service:checkout',
    ...overrides,
  }
}

describe('ask — intent classification', () => {
  it.each(['talks to', 'connects to', 'uses', 'hits', 'calls', 'reads from', 'writes to'])(
    'routes %s to dependencies',
    (phrase) => expect(classifyIntent(`what ${phrase} checkout?`)).toBe('dependencies'),
  )
  it('routes the reported question to dependencies', () => {
    expect(classifyIntent('which services talk to the database?')).toBe('dependencies')
  })
  it.each(['actually', 'in production', 'at runtime'])(
    'routes %s calls to observed',
    (qualifier) => expect(classifyIntent(`what does checkout ${qualifier} call?`)).toBe('observed'),
  )
  it.each(['who calls', 'who depends on', 'consumers of', 'callers of'])(
    'routes %s to blast radius',
    (phrase) => expect(classifyIntent(`${phrase} checkout?`)).toBe('blast-radius'),
  )
  it.each(['slow', 'latency', 'p95', 'timing'])(
    'routes %s to observed',
    (phrase) => expect(classifyIntent(`is checkout ${phrase}?`)).toBe('observed'),
  )
  it('keeps root-cause precedence over latency and dependency words', () => {
    expect(classifyIntent('why is checkout slow?')).toBe('root-cause')
    expect(classifyIntent('why does checkout call payments?')).toBe('root-cause')
  })
  it('routes a why/failing question to root-cause', () => {
    expect(classifyIntent('why is checkout failing?')).toBe('root-cause')
    expect(classifyIntent("what's the root cause of the 500s")).toBe('root-cause')
  })
  it('routes a "what breaks if" question to blast-radius', () => {
    expect(classifyIntent('what breaks if I change the orders db?')).toBe('blast-radius')
    expect(classifyIntent('what are the downstream dependents of checkout')).toBe('blast-radius')
  })
  it('routes a dependency question to dependencies', () => {
    expect(classifyIntent('what does checkout depend on')).toBe('dependencies')
  })
  it('routes a divergence question to divergence', () => {
    expect(classifyIntent('is anything weird between code and production')).toBe('divergence')
  })
  it('falls back to overview for a plain "what is" question', () => {
    expect(classifyIntent('what is the payments service')).toBe('overview')
  })
})

describe('ask — entity resolution and provenance-tagged context', () => {
  it('leads with inbound services when a database also has outbound config', async () => {
    const g = makeGraph()
    g.addNode('config:db/settings', {
      id: 'config:db/settings', type: NodeType.ConfigNode, name: 'settings',
      path: 'db/settings', fileType: 'yaml',
    })
    g.addEdgeWithKey('CONFIGURED_BY:db->settings', 'database:orders-db', 'config:db/settings', {
      id: 'CONFIGURED_BY:db->settings', source: 'database:orders-db', target: 'config:db/settings',
      type: EdgeType.CONFIGURED_BY, provenance: Provenance.EXTRACTED,
    })
    const result = await askGraph(g, 'which services talk to orders-db?')
    expect(result.intent).toBe('dependencies')
    expect(result.primaryNode).toBe('database:orders-db')
    expect(result.sections[0]?.heading).toContain('Services')
    expect(result.sections[0]?.facts[0]?.text).toContain('service:checkout')
    expect(result.answer).toContain('Services')
  })

  it('does not label static fallback context as observed latency evidence', async () => {
    const g = makeGraph()
    g.addNode('service:inventory', { id: 'service:inventory', type: NodeType.ServiceNode, name: 'inventory', language: 'javascript' })
    g.addEdgeWithKey('CONNECTS_TO:extracted:inventory->orders-db', 'service:inventory', 'database:orders-db', {
      id: 'CONNECTS_TO:extracted:inventory->orders-db',
      source: 'service:inventory', target: 'database:orders-db',
      type: EdgeType.CONNECTS_TO, provenance: Provenance.EXTRACTED,
    })
    const result = await askGraph(g, 'is inventory slow?')
    expect(result.intent).toBe('observed')
    expect(result.sections.some((section) => section.heading.includes('OBSERVED'))).toBe(false)
    expect(result.answer).toContain('No runtime traffic OBSERVED')
  })

  it('lets a specific semantic hit win over an ambiguous generic kind', async () => {
    const g = makeGraph()
    let searched = false
    const result = await askGraph(g, 'why is the API order processor failing?', {
      searchIndex: {
        provider: 'transformers',
        search: async (query) => {
          searched = true
          return {
            query,
            provider: 'transformers',
            matches: [{ node: g.getNodeAttributes('service:checkout'), score: 0.92 }],
          }
        },
        refresh: async () => {},
      },
    })
    expect(searched).toBe(true)
    expect(result.primaryNode).toBe('service:checkout')
    expect(result.matched[0]?.via).toBe('embedding')
  })

  it('resolves an unnamed database by its node type when exactly one exists', async () => {
    const result = await askGraph(makeGraph(), 'what depends on the database?')
    expect(result.primaryNode).toBe('database:orders-db')
    expect(result.matched[0]).toMatchObject({ nodeId: 'database:orders-db', via: 'type', score: 0.6 })
  })

  it('lists candidate IDs instead of selecting one of several services', async () => {
    const g = makeGraph()
    g.addNode('service:inventory', { id: 'service:inventory', type: NodeType.ServiceNode, name: 'inventory', language: 'javascript' })
    const result = await askGraph(g, 'what does the service depend on?')
    expect(result.primaryNode).toBeUndefined()
    expect(result.matched).toEqual([])
    for (const id of ['service:checkout', 'service:inventory', 'service:payments']) {
      expect(result.answer).toContain(id)
    }
  })

  it('keeps not-found guidance when the requested node type is absent', async () => {
    const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
    const result = await askGraph(g, 'what does the database depend on?')
    expect(result.primaryNode).toBeUndefined()
    // Names the absent kind rather than a generic "nothing resolved" (#2271).
    expect(result.answer).toContain("NEAT found no database in this project's graph")
  })

  it('resolves a verbatim node id to that node and never to a service (#1051)', async () => {
    const g = makeGraph()
    g.addNode('service:badhost', { id: 'service:badhost', type: NodeType.ServiceNode, name: 'badhost', language: 'javascript' })
    g.addNode('database:badhost', {
      id: 'database:badhost', type: NodeType.DatabaseNode, name: 'badhost', engine: 'postgresql', engineVersion: '15',
    })

    const result = await askGraph(g, 'database:badhost')
    expect(result.primaryNode).toBe('database:badhost')
    expect(result.matched).toEqual([{ nodeId: 'database:badhost', label: 'badhost', via: 'id', score: 1 }])
  })

  it('drops weak cross-type matches beside a clear id match', async () => {
    const g = makeGraph()
    g.addNode('config:checkout/db-config.yaml', {
      id: 'config:checkout/db-config.yaml', type: NodeType.ConfigNode,
      name: 'db-config.yaml', path: 'checkout/db-config.yaml', fileType: 'yaml',
    })
    g.addNode('file:checkout:db-config.yaml', {
      id: 'file:checkout:db-config.yaml', type: NodeType.FileNode,
      service: 'checkout', path: 'db-config.yaml',
    })

    const result = await askGraph(g, 'what breaks if I change orders-db?')
    expect(result.matched.map((m) => m.nodeId)).toEqual(['database:orders-db'])
    expect(result.answer).not.toContain('Also matched:')
  })

  it('keeps an explicit ID primary when an embedding scores higher', async () => {
    const g = makeGraph()
    const config: GraphNode = {
      id: 'config:checkout/db-config.yaml', type: NodeType.ConfigNode,
      name: 'db-config.yaml', path: 'checkout/db-config.yaml', fileType: 'yaml',
    }
    g.addNode(config.id, config)
    const searchIndex: SearchIndex = {
      provider: 'transformers',
      search: async (query) => ({ query, provider: 'transformers', matches: [{ node: config, score: 0.95 }] }),
      refresh: async () => {},
    }

    const result = await askGraph(g, 'what breaks if I change orders-db?', { searchIndex })
    expect(result.primaryNode).toBe('database:orders-db')
    expect(result.matched.map((m) => m.nodeId)).toEqual(['database:orders-db'])
  })

  it('retains explicit-ID evidence when the same node also has an embedding hit', async () => {
    const g = makeGraph()
    const config: GraphNode = {
      id: 'config:checkout/db-config.yaml', type: NodeType.ConfigNode,
      name: 'db-config.yaml', path: 'checkout/db-config.yaml', fileType: 'yaml',
    }
    g.addNode(config.id, config)
    const database = g.getNodeAttributes('database:orders-db') as GraphNode
    const searchIndex: SearchIndex = {
      provider: 'transformers',
      search: async (query) => ({
        query, provider: 'transformers',
        matches: [{ node: database, score: 0.98 }, { node: config, score: 0.96 }],
      }),
      refresh: async () => {},
    }

    const result = await askGraph(g, 'what breaks if I change orders-db?', { searchIndex })
    expect(result.matched.map((m) => m.nodeId)).toEqual(['database:orders-db'])
    expect(result.matched[0]?.via).toBe('id')
  })

  it('ignores stale search hits for nodes no longer in the graph', async () => {
    const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
    const deleted: GraphNode = { id: 'service:deleted', type: NodeType.ServiceNode, name: 'deleted', language: 'javascript' }
    const searchIndex: SearchIndex = {
      provider: 'transformers',
      search: async (query) => ({ query, provider: 'transformers', matches: [{ node: deleted, score: 0.8 }] }),
      refresh: async () => {},
    }

    const result = await askGraph(g, 'what does missing depend on?', { searchIndex })
    expect(result.primaryNode).toBeUndefined()
    expect(result.answer).toContain('resolved to a node')
  })

  it('keeps two explicit service matches and a lone label match', async () => {
    const g = makeGraph()
    const both = await askGraph(g, 'what breaks if I change checkout and payments?')
    expect(both.matched.map((m) => m.nodeId)).toEqual(['service:checkout', 'service:payments'])

    g.addNode('config:billing/payment-config.yaml', {
      id: 'config:billing/payment-config.yaml', type: NodeType.ConfigNode,
      name: 'payment-config.yaml', path: 'billing/payment-config.yaml', fileType: 'yaml',
    })
    const labelOnly = await askGraph(g, 'what breaks if I change payment?')
    expect(labelOnly.matched[0]?.nodeId).toBe('config:billing/payment-config.yaml')
    expect(labelOnly.matched[0]?.via).toBe('label')
  })

  it('resolves the named entity to the right node and tags every fact with provenance', async () => {
    const g = makeGraph()
    const result = await askGraph(g, 'what does checkout depend on?')

    // The question's word "checkout" resolves to the checkout service.
    expect(result.primaryNode).toBe('service:checkout')
    expect(result.matched[0]?.nodeId).toBe('service:checkout')
    expect(result.intent).toBe('dependencies')

    // The composed answer carries provenance-tagged facts — the dependency edges
    // and the runtime edge, each with its own provenance.
    const allFacts = result.sections.flatMap((s) => s.facts)
    expect(allFacts.length).toBeGreaterThan(0)
    expect(allFacts.some((f) => f.provenance === Provenance.OBSERVED)).toBe(true)
    // The aggregate provenance list is populated (never a bare, untagged answer).
    expect(result.provenance).toContain(Provenance.OBSERVED)

    // A runtime dependency section confirms what checkout actually calls (OBSERVED).
    const observed = result.sections.find((s) => s.heading.includes('OBSERVED'))
    expect(observed).toBeDefined()
    expect(observed!.facts.some((f) => f.text.includes('service:payments'))).toBe(true)
  })

  it('resolves a database named in the question and answers about it', async () => {
    const g = makeGraph()
    const result = await askGraph(g, 'what depends on the orders db')
    expect(result.primaryNode).toBe('database:orders-db')
    expect(result.intent).toBe('blast-radius')
    // orders-db has dependents (checkout, payments) — the blast radius is non-empty.
    const blast = result.sections.find((s) => s.heading.startsWith('Blast radius'))
    expect(blast).toBeDefined()
    expect(blast!.facts.length).toBeGreaterThan(0)
  })

  it('keeps naming guidance for an entity-required intent with nothing named', async () => {
    const g = makeGraph()
    // "depend" is an entity-required intent (dependencies) and no node is named,
    // so the answer is naming guidance, not a graph-wide dump.
    const result = await askGraph(g, 'what does it depend on')
    expect(result.intent).toBe('dependencies')
    expect(result.primaryNode).toBeUndefined()
    expect(result.scope).toBeUndefined()
    expect(result.matched).toEqual([])
    expect(result.sections).toEqual([])
    expect(result.answer.toLowerCase()).toContain('resolved to a node')
  })
})

describe('ask — graph-wide answers when no entity is named', () => {
  it('describes declared dependencies as waiting when no runtime edge exists', async () => {
    const g = makeGraph()
    g.dropEdge('CALLS:observed:checkout->payments')
    g.dropEdge('CONNECTS_TO:observed:payments->orders-db')

    const overview = await askGraph(g, 'give me an overview of the system')
    const overviewFact = overview.sections.find((s) => s.heading === 'Divergences')?.facts[0]?.text
    expect(overviewFact).toMatch(/^No runtime observed yet — \d+ declared dependencies are waiting to be confirmed/)
    expect(overviewFact).not.toContain('divergences between')

    const divergences = await askGraph(g, 'are there any divergences?')
    expect(divergences.sections[0]?.facts[0]?.text).toBe(overviewFact)
    expect(divergences.answer).toContain('No runtime observed yet')
  })

  it('keeps the divergence count once runtime edges exist', async () => {
    const g = makeGraph()
    const overview = await askGraph(g, 'give me an overview of the system')
    const fact = overview.sections.find((s) => s.heading === 'Divergences')?.facts[0]?.text
    expect(fact).toMatch(/\d+ divergences? between declared code and observed runtime/)

    const divergences = await askGraph(g, 'are there any divergences?')
    expect(divergences.sections[0]?.heading).toMatch(/^Divergences \(EXTRACTED vs OBSERVED\) — \d+/)
  })

  it('keeps a real deploy mismatch visible while dependencies await runtime evidence', async () => {
    const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
    g.addNode('service:app', {
      id: 'service:app', type: NodeType.ServiceNode, name: 'app', language: 'javascript',
      declaredImage: 'app:v2', observedImage: 'app:v1',
    })
    g.addNode('database:db', { id: 'database:db', type: NodeType.DatabaseNode, name: 'db', engine: 'postgresql' })
    g.addEdgeWithKey('CONNECTS_TO:extracted:app->db', 'service:app', 'database:db', {
      id: 'CONNECTS_TO:extracted:app->db', source: 'service:app', target: 'database:db',
      type: EdgeType.CONNECTS_TO, provenance: Provenance.EXTRACTED,
    })

    const result = await askGraph(g, 'are there any divergences?')
    expect(result.answer).toContain('1')
    expect(result.sections[0]?.facts.some((f) => f.text.includes('deploy-mismatch'))).toBe(true)
    expect(result.sections[0]?.facts.some((f) => f.text.includes('waiting to be confirmed'))).toBe(true)
    const overview = await askGraph(g, 'give me an overview')
    expect(overview.sections.find((s) => s.heading === 'Divergences')?.facts[0]?.text).toContain('1 divergence')
  })

  it('describes stale runtime evidence as prior observation', async () => {
    const g = makeGraph()
    g.dropEdge('CALLS:observed:checkout->payments')
    g.dropEdge('CONNECTS_TO:observed:payments->orders-db')
    g.addEdgeWithKey('CALLS:stale:checkout->payments', 'service:checkout', 'service:payments', {
      id: 'CALLS:stale:checkout->payments', source: 'service:checkout', target: 'service:payments',
      type: EdgeType.CALLS, provenance: Provenance.STALE, lastObserved: '2026-08-17T10:00:00.000Z',
    })
    const result = await askGraph(g, 'are there any divergences?')
    expect(result.answer).toContain('earlier runtime evidence is stale')
    expect(result.answer).not.toContain('No runtime observed yet')
  })

  it('does not claim agreement when nodes exist without runtime observations', async () => {
    const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
    g.addNode('service:app', { id: 'service:app', type: NodeType.ServiceNode, name: 'app', language: 'javascript' })
    const result = await askGraph(g, 'are there any divergences?')
    expect(result.answer).toContain('No runtime dependency observations to compare')
    expect(result.answer).not.toContain('agree')
  })

  it('overview: answers with a real system summary, no entity required', async () => {
    const g = makeGraph()
    const result = await askGraph(g, 'give me an overview of the system', {
      incidents: [incident(), incident({ id: 'evt-2', service: 'payments', affectedNode: 'service:payments' })],
    })
    expect(result.intent).toBe('overview')
    expect(result.primaryNode).toBeUndefined()
    expect(result.scope).toBe('global')
    expect(result.sections.length).toBeGreaterThan(0)
    // The system-shape section names node/edge counts.
    const shape = result.sections.find((s) => s.heading === 'System shape')
    expect(shape).toBeDefined()
    // The shared size breakdown (#2327): your code, dependency code, runtime, then edges.
    expect(shape!.facts.some((f) => /^your code \d+ nodes · dependency code \d+.* · seen at runtime \d+; \d+ edges$/.test(f.text))).toBe(true)
    // Edge-provenance tallies are provenance-tagged, so the answer isn't bare.
    expect(shape!.facts.some((f) => f.provenance === Provenance.OBSERVED)).toBe(true)
    expect(result.provenance).toContain(Provenance.OBSERVED)
    expect(result.answer.toLowerCase()).toContain('overview')
  })

  it('divergence: answers graph-wide (computeDivergences) with no entity', async () => {
    const g = makeGraph()
    const result = await askGraph(g, 'are there any divergences between code and runtime')
    expect(result.intent).toBe('divergence')
    expect(result.primaryNode).toBeUndefined()
    expect(result.scope).toBe('global')
    expect(result.sections.length).toBeGreaterThan(0)
    // The graph-wide divergence query runs (computeDivergences over the whole
    // graph) and answers — a Divergences section is present and named, whether
    // or not this small graph yields any.
    const div = result.sections.find((s) => s.heading.startsWith('Divergences'))
    expect(div).toBeDefined()
    expect(div!.facts.length).toBeGreaterThan(0)
    expect(result.answer.toLowerCase()).toContain('divergence')
  })

  it('incidents: aggregates across all services when no entity is named', async () => {
    const g = makeGraph()
    const incidents = [
      incident(),
      incident({ id: 'evt-2', spanId: 'span-2' }), // second checkout incident
      incident({ id: 'evt-3', service: 'payments', affectedNode: 'service:payments', errorMessage: 'DB timeout' }),
    ]
    const result = await askGraph(g, 'what are the recent incidents across the system', { incidents })
    expect(result.intent).toBe('incidents')
    expect(result.primaryNode).toBeUndefined()
    expect(result.scope).toBe('global')
    const sec = result.sections[0]
    expect(sec).toBeDefined()
    expect(sec!.heading).toContain('Incidents across the system')
    // Aggregated by node, and every incident fact is OBSERVED.
    expect(sec!.facts.every((f) => f.provenance === Provenance.OBSERVED)).toBe(true)
    // checkout has 2, so it leads the count-sorted aggregate.
    expect(sec!.facts[0]?.text).toContain('service:checkout')
    expect(sec!.facts[0]?.text).toContain('2 incidents')
    expect(result.provenance).toContain(Provenance.OBSERVED)
  })

  it('a subject-less "what is failing" question answers graph-wide and points at investigate', async () => {
    const g = makeGraph()
    const incidents = [
      incident(),
      incident({ id: 'evt-2', spanId: 'span-2' }), // second checkout incident
      incident({ id: 'evt-3', service: 'payments', affectedNode: 'service:payments', errorMessage: 'DB timeout' }),
    ]
    // The most natural on-call opener, and the one the `## neat` directive sends
    // through ask. It is a failure question with no named entity.
    const result = await askGraph(g, 'what is failing right now and why?', { incidents })
    expect(result.intent).toBe('root-cause')
    // No entity named — it answers across the graph instead of dead-ending (ADR-198).
    expect(result.primaryNode).toBeUndefined()
    expect(result.scope).toBe('global')
    const sec = result.sections[0]
    expect(sec!.heading).toContain('Incidents across the system')
    // checkout has 2 incidents, so it is the top culprit; the answer names it and
    // routes the agent to investigate for the composed card.
    expect(sec!.facts[0]?.text).toContain('service:checkout')
    expect(result.answer).toContain('service:checkout')
    expect(result.answer).toContain('investigate("service:checkout")')
  })

  it('a subject-less failure question with no incidents says nothing is failing, not "name a service"', async () => {
    const result = await askGraph(makeGraph(), 'what is broken right now?')
    expect(result.intent).toBe('root-cause')
    expect(result.scope).toBe('global')
    expect(result.answer).toContain('Nothing is failing right now')
    expect(result.answer).not.toContain('Name a service')
  })

  it('divergence with an empty graph says there is nothing to compare', async () => {
    const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
    const result = await askGraph(g, 'any divergences?')
    expect(result.intent).toBe('divergence')
    expect(result.scope).toBe('global')
    expect(result.sections.length).toBeGreaterThan(0)
    expect(result.answer).toContain('Graph is empty')
    expect(result.answer).not.toContain('agree')
  })
})

describe('ask — root-cause-shaped questions lead with the navigation', () => {
  it('leads the answer with get_root_cause navigation for a "why is X failing" question', async () => {
    const g = makeGraph()
    const incidents = [incident()]
    const result = await askGraph(g, 'why is checkout failing?', { incidents })

    expect(result.intent).toBe('root-cause')
    expect(result.primaryNode).toBe('service:checkout')

    // The FIRST section is the root-cause navigation, and its first fact is the
    // root cause itself — not a dependency dump.
    const lead = result.sections[0]
    expect(lead).toBeDefined()
    expect(lead!.heading).toBe('Root cause (navigation)')
    expect(lead!.facts[0]?.text.startsWith('Root cause:')).toBe(true)
    // The root-cause fact is provenance-tagged and confidence-scored (ADR-189/190).
    expect(lead!.facts[0]?.provenance).toBeDefined()
    expect(typeof lead!.facts[0]?.confidence).toBe('number')
    // The compact answer names the finding, and the incident is surfaced too.
    expect(result.answer.toLowerCase()).toContain('root cause')
    expect(result.sections.some((s) => s.heading.includes('incidents'))).toBe(true)
  })

  it('answers a root-cause question about a healthy node without inventing a cause', async () => {
    const g = makeGraph()
    // No incidents, no failing edges → getRootCause finds nothing to attribute.
    const result = await askGraph(g, 'why is payments failing?')
    expect(result.intent).toBe('root-cause')
    expect(result.primaryNode).toBe('service:payments')
    // No fabricated root-cause section; the answer is honest about it.
    expect(result.sections.some((s) => s.heading === 'Root cause (navigation)')).toBe(false)
  })

  it('surfaces a flag-mismatch divergence as the cause when no incident is recorded', async () => {
    const g = makeGraph()
    // cart reads cartFailure; the store serves "on" though "off" is committed. No
    // incident fires — the service is up, it just behaves wrong — so get_root_cause
    // sees nothing, but the flag-mismatch (ADR-242) sitting on cart IS the cause.
    g.addNode('service:cart', {
      id: 'service:cart',
      type: NodeType.ServiceNode,
      name: 'cart',
      language: 'javascript',
    })
    g.addNode('flag-store:flagd', {
      id: 'flag-store:flagd',
      type: NodeType.InfraNode,
      name: 'flagd',
      provider: 'flagd',
      kind: 'flag-store',
      flags: [
        {
          key: 'cartFailure',
          provenances: [Provenance.EXTRACTED, Provenance.OBSERVED],
          declared: { state: 'ENABLED', defaultVariant: 'off', variants: { on: true, off: false } },
          observed: { state: 'ENABLED', defaultVariant: 'on', variants: { on: true, off: false } },
          readers: [{ file: 'file:cart:src/cart-service.ts', service: 'service:cart', line: 12 }],
        },
      ],
    })

    const result = await askGraph(g, 'why is the cart service failing?')
    expect(result.intent).toBe('root-cause')
    expect(result.primaryNode).toBe('service:cart')

    // The root-cause section exists and names the flag-mismatch as a candidate
    // cause even though get_root_cause found no recorded incident.
    const rc = result.sections.find((s) => s.heading === 'Root cause (navigation)')
    expect(rc).toBeDefined()
    expect(
      rc!.facts.some((f) => f.text.includes('flag-mismatch') && f.text.includes('cartFailure')),
    ).toBe(true)
    // The compact answer names the flag rather than calling the service healthy.
    expect(result.answer).toContain('cartFailure')
    expect(result.answer.toLowerCase()).not.toContain('may be healthy')
  })

  it('surfaces a deploy-mismatch divergence as the cause when no incident is recorded', async () => {
    const g = makeGraph()
    // A stuck rollout: the manifest declares a new image but the running pods report
    // the old one. The service is up, so no incident fires, yet declared ≠ running —
    // the deploy-mismatch (ADR-225) on the node is the cause get_root_cause misses.
    g.addNode('service:frontend', {
      id: 'service:frontend',
      type: NodeType.ServiceNode,
      name: 'frontend',
      language: 'javascript',
      declaredImage: 'frontend:v2',
      observedImage: 'frontend:v1',
    })

    const result = await askGraph(g, 'why is the frontend service failing?')
    expect(result.intent).toBe('root-cause')
    expect(result.primaryNode).toBe('service:frontend')

    const rc = result.sections.find((s) => s.heading === 'Root cause (navigation)')
    expect(rc).toBeDefined()
    expect(rc!.facts.some((f) => f.text.includes('deploy-mismatch'))).toBe(true)
    expect(result.answer.toLowerCase()).not.toContain('may be healthy')
  })

  it('routes a flag divergence question to the divergence intent', () => {
    expect(classifyIntent('which flags are serving a different value than committed?')).toBe(
      'divergence',
    )
    expect(classifyIntent('are any feature flags serving a different value than committed?')).toBe(
      'divergence',
    )
    // "flag" alone, with no divergence signal, stays a dependency question.
    expect(classifyIntent('what does the flag store depend on?')).toBe('dependencies')
  })
})
