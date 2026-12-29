import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractFromDirectory } from '../src/extract.js'
import { evaluateGateProviders } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import { reconOracleProviders } from '../src/sandbox/recon-oracle-run.js'

// One old error in a service must not hide a new one on another route (neat#2543): a real Express app
// that turns every error into a 200, so no check but `recon-errors` can see the break, run through the real
// sandbox with real otel-node spans. Opt in with NEAT_DOCKER_E2E=1; the image builds need network.
const run = process.env.NEAT_DOCKER_E2E === '1' && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

const app = (orders: string, tail = ''): string =>
  [
    "const express = require('express')",
    'const app = express()',
    "app.get('/', (req, res) => res.json({ ok: true }))",
    `app.get('/orders', (req, res) => { ${orders} })`,
    `app.get('/legacy', (req, res) => { throw new Error('old') })`,
    'app.use((err, req, res, next) => res.status(200).json({ ok: false }))',
    "app.listen(3000, '0.0.0.0')",
    tail,
  ].join('\n')

// `/archive` and `/legacy` ask a database the sandbox doesn't have, and cope. Two of them, since a driver's first
// connection names another place in the code than its later ones, and that place is part of an error's key.
const store = (orders: string): string =>
  [
    "const express = require('express')",
    "const { Pool } = require('pg')",
    "const pool = new Pool({ host: 'orders-db', port: 5432, user: 'app', database: 'app', connectionTimeoutMillis: 3000 })",
    'const app = express()',
    "const rows = () => pool.query('select 1').then((r) => r.rows, () => [])",
    `app.get('/orders', async (req, res) => { ${orders} })`,
    "app.get('/archive', async (req, res) => res.json(await rows()))",
    "app.get('/legacy', async (req, res) => res.json(await rows()))",
    "app.listen(3000, '0.0.0.0')",
  ].join('\n')

async function side(server: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-errors-e2e-'))
  dirs.push(dir)
  await fs.mkdir(path.join(dir, '.neat'))
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'web', version: '1.0.0', scripts: { start: 'node server.js' }, dependencies: { express: '4.21.2', pg: '8.13.1' } }))
  await fs.writeFile(path.join(dir, '.neat', 'qa.json'), JSON.stringify({ app: { start: 'node server.js', port: 3000 } }))
  await fs.writeFile(path.join(dir, 'server.js'), server)
  const graph = makeGraph()
  await extractFromDirectory(graph, dir)
  return { dir, graph }
}

async function errors(baseServer: string, headServer: string) {
  const [base, head] = [await side(baseServer), await side(headServer)]
  const { evaluated } = await evaluateGateProviders(reconOracleProviders(), { baseDir: base.dir, headDir: head.dir, baseGraph: base.graph, headGraph: head.graph, changedPaths: ['server.js'] })
  const c = evaluated.find((e) => e.condition.name === 'recon-errors')!.condition
  console.log(`  ${c.status}${c.reason ? ` (${c.reason})` : ''}: ${c.detail}`)
  return c
}

const OK = 'res.json([{ id: 1 }])'

describe.runIf(run)('an old error on one route, in the real sandbox (neat#2543)', () => {
  it('does not hide a new one on another', async () => {
    const c = await errors(app(OK), app('res.json(req.session.orders)'))
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('(GET /orders)')
    expect(c.detail).not.toContain('/legacy')
  }, 900_000)

  it("doesn't hold a second use of a database the sandbox lacks against the change", async () => {
    const c = await errors(store('res.json([])'), store('res.json(await rows())'))
    expect(c.status).toBe('pass')
    expect(c.coverage?.note).toBe('head failed to reach on GET /orders what base failed to reach elsewhere')
  }, 900_000)

  it('leaves a change that does nothing alone', async () => {
    const c = await errors(app(OK), app(OK, '// nothing'))
    expect(c.status).toBe('pass')
    expect(c.coverage).toBeUndefined()
  }, 900_000)
})
