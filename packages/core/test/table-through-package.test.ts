import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import { observedEdgeId, type GraphEdge, type GraphNode } from '@neat.is/types'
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

const USERS = TABLE.replaceAll('orders', 'users')

const REPO: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'acme', private: true, workspaces: ['apps/*', 'packages/*'] }),
  'apps/shop/package.json': JSON.stringify({ name: 'shop', version: '1.0.0', scripts: { start: 'tsx server.ts' }, dependencies: { '@acme/db': '*' } }),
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

  /** Where NEAT says it can't tell. */
  const unsure = (graph: NeatGraph): string[] =>
    computeDivergences(graph).divergences.flatMap((d) => (d.target === ORDERS && 'cannotTell' in d && d.cannotTell ? [d.source] : []))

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

  it('reports it when production went quiet and staging did not', async () => {
    const graph = await graphOf()
    const live = graph.getEdgeAttributes(`CALLS:OBSERVED:service:shop->${ORDERS}`)
    graph.dropEdge(live.id)
    const add = (env: string, provenance: 'OBSERVED' | 'STALE') => {
      const id = observedEdgeId('service:shop', ORDERS, 'CALLS', env)
      graph.mergeEdgeWithKey(id, 'service:shop', ORDERS, { ...live, id, env, provenance } as GraphEdge)
    }
    add('staging', 'OBSERVED')
    expect(onOrders(graph)).toEqual([])
    add('production', 'STALE')
    expect(onOrders(graph)).toEqual(['missing-observed file:@acme/db:src/orders.ts'])
    add('production', 'OBSERVED')
    expect(onOrders(graph)).toEqual([])
  })

  it('leaves calls from before the project sent labels alone while the table is called', async () => {
    const graph = await graphOf()
    const old = graph.getEdgeAttributes(`CALLS:OBSERVED:service:shop->${ORDERS}`)
    graph.setEdgeAttribute(old.id, 'provenance', 'STALE')
    const id = observedEdgeId('service:shop', ORDERS, 'CALLS', 'production')
    graph.addEdgeWithKey(id, 'service:shop', ORDERS, { ...old, id, env: 'production', provenance: 'OBSERVED' } as GraphEdge)
    expect(onOrders(graph)).toEqual([])
    // One that was already calling for longer than a rollout says nothing about them.
    const since = (ms: number) => graph.setEdgeAttribute(id, 'firstObserved', new Date(Date.parse(old.lastObserved!) - ms).toISOString())
    since(61 * 60_000)
    expect(onOrders(graph)).toEqual(['missing-observed file:@acme/db:src/orders.ts'])
    since(60 * 60_000)
    expect(onOrders(graph)).toEqual([])
    graph.setEdgeAttribute(id, 'provenance', 'STALE')
    expect(onOrders(graph)).toEqual(['missing-observed file:@acme/db:src/orders.ts'])
  })

  describe('follows the names the app uses, not the files they pass through', () => {
    const server = (code: string) => ({ 'apps/shop/server.ts': code })
    const usesUsers = server("import { users } from '@acme/db'\nexport const handler = () => users\n")
    const barrel = { 'packages/db/src/index.ts': "export * from './orders'\nexport * from './users'\n", 'packages/db/src/users.ts': USERS }
    const oneFile = { 'packages/db/src/index.ts': "export * from './orders'\n", 'packages/db/src/orders.ts': TABLE + USERS.split('\n')[1] + '\n' }

    it('keeps both warnings when the app imports another table from the same index', async () => {
      expect(onOrders(await graphOf({ ...barrel, ...usesUsers }))).toEqual(BOTH)
    })
    it('keeps both when the other table is in the same file', async () => {
      expect(onOrders(await graphOf({ ...oneFile, ...usesUsers }))).toEqual(BOTH)
    })
    it('keeps both when the index re-exports only the other table', async () => {
      expect(onOrders(await graphOf({ ...barrel, ...usesUsers, 'packages/db/src/index.ts': "export { users } from './users'\n" }))).toEqual(BOTH)
    })

    it.each([
      ['through export *', "import { orders } from '@acme/db'\nexport const handler = () => orders\n"],
      ['under another name', "import { orders as o } from '@acme/db'\nexport const handler = () => o\n"],
      ['as a member of a namespace', "import * as db from '@acme/db'\nexport const handler = () => db.orders\n"],
      ['in a namespace handed on whole', "import * as db from '@acme/db'\nexport const handler = (f: (x: unknown) => void) => f(db)\n"],
      // The limit: which member this reads can't be told, so it counts as all of them.
      ['as a computed member of a namespace', "import * as db from '@acme/db'\nexport const handler = (n: string) => db[n]\n"],
      ['by require', "const { orders } = require('@acme/db')\nexports.handler = () => orders\n"],
      ['loaded inside the handler', "export async function handler() {\n  const { orders } = await import('@acme/db')\n  return orders\n}\n"],
    ])('fuses a use %s', async (_how, code) => {
      expect(onOrders(await graphOf({ ...barrel, ...server(code) }))).toEqual([])
      expect(onOrders(await graphOf({ ...oneFile, ...server(code) }))).toEqual([])
    })

    it.each([
      ['another member of a namespace', "import * as db from '@acme/db'\nexport const handler = () => db.users\n"],
      ['an import nothing uses', "import { orders, users } from '@acme/db'\nexport const handler = () => users\n"],
      ['only its type', "import { orders, users } from '@acme/db'\nexport const handler = (_o: typeof orders.$inferSelect) => users\n"],
      ['a type-only import', "import type { orders } from '@acme/db'\nexport type Order = typeof orders\n"],
      ['a name a local one hides', "import { orders } from '@acme/db'\nexport const handler = (orders: unknown) => orders\n"],
      ['a client over the whole schema', "import { drizzle } from 'drizzle-orm/node-postgres'\nimport * as schema from '@acme/db'\nexport const handler = drizzle('', { schema })\n"],
    ])('keeps both for %s', async (_how, code) => {
      expect(onOrders(await graphOf({ ...barrel, ...server(code) }))).toEqual(BOTH)
    })

    it("doesn't count a table another one is keyed to", async () => {
      const keyed = "import { pgTable, serial, integer } from 'drizzle-orm/pg-core'\nimport { orders } from './orders'\nexport const users = pgTable('users', { id: serial('id'), last: integer('last').references(() => orders.id) })\n"
      expect(onOrders(await graphOf({ ...barrel, ...usesUsers, 'packages/db/src/users.ts': keyed }))).toEqual(BOTH)
    })

    it('follows a helper in the package to the table it reads', async () => {
      const helpers = "import { orders } from './orders'\nimport { users } from './users'\nexport const listOrders = () => orders\nexport function listUsers() {\n  return users\n}\n"
      const pkg = { ...barrel, 'packages/db/src/index.ts': "export * from './helpers'\n", 'packages/db/src/helpers.ts': helpers }
      expect(onOrders(await graphOf({ ...pkg, ...server("import { listOrders } from '@acme/db'\nlistOrders()\n") }))).toEqual([])
      expect(onOrders(await graphOf({ ...pkg, ...server("import { listUsers } from '@acme/db'\nlistUsers()\n") }))).toEqual(BOTH)
    })
  })

  describe('starts at the files the service runs', () => {
    const idle = { 'apps/shop/server.ts': 'export const handler = () => 1\n' }
    const script = "import { orders } from '@acme/db'\nvoid orders\n"
    const shop = ({ dependencies = {}, ...manifest }: { dependencies?: Record<string, string>; scripts?: Record<string, string> }) => ({
      'apps/shop/package.json': JSON.stringify({ name: 'shop', version: '1.0.0', dependencies: { '@acme/db': '*', ...dependencies }, ...manifest }),
    })

    it('not at a script nothing loads, wherever it is', async () => {
      expect(onOrders(await graphOf({ ...idle, 'apps/shop/fix-orders.ts': script }))).toEqual(BOTH)
      expect(onOrders(await graphOf({ ...idle, ...shop({ scripts: { start: 'node dist/server.js', fix: 'tsx fix-orders.ts' } }) }))).toEqual(BOTH)
    })
    it('at what the start command runs, through another script and back from the build', async () => {
      expect(onOrders(await graphOf(shop({ scripts: { start: 'npm run serve', serve: 'NODE_ENV=production node --enable-source-maps dist/server.js' } })))).toEqual([])
    })
    it('not at a script beside what the start command runs, nor at a function there that nothing calls', async () => {
      const serve = shop({ scripts: { start: 'npm run serve', serve: 'node dist/server.js' } })
      expect(onOrders(await graphOf({ ...idle, ...serve, 'apps/shop/fix-orders.ts': script }))).toEqual(BOTH)
      expect(onOrders(await graphOf({ 'apps/shop/server.ts': "import { orders } from '@acme/db'\nfunction unused() {\n  return orders\n}\nexport const handler = () => 1\n" }))).toEqual(BOTH)
    })
    it('at the files Next.js loads by their place', async () => {
      const next = shop({ scripts: { start: 'next start' }, dependencies: { next: '16.0.0' } })
      expect(onOrders(await graphOf({ ...idle, ...next, 'apps/shop/app/orders/page.tsx': 'import { orders } from "@acme/db"\nexport default function Page() {\n  return <p>{String(orders)}</p>\n}\n' }))).toEqual([])
      const page = { 'apps/shop/app/orders/page.tsx': 'export default function Page() {\n  return <p>none</p>\n}\n' }
      expect(onOrders(await graphOf({ ...idle, ...next, ...page, 'apps/shop/lib/unused.ts': script }))).toEqual(BOTH)
      // No route of its own, and no import names it.
      expect(onOrders(await graphOf({ ...idle, ...next, ...page, 'apps/shop/middleware.ts': script }))).toEqual([])
    })
    const SERVER = 'apps/shop/dist/server.js'
    it.each<[string, Record<string, string>]>([
      ['its Dockerfile', { 'apps/shop/Dockerfile': 'FROM node:20 AS build\nCMD ["node", "fix-orders.js"]\nFROM node:20\nWORKDIR /srv\nEXPOSE 80\nCMD ["node", "--enable-source-maps", "dist/server.js"]\n' }],
      ['a Dockerfile with a wrapper, and a script of its own', { 'apps/shop/Dockerfile': 'FROM node:20 AS base\nENTRYPOINT ["tini", "--"]\nCMD npm run start:prod\nFROM base\n', ...shop({ scripts: { 'start:prod': 'node dist/server.js' } }) }],
      ['a Dockerfile of the whole repo', { Dockerfile: `FROM node:20\nWORKDIR /app\nCMD node ${SERVER}\n` }],
      ['a Dockerfile of the whole repo that starts in its folder', { Dockerfile: 'FROM node:20\nWORKDIR /app\nWORKDIR apps/shop\nCMD ["node", \\\n  "dist/server.js"]\n' }],
      ['a Procfile', { 'apps/shop/Procfile': 'release: node fix-orders.js\nweb: node dist/server.js\n' }],
      ['a Procfile of the whole repo', { Procfile: `web: cd apps/shop && node dist/server.js\n` }],
      ['a compose command', { 'docker-compose.yml': 'services:\n  shop:\n    build: ./apps/shop\n    command: ["node", "dist/server.js"]\n  fix:\n    build: ./apps/shop\n    command: node scripts/fix-orders.js\n' }],
      ['a Dockerfile compose names', { 'docker-compose.yml': 'services:\n  web:\n    build:\n      context: ./apps/shop\n      dockerfile: web.Dockerfile\n', 'apps/shop/web.Dockerfile': 'FROM node:20\nCMD node dist/server.js\n' }],
      ['app.start in neat.json', { 'neat.json': JSON.stringify({ app: { start: `npx turbo build && node ${SERVER}` } }) }],
      ['app.start in .neat/qa.json', { '.neat/qa.json': JSON.stringify({ app: { start: 'cd apps/shop && node dist/server.js' } }) }],
    ])('at what %s runs', async (_what, says) => {
      const scripts = { 'apps/shop/fix-orders.ts': script, 'apps/shop/scripts/fix-orders.ts': script }
      expect(onOrders(await graphOf({ ...shop({}), ...says, ...scripts }))).toEqual([])
      const unused = await graphOf({ ...shop({}), ...idle, ...says, ...scripts })
      expect(onOrders(unused)).toEqual(BOTH)
      expect(unsure(unused)).toEqual([])
    })
    it("nowhere, when another part of the repo is what starts", async () => {
      const other = { Dockerfile: 'FROM node:20\nWORKDIR /app\nCMD node apps/other/server.js\n', 'apps/other/package.json': JSON.stringify({ name: 'other', version: '1.0.0' }), 'apps/other/server.ts': 'export const a = 1\n' }
      expect(unsure(await graphOf({ ...shop({}), ...other }))).toEqual(['service:shop'])
    })
    it("says it can't tell when nothing says where it starts, and leaves one-off code out", async () => {
      const graph = await graphOf(shop({}))
      expect(onOrders(graph)).toEqual(['missing-extracted service:shop'])
      expect(unsure(graph)).toEqual(['service:shop'])
      expect(onOrders(await graphOf({ ...idle, ...shop({}), 'apps/shop/scripts/backfill.ts': script, 'apps/shop/db/seed.ts': script }))).toEqual(BOTH)
    })
  })

  it('leaves the import edges and the blast radius as they are', async () => {
    const graph = await graphOf({}, false)
    expect(graph.hasEdge('IMPORTS:file:@acme/db:src/index.ts->file:@acme/db:src/orders.ts')).toBe(false)
    expect(getBlastRadius(graph, 'file:@acme/db:src/orders.ts').affectedNodes.map((n) => n.nodeId)).not.toContain('file:shop:server.ts')
  })
})
