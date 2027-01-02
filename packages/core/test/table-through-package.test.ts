import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import type { GraphEdge, GraphNode } from '@neat.is/types'
import { computeDivergences } from '../src/divergences.js'
import { extractFromDirectory } from '../src/extract.js'
import type { NeatGraph } from '../src/graph.js'
import { handleSpan } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'
import { getBlastRadius } from '../src/traverse.js'

// A table declared in a workspace package and read by the app that imports it (#2691).
// fixtures/otel-node-pg-table is one real request under @neat.is/otel-node to a service named
// `shop`, whose handler runs `SELECT id FROM orders`. Its span carries no call site.
const SPANS = path.join(__dirname, 'fixtures', 'otel-node-pg-table', 'healthy.otlp.ndjson')
const ORDERS = 'infra:sql-table:orders'
const TABLE = "import { pgTable, serial } from 'drizzle-orm/pg-core'\nexport const orders = pgTable('orders', { id: serial('id') })\n"

const REPO: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'acme', private: true, workspaces: ['apps/*', 'packages/*'] }),
  'apps/shop/package.json': JSON.stringify({ name: 'shop', version: '1.0.0', dependencies: { '@acme/db': '*' } }),
  'apps/shop/server.ts': "import { orders } from '@acme/db'\nexport const handler = () => orders\n",
  'packages/db/package.json': JSON.stringify({ name: '@acme/db', version: '1.0.0', main: './src/index.ts', dependencies: { 'drizzle-orm': '0.44.0' } }),
  'packages/db/src/index.ts': "export { orders } from './orders'\n",
  'packages/db/src/orders.ts': TABLE,
}

describe('a table declared in a package the service imports', () => {
  let root: string
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-table-pkg-'))
  })
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  const graphOf = async (changes: Record<string, string> = {}, spans = true): Promise<NeatGraph> => {
    for (const [file, content] of Object.entries({ ...REPO, ...changes })) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
      await fs.writeFile(path.join(root, file), content)
    }
    const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    await extractFromDirectory(graph, root)
    if (!spans) return graph
    const body = (await fs.readFile(SPANS, 'utf8')).replaceAll('__SHOP__', '/app/apps/shop')
    for (const line of body.trim().split('\n')) {
      for (const span of parseOtlpRequest(JSON.parse(line) as never)) {
        await handleSpan({ graph, errorsPath: path.join(root, 'errors.ndjson'), scanPath: root }, span)
      }
    }
    return graph
  }
  const onOrders = (graph: NeatGraph): string[] =>
    computeDivergences(graph)
      .divergences.filter((d) => d.source !== d.target && d.target === ORDERS)
      .map((d) => `${d.type} ${d.source}`)
      .sort()

  const BOTH = ['missing-extracted service:shop', 'missing-observed file:@acme/db:src/orders.ts']

  it('is one access, whichever way the index file re-exports it', async () => {
    const graph = await graphOf()
    // The control: both halves are on the graph, from different services.
    expect(graph.hasEdge(`CALLS:file:@acme/db:src/orders.ts->${ORDERS}`)).toBe(true)
    expect(graph.hasEdge(`CALLS:OBSERVED:service:shop->${ORDERS}`)).toBe(true)
    expect(onOrders(graph)).toEqual([])
    expect(onOrders(await graphOf({ 'packages/db/src/index.ts': "export * from './orders'\n" }))).toEqual([])
  })

  it('is reported on both sides when no import reaches the file', async () => {
    expect(onOrders(await graphOf({ 'packages/db/src/index.ts': 'export const unrelated = 1\n' }))).toEqual(BOTH)
    expect(onOrders(await graphOf({ 'apps/shop/server.ts': 'export const handler = () => 1\n' }))).toEqual(BOTH)
  })

  it('does not count what only a test imports, or a table only a test declares', async () => {
    const unused = { 'apps/shop/server.ts': 'export const handler = () => 1\n' }
    expect(onOrders(await graphOf({ ...unused, 'apps/shop/test/orders.ts': "import { orders } from '@acme/db'\nvoid orders\n" }))).toEqual(BOTH)
    await fs.rm(root, { recursive: true, force: true })
    const declaredInTest = await graphOf({
      'packages/db/src/index.ts': "export { orders } from '../test/orders'\n",
      'packages/db/src/orders.ts': 'export const nothing = 1\n',
      'packages/db/test/orders.ts': TABLE,
    })
    expect(onOrders(declaredInTest)).toContain('missing-extracted service:shop')
  })

  it('reports the declared table as before when production has not called it', async () => {
    expect(onOrders(await graphOf({}, false))).toEqual(['missing-observed file:@acme/db:src/orders.ts'])
  })

  it('reports only the declared side once the traffic has gone quiet', async () => {
    const graph = await graphOf()
    graph.mergeEdgeAttributes(`CALLS:OBSERVED:service:shop->${ORDERS}`, { provenance: 'STALE' } as never)
    expect(onOrders(graph)).toEqual(['missing-observed file:@acme/db:src/orders.ts'])
  })

  it('carries the blast radius of a file through the index that re-exports it', async () => {
    const graph = await graphOf({}, false)
    const reached = getBlastRadius(graph, 'file:@acme/db:src/orders.ts').affectedNodes.map((n) => n.nodeId)
    expect(reached).toContain('file:@acme/db:src/index.ts')
    expect(reached).toContain('file:shop:server.ts')
  })
})
