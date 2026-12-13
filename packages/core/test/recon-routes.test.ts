import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SpawnOptions } from 'node:child_process'
import type { GateRunRecord, ReconSubject } from '@neat.is/types'
import { makeGraph } from '../src/graph.js'
import { buildApi } from '../src/api.js'
import { Projects, pathsForProject } from '../src/projects.js'
import { appendGateRun, resetGateRunCounts } from '../src/gate-runs.js'
import { LocalReconRunner, type SpawnFn } from '../src/recon-local.js'

// The Recon run, verdict, subject and suite routes (rest-api.md, neat#1991). The process the
// daemon would spawn is a fake here; the arguments it is handed are what's asserted.

const TOKEN = 'r'.repeat(40)
const SHA = 'a'.repeat(40)
const DIGEST = 'd'.repeat(64)
const SUBJECT: ReconSubject = { owner: 'acme', name: 'shop', commit: SHA, clean: false, pushed: true, subjectDigest: DIGEST }

let dir: string
let checkout: string
let ledger: string

class FakeChild extends EventEmitter {
  pid = 4242
  unref() {}
}

function harness(opts: { publicRead?: boolean; scanPath?: boolean; subject?: ReconSubject; recordOnExit?: boolean } = {}) {
  const spawned: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = []
  const children: FakeChild[] = []
  const killed: string[] = []
  const spawn: SpawnFn = (command, args, options) => {
    spawned.push({ command, args, options })
    const child = new FakeChild()
    children.push(child)
    return child as never
  }
  const runner = new LocalReconRunner({
    spawn,
    cliEntry: '/opt/neat/dist/cli.cjs',
    readSubject: async () => opts.subject ?? SUBJECT,
    kill: (pid, sig) => killed.push(`${pid} ${sig}`),
    newId: (() => {
      let n = 0
      return () => (n++).toString(16).padStart(16, '0')
    })(),
  })
  const registry = new Projects()
  const paths = { ...pathsForProject('shop', path.join(dir, 'neat-out')), gateRunsPath: ledger }
  registry.set('shop', { graph: makeGraph(), paths, ...(opts.scanPath === false ? {} : { scanPath: checkout }) })
  const app = buildApi({ projects: registry, authToken: TOKEN, publicRead: opts.publicRead === true, graphCommit: null, reconRunner: runner })
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown) =>
    (await app).inject({ method, url: `/projects/shop${url}`, headers: { authorization: `Bearer ${TOKEN}` }, ...(payload !== undefined ? { payload: payload as object } : {}) })
  return { app, call, spawned, children, killed }
}

const record = (over: Partial<GateRunRecord> = {}): GateRunRecord => ({
  verdict: { conditions: [{ name: 'routes', status: 'pass', detail: 'ok' }], findings: [], passed: true },
  computedAt: '2026-12-13T10:00:00.000Z',
  subject: { owner: 'acme', name: 'shop', commit: SHA, subjectDigest: DIGEST, scope: 'full' },
  ...over,
})

beforeEach(async () => {
  resetGateRunCounts()
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'recon-routes-'))
  checkout = path.join(dir, 'shop')
  ledger = path.join(dir, 'gate-runs.ndjson')
  await fs.mkdir(checkout)
})
afterEach(async () => {
  vi.useRealTimers()
  await fs.rm(dir, { recursive: true, force: true })
})

describe('POST /recon/runs', () => {
  it('spawns its own Node on its own CLI with fixed arguments and no shell, one run at a time', async () => {
    const h = harness()
    const res = await h.call('POST', '/recon/runs', { scope: 'blast-radius' })
    expect(res.statusCode).toBe(202)
    expect(res.json()).toMatchObject({ where: 'local', runId: '0000000000000000', status: 'running', verdict: 'in-flight', blocks: true, subject: { scope: 'full', commit: SHA } })
    expect(h.spawned).toHaveLength(1)
    const s = h.spawned[0]!
    expect(s.command).toBe(process.execPath)
    expect(s.args).toEqual(['/opt/neat/dist/cli.cjs', 'gate', '--sandbox', '--json'])
    expect(s.options).toMatchObject({ cwd: checkout, shell: false, detached: true })
    expect((s.options.env as NodeJS.ProcessEnv).NEAT_RECON_RUN_ID).toBe('0000000000000000')

    const again = await h.call('POST', '/recon/runs', {})
    expect(again.statusCode).toBe(409)
    expect(again.json().run.runId).toBe('0000000000000000')
    expect(h.spawned).toHaveLength(1)
    await (await h.app).close()
  })

  it('refuses a body with anything but scope, and lets nothing from it reach the process', async () => {
    const h = harness()
    for (const body of [{ scope: 'all' }, { scope: 'full', cmd: 'rm -rf /' }, { cwd: '/etc' }]) {
      expect((await h.call('POST', '/recon/runs', body)).statusCode).toBe(400)
    }
    expect(h.spawned).toHaveLength(0)
    await (await h.app).close()
  })

  it('reads a run that ends without its record as worker-lost, and one past its deadline as budget, never a pass', async () => {
    const h = harness()
    await h.call('POST', '/recon/runs', {})
    h.children[0]!.emit('exit', 1)
    await vi.waitFor(async () => expect((await h.call('GET', '/recon/runs/current')).json()).toMatchObject({ verdict: 'unknown', reason: 'worker-lost', blocks: true }))

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await h.call('POST', '/recon/runs', {})
    vi.advanceTimersByTime(30 * 60_000)
    expect(h.killed).toEqual(['4242 SIGTERM'])
    h.children[1]!.emit('exit', null)
    vi.useRealTimers()
    await vi.waitFor(async () => expect((await h.call('GET', '/recon/runs/current')).json()).toMatchObject({ runId: '0000000000000001', verdict: 'unknown', reason: 'budget' }))
    await (await h.app).close()
  })

  it('spawns once for two concurrent starts, and answers the second with the run in flight', async () => {
    const h = harness()
    const [a, b] = await Promise.all([h.call('POST', '/recon/runs', {}), h.call('POST', '/recon/runs', {})])
    expect([a.statusCode, b.statusCode].sort()).toEqual([202, 409])
    expect(h.spawned).toHaveLength(1)
    await (await h.app).close()
  })

  it('sends no SIGKILL once the process has exited on SIGTERM, since its group id may be reused', async () => {
    const h = harness()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await h.call('POST', '/recon/runs', {})
    vi.advanceTimersByTime(30 * 60_000)
    expect(h.killed).toEqual(['4242 SIGTERM'])
    h.children[0]!.emit('exit', null, 'SIGTERM')
    vi.advanceTimersByTime(60_000)
    expect(h.killed).toEqual(['4242 SIGTERM'])
    vi.useRealTimers()
    await (await h.app).close()
  })

  it('escalates to SIGKILL on a group that ignores SIGTERM, and frees the slot even if no exit ever comes', async () => {
    const h = harness()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await h.call('POST', '/recon/runs', {})
    vi.advanceTimersByTime(30 * 60_000)
    vi.advanceTimersByTime(10_000)
    expect(h.killed).toEqual(['4242 SIGTERM', '4242 SIGKILL'])
    vi.advanceTimersByTime(10_000)
    vi.useRealTimers()
    await vi.waitFor(async () => expect((await h.call('GET', '/recon/runs/current')).json()).toMatchObject({ verdict: 'unknown', reason: 'budget' }))
    // The slot is free: a new run starts.
    expect((await h.call('POST', '/recon/runs', {})).statusCode).toBe(202)
    await (await h.app).close()
  })

  it('reads the stored record once the run posts it', async () => {
    const h = harness()
    await h.call('POST', '/recon/runs', {})
    await appendGateRun(ledger, record({ reconRunId: '0000000000000000', computedAt: new Date(Date.now() + 1000).toISOString() }))
    h.children[0]!.emit('exit', 0)
    await new Promise((r) => setTimeout(r, 20))
    expect((await h.call('GET', '/recon/runs/current')).json()).toMatchObject({ runId: '0000000000000000', verdict: 'passed', blocks: false, status: 'completed' })
    await (await h.app).close()
  })

  it('refuses on a public-read daemon and without a scan path', async () => {
    const pub = harness({ publicRead: true })
    for (const [m, u] of [['POST', '/recon/runs'], ['GET', '/recon/runs/current'], ['GET', '/recon/subject'], ['GET', '/recon/suite'], ['GET', '/recon/verdict']] as const) {
      expect((await pub.call(m, u, m === 'POST' ? {} : undefined)).statusCode).toBe(403)
    }
    await (await pub.app).close()
    const noScan = harness({ scanPath: false })
    expect((await noScan.call('POST', '/recon/runs', {})).statusCode).toBe(409)
    expect(noScan.spawned).toHaveLength(0)
    await (await noScan.app).close()
  })
})

describe('GET /recon/verdict', () => {
  const q = (over: Record<string, string> = {}) =>
    '?' + new URLSearchParams({ owner: 'acme', name: 'shop', commit: SHA, digest: DIGEST, scope: 'blast-radius', ...over }).toString()

  it("answers this subject's verdict: exact on repository, commit and digest, a full run answering blast-radius", async () => {
    await appendGateRun(ledger, record())
    await appendGateRun(ledger, record({ computedAt: '2026-12-13T11:00:00.000Z', verdict: { conditions: [{ name: 'routes', status: 'fail', detail: 'x' }], findings: [], passed: false }, subject: { owner: 'acme', name: 'shop', commit: 'c'.repeat(40), subjectDigest: DIGEST, scope: 'full' } }))
    const h = harness()
    expect((await h.call('GET', `/recon/verdict${q()}`)).json()).toMatchObject({ verdict: 'passed', blocks: false, scope: 'full' })
    expect((await h.call('GET', `/recon/verdict${q({ scope: 'full' })}`)).json()).toMatchObject({ verdict: 'passed' })
    for (const miss of [{ digest: 'e'.repeat(64) }, { name: 'other' }, { owner: 'someone' }]) {
      expect((await h.call('GET', `/recon/verdict${q(miss)}`)).json()).toEqual({ verdict: 'none', blocks: true })
    }
    expect((await h.call('GET', `/recon/verdict${q({ commit: 'c'.repeat(40) })}`)).json()).toMatchObject({ verdict: 'failed', blocks: true })
    await (await h.app).close()
  })

  it('never lets a blast-radius run answer a full question, and says in-flight for a run on the subject', async () => {
    await appendGateRun(ledger, record({ subject: { owner: 'acme', name: 'shop', commit: SHA, subjectDigest: DIGEST, scope: 'blast-radius' } }))
    const h = harness()
    expect((await h.call('GET', `/recon/verdict${q({ scope: 'full' })}`)).json()).toEqual({ verdict: 'none', blocks: true })
    const other = harness({ subject: { ...SUBJECT, commit: 'f'.repeat(40) } })
    await other.call('POST', '/recon/runs', {})
    expect((await other.call('GET', `/recon/verdict${q({ commit: 'f'.repeat(40), scope: 'full' })}`)).json()).toMatchObject({ verdict: 'in-flight', blocks: true })
    await (await h.app).close()
    await (await other.app).close()
  })

  it('refuses a short commit, a bad digest or an unknown scope', async () => {
    const h = harness()
    for (const bad of [{ commit: 'abc123' }, { digest: 'xyz' }, { scope: 'everything' }]) {
      expect((await h.call('GET', `/recon/verdict${q(bad)}`)).statusCode).toBe(400)
    }
    await (await h.app).close()
  })
})

describe('GET /recon/suite and /recon/subject', () => {
  it("answers the suite with the hash of the file's bytes, a malformed one with its reason, and an absent one as the empty string's hash", async () => {
    const h = harness()
    const absent = (await h.call('GET', '/recon/suite')).json()
    expect(absent).toEqual({ present: false, reconFileHash: createHash('sha256').update('').digest('hex') })
    await fs.mkdir(path.join(checkout, '.neat'))
    const yml = 'checks:\n  ui: warn\n'
    await fs.writeFile(path.join(checkout, '.neat', 'recon.yml'), yml)
    expect((await h.call('GET', '/recon/suite')).json()).toEqual({ present: true, suite: { checks: { ui: 'warn' } }, reconFileHash: createHash('sha256').update(yml).digest('hex') })
    const bad = 'budgets:\n  minutes: "secret-value"\n'
    await fs.writeFile(path.join(checkout, '.neat', 'recon.yml'), bad)
    const malformed = await h.call('GET', '/recon/suite')
    expect(malformed.json()).toMatchObject({ present: true, reconFileHash: createHash('sha256').update(bad).digest('hex') })
    expect(malformed.json().malformed).toMatch(/budgets\.minutes/)
    expect(malformed.body).not.toContain('secret-value')
    await (await h.app).close()
  })

  it("says whether ?dir= is inside the daemon's project and its git working tree, never a nested repository", async () => {
    execFileSync('git', ['init', '-q'], { cwd: checkout })
    await fs.mkdir(path.join(checkout, 'src'))
    await fs.mkdir(path.join(checkout, 'vendor', 'lib'), { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: path.join(checkout, 'vendor', 'lib') })
    const h = harness()
    expect((await h.call('GET', `/recon/suite?dir=${encodeURIComponent(path.join(checkout, 'src'))}`)).json().dirInProject).toBe(true)
    expect((await h.call('GET', `/recon/suite?dir=${encodeURIComponent(path.join(checkout, 'vendor', 'lib'))}`)).json().dirInProject).toBe(false)
    expect((await h.call('GET', `/recon/suite?dir=${encodeURIComponent(dir)}`)).json().dirInProject).toBe(false)
    expect((await h.call('GET', '/recon/suite')).json().dirInProject).toBeUndefined()
    await (await h.app).close()
  })

  it('answers 409 for a scan path outside a git checkout', async () => {
    const registry = new Projects()
    registry.set('shop', { graph: makeGraph(), paths: pathsForProject('shop', path.join(dir, 'neat-out')), scanPath: checkout })
    const app = await buildApi({ projects: registry, authToken: TOKEN, graphCommit: null })
    const res = await app.inject({ method: 'GET', url: '/projects/shop/recon/subject', headers: { authorization: `Bearer ${TOKEN}` } })
    expect(res.statusCode).toBe(409)
    await app.close()
  })
})
