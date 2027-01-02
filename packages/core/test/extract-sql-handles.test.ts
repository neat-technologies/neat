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

// SQL through a handle a helper passes to a callback (#2720). fixtures/otel-node-pg-table is one real
// request to a service named `shop` whose handler runs `SELECT id FROM orders`, with no call site.
const SPANS = path.join(__dirname, 'fixtures', 'otel-node-pg-table', 'healthy.otlp.ndjson')
const ORDERS = 'infra:sql-table:orders'
const SERVER = 'file:shop:server.ts'

const TAG_HELPER = `import postgres from 'postgres'
const sql = postgres(process.env.DATABASE_URL!)
export async function withTenant<T>(id: string, work: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  return sql.begin(async (tx) => {
    await tx\`SELECT set_config('app.tenant', \${id}, true)\`
    return work(tx)
  }) as Promise<T>
}
`
const POOL_HELPER = `import { Pool } from 'pg'
const pool = new Pool()
export const withTenant = async (id, work) => {
  const client = await pool.connect()
  try {
    return await work(client)
  } finally {
    client.release()
  }
}
`
const TAG_CALL = "import { withTenant } from '@acme/db'\nexport const handler = (id: string) => withTenant(id, async (tx) => tx<{ id: number }[]>`SELECT id FROM orders WHERE tenant = ${id}`)\n"

const REPO: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'acme', private: true, workspaces: ['apps/*', 'packages/*'] }),
  'apps/shop/package.json': JSON.stringify({ name: 'shop', version: '1.0.0', scripts: { start: 'tsx server.ts' }, dependencies: { '@acme/db': '*' } }),
  'apps/shop/server.ts': TAG_CALL,
  'packages/db/package.json': JSON.stringify({ name: '@acme/db', version: '1.0.0', main: './src/index.ts', dependencies: { postgres: '3.4.11', pg: '8.23.1' } }),
  'packages/db/src/index.ts': "export { withTenant } from './tenant'\n",
  'packages/db/src/tenant.ts': TAG_HELPER,
}

describe('SQL run through a handle a helper passes to a callback', () => {
  let root: string
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sql-handles-'))
  })
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  async function graphOf(changes: Record<string, string> = {}): Promise<NeatGraph> {
    for (const [file, content] of Object.entries({ ...REPO, ...changes })) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
      await fs.writeFile(path.join(root, file), content)
    }
    const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    await extractFromDirectory(graph, root)
    for (const line of (await fs.readFile(SPANS, 'utf8')).trim().split('\n')) {
      for (const span of parseOtlpRequest(JSON.parse(line) as never)) await handleSpan({ graph, errorsPath: path.join(root, 'errors.ndjson'), scanPath: root }, span)
    }
    // The control of every case: production did call the table.
    expect(graph.hasEdge(`CALLS:OBSERVED:service:shop->${ORDERS}`)).toBe(true)
    return graph
  }
  const named = (graph: NeatGraph): string[] =>
    graph.mapEdges((_id, e) => e).filter((e) => e.target === ORDERS && e.provenance === 'EXTRACTED').map((e) => e.source).sort()
  const about = (graph: NeatGraph): string[] =>
    computeDivergences(graph).divergences.filter((d) => d.target === ORDERS && d.source !== d.target).map((d) => `${d.type} ${d.source}`)

  const local = "import { sql } from './lib/db'\nexport const handler = () => sql.begin(async (tx) => tx`SELECT id FROM orders`)\n"
  const own = "import { withTenant } from './lib/tenant'\nexport const handler = () => withTenant('1', async (tx) => tx`SELECT id FROM orders`)\n"
  it.each<[string, Record<string, string>]>([
    ['a transaction, from another package', {}],
    ['a pooled connection', { 'packages/db/src/tenant.ts': POOL_HELPER, 'apps/shop/server.ts': "import { withTenant } from '@acme/db'\nexport const handler = (id) => withTenant(id, async (db) => db.query('SELECT id FROM orders'))\n" }],
    ['a callback handed to the client as it is', { 'packages/db/src/tenant.ts': "import postgres from 'postgres'\nconst sql = postgres('')\nexport const withTenant = (_id, work) => sql.begin(work)\n" }],
    ['a helper of the same service, whose client is made elsewhere', { 'apps/shop/server.ts': own, 'apps/shop/lib/tenant.ts': "import { sql } from './db'\nexport const withTenant = (_id, work) => sql.begin((tx) => work(tx))\n", 'apps/shop/lib/db.ts': "import postgres from 'postgres'\nexport const sql = postgres('')\n" }],
    ['the client itself, imported', { 'apps/shop/server.ts': local, 'apps/shop/lib/db.ts': "import postgres from 'postgres'\nexport const sql = postgres('')\n" }],
  ])('reads %s', async (_what, changes) => {
    const graph = await graphOf(changes)
    expect(named(graph)).toEqual([SERVER])
    expect(about(graph)).toEqual([])
  })

  // The handler is given the helper, and only its type says what the callback gets.
  const typed = (type: string, imports = '') => ({ 'apps/shop/server.ts': `${imports}export const handler = (inTenant: ${type}) => inTenant((tx) => tx\`SELECT id FROM orders\`)\n` })
  const TYPES = "import type { InTenant } from './types'\n"
  const ALIAS = "import type { TransactionSql } from 'postgres'\nexport type InTenant = <T>(work: (tx: TransactionSql) => Promise<T>) => Promise<T>\n"
  it.each<[string, Record<string, string>]>([
    ['in the same service', { ...typed('InTenant', TYPES), 'apps/shop/types.ts': ALIAS }],
    ['through another package', { ...typed('InTenant', "import type { InTenant } from '@acme/db'\n"), 'packages/db/src/index.ts': "export type { InTenant } from './tenant'\n", 'packages/db/src/tenant.ts': ALIAS }],
    ['through export *', { ...typed('InTenant', "import { type InTenant } from '@acme/db'\n"), 'packages/db/src/index.ts': "export * from './tenant'\n", 'packages/db/src/tenant.ts': ALIAS }],
    ['in two steps, with the client as a namespace', { ...typed('InTenant', TYPES), 'apps/shop/types.ts': "import type postgres from 'postgres'\ntype Work = (tx: postgres.TransactionSql<{}>) => unknown\nexport type InTenant = (work: Work) => unknown\n" }],
  ])('reads a helper passed in as a parameter by its type, %s', async (_what, changes) => {
    const graph = await graphOf(changes)
    expect(named(graph)).toEqual([SERVER])
    expect(about(graph)).toEqual([])
  })
  it.each<[string, Record<string, string>]>([
    ['it has no type', { 'apps/shop/server.ts': 'export const handler = (inTenant) => inTenant((tx) => tx`SELECT id FROM orders`)\n' }],
    ['its callback takes a type of the service', { ...typed('InTenant', TYPES), 'apps/shop/types.ts': "export type InTenant = (work: (tx: Gql) => unknown) => unknown\ntype Gql = (text: TemplateStringsArray) => string\n" }],
    ['its type is another package\'s', { ...typed('InTenant', TYPES), 'apps/shop/types.ts': "import type { Gql } from 'graphql-tag'\nexport type InTenant = (work: (tx: Gql) => unknown) => unknown\n" }],
    ['it hides the helper the file imports', { 'apps/shop/server.ts': "import { withTenant } from '@acme/db'\nexport const handler = (withTenant) => withTenant('1', (tx) => tx`SELECT id FROM orders`)\n" }],
  ])('keeps the warning when a helper is passed in and %s', async (_what, changes) => {
    const graph = await graphOf(changes)
    expect(named(graph)).toEqual([])
    expect(about(graph)).toEqual(['missing-extracted service:shop'])
  })

  const helper = (body: string) => ({ 'packages/db/src/tenant.ts': `import postgres from 'postgres'\nconst sql = postgres('')\n${body}\n` })
  it.each<[string, Record<string, string>]>([
    ['the helper passes something else', helper("export const withTenant = (id, work) => sql.begin(() => work(id))")],
    ['the helper passes a handle only sometimes', helper("export const withTenant = (id, work) => (id ? sql.begin((tx) => work(tx)) : work(null))")],
    ['the callback gets it from a method that gives none', helper("export const withTenant = (_id, work) => sql.listen('x', (tx) => work(tx))")],
    ['the helper makes no SQL client', { 'packages/db/src/tenant.ts': "import { queue } from './other'\nexport const withTenant = (_id, work) => queue.begin((tx) => work(tx))\n", 'packages/db/src/other.ts': 'export const queue = { begin: (run) => run(1) }\n' }],
    ['the helper calls something else by the same name', helper("export const withTenant = (ids, work) => sql.begin((tx) => ids.map((work) => work(tx)))")],
    ['the helper passes another value under the name of a handle', helper("export const withTenant = async (ids, work) => {\n  const tx = await sql.reserve()\n  return ids.map((_id, tx) => work(tx))\n}")],
    ['it is another callback of the helper', { ...helper("export const withTenant = (_id, work, log) => sql.begin((tx) => work(tx))"), 'apps/shop/server.ts': "import { withTenant } from '@acme/db'\nexport const handler = (work) => withTenant('1', work, (gql) => gql`SELECT id FROM orders`)\n" }],
    ['the helper is not found', { 'packages/db/src/index.ts': "export const other = 1\n" }],
    ['the handle is hidden by another name', { 'apps/shop/server.ts': "import { withTenant } from '@acme/db'\nexport const handler = (gql) => withTenant('1', async (tx) => [gql].map((tx) => tx`SELECT id FROM orders`))\n" }],
    ['another argument of the callback runs it', { 'apps/shop/server.ts': "import { withTenant } from '@acme/db'\nexport const handler = () => withTenant('1', async (_tx, gql) => gql`SELECT id FROM orders`)\n" }],
  ])('keeps the warning when %s', async (_what, changes) => {
    const graph = await graphOf(changes)
    expect(named(graph)).toEqual([])
    expect(about(graph)).toEqual(['missing-extracted service:shop'])
  })

  it('keeps the warning when only a script runs it', async () => {
    const graph = await graphOf({ 'apps/shop/server.ts': 'export const handler = () => 1\n', 'apps/shop/fix.ts': TAG_CALL })
    expect(named(graph)).toEqual(['file:shop:fix.ts'])
    expect(about(graph)).toEqual(['missing-extracted service:shop'])
  })
})
