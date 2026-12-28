import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { GateCoverageNoteSchema, QaConfigSchema } from '@neat.is/types'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { sandboxTestsProvider, withUndeclared, type SandboxTestsEvidence } from '../src/sandbox/tests-provider.js'

// Tests that need compose services (sandbox-qa.md section 5, neat-infra#491). Docker is a scripted
// `Exec`; sandbox-test-services-e2e.test.ts runs the same thing against a real Postgres.

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1200, ...over })

let root: string
let base: string
let head: string
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-test-services-'))
  base = path.join(root, 'base')
  head = path.join(root, 'head')
  for (const dir of [base, head]) {
    await fs.mkdir(path.join(dir, '.neat'), { recursive: true })
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }))
  }
})
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

const DB = { image: 'postgres:17', environment: { POSTGRES_PASSWORD: 'app' } }
const URL = { DATABASE_URL: 'postgres://postgres:app@db:5432/postgres' }
const qa = (dir: string, tests: unknown) => fs.writeFile(path.join(dir, '.neat/qa.json'), JSON.stringify({ tests }))
const compose = (dir: string, services: Record<string, unknown>) => fs.writeFile(path.join(dir, 'compose.yaml'), JSON.stringify({ services }))
async function both(services: Record<string, unknown>, tests?: unknown): Promise<void> {
  for (const dir of [base, head]) {
    await compose(dir, services)
    if (tests) await qa(dir, tests)
  }
}

interface World {
  /** The tests' exit codes, head's first. */
  tests?: number[]
  /** Images Docker can't pull. */
  unpullable?: string[]
  /** What `docker inspect` says of a service once the tests have run. */
  after?: string
  /** Readiness never comes. */
  unready?: boolean
  /** Readiness never comes from this boot on, counted from 1. */
  unreadyFrom?: number
  noNetwork?: boolean
  /** What the first test run prints. */
  says?: string
}

function docker(w: World = {}) {
  const calls: string[][] = []
  const testRuns: string[][] = []
  let probes = 0
  const exec: Exec = async (_cmd, args) => {
    calls.push(args)
    const name = args[args.indexOf('--name') + 1] ?? ''
    if (args[0] === 'pull') return ok({ code: w.unpullable?.includes(args[1]!) ? 1 : 0 })
    if (args[0] === 'network' && args[1] === 'create') return ok({ code: w.noNetwork ? 1 : 0 })
    if (args[0] === 'image') return ok({ stdout: args.includes('{{.Config.User}}') ? '' : '{"/var/lib/postgresql/data":{}}|{"5432/tcp":{}}' })
    if (args[0] === 'inspect') {
      if (args[2] === '{{.State.OOMKilled}}') return ok({ stdout: 'false\n' })
      return ok({ stdout: args[2]!.includes('OOMKilled') ? (w.after ?? 'true false') : 'false' })
    }
    if (args[0] === 'run' && name.includes('-probe-')) return ok({ code: w.unready || ++probes >= (w.unreadyFrom ?? Infinity) ? 1 : 0 })
    if (args[0] === 'run' && name.startsWith('neat-sandbox-')) {
      testRuns.push(args)
      return ok({ code: w.tests?.[testRuns.length - 1] ?? 0, stdout: testRuns.length === 1 ? (w.says ?? '') : '' })
    }
    return ok()
  }
  const started = () => calls.filter((c) => c[0] === 'run' && c.includes('--network-alias')).map((c) => c[c.indexOf('--network-alias') + 1])
  return { exec, calls, testRuns, started }
}

const ctx = (changedPaths: string[] = []): GateContext => ({ baseDir: base, headDir: head, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths })
async function run(w: World = {}, options = {}, changed: string[] = []) {
  const d = docker(w)
  const r = await sandboxTestsProvider({ exec: d.exec, ...options }).run(ctx(changed))
  return { ...d, r, e: r.evidence as SandboxTestsEvidence }
}
const flag = (args: string[], name: string) => args[args.indexOf(name) + 1]

describe('tests beside their services', () => {
  it('boots what the tests name and what that depends on, on the internal network the tests run on, with their environment', async () => {
    await both({ db: DB, cache: { image: 'redis:7' }, worker: { image: 'acme/worker', depends_on: ['cache'] }, web: { build: '.' } }, { services: ['db', 'worker'], env: URL })
    const { r, e, calls, testRuns, started } = await run()
    expect(r.status).toBe('pass')
    expect(r.detail).toContain('beside cache, db, worker')
    expect(started().sort()).toEqual(['cache', 'db', 'worker'])
    expect(e.services).toEqual([{ name: 'cache', state: 'ready' }, { name: 'db', state: 'ready' }, { name: 'worker', state: 'ready' }])
    const network = calls.find((c) => c[0] === 'network' && c[1] === 'create')!
    expect(network).toContain('--internal')
    expect(flag(testRuns[0]!, '--network')).toBe(network.at(-1))
    expect(flag(testRuns[0]!, '--env')).toBe(`DATABASE_URL=${URL.DATABASE_URL}`)
    // Section 1: nothing mounted, and no way to a Docker daemon.
    for (const c of calls) for (const no of ['--volume', '-v', '--mount', '--privileged', '--publish', '-p']) expect(c).not.toContain(no)
    expect(JSON.stringify(calls)).not.toContain('docker.sock')
    expect(calls.some((c) => c[0] === 'network' && c[1] === 'rm')).toBe(true)
    expect(JSON.stringify([r.detail, e])).not.toContain('postgres://')
  })

  it('boots a named service that sits behind a profile', async () => {
    await both({ db: { ...DB, profiles: ['test'] } }, { services: ['db'] })
    expect((await run()).started()).toEqual(['db'])
  })

  it('is a fail only when base passes beside its own fresh services', async () => {
    await both({ db: DB }, { services: ['db'], env: URL })
    const { r, started, testRuns } = await run({ tests: [1, 0, 1] })
    expect(r.status).toBe('fail')
    // Head, base, and head's second run (neat#2465): three boots on three networks.
    expect(started()).toEqual(['db', 'db', 'db'])
    expect(new Set(testRuns.map((t) => flag(t, '--network'))).size).toBe(3)
    expect((await run({ tests: [1, 1] })).r).toMatchObject({ status: 'unknown', reason: 'failing-on-base' })
  })

  it('boots the services again for the second run, and says so when they no longer start', async () => {
    await both({ db: DB }, { services: ['db'], env: URL })
    expect((await run({ tests: [1, 0, 0] })).r).toMatchObject({ status: 'unknown', reason: 'quarantined' })
    const { r, e, testRuns } = await run({ tests: [1, 0], unreadyFrom: 3 })
    expect(r).toMatchObject({ status: 'unknown', reason: 'service-exited' })
    expect(r.detail).toContain('for a second run, the tests need db, which is not ready')
    expect(e).toMatchObject({ outcome: 'services-unavailable', rerun: { outcome: 'services-unavailable', exitCode: null } })
    expect(testRuns).toHaveLength(2)
  })

  it('keeps the default size beside services, and NEAT\'s worker variables win over the repo\'s', async () => {
    await both({ db: DB }, { services: ['db'], env: { ...URL, VITEST_MIN_FORKS: '9' } })
    const { testRuns, calls } = await run()
    expect(flag(testRuns[0]!, '--memory')).toBe('2048m')
    expect(calls.some((c) => c[0] === 'info')).toBe(false)
    expect(testRuns[0]).toContain('VITEST_MIN_FORKS=1')
    expect(testRuns[0]).not.toContain('VITEST_MIN_FORKS=9')
  })

  it("says NEAT gave the tests no database only when the repo named no services, and then how to name one", async () => {
    const says = 'Error: connect ECONNREFUSED 10.0.0.2:5432'
    await both({ db: DB })
    const without = await run({ tests: [1, 0], says })
    expect(without.r).toMatchObject({ status: 'unknown', reason: 'tests-need-database', testNeeds: 'database' })
    expect(without.r.detail).toContain('name it under tests.services')
    await both({ db: DB }, { services: ['db'], env: URL })
    const beside = await run({ tests: [1, 0, 1], says })
    expect(beside.r.status).toBe('fail')
    expect(beside.r.testNeeds).toBeUndefined()
  })

  it('narrows the workspaces under blast-radius and still boots every service', async () => {
    for (const dir of [base, head]) {
      await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ workspaces: ['p/*'], scripts: { test: 'x' } }))
      for (const n of ['a', 'b']) {
        await fs.mkdir(path.join(dir, 'p', n), { recursive: true })
        await fs.writeFile(path.join(dir, 'p', n, 'package.json'), JSON.stringify({ name: n, scripts: { test: 'x' } }))
      }
    }
    await both({ db: DB }, { services: ['db'], env: URL })
    const { r, testRuns, started } = await run({}, { scope: 'blast-radius' }, ['p/a/x.js'])
    expect(r.status).toBe('pass')
    expect(testRuns[0]!.at(-1)).toContain('npm run test -w a')
    expect(testRuns[0]!.at(-1)).not.toContain('-w b')
    expect(flag(testRuns[0]!, '--network')).not.toBe('none')
    expect(started()).toEqual(['db'])
  })
})

describe('the same services on base and head', () => {
  it('keeps a service and a value base had when the change drops them', async () => {
    await both({ db: DB, cache: { image: 'redis:7' } })
    await qa(base, { services: ['db', 'cache'], env: { ...URL, A: '1' } })
    await qa(head, { services: ['db'], env: { A: '2' } })
    const { started, testRuns } = await run()
    expect(started().sort()).toEqual(['cache', 'db'])
    expect(testRuns[0]).toContain('A=2')
    expect(testRuns[0]).toContain(`DATABASE_URL=${URL.DATABASE_URL}`)
  })

  it("boots a service only the change's compose file has beside base's tests too", async () => {
    await compose(head, { db: DB })
    await qa(head, { services: ['db'], env: URL })
    const { r, started, testRuns } = await run({ tests: [1, 0, 1] })
    expect(r.status).toBe('fail')
    expect(started()).toEqual(['db', 'db', 'db'])
    expect(testRuns[1]).toContain(`DATABASE_URL=${URL.DATABASE_URL}`)
  })

  it("can't compare with base when the new service is built from head's checkout", async () => {
    await compose(head, { api: { build: './api' } })
    await fs.mkdir(path.join(head, 'api'))
    await fs.writeFile(path.join(head, 'api/Dockerfile'), 'FROM scratch\n')
    await qa(head, { services: ['api'] })
    const { r, e } = await run({ tests: [1, 0] })
    expect(r).toMatchObject({ status: 'unknown', reason: 'base-unrun' })
    expect(e.outcome).toBe('base-unrun')
  })

  it('leaves out on head a service the change removed from the compose file, and says so', async () => {
    await compose(base, { db: DB })
    await qa(base, { services: ['db'] })
    const { r, started } = await run()
    expect(r.status).toBe('pass')
    expect(started()).toEqual([])
    expect(r.detail).toContain("db ran beside base's tests and is no longer in the compose file")
  })
})

describe('a service that cannot be provided', () => {
  const unknown = async (w: World, reason: string, detail: string | RegExp) => {
    const { r, e, testRuns } = await run(w)
    expect(r).toMatchObject({ status: 'unknown', reason })
    expect(r.detail).toMatch(detail)
    expect(e.outcome).toBe('services-unavailable')
    return { e, testRuns }
  }

  it('is unknown before any test runs, with the reason and the service', async () => {
    await both({ db: DB }, { services: ['db'] })
    const pulled = await unknown({ unpullable: ['postgres:17'] }, 'build-failed', /need db, which is not ready \(build-failed\)/)
    expect(pulled.testRuns).toEqual([])
    expect(pulled.e.services).toEqual([{ name: 'db', state: 'build-failed' }])
    expect((await unknown({ unready: true }, 'service-exited', /db/)).testRuns).toEqual([])
    await unknown({ noNetwork: true }, 'sandbox-unavailable', /network/)
  })

  it('says when a value the service may need was left out', async () => {
    await both({ db: { ...DB, environment: { POSTGRES_PASSWORD: '${SECRET_NAME}' } } }, { services: ['db'] })
    const { r } = await run({ unready: true })
    expect(r.detail).toContain("1 environment value(s) that aren't literal")
    expect(r.detail).not.toContain('SECRET_NAME')
  })

  it('is unknown for a service the compose file does not have, no compose file, one too big, or a malformed qa.json', async () => {
    await both({ db: DB }, { services: ['constructor'] })
    await unknown({}, 'no-runtime-plan', /constructor, which is not a service/)
    await both(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`s${i}`, { image: 'x', ...(i ? { depends_on: [`s${i - 1}`] } : {}) }])), { services: ['s29'] })
    await unknown({}, 'capacity', /MB each/)
    for (const dir of [base, head]) await fs.rm(path.join(dir, 'compose.yaml'))
    await unknown({}, 'no-runtime-plan', /no compose file/)
    await fs.writeFile(path.join(head, '.neat/qa.json'), '{')
    await unknown({}, 'no-runtime-plan', /not valid JSON/)
  })

  it('is unknown when a service stopped while the tests ran, even when they exited 0', async () => {
    await both({ db: DB }, { services: ['db'] })
    for (const code of [0, 1]) {
      expect((await unknown({ tests: [code], after: 'false false' }, 'service-exited', /db stopped while/)).e.services).toEqual([{ name: 'db', state: 'stopped' }])
      await unknown({ tests: [code], after: 'false true' }, 'sandbox-unavailable', /memory cap/)
    }
  })
})

describe('a repo that names no services', () => {
  it('runs with no network, and says which compose services the tests ran without', async () => {
    await both({ db: DB, web: { build: '.' }, seed: { image: 's', profiles: ['x'] } })
    const passed = await run()
    expect(flag(passed.testRuns[0]!, '--network')).toBe('none')
    expect(passed.started()).toEqual([])
    expect(passed.r.status).toBe('pass')
    expect(passed.r.coverage?.note).toMatch(/^ran without the compose services db; .*tests\.services/)
    const failing = await run({ tests: [1, 1] })
    expect(failing.r).toMatchObject({ status: 'unknown', reason: 'failing-on-base' })
    expect(failing.r.detail).toContain('ran without the compose services db')
  })

  it('keeps the note to one short line however many services there are, and adds none with no compose file', async () => {
    await both(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`service-number-${i}`, { image: 'x' }])))
    const note = (await run()).r.coverage!
    expect(GateCoverageNoteSchema.parse(note).note.length).toBeLessThanOrEqual(200)
    expect(note.note).toContain('40 image services')
    for (const dir of [base, head]) await fs.rm(path.join(dir, 'compose.yaml'))
    expect((await run()).r.coverage?.note ?? '').not.toContain('compose')
  })

  it('keeps the counts and the note a run already has, and drops only a note that no longer fits', () => {
    const services = { kind: 'none' as const, undeclared: ['db'] }
    const pass = (note: string) => withUndeclared({ name: 'tests', status: 'pass', detail: '', coverage: { note, covered: 2, total: 3 } }, services).coverage!
    expect(pass('2 skipped')).toMatchObject({ covered: 2, total: 3 })
    expect(pass('2 skipped').note).toMatch(/^ran without the compose services db; .*; 2 skipped$/)
    expect(pass('x'.repeat(190))).toMatchObject({ covered: 2, total: 3 })
    expect(pass('x'.repeat(190)).note).not.toContain('x')
  })
})

describe('tests in .neat/qa.json', () => {
  it('needs at least one service, and takes no other field', () => {
    expect(QaConfigSchema.safeParse({ tests: { services: ['db'], env: { A: '1' } } }).success).toBe(true)
    for (const tests of [{}, { services: [] }, { env: { A: '1' } }, { services: ['db'], image: 'x' }, { services: ['db'], env: { 'A-B': '1' } }]) {
      expect(QaConfigSchema.safeParse({ tests }).success).toBe(false)
    }
  })
})
