import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, Provenance, type GraphEdge, type GraphNode } from '@neat.is/types'
import { loadGraphFromDisk } from '../src/persist.js'
import { retireSupersededNode } from '../src/extract/retire.js'
import { extractFromDirectory } from '../src/extract.js'
import type { NeatGraph } from '../src/graph.js'

// #2017: a compose database was minted twice, as database:postgresql:db by the
// database extractors and infra:postgres:db by the compose infra extractor, so the
// code's CONNECTS_TO and the deployment's DEPENDS_ON landed on different nodes.
// Found on the dockersamples voting app at 63e9150; this fixture has its shape.
let dir: string
let graph: NeatGraph

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-2017-'))
  await fs.writeFile(
    path.join(dir, 'docker-compose.yml'),
    [
      'services:',
      '  api:',
      '    build: ./api',
      '    depends_on: [db, cache, mq]',
      '  db:',
      '    image: postgres:15-alpine',
      '    environment:',
      '      POSTGRES_DB: shop',
      '  cache:',
      '    image: redis:7-alpine',
      '  mq:',
      '    image: rabbitmq:3',
      '',
    ].join('\n'),
  )
  await fs.mkdir(path.join(dir, 'api'))
  await fs.writeFile(path.join(dir, 'api', 'package.json'), JSON.stringify({ name: 'api', version: '1.0.0', dependencies: { pg: '8.11.3' } }))
  await fs.writeFile(path.join(dir, 'api', 'index.js'), "const { Pool } = require('pg')\nmodule.exports = new Pool({ host: 'db', database: 'shop' })\n")
  graph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  await extractFromDirectory(graph, dir)
})
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

const dependsOn = (target: string) =>
  graph.inboundEdges(target).map((e) => graph.getEdgeAttributes(e)).filter((e) => e.type === 'DEPENDS_ON').map((e) => e.source)

describe('a compose database is one node (#2017)', () => {
  it('mints the database node, not a second InfraNode, for a recognised engine image', () => {
    expect(graph.hasNode('database:postgresql:db')).toBe(true)
    expect(graph.hasNode('infra:postgres:db')).toBe(false)
    expect(graph.hasNode('database:redis:cache')).toBe(true)
    expect(graph.hasNode('infra:redis:cache')).toBe(false)
  })

  it('points the deployment DEPENDS_ON at the same node the database extractors key on', () => {
    expect(dependsOn('database:postgresql:db')).toContain('service:api')
    expect(dependsOn('database:redis:cache')).toContain('service:api')
  })

  it('keeps a compose service with no database engine as an InfraNode', () => {
    expect(graph.hasNode('infra:rabbitmq:mq')).toBe(true)
    expect(dependsOn('infra:rabbitmq:mq')).toContain('service:api')
  })
})

// Upgrading a graph saved before #2017. fixtures/compose-upgrade/main-snapshot.json
// is what main's extractor wrote for fixtures/infra/compose with source 'repo':
// `infra:postgres:postgres` and `infra:redis:cache`, each with a DEPENDS_ON. The
// daemon on start loads the snapshot, then re-extracts the same repository
// (daemon.ts), so that is what this replays.
describe('a graph saved before #2017 keeps one node per store after re-extraction', () => {
  it('retires the old infra ids for the same source', async () => {
    const upgraded: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    await loadGraphFromDisk(upgraded, path.join(__dirname, 'fixtures', 'compose-upgrade', 'main-snapshot.json'))
    expect(upgraded.hasNode('infra:postgres:postgres')).toBe(true)
    await extractFromDirectory(upgraded, path.join(__dirname, 'fixtures', 'infra', 'compose'), { source: 'repo' })

    expect(upgraded.hasNode('infra:postgres:postgres')).toBe(false)
    expect(upgraded.hasNode('infra:redis:cache')).toBe(false)
    expect(upgraded.hasNode('database:postgresql:postgres')).toBe(true)
    expect(upgraded.hasNode('database:redis:cache')).toBe(true)
    expect(upgraded.hasEdge('DEPENDS_ON:service:fixture-web->database:postgresql:postgres')).toBe(true)
    expect(upgraded.filterNodes((id) => id.startsWith('infra:postgres') || id.startsWith('infra:redis'))).toEqual([])
  })

  it('leaves another source its declaration, and keeps a node with runtime evidence', () => {
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    const node = (id: string, declaredBy?: string[]) =>
      g.addNode(id, { id, type: NodeType.InfraNode, name: id, kind: 'postgres', ...(declaredBy ? { declaredBy } : {}) } as GraphNode)
    g.addNode('service:a', { id: 'service:a', type: NodeType.ServiceNode, name: 'a', language: 'javascript' } as GraphNode)
    node('infra:postgres:shared', ['other', 'repo'])
    node('infra:postgres:seen', ['repo'])
    const edge = (id: string, target: string, provenance: string, declaredBy?: string[]) =>
      g.addEdgeWithKey(id, 'service:a', target, { id, source: 'service:a', target, type: EdgeType.DEPENDS_ON, provenance, ...(declaredBy ? { declaredBy } : {}) } as GraphEdge)
    edge('e1', 'infra:postgres:shared', Provenance.EXTRACTED, ['other', 'repo'])
    edge('e2', 'infra:postgres:seen', Provenance.EXTRACTED, ['repo'])
    edge('e3', 'infra:postgres:seen', Provenance.OBSERVED)

    expect(retireSupersededNode(g, 'infra:postgres:shared', 'repo')).toBe(false)
    expect(g.getNodeAttributes('infra:postgres:shared').declaredBy).toEqual(['other'])
    expect(g.getEdgeAttributes('e1').declaredBy).toEqual(['other'])

    expect(retireSupersededNode(g, 'infra:postgres:seen', 'repo')).toBe(false)
    expect(g.hasEdge('e2')).toBe(false)
    expect(g.hasEdge('e3')).toBe(true)
    expect(g.getNodeAttributes('infra:postgres:seen').declaredBy).toBeUndefined()
  })
})
