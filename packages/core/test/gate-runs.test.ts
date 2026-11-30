import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { GateRunRecord, NoRegressionGateVerdict } from '@neat.is/types'
import { buildApi } from '../src/api.js'
import { GATE_RUNS_MAX_ROWS, GateRunTooLargeError, appendGateRun, readLatestGateRun } from '../src/gate-runs.js'
import { runGateCommand } from '../src/gate-cli.js'
import { getGraph, resetGraph } from '../src/graph.js'

// The stored gate run (ADR-282 decision 8): neat gate posts its GateRunRecord, the
// daemon keeps a bounded gate-runs.ndjson, and GET /gate/verdict serves the latest.

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'neat-gate-runs-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const verdict = (passed = true): NoRegressionGateVerdict => ({
  conditions: [{ name: 'tests', status: passed ? 'pass' : 'unknown', detail: passed ? 'ok' : 'no test outcome provided' }],
  findings: [],
  passed,
})
const record = (n: number, over: Partial<GateRunRecord> = {}): GateRunRecord => ({
  verdict: verdict(),
  baseSha: 'a'.repeat(40),
  computedAt: new Date(Date.UTC(2026, 10, 30, 0, 0, n)).toISOString(),
  ...over,
})

describe('the gate-runs ledger', () => {
  it('reads the latest run, and no ledger as none', async () => {
    const p = path.join(dir, 'gate-runs.ndjson')
    expect(readLatestGateRun(p)).toBeNull()
    await appendGateRun(p, record(1))
    await appendGateRun(p, record(2, { headSha: 'b'.repeat(40) }))
    expect(readLatestGateRun(p)).toEqual(record(2, { headSha: 'b'.repeat(40) }))
  })

  it('drops the oldest rows past the bound', async () => {
    const p = path.join(dir, 'gate-runs.ndjson')
    const lines = Array.from({ length: GATE_RUNS_MAX_ROWS }, (_, i) => JSON.stringify(record(i)))
    await writeFile(p, lines.join('\n') + '\n')
    await appendGateRun(p, record(99999 % 60, { baseSha: 'c'.repeat(40) }))
    const rows = (await readFile(p, 'utf8')).split('\n').filter(Boolean)
    expect(rows).toHaveLength(GATE_RUNS_MAX_ROWS)
    expect(JSON.parse(rows[0]!).computedAt).toBe(record(1).computedAt)
    expect(readLatestGateRun(p)!.baseSha).toBe('c'.repeat(40))
  })

  it('refuses a run past the size cap, and a last row it does not recognise', async () => {
    const p = path.join(dir, 'gate-runs.ndjson')
    await expect(appendGateRun(p, record(1, { sandbox: { big: 'x'.repeat(300 * 1024) } }))).rejects.toBeInstanceOf(GateRunTooLargeError)
    await writeFile(p, JSON.stringify({ not: 'a run' }) + '\n')
    expect(() => readLatestGateRun(p)).toThrow()
  })
})

describe('POST /gate/runs and GET /gate/verdict', () => {
  afterEach(() => resetGraph())

  it('stores a posted run and serves the latest on both mounts, 404 before any', async () => {
    const gateRunsPath = path.join(dir, 'gate-runs.ndjson')
    const app = await buildApi({ graph: getGraph(), errorsPath: path.join(dir, 'errors.ndjson'), gateRunsPath })
    try {
      expect((await app.inject({ method: 'GET', url: '/gate/verdict' })).statusCode).toBe(404)
      const posted = await app.inject({ method: 'POST', url: '/gate/runs', payload: record(1, { testsSource: 'provider' }) })
      expect(posted.statusCode).toBe(201)
      const latest = await app.inject({ method: 'GET', url: '/gate/verdict' })
      expect(latest.statusCode).toBe(200)
      expect(latest.json()).toEqual(record(1, { testsSource: 'provider' }))
      const scoped = await app.inject({ method: 'GET', url: '/projects/default/gate/verdict' })
      expect(scoped.json().testsSource).toBe('provider')
    } finally {
      await app.close()
    }
  })

  it('refuses a body that is not a gate run, and one past the size cap', async () => {
    const app = await buildApi({ graph: getGraph(), errorsPath: path.join(dir, 'errors.ndjson'), gateRunsPath: path.join(dir, 'gate-runs.ndjson') })
    try {
      expect((await app.inject({ method: 'POST', url: '/gate/runs', payload: { verdict: 'yes' } })).statusCode).toBe(400)
      const big = await app.inject({ method: 'POST', url: '/gate/runs', payload: record(1, { sandbox: { big: 'x'.repeat(300 * 1024) } }) })
      expect(big.statusCode).toBe(413)
    } finally {
      await app.close()
    }
  })
})

describe('neat gate posts its run', () => {
  let repo: string
  let root: string
  const sh = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString().trim()

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'neat-gate-post-'))
    repo = path.join(root, 'app')
    await mkdir(repo)
    sh(['init', '-q', '-b', 'main'])
    sh(['config', 'user.email', 't@example.com'])
    sh(['config', 'user.name', 't'])
    await writeFile(path.join(repo, 'a.ts'), 'export const a = 1\n')
    sh(['add', 'a.ts'])
    sh(['commit', '-q', '-m', 'base'])
  })
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('posts the GateRunRecord with provider evidence, and testsSource provider over a --tests flag', async () => {
    const posts: GateRunRecord[] = []
    const out: string[] = []
    const code = await runGateCommand(['--base', 'main', '--tests', 'fail', '--json'], {
      cwd: repo,
      out: (s) => out.push(s),
      err: () => undefined,
      gate: async (input) => {
        input.onEvaluated?.([
          { condition: { name: 'tests', status: 'pass', detail: 'suite ran: 12 passed' }, required: true, section: 'sandbox', evidence: { runner: 'vitest' } },
        ])
        return verdict(true)
      },
      post: async (run) => {
        posts.push(run)
        return { stored: true }
      },
    })
    expect(code).toBe(0)
    expect(posts).toHaveLength(1)
    expect(posts[0]!.testsSource).toBe('provider')
    expect(posts[0]!.sandbox).toEqual({ tests: { runner: 'vitest' } })
    expect(JSON.parse(out.join(''))).toEqual(posts[0])
  })

  it('marks a --tests outcome attested when no provider ran, and keeps the exit code when the post fails', async () => {
    const posts: GateRunRecord[] = []
    const err: string[] = []
    const code = await runGateCommand(['--base', 'main', '--tests', 'pass'], {
      cwd: repo,
      out: () => undefined,
      err: (s) => err.push(s),
      gate: async () => verdict(false),
      post: async (run) => {
        posts.push(run)
        return { stored: false, reason: 'no daemon for this directory' }
      },
    })
    expect(code).toBe(1)
    expect(posts[0]!.testsSource).toBe('attested')
    expect(err.join('')).toContain('run not stored (no daemon for this directory)')
  })

  it('posts nothing from the checkout form', async () => {
    let posted = false
    const code = await runGateCommand(['--base', repo, '--head', repo, '--max-files', '5', '--max-services', '5'], {
      cwd: repo,
      out: () => undefined,
      err: () => undefined,
      gate: async () => verdict(true),
      post: async () => {
        posted = true
        return { stored: true }
      },
    })
    expect(code).toBe(0)
    expect(posted).toBe(false)
  })
})
