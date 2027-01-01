import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { makeGraph } from '../src/graph.js'
import { spawnExec, type Exec } from '../src/sandbox/docker.js'
import { POSTGRES_IMAGE } from '../src/sandbox/seeded-postgres.js'
import { sandboxTestsProvider, type SandboxTestsEvidence } from '../src/sandbox/tests-provider.js'

// A repo whose own tests need Postgres, end to end (sandbox-qa.md section 5, neat-infra#491), in
// real Docker with the pinned Postgres image. Opt in with NEAT_DOCKER_E2E=1; it skips without Docker.

process.env.DOCKER_CONFIG ??= path.join(os.userInfo().homedir, '.docker')
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const run = process.env.NEAT_DOCKER_E2E === '1' && dockerUp

// Enough of the Postgres protocol for a simple query with trust auth, so the repo installs nothing.
const PG = `
const net = require('node:net')
const cstr = (s) => Buffer.from(s + '\\0')
const framed = (type, body) => { const n = Buffer.alloc(4); n.writeInt32BE(body.length + 4); return Buffer.concat([Buffer.from(type), n, body]) }
module.exports = (sql) => new Promise((resolve, reject) => {
  const u = new URL(process.env.DATABASE_URL)
  const s = net.connect({ host: u.hostname, port: Number(u.port) })
  let buf = Buffer.alloc(0), sent = false
  const rows = []
  s.on('error', reject)
  s.on('close', () => resolve(rows))
  s.on('connect', () => { const v = Buffer.alloc(4); v.writeInt32BE(196608); s.write(framed('', Buffer.concat([v, cstr('user'), cstr(u.username), cstr('database'), cstr(u.pathname.slice(1)), Buffer.from('\\0')]))) })
  s.on('data', (d) => {
    buf = Buffer.concat([buf, d])
    while (buf.length >= 5 && buf.length >= 1 + buf.readInt32BE(1)) {
      const end = 1 + buf.readInt32BE(1), type = String.fromCharCode(buf[0]), body = buf.subarray(5, end)
      buf = buf.subarray(end)
      if (type === 'E') { s.destroy(); return reject(new Error('query failed')) }
      if (type === 'D') { const n = body.readInt32BE(2); rows.push(body.subarray(6, 6 + n).toString()) }
      if (type === 'Z') { if (sent) return s.end(); sent = true; s.write(framed('Q', cstr(sql))) }
    }
  })
})
`
const total = (sql: string) => `const q = require('./pg')\nmodule.exports = async () => { await q('CREATE TABLE IF NOT EXISTS orders (cents int)'); await q('TRUNCATE orders'); await q('INSERT INTO orders VALUES (100), (250)'); return (await q('${sql}'))[0] }\n`
const GOOD = total('SELECT sum(cents) FROM orders')
const REGRESSED = total('SELECT max(cents) FROM orders')
const TEST = `const t = require('node:test'), a = require('node:assert')\nt('totals the orders', async () => a.equal(await require('./total')(), '350'))\n`
const DB = { image: POSTGRES_IMAGE, environment: { POSTGRES_USER: 'app', POSTGRES_DB: 'app', POSTGRES_HOST_AUTH_METHOD: 'trust' } }

let root: string
let base: string
let head: string
const put = async (dir: string, files: Record<string, string>): Promise<void> => {
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await fs.writeFile(path.join(dir, name), body)
  }
}
const repo = (over: Record<string, string> = {}): Record<string, string> => ({
  'package.json': JSON.stringify({ name: 'orders', version: '1.0.0', scripts: { test: 'node --test' } }),
  'pg.js': PG,
  'total.js': GOOD,
  'total.test.js': TEST,
  'compose.yaml': JSON.stringify({ services: { db: DB } }),
  '.neat/qa.json': JSON.stringify({ tests: { services: ['db'], env: { DATABASE_URL: 'postgres://app@db:5432/app' } } }),
  ...over,
})
const judge = async (onHead: Record<string, string>, onBase = repo()) => {
  await put(base, onBase)
  await put(head, onHead)
  const r = await sandboxTestsProvider({ exec }).run({ baseDir: base, headDir: head, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] })
  return { r, e: r.evidence as SandboxTestsEvidence }
}
// What this run made, by label and network name, so another run on the same Docker doesn't count.
const made = new Set<string>()
const exec: Exec = (cmd, args, opts) => {
  for (const a of args) if (/^neat-(sandbox=|compose-net-)[0-9a-f]{12}$/.test(a)) made.add(a)
  return spawnExec(cmd, args, opts)
}
const left = (): string =>
  [...made]
    .flatMap((m) => (m.includes('=') ? [['ps', '-aq', '--filter', `label=${m}`], ['images', '-aq', '--filter', `label=${m}`]] : [['network', 'ls', '-q', '--filter', `name=${m}`]]))
    .map((args) => spawnSync('docker', args).stdout.toString())
    .join('')

describe.runIf(run)('tests that need Postgres, in real Docker', () => {
  beforeEach(async () => {
    made.clear()
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-test-services-e2e-'))
    base = path.join(root, 'base')
    head = path.join(root, 'head')
  })
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
    expect(made.size).toBeGreaterThan(0)
    expect(left()).toBe('')
  })

  it('pass beside a real Postgres', async () => {
    const { r, e } = await judge(repo())
    expect(r).toMatchObject({ status: 'pass' })
    expect(e).toMatchObject({ outcome: 'passed', services: [{ name: 'db', state: 'ready' }] })
  }, 300_000)

  it('fail on a seeded regression that base does not have', async () => {
    const { r, e } = await judge(repo({ 'total.js': REGRESSED }))
    expect(r).toMatchObject({ status: 'fail' })
    expect(e).toMatchObject({ outcome: 'failed', base: { outcome: 'passed' } })
  }, 300_000)

  it('are unknown when Postgres cannot start, and when its image cannot be pulled', async () => {
    const noAuth = { image: POSTGRES_IMAGE, environment: { POSTGRES_USER: 'app', POSTGRES_PASSWORD: '${DB_PASSWORD}' } }
    const exits = await judge(repo({ 'compose.yaml': JSON.stringify({ services: { db: noAuth } }) }))
    // The official image also prints a refused chmod as the user NEAT forces, so section 3's rule reads the exit as NEAT's side.
    expect(exits.r).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect(exits.r.detail).toContain("aren't literal")
    const missing = await judge(repo({ 'compose.yaml': JSON.stringify({ services: { db: { image: 'neat-no-such-image:1' } } }) }))
    expect(missing.r).toMatchObject({ status: 'unknown', reason: 'build-failed' })
  }, 300_000)

  it('are unknown, not a pass, when Postgres goes away under a suite that exits 0', async () => {
    const kills = `const t = require('node:test')\nt('swallows it', async () => { await require('./pg')("COPY (SELECT 1) TO PROGRAM 'kill -INT 1'").catch(() => {}); await new Promise((r) => setTimeout(r, 3000)) })\n`
    const { r, e } = await judge(repo({ 'total.test.js': kills }))
    expect(r).toMatchObject({ status: 'unknown', reason: 'service-exited' })
    expect(e.services).toEqual([{ name: 'db', state: 'stopped' }])
  }, 300_000)

  it('are already failing, never a pass, when the repo does not name the service, and the detail says what to name', async () => {
    const files = repo()
    delete files['.neat/qa.json']
    const { r } = await judge(files, files)
    expect(r).toMatchObject({ status: 'unknown', reason: 'failing-on-base' })
    expect(r.detail).toContain('tests.services')
  }, 300_000)
})
