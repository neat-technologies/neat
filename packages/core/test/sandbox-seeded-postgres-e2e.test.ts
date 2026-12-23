import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { makeGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import type { GateContext } from '../src/gate-providers.js'
import { sandboxCasesProvider, type SandboxCasesEvidence } from '../src/sandbox/cases-provider.js'

// The seeded Postgres end to end (sandbox-qa.md section 10, neat#2165): one n8n workflow writes a
// row into the run's seeded database, judged as a workflow case on base and on head. Real Docker:
// the pinned n8n and Postgres images, the shared stub, an internal network. Opt in with
// NEAT_DOCKER_E2E=1, since it pulls images and takes about a minute; it skips without Docker.

// vitest.setup.ts points HOME at a sandbox, where the docker CLI finds no plugins and falls back
// to the legacy builder, which can't build the trust layer's `COPY --chmod`. The real user's
// docker config is read from the password database, not HOME.
process.env.DOCKER_CONFIG ??= path.join(os.userInfo().homedir, '.docker')

const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const run = process.env.NEAT_DOCKER_E2E === '1' && dockerUp

const SEED = `
CREATE TABLE items (id serial PRIMARY KEY, name text NOT NULL);
CREATE TABLE orders (id serial PRIMARY KEY, item_id int NOT NULL REFERENCES items (id), note text NOT NULL);
INSERT INTO items (name) VALUES ('seeded-item');
`

/** One workflow: a manual start, an insert that needs the seed's rows, and a check that the row is there. */
function workflow(insert: string, check: string): Record<string, unknown> {
  const pg = (name: string, query: string, x: number) => ({
    id: `node-${x}`,
    name,
    type: 'n8n-nodes-base.postgres',
    typeVersion: 2.6,
    position: [x, 0],
    parameters: { operation: 'executeQuery', query, options: {} },
    credentials: { postgres: { id: 'pgRunDb01', name: 'run database' } },
  })
  return {
    id: 'wfWriteRow01',
    name: 'Write an order row',
    active: false,
    settings: {},
    nodes: [
      { id: 'node-0', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
      pg('Write row', insert, 200),
      // Divides by zero, so errors, when no order row was written.
      pg('Check row', check, 400),
    ],
    connections: {
      Start: { main: [[{ node: 'Write row', type: 'main', index: 0 }]] },
      'Write row': { main: [[{ node: 'Check row', type: 'main', index: 0 }]] },
    },
  }
}

const BASE_INSERT = "INSERT INTO orders (item_id, note) SELECT id, 'from n8n' FROM items WHERE name = 'seeded-item' RETURNING id"
// Head renames a column the seed's table doesn't have.
const HEAD_INSERT = "INSERT INTO orders (item_id, memo) SELECT id, 'from n8n' FROM items WHERE name = 'seeded-item' RETURNING id"

const CHECK = 'SELECT 1 / (SELECT count(*) FROM orders)::int AS written'

async function side(insert: string, seed = true, check = CHECK): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-seeded-e2e-'))
  const put = async (rel: string, body: string) => {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), body)
  }
  await put('workflows/write-row.json', JSON.stringify(workflow(insert, check), null, 2))
  await put('db/seed.sql', SEED)
  await put('.neat/recon.yml', `testData:\n  database: seeded\n${seed ? '  seed: db/seed.sql\n' : ''}`)
  await put('.neat/qa.json', JSON.stringify({ cases: [{ name: 'write an order row', workflow: 'wfWriteRow01', rows: [{ table: 'orders', exactly: 1 }, { table: 'items', exactly: 0 }] }] }))
  return dir
}

describe.skipIf(!run)('a seeded Postgres in a Recon run, base against head (real Docker)', () => {
  let base: string
  let head: string
  let unseeded: string
  let baseGraph: ReturnType<typeof makeGraph>
  let headGraph: ReturnType<typeof makeGraph>

  beforeAll(async () => {
    base = await side(BASE_INSERT)
    head = await side(HEAD_INSERT)
    unseeded = await side(BASE_INSERT, false)
    baseGraph = makeGraph()
    headGraph = makeGraph()
    await extractFromDirectory(baseGraph, base)
    await extractFromDirectory(headGraph, head)
  })
  afterAll(async () => {
    for (const d of [base, head, unseeded]) if (d) await fs.rm(d, { recursive: true, force: true })
  })

  const leftovers = () =>
    ['ps', 'network'].map((k) => spawnSync('docker', [...(k === 'ps' ? ['ps', '-a'] : ['network', 'ls']), '--filter', 'name=neat-', '--format', '{{.Names}}{{.Name}}'], { encoding: 'utf8' }).stdout.trim())

  it('passes on base: the workflow writes a row into the seeded table', async () => {
    const ctx: GateContext = { baseDir: base, headDir: base, baseGraph, headGraph: baseGraph, changedPaths: [] }
    const r = await sandboxCasesProvider().run(ctx)
    expect(r.status, r.detail).toBe('pass')
    expect((r.evidence as SandboxCasesEvidence).cases).toEqual([expect.objectContaining({ name: 'write an order row', status: 'pass' })])
    expect(leftovers()).toEqual(['', ''])
  }, 900_000)

  it('fails on head at the Postgres node: the column it writes is not in the seeded table', async () => {
    const ctx: GateContext = { baseDir: base, headDir: head, baseGraph, headGraph, changedPaths: ['workflows/write-row.json'] }
    const r = await sandboxCasesProvider().run(ctx)
    expect(r.status, r.detail).toBe('fail')
    expect((r.evidence as SandboxCasesEvidence).cases).toEqual([expect.objectContaining({ name: 'write an order row', status: 'fail', detail: 'the workflow errored at Write row; it passes on base', base: { status: 'pass' } })])
    expect(leftovers()).toEqual(['', ''])
  }, 900_000)

  it('fails a head that completes without writing the row: 0 rows, and base writes 1 (neat-infra#488)', async () => {
    const skips = await side('SELECT 1 AS id', true, 'SELECT 1 AS written')
    try {
      const graph = makeGraph()
      await extractFromDirectory(graph, skips)
      const r = await sandboxCasesProvider().run({ baseDir: base, headDir: skips, baseGraph, headGraph: graph, changedPaths: ['workflows/write-row.json'] })
      expect(r.status, r.detail).toBe('fail')
      expect((r.evidence as SandboxCasesEvidence).cases).toEqual([expect.objectContaining({ status: 'fail', detail: '0 rows were written to orders, expected exactly 1; it passes on base', base: { status: 'pass' } })])
    } finally {
      await fs.rm(skips, { recursive: true, force: true })
    }
  }, 900_000)

  it("can't hold a workflow that fails on base against the change: on an empty database both sides fail, so base passes because of the seed", async () => {
    const graph = makeGraph()
    await extractFromDirectory(graph, unseeded)
    const ctx: GateContext = { baseDir: unseeded, headDir: unseeded, baseGraph: graph, headGraph: graph, changedPaths: [] }
    const r = await sandboxCasesProvider().run(ctx)
    expect(r, r.detail).toMatchObject({ status: 'unknown', reason: 'failing-on-base' })
    expect((r.evidence as SandboxCasesEvidence).cases).toEqual([expect.objectContaining({ status: 'unknown', reason: 'failing-on-base', detail: expect.stringContaining('the workflow errored at Write row'), base: { status: 'fail' } })])
    expect(leftovers()).toEqual(['', ''])
  }, 900_000)
})
