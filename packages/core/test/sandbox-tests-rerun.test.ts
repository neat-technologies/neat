import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { evaluateGateProviders, type GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { sandboxTestsProvider, type SandboxTestsEvidence, type SandboxTestsOptions } from '../src/sandbox/tests-provider.js'

// A failing tests check is run once more on the same image (sandbox-qa.md section 5, Flakes;
// ADR-311; neat#2465). The real provider, with a scripted Docker that keeps the images it holds.

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 60_000, ...over })
const TAP = 'TAP version 13\n# Subtest: adds\nnot ok 1 - adds\n  ---\n  error: \'boom\'\n  ...\n'
const FAIL = ok({ code: 1, stdout: TAP })
const TIMEOUT = ok({ code: null, timedOut: true })

let dir: string
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-rerun-'))
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})
const ctx = (): GateContext => ({ baseDir: dir, headDir: dir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] })

/** Each test run's answer in turn: head, base, head again. */
function docker(runs: ExecResult[], over: { oom?: number[] } = {}) {
  const images = new Set<string>()
  const ran: { image: string; timeoutMs: number }[] = []
  const argv: string[][] = []
  let builds = 0
  const exec: Exec = async (_cmd, args, opts) => {
    if (args[0] === 'build') {
      builds++
      images.add(args[args.indexOf('--tag') + 1]!)
    }
    if (args[0] === 'rmi') images.delete(args[2]!)
    if (args[0] === 'run') {
      const image = args.find((a, i) => /^neat-sandbox-[0-9a-f]+$/.test(a) && args[i - 1] !== '--name')!
      expect(images.has(image), 'the image is still there').toBe(true)
      argv.push(args)
      ran.push({ image, timeoutMs: opts.timeoutMs })
      return runs[ran.length - 1] ?? ok()
    }
    if (args[0] === 'inspect') return ok({ stdout: over.oom?.includes(ran.length) ? 'true\n' : 'false\n' })
    return ok()
  }
  return { exec, ran, args: argv, images, builds: () => builds }
}

async function check(d: ReturnType<typeof docker>, options: SandboxTestsOptions = {}) {
  const r = await sandboxTestsProvider({ exec: d.exec, nameFailedTests: true, ...options }).run(ctx())
  expect([...d.images], 'every image is removed').toEqual([])
  return { ...r, ev: r.evidence as SandboxTestsEvidence }
}

describe("a failing tests check's one re-run", () => {
  it('is a fail when the tests fail again, on the image head was built into', async () => {
    const d = docker([FAIL, ok(), FAIL])
    const r = await check(d)
    expect(r.status).toBe('fail')
    expect(r.reason).toBeUndefined()
    expect(r.detail).toBe('tests failed in the sandbox (node, exit 1); they pass on base, and fail again on a second run (exit 1). Failed both times: `adds`')
    expect(r.ev).toMatchObject({ outcome: 'failed', failedTests: { names: ['adds'] }, base: { outcome: 'passed' }, rerun: { outcome: 'failed', exitCode: 1, failedTests: { names: ['adds'] } } })
    expect(d.ran[2]!.image).toBe(d.ran[0]!.image)
    expect(d.ran[1]!.image).not.toBe(d.ran[0]!.image)
    expect(d.builds()).toBe(2)
  })

  it('is unknown, quarantined, when they pass, and says they failed and then passed', async () => {
    const r = await check(docker([FAIL, ok(), ok()]))
    expect(r).toMatchObject({ status: 'unknown', reason: 'quarantined' })
    expect(r.detail).toBe("tests failed in the sandbox (node, exit 1); they pass on base; run a second time on the same image, they passed, so this failure can't be put on the change. Failed the first time: `adds`")
    expect(r.ev).toMatchObject({ outcome: 'quarantined', exitCode: 1, rerun: { outcome: 'passed', exitCode: 0 } })
  })

  it('still fails the verdict when quarantined, with its reason on the condition', async () => {
    const { evaluated } = await evaluateGateProviders([sandboxTestsProvider({ exec: docker([FAIL, ok(), ok()]).exec })], ctx())
    expect(evaluated[0]).toMatchObject({ required: true, condition: { name: 'tests', status: 'unknown', reason: 'quarantined' } })
  })

  it("is unknown, budget, and starts nothing, when the re-run doesn't fit the time left", async () => {
    const d = docker([FAIL, ok(), ok()])
    // Head took 60 s: 85 s left, less the 20 s kept back, is under the 66 s a re-run needs.
    const r = await check(d, { deadline: Date.now() + 85_000 })
    expect(r).toMatchObject({ status: 'unknown', reason: 'budget' })
    expect(r.ev).toMatchObject({ outcome: 'no-time-to-rerun', rerun: { outcome: 'not-started', exitCode: null, runMs: null } })
    expect(r.detail).toContain('no time left to run them a second time')
    expect(d.ran).toHaveLength(2)
  })

  it('runs when it fits, stopped at the time left, and that stop is budget too', async () => {
    const d = docker([FAIL, ok(), TIMEOUT])
    const r = await check(d, { deadline: Date.now() + 100_000 })
    expect(d.ran[2]!.timeoutMs).toBeGreaterThan(70_000)
    expect(d.ran[2]!.timeoutMs).toBeLessThanOrEqual(80_000)
    expect(r).toMatchObject({ status: 'unknown', reason: 'budget' })
    expect(r.ev.rerun).toMatchObject({ outcome: 'cut-short', exitCode: null })
  })

  it("is unknown with the re-run's own cause when it hits its cap or the memory cap", async () => {
    const slow = await check(docker([FAIL, ok(), TIMEOUT]))
    expect(slow).toMatchObject({ status: 'unknown', reason: 'repo-timeout' })
    expect(slow.detail).toContain('neither failed again nor passed')
    expect(slow.ev.rerun?.outcome).toBe('timed-out')
    const big = await check(docker([FAIL, ok(), ok({ code: 137 })], { oom: [3] }))
    expect(big).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect(big.ev.rerun?.outcome).toBe('out-of-memory')
  })

  it('gives the re-run the CPUs and worker counts the first run ended on', async () => {
    // Head runs out of memory on 4 CPUs and fails on 2; base passes on 4; the re-run is on 2.
    const d = docker([ok({ code: 137 }), FAIL, ok(), FAIL], { oom: [1] })
    const r = await check(d, { limits: { memoryMb: 4096, cpus: 4 } })
    expect(r.status).toBe('fail')
    expect(d.args.map((a) => [a[a.indexOf('--cpuset-cpus') + 1], a.includes('PYTEST_XDIST_AUTO_NUM_WORKERS=2'), a[a.indexOf('--memory') + 1]])).toEqual([
      ['0-3', false, '4096m'],
      ['0-1', true, '4096m'],
      ['0-3', false, '4096m'],
      ['0-1', true, '4096m'],
    ])
  })

  it("is unknown on NEAT's side, never failed again, when Docker can't start the re-run", async () => {
    // Refused with the CPUs pinned, and again without.
    const r = await check(docker([FAIL, ok(), ok({ code: 125 }), ok({ code: 125 })]))
    expect(r).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect(r.detail).toContain("Docker couldn't start a second run")
    expect(r.ev).toMatchObject({ outcome: 'rerun-unstarted', rerun: { outcome: 'docker-refused', exitCode: 125 } })
  })

  it('names nothing, anywhere, with names turned off, and decides the same', async () => {
    for (const [again, status] of [[FAIL, 'fail'], [ok(), 'unknown']] as const) {
      const r = await check(docker([FAIL, ok(), again]), { nameFailedTests: false })
      expect(r.status).toBe(status)
      expect(JSON.stringify(r)).not.toMatch(/adds|failedTests/)
    }
  })

  it("re-runs only a fail: never a first run that timed out, ran out of memory or passed", async () => {
    // Out of memory is repeated once on fewer CPUs (section 1), which is not this re-run.
    const big = docker([ok({ code: 137 }), ok({ code: 137 })], { oom: [1, 2] })
    for (const [d, status, runs] of [[docker([TIMEOUT]), 'unknown', 1], [big, 'unknown', 2], [docker([ok()]), 'pass', 1]] as const) {
      const r = await check(d)
      expect(r.status).toBe(status)
      expect(r.ev.rerun).toBeUndefined()
      expect(d.ran).toHaveLength(runs)
    }
  })

  it('never re-runs where the answer is already unknown: failing on base, or only a missing database', async () => {
    const onBase = docker([FAIL, FAIL, ok()])
    const r = await check(onBase)
    expect(r).toMatchObject({ status: 'unknown', reason: 'failing-on-base' })
    expect(r.ev.failedTests?.names).toEqual(['adds'])
    expect(onBase.ran).toHaveLength(2)
    const db = docker([ok({ code: 1, stderr: 'Error: connect ECONNREFUSED 127.0.0.1:5432' }), ok(), ok()])
    expect(await check(db)).toMatchObject({ status: 'unknown', reason: 'tests-need-database' })
    expect(db.ran).toHaveLength(2)
  })

  it('names what survived when the output was cut, and says there may be more', async () => {
    const cut = ok({ code: 1, stdout: `not ok 1 - adds\nnot ok 2 - half a na\n[... output cut ...]\nlf of a name\nnot ok 9 - last\n` })
    const r = await check(docker([cut, ok(), ok()]))
    expect(r.reason).toBe('quarantined')
    expect(r.ev.failedTests).toEqual({ names: ['adds', 'last'], cut: true })
    expect(r.detail).toMatch(/Failed the first time: `adds`, `last` \(the output was cut, so there may be others\)$/)
  })

  it('says nothing about names when the output gives none, and different ones when the runs share none', async () => {
    const silent = await check(docker([ok({ code: 1 }), ok(), ok({ code: 2 })]))
    expect(silent.detail).toBe('tests failed in the sandbox (node, exit 1); they pass on base, and fail again on a second run (exit 2)')
    expect(silent.ev).not.toHaveProperty('failedTests')
    const other = await check(docker([FAIL, ok(), ok({ code: 1, stdout: 'not ok 1 - other\n' })]))
    expect(other.status).toBe('fail')
    expect(other.detail).toMatch(/Failed the first time: `adds`$/)
    expect(other.ev.rerun?.failedTests?.names).toEqual(['other'])
  })

  it('removes head\'s image when base throws', async () => {
    const d = docker([FAIL])
    let builds = 0
    const exec: Exec = async (cmd, args, opts) => {
      if (args[0] === 'build' && ++builds === 2) throw new Error('docker went away')
      return d.exec(cmd, args, opts)
    }
    await expect(sandboxTestsProvider({ exec }).run(ctx())).rejects.toThrow('docker went away')
    expect([...d.images]).toEqual([])
  })
})
