import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import type { GraphEdge, GraphNode, ServiceNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { composeDependsOn, findComposeFile, isComposeFileName, readComposeServices } from '../src/extract/shared.js'
import { parse as parseComposeDatabases } from '../src/extract/databases/docker-compose.js'
import { classifyChange } from '../src/watch.js'

// #2016: Compose v2's default file is compose.yaml. Every compose reader finds the
// file through one lookup, in the order `docker compose` uses.

async function writeFile(dir: string, rel: string, content: string): Promise<void> {
  const abs = path.join(dir, rel)
  await fs.mkdir(path.dirname(abs), { recursive: true })
  await fs.writeFile(abs, content, 'utf8')
}

const COMPOSE = `services:
  web:
    build: ./web
    container_name: web-prod
    depends_on:
      db:
        condition: service_healthy
  db:
    image: postgres:15-alpine
    environment:
      POSTGRES_DB: shop
`

describe('compose file lookup (#2016)', () => {
  let tmp: string
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-compose-'))
  })
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true })
  })

  it('picks compose.yaml first, then compose.yml, docker-compose.yaml, docker-compose.yml', async () => {
    expect(await findComposeFile(tmp)).toBeNull()
    for (const name of ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']) {
      await writeFile(tmp, name, 'services: {}\n')
      expect(await findComposeFile(tmp)).toBe(path.join(tmp, name))
    }
  })

  it('extracts topology, aliases and databases from compose.yaml', async () => {
    await writeFile(tmp, 'web/package.json', JSON.stringify({ name: 'fixture-web' }))
    await writeFile(tmp, 'compose.yaml', COMPOSE)
    const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    await extractFromDirectory(graph, tmp)

    // One node for the compose database (#2017).
    expect(graph.hasNode('database:postgresql:db')).toBe(true)
    expect(graph.hasNode('infra:postgres:db')).toBe(false)
    expect(graph.hasEdge('DEPENDS_ON:service:fixture-web->database:postgresql:db')).toBe(true)
    const web = graph.getNodeAttributes('service:fixture-web') as ServiceNode
    expect(web.aliases).toEqual(expect.arrayContaining(['web', 'web-prod']))

    const dbs = await parseComposeDatabases(tmp)
    expect(dbs).toEqual([expect.objectContaining({ host: 'db', engine: 'postgresql', sourceFile: path.join(tmp, 'compose.yaml') })])
  })

  it('names compose files and overrides, and nothing else', () => {
    for (const base of ['compose.yaml', 'compose.yml', 'compose.override.yaml', 'docker-compose.yml', 'docker-compose.prod.yaml', 'docker-compose-dev.yml']) {
      expect(isComposeFileName(base)).toBe(true)
    }
    for (const base of ['composer.yml', 'my-compose.yaml', 'compose.json', 'values.yaml']) {
      expect(isComposeFileName(base)).toBe(false)
    }
  })

  it('re-runs infra, aliases and dependencies when compose.yaml changes', () => {
    expect([...classifyChange('compose.yaml')].sort()).toEqual(['aliases', 'dependencies', 'infra'])
  })

  it('parses services once for every reader, and normalises depends_on', async () => {
    await writeFile(tmp, 'compose.yaml', COMPOSE)
    const services = await readComposeServices(path.join(tmp, 'compose.yaml'))
    expect(Object.keys(services ?? {})).toEqual(['web', 'db'])
    expect(composeDependsOn(services!.web!)).toEqual(['db'])
    expect(composeDependsOn({ depends_on: ['a', 'b'] })).toEqual(['a', 'b'])
    expect(composeDependsOn({})).toEqual([])

    await writeFile(tmp, 'empty.yaml', 'version: "3"\n')
    expect(await readComposeServices(path.join(tmp, 'empty.yaml'))).toBeNull()
    await writeFile(tmp, 'broken.yaml', 'services: [\n')
    await expect(readComposeServices(path.join(tmp, 'broken.yaml'))).rejects.toThrow()
  })
})
