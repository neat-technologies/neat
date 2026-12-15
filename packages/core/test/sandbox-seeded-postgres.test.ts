import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { GATE_UNKNOWN_REASON_SIDE, GateUnknownReasonSchema } from '@neat.is/types'
import type { ComposeService } from '../src/extract/shared.js'
import { isImageReference, planComposeBoot } from '../src/sandbox/compose-plan.js'
import { serviceRunArgs } from '../src/sandbox/compose-boot.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { parseReconSuite, resolveReconSuite } from '../src/sandbox/recon-suite.js'
import { isCovered, N8N_PLACEHOLDER, placeholderCredentials } from '../src/sandbox/n8n-plan.js'
import {
  isOfficialPostgres,
  loadSeed,
  n8nPostgresCredential,
  POSTGRES_IMAGE,
  POSTGRES_SERVICE,
  readSeededDatabase,
  SEED_MAX_BYTES,
  SEEDED_DB,
  seedArgs,
  seededPostgresService,
  startSeededPostgres,
  topologyDatabase,
} from '../src/sandbox/seeded-postgres.js'

// The seeded Postgres of a Recon run (sandbox-qa.md section 10, neat#2165): what base's suite
// asks for, the service it boots as, where a compose topology's database comes from, how the seed
// goes in, and what the n8n instance gets. Docker is faked here; the e2e runs it for real.

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true })
})

async function checkout(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-seeded-'))
  dirs.push(dir)
  for (const [rel, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), body)
  }
  return dir
}

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1, ...over })

describe('the suite key', () => {
  it('takes a repo-relative .sql path, only with database: seeded', () => {
    expect(parseReconSuite('testData:\n  database: seeded\n  seed: db/seed.sql\n')).toMatchObject({ ok: true })
    expect(parseReconSuite('testData:\n  database: seeded\n')).toMatchObject({ ok: true })
    expect(parseReconSuite('testData:\n  database: branch\n  seed: db/seed.sql\n')).toMatchObject({ ok: false })
    expect(parseReconSuite('testData:\n  seed: db/seed.sql\n')).toMatchObject({ ok: false })
  })

  it('refuses a path that leaves the checkout, is absolute, or is not .sql', () => {
    for (const bad of ['../seed.sql', 'db/../../seed.sql', '/etc/seed.sql', 'db/./seed.sql', 'seed.txt', 'db/seed.sql; drop', 'db seed.sql', '.sql']) {
      expect(parseReconSuite(`testData:\n  database: seeded\n  seed: "${bad}"\n`).ok, bad).toBe(false)
    }
  })

  it('reads the seed from base only', () => {
    const preset = { budgets: { minutes: 30, fixAttempts: 3 }, personas: [], platforms: [] }
    const base = parseReconSuite('testData:\n  database: seeded\n  seed: db/base.sql\n')
    const head = parseReconSuite('testData:\n  database: seeded\n  seed: db/head.sql\n')
    expect(resolveReconSuite({ preset, base, head }).suite.testData).toEqual({ accounts: [], seeds: [], database: 'seeded', seed: 'db/base.sql' })
    const noBase = resolveReconSuite({ preset, base: { ok: true, suite: {}, present: false }, head })
    expect(noBase.suite.testData.seed).toBeUndefined()
  })

  it('adds test-data-unavailable as a reason on NEAT side', () => {
    expect(GateUnknownReasonSchema.options).toContain('test-data-unavailable')
    expect(GATE_UNKNOWN_REASON_SIDE['test-data-unavailable']).toBe('neat')
  })
})

describe('readSeededDatabase', () => {
  it('is no database without a suite, or with another database kind', async () => {
    expect(await readSeededDatabase(await checkout({}))).toEqual({ ok: true, seed: null })
    expect(await readSeededDatabase(await checkout({ '.neat/recon.yml': 'testData:\n  database: branch\n' }))).toEqual({ ok: true, seed: null })
  })

  it('is no database when base suite is malformed: it loosens nothing', async () => {
    expect(await readSeededDatabase(await checkout({ '.neat/recon.yml': 'testData: [\n' }))).toEqual({ ok: true, seed: null })
  })

  it('is an empty database when seeded names no seed', async () => {
    expect(await readSeededDatabase(await checkout({ '.neat/recon.yml': 'testData:\n  database: seeded\n' }))).toEqual({ ok: true, seed: { sql: '' } })
  })

  it("reads the seed file's SQL from the checkout", async () => {
    const dir = await checkout({ '.neat/recon.yml': 'testData:\n  database: seeded\n  seed: db/seed.sql\n', 'db/seed.sql': 'CREATE TABLE t (id int);\n' })
    expect(await readSeededDatabase(dir)).toEqual({ ok: true, seed: { sql: 'CREATE TABLE t (id int);\n', file: 'db/seed.sql' } })
  })

  it('refuses a missing file, a directory, a symbolic link, a linked parent that leads out, and an oversized file, naming only the path', async () => {
    const suite = '.neat/recon.yml'
    const yml = 'testData:\n  database: seeded\n  seed: db/seed.sql\n'
    const missing = await checkout({ [suite]: yml })
    expect(await readSeededDatabase(missing)).toMatchObject({ ok: false, detail: expect.stringContaining('missing') })

    const directory = await checkout({ [suite]: yml, 'db/seed.sql/x': '' })
    expect(await readSeededDatabase(directory)).toMatchObject({ ok: false, detail: expect.stringContaining('not a regular file') })

    const outside = await checkout({ 'secret.sql': 'SELECT 1;' })
    const linked = await checkout({ [suite]: yml })
    await fs.mkdir(path.join(linked, 'db'))
    await fs.symlink(path.join(outside, 'secret.sql'), path.join(linked, 'db', 'seed.sql'))
    expect(await readSeededDatabase(linked)).toMatchObject({ ok: false })

    const parent = await checkout({ [suite]: yml })
    await fs.mkdir(path.join(outside, 'db'))
    await fs.writeFile(path.join(outside, 'db', 'seed.sql'), 'SELECT 1;')
    await fs.symlink(path.join(outside, 'db'), path.join(parent, 'db'))
    const viaParent = await readSeededDatabase(parent)
    expect(viaParent).toMatchObject({ ok: false, detail: expect.stringContaining('outside the checkout') })

    const big = await checkout({ [suite]: yml, 'db/seed.sql': 'x'.repeat(SEED_MAX_BYTES + 1) })
    const tooBig = await readSeededDatabase(big)
    expect(tooBig).toMatchObject({ ok: false, detail: expect.stringContaining('over') })
    expect(JSON.stringify(tooBig)).not.toContain('xxxx')
  })
})

describe("NEAT's Postgres as a section 7 service", () => {
  it('is pinned by digest', () => {
    expect(POSTGRES_IMAGE).toMatch(/^postgres:[\w.-]+@sha256:[a-f0-9]{64}$/)
    expect(isImageReference(POSTGRES_IMAGE)).toBe(true)
  })

  it('plans as one service under the alias postgres, on 5432, with the fixed literal credentials', () => {
    const plan = planComposeBoot({ services: { [POSTGRES_SERVICE]: seededPostgresService() } })
    if (!plan.ok) throw new Error(plan.detail)
    const [db] = plan.services
    expect(db).toMatchObject({ name: 'postgres', source: { image: POSTGRES_IMAGE }, aliases: ['postgres'], expose: [5432] })
    expect(db!.env).toEqual({ POSTGRES_USER: SEEDED_DB.user, POSTGRES_PASSWORD: SEEDED_DB.password, POSTGRES_DB: SEEDED_DB.database })
    expect(plan.dropped).toEqual({})
    expect(plan.envDropped).toBe(0)
  })

  it('runs under section 1: internal network by alias, unprivileged with a tmpfs data dir, nothing mounted or published', () => {
    const plan = planComposeBoot({ services: { [POSTGRES_SERVICE]: seededPostgresService() } })
    if (!plan.ok) throw new Error(plan.detail)
    const args = serviceRunArgs({ service: plan.services[0]!, image: POSTGRES_IMAGE, name: 'n', network: 'neat-net-x', user: '65534:65534', tmpfs: ['/var/lib/postgresql/data'], id: 'x', limits: { pids: 512 } })
    expect(args).toEqual(expect.arrayContaining(['--network', 'neat-net-x', '--network-alias', 'postgres', '--user', '65534:65534', '--tmpfs', '/var/lib/postgresql/data:uid=65534,gid=65534', '--cap-drop', 'ALL']))
    for (const flag of ['-p', '--publish', '-v', '--volume', '--mount', '--env-file', '-P']) expect(args).not.toContain(flag)
  })
})

describe("a compose topology's database", () => {
  it("is the topology's own official Postgres, seeded as its own user into its own database", () => {
    const services: Record<string, ComposeService> = { api: { build: '.' }, db: { image: 'postgres:16', environment: { POSTGRES_USER: 'shop', POSTGRES_DB: 'orders', POSTGRES_PASSWORD: 'x' } } }
    const plan = planComposeBoot({ services })
    if (!plan.ok) throw new Error(plan.detail)
    const db = topologyDatabase(services, plan.services)
    expect(db).toMatchObject({ ok: true, service: 'db', target: { user: 'shop', database: 'orders' } })
    expect(db.ok && Object.keys(db.services)).toEqual(['api', 'db'])
  })

  it("defaults to the image's postgres user and database", () => {
    const services: Record<string, ComposeService> = { db: { image: 'docker.io/library/postgres:15-alpine' } }
    expect(topologyDatabase(services, [])).toMatchObject({ ok: true, service: 'db', target: { user: 'postgres', database: 'postgres' } })
  })

  it("adds NEAT's as postgres when the topology has none, and refuses a postgres name it can't take", () => {
    const added = topologyDatabase({ api: { build: '.' }, cache: { image: 'redis:7' } })
    expect(added).toMatchObject({ ok: true, service: 'postgres', target: { user: 'neat', database: 'neat' } })
    expect(added.ok && added.services['postgres']!.image).toBe(POSTGRES_IMAGE)
    expect(topologyDatabase({ postgres: { image: 'bitnami/postgresql:16' } })).toMatchObject({ ok: false })
  })

  it('knows the official image in its spellings, and nothing else', () => {
    for (const i of ['postgres', 'postgres:16', 'library/postgres:15', 'docker.io/library/postgres@sha256:' + 'a'.repeat(64), 'index.docker.io/postgres:13']) expect(isOfficialPostgres(i), i).toBe(true)
    for (const i of ['postgresql', 'bitnami/postgresql', 'ghcr.io/x/postgres', 'postgres-exporter', 'supabase/postgres:15']) expect(isOfficialPostgres(i), i).toBe(false)
  })
})

describe('loading the seed', () => {
  it('runs psql in the container with the SQL on stdin, one transaction, stopping at the first error', async () => {
    expect(seedArgs('c', { user: 'neat', database: 'neat' })).toEqual(['exec', '-i', 'c', 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '--single-transaction', '-U', 'neat', '-d', 'neat', '-f', '-'])
    const calls: Array<{ args: string[]; input?: string }> = []
    const exec: Exec = async (_c, args, o) => {
      calls.push({ args, ...(o.input !== undefined ? { input: o.input } : {}) })
      return ok()
    }
    expect(await loadSeed(exec, 'c', { user: 'neat', database: 'neat' }, 'INSERT INTO t VALUES (1);')).toBe(true)
    expect(calls[0]!.input).toBe('INSERT INTO t VALUES (1);')
    expect(calls[0]!.args.join(' ')).not.toContain('INSERT')
  })

  it('loads nothing for an empty seed, and is false when psql fails or runs out of time', async () => {
    let n = 0
    const count: Exec = async () => (n++, ok())
    expect(await loadSeed(count, 'c', { user: 'u', database: 'd' }, '  \n')).toBe(true)
    expect(n).toBe(0)
    expect(await loadSeed(async () => ok({ code: 3 }), 'c', { user: 'u', database: 'd' }, 'bad;')).toBe(false)
    expect(await loadSeed(async () => ok({ timedOut: true }), 'c', { user: 'u', database: 'd' }, 'slow;')).toBe(false)
  })
})

describe('startSeededPostgres', () => {
  const fakeDocker = (opts: { probe?: number; seed?: number }) => {
    const calls: string[][] = []
    const exec: Exec = async (_c, args) => {
      calls.push(args)
      if (args[0] === 'image' && args.includes('{{.Config.User}}')) return ok({ stdout: '\n' })
      if (args[0] === 'image' && args[1] === 'inspect') return ok({ stdout: '{"/var/lib/postgresql/data":{}}|{"5432/tcp":{}}\n' })
      if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
      if (args[0] === 'run' && args[1] === '--rm') return ok({ code: opts.probe ?? 0 })
      if (args[0] === 'exec') return ok({ code: opts.seed ?? 0 })
      return ok()
    }
    return { exec, calls }
  }

  it('pulls the pinned image, boots it on the run network, waits for 5432, then seeds', async () => {
    const dir = await checkout({})
    const { exec, calls } = fakeDocker({})
    const db = await startSeededPostgres({ exec, network: 'neat-net-r', checkout: dir, sql: 'CREATE TABLE t (id int);' })
    expect(db.ok).toBe(true)
    expect(calls.some((c) => c[0] === 'pull' && c[1] === POSTGRES_IMAGE)).toBe(true)
    const run = calls.find((c) => c[0] === 'run' && c[1] === '--detach')!
    expect(run).toEqual(expect.arrayContaining(['--network', 'neat-net-r', '--network-alias', 'postgres', '--user', '65534:65534']))
    const probe = calls.findIndex((c) => c[0] === 'run' && c[1] === '--rm')
    const seed = calls.findIndex((c) => c[0] === 'exec')
    expect(calls[probe]!.slice(-3, -1)).toEqual(['postgres', '5432'])
    expect(seed).toBeGreaterThan(probe)
    calls.length = 0
    await db.teardown()
    expect(calls.some((c) => c[0] === 'rm')).toBe(true)
    // The network is the caller's, so the database's teardown leaves it.
    expect(calls.some((c) => c[0] === 'network' && c[1] === 'rm')).toBe(false)
  })

  it("is unavailable when it isn't ready or the seed doesn't load, and still tears down", async () => {
    const dir = await checkout({})
    const notReady = fakeDocker({ probe: 1 })
    const r1 = await startSeededPostgres({ exec: notReady.exec, network: 'n', checkout: dir, sql: 'x;' })
    expect(r1).toMatchObject({ ok: false, detail: expect.stringContaining('did not become ready') })
    expect(notReady.calls.some((c) => c[0] === 'exec')).toBe(false)
    await r1.teardown()

    const badSeed = fakeDocker({ seed: 3 })
    const r2 = await startSeededPostgres({ exec: badSeed.exec, network: 'n', checkout: dir, sql: 'bad;' })
    expect(r2).toMatchObject({ ok: false, detail: "the seed didn't load into the run's database" })
    badSeed.calls.length = 0
    await r2.teardown()
    expect(badSeed.calls.some((c) => c[0] === 'rm')).toBe(true)
  })
})

describe('n8n against the seeded database', () => {
  const pg = { name: 'Write row', type: 'n8n-nodes-base.postgres', credentials: { postgres: { id: 'pg1' } } }
  const slack = { name: 'Post', type: 'n8n-nodes-base.slack', credentials: { slackApi: { id: 's1' } } }

  it('covers a Postgres node only when the run has a seeded database', () => {
    expect(isCovered(pg, undefined, new Set())).toBe(false)
    expect(isCovered(pg, { hosts: [], unknown: true }, new Set(), { database: true })).toBe(true)
  })

  it("writes a postgres credential with the run database's connection, and every other credential as placeholders", () => {
    const creds = placeholderCredentials([pg, slack], { postgres: n8nPostgresCredential() })
    expect(creds.find((c) => c.id === 'pg1')!.data).toMatchObject({ host: 'postgres', port: 5432, database: 'neat', user: 'neat', password: 'neat', ssl: 'disable' })
    expect(creds.find((c) => c.id === 's1')!.data.accessToken).toBe(N8N_PLACEHOLDER)
    // Without a seeded database the postgres credential stays a placeholder.
    expect(placeholderCredentials([pg]).find((c) => c.id === 'pg1')!.data.host).toBeUndefined()
  })
})
