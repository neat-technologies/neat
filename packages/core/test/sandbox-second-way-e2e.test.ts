import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType } from '@neat.is/types'
import { MultiDirectedGraph } from 'graphology'
import { evaluateGateProviders, type GateContext } from '../src/gate-providers.js'
import { sandboxRoutesProvider } from '../src/sandbox/routes-provider.js'
import { exampleSettingsWay } from '../src/sandbox/second-way.js'
import { sandboxTestsProvider } from '../src/sandbox/tests-provider.js'

// A repo's example settings and an empty Postgres, in real Docker (sandbox-qa.md section 11, neat#2485).
// NEAT_DOCKER_E2E=1 runs it. The repo is made up, and its only dependency is `pg`.
const run = process.env['NEAT_DOCKER_E2E'] === '1'
type Files = Record<string, string>
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

async function checkout(files: Files): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-way-e2e-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await fs.writeFile(path.join(dir, name), text)
  }
  for (const args of [['init', '-q'], ['add', '-A', '-f'], ['-c', 'user.email=e2e@neat.local', '-c', 'user.name=e2e', 'commit', '-qm', 'made up']]) expect(spawnSync('git', args, { cwd: dir }).status).toBe(0)
  return dir
}

const graph = (): GateContext['headGraph'] => {
  const g = new MultiDirectedGraph()
  g.addNode('route:items', { id: 'route:items', type: NodeType.RouteNode, name: 'GET /items', service: 'made-up', method: 'GET', pathTemplate: '/items', path: 'server.js' })
  return g as unknown as GateContext['headGraph']
}

async function gate(check: 'tests' | 'routes', change: Files, base: Files = REPO) {
  const ctx = { baseDir: await checkout(base), headDir: await checkout({ ...base, ...change }), baseGraph: graph(), headGraph: graph(), changedPaths: Object.keys(change) } as unknown as GateContext
  const provider = check === 'tests' ? sandboxTestsProvider() : sandboxRoutesProvider()
  const { evaluated } = await evaluateGateProviders([provider], ctx, { again: exampleSettingsWay() })
  const c = evaluated[0]!.condition
  console.log(`  ${c.status}: ${c.detail}\n  note: ${c.coverage?.note ?? 'none'}`)
  return c
}

const CONNECT = "if (!process.env.AUTH_SECRET) throw new Error('AUTH_SECRET is required')\nconst { Client } = require('pg')\n"
const REPO: Files = {
  'package.json': JSON.stringify({ name: 'made-up', version: '1.0.0', scripts: { test: 'node --test tests', start: 'node server.js', 'db:migrate': 'node migrate.js', 'db:seed': 'node seed.js' }, dependencies: { pg: '8.13.1' } }),
  // The host is one no run may reach: it has to be replaced.
  '.env.example': 'DATABASE_URL="postgres://app:app@db.invalid:6543/app?sslmode=require"\nAUTH_SECRET=\nNODE_ENV=production\n',
  '.dockerignore': '.env\nnode_modules\n',
  'migrate.js': `${CONNECT}const c = new Client(process.env.DATABASE_URL)\nc.connect().then(() => c.query('create table items (name text unique)')).then(() => c.end())\n`,
  'seed.js': `${CONNECT}const c = new Client(process.env.DATABASE_URL)\nc.connect().then(() => c.query("insert into items values ('one')")).then(() => c.end())\n`,
  'items.js': `${CONNECT}module.exports = async () => { const c = new Client(process.env.DATABASE_URL); await c.connect(); try { return (await c.query('select name from items')).rows.map((r) => r.name) } finally { await c.end() } }\n`,
  'server.js': "const items = require('./items')\nrequire('node:http').createServer((q, s) => items().then((i) => s.end(JSON.stringify(i)), () => { s.statusCode = 500; s.end() })).listen(process.env.PORT)\n",
  // The insert would fail on a second run that shared the first one's rows. The address is written out, as some repos' tests do.
  'tests/items.test.js': "const { test } = require('node:test')\nconst assert = require('node:assert')\nconst { Client } = require('pg')\ntest('lists items', async () => { assert.deepEqual(await require('../items')(), ['one']) })\ntest('starts empty', async () => { const c = new Client('postgres://app:app@localhost:5432/app'); await c.connect(); await c.query(\"insert into items values ('two')\"); await c.end() })\n",
}
const BROKEN: Files = { 'items.js': REPO['items.js']!.replace('select name from items', 'select nope from items') }

describe.skipIf(!run)('example settings and an empty Postgres, in real Docker', () => {
  it('passes a change that does nothing', async () => {
    const c = await gate('tests', { 'README.md': 'hello\n' })
    expect(c.status).toBe('pass')
    expect(c.coverage?.note).toBe("ran with .env.example and an empty Postgres; after the repo's own migrations and seed; NEAT made up `AUTH_SECRET`")
  }, 900_000)

  it('fails a broken query', async () => {
    const c = await gate('tests', BROKEN)
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('fail again on a second run')
    // Only the broken one: the second run had a database of its own.
    expect(c.detail).not.toContain('starts empty')
  }, 900_000)

  it('fails a broken migration', async () => {
    expect((await gate('tests', { 'migrate.js': REPO['migrate.js']!.replace('create table', 'create tabel') })).status).toBe('fail')
  }, 900_000)

  it('calls the routes of an app that needs both, and fails one the change breaks', async () => {
    expect((await gate('routes', { 'README.md': 'hello\n' })).status).toBe('pass')
    expect((await gate('routes', BROKEN)).status).toBe('fail')
  }, 1_800_000)

  it('is unknown for an app that stops only at an outside key the change adds, and a fail beside another error', async () => {
    const example = { '.env.example': `${REPO['.env.example']}MAIL_API_KEY=\n` }
    const stop = "if (!process.env.MAIL_API_KEY) throw new Error('MAIL_API_KEY is required')\n"
    const alone = await gate('routes', { ...example, 'server.js': stop + REPO['server.js']! })
    expect(alone).toMatchObject({ status: 'unknown', reason: 'service-exited' })
    expect((await gate('routes', { ...example, 'server.js': `console.error('Error: relation "users" does not exist')\n${stop}${REPO['server.js']}` })).status).toBe('fail')
  }, 1_800_000)

  // The real Prisma: it finds a config file only at the root or in `.config`, and fails without this one.
  it('runs Prisma with a config file in its own folder, for an app on the port its example names', async () => {
    const { 'migrate.js': _m, 'tests/items.test.js': _t, ...rest } = REPO
    const base: Files = {
      ...rest,
      'package.json': JSON.stringify({ name: 'made-up', version: '1.0.0', scripts: { start: 'node server.js' }, dependencies: { pg: '8.13.1', prisma: '7.10.1' } }),
      '.env.example': `${REPO['.env.example']}APP_PORT=3001\n`,
      'server.js': REPO['server.js']!.replace('listen(process.env.PORT)', 'listen(process.env.APP_PORT)'),
      'prisma/schema.prisma': 'datasource db {\n  provider = "postgresql"\n}\nmodel items {\n  name String @id\n}\n',
      'prisma/prisma.config.ts': "import { defineConfig } from 'prisma/config'\nexport default defineConfig({ schema: './schema.prisma', migrations: { path: './migrations', seed: 'node seed.js' }, datasource: { url: process.env.DATABASE_URL } })\n",
      'prisma/migrations/migration_lock.toml': 'provider = "postgresql"\n',
      'prisma/migrations/1_items/migration.sql': 'create table items (name text primary key);\n',
    }
    const c = await gate('routes', { 'README.md': 'hello\n' }, base)
    expect(c.status, c.detail).toBe('pass')
    expect(c.coverage?.note).toContain("after the repo's own migrations and seed")
    expect((await gate('routes', BROKEN, base)).status).toBe('fail')
    expect((await gate('routes', { 'prisma/migrations/2_bad/migration.sql': 'create tabel x (id int);\n' }, base)).status).toBe('fail')
  }, 1_800_000)

  it('leaves nothing behind', () => {
    for (const args of [['ps', '-a', '--format', '{{.Names}}'], ['network', 'ls', '--format', '{{.Name}}']]) {
      expect(spawnSync('docker', args, { encoding: 'utf8' }).stdout.split('\n').filter((n) => /^neat-(?:sandbox|compose)/.test(n))).toEqual([])
    }
  })
})
