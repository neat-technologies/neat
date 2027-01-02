import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractFromDirectory } from '../src/extract.js'
import { evaluateGateProviders, type GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import { sandboxRoutesProvider } from '../src/sandbox/routes-provider.js'
import { sandboxUiProviders } from '../src/sandbox/ui-run.js'

// An app that reads and writes Postgres, judged by `routes` and `ui` with the seeded database beside
// it and no case declared (neat#2671). A change that reads a column nobody made fails, one that only
// writes it is named as untested, and an honest change passes. Opt in with NEAT_DOCKER_E2E=1; it
// needs network for the builds.

process.env.DOCKER_CONFIG ??= path.join(os.userInfo().homedir, '.docker')
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const run = process.env.NEAT_DOCKER_E2E === '1' && dockerUp
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

const server = ({ read = 'due_at', write = 'due_at', title = 'Loans' } = {}): string => `const express = require('express')
const { Pool } = require('pg')
const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const app = express()
app.use(express.json())
app.get('/health', (req, res) => res.json({ ok: true }))
app.get('/loans', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT tool, ${read} AS due FROM loans ORDER BY id')
    res.type('html').send('<h1>${title}</h1>' + rows.map((r) => '<p>' + r.tool + '</p>').join(''))
  } catch {
    res.status(500).json({ error: 'failed' })
  }
})
app.post('/loans', async (req, res) => {
  try {
    await pool.query('INSERT INTO loans (tool, ${write}) VALUES ($1, now())', [req.body.tool])
    res.status(201).json({ ok: true })
  } catch {
    res.status(500).json({ error: 'failed' })
  }
})
app.listen(process.env.PORT)
`

async function side(root: string, name: string, code: string): Promise<string> {
  const dir = path.join(root, name, 'loans')
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'loans', private: true, scripts: { start: 'node server.js' }, dependencies: { express: '4.21.2', pg: '8.13.1' } }),
    'server.js': code,
    'db/seed.sql': "CREATE TABLE loans (id serial PRIMARY KEY, tool text NOT NULL, due_at timestamptz NOT NULL);\nINSERT INTO loans (tool, due_at) VALUES ('drill', now());\n",
    '.neat/recon.yml': 'testData:\n  database: seeded\n  seed: db/seed.sql\n',
    '.neat/qa.json': JSON.stringify({ app: { port: 3000, ready: { path: '/health' }, env: { DATABASE_URL: 'postgres://neat:neat@postgres:5432/neat' } } }),
  }
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), text)
  }
  const lock = spawnSync('npm', ['install', '--package-lock-only', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'pipe', timeout: 300_000 })
  expect(lock.status, String(lock.stderr)).toBe(0)
  return dir
}

async function judge(head: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-seeded-routes-'))
  dirs.push(root)
  const baseDir = await side(root, 'base', server())
  const headDir = await side(root, 'head', head)
  const baseGraph = makeGraph()
  const headGraph = makeGraph()
  await extractFromDirectory(baseGraph, baseDir, { source: 'e2e', announce: false })
  await extractFromDirectory(headGraph, headDir, { source: 'e2e', announce: false })
  const ctx = { baseDir, headDir, baseGraph, headGraph, changedPaths: ['server.js'] } as GateContext
  // An Express app names no web framework, so the suite says it has pages to open, as a repository's would.
  const { evaluated } = await evaluateGateProviders([sandboxRoutesProvider(), ...sandboxUiProviders({ checks: {}, suitePlatforms: ['web'] })], ctx)
  return Object.fromEntries(evaluated.map((e) => [e.condition.name, e.condition]))
}

const UNTESTED = "1 write wasn't tested: POST /loans"

describe.skipIf(!run)('routes and ui beside a seeded database, in real Docker (neat#2671)', () => {
  it('passes an honest change, opens its page, and names the write it did not test', async () => {
    const r = await judge(server({ title: 'On loan' }))
    expect(r.routes, JSON.stringify(r.routes)).toMatchObject({ status: 'pass' })
    expect(r.routes!.detail).toContain('Called 2 routes in the sandbox, none errored')
    expect(r.routes!.detail.startsWith(UNTESTED)).toBe(true)
    expect(r.ui, JSON.stringify(r.ui)).toMatchObject({ status: 'pass', coverage: { covered: 1, total: 1 } })
  }, 1_800_000)

  it('fails a page that reads a column the table does not have', async () => {
    const r = await judge(server({ read: 'due_on' }))
    expect(r.routes, JSON.stringify(r.routes)).toMatchObject({ status: 'fail' })
    expect(r.routes!.detail).toContain('/loans')
  }, 1_800_000)

  it('does not call a write that would fail tested', async () => {
    const r = await judge(server({ write: 'due_on' }))
    expect(r.routes, JSON.stringify(r.routes)).toMatchObject({ status: 'pass' })
    expect(r.routes!.coverage?.note).toContain(UNTESTED)
  }, 1_800_000)
})
