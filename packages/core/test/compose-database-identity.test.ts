import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import type { GraphEdge, GraphNode } from '@neat.is/types'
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
