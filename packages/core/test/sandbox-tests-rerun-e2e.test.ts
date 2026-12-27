import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import { spawnExec, type Exec } from '../src/sandbox/docker.js'
import { sandboxTestsProvider, type SandboxTestsEvidence } from '../src/sandbox/tests-provider.js'

// A failing tests check's one re-run, in real Docker through the real provider (neat#2465). Opt in
// with NEAT_DOCKER_E2E=1.
const run = process.env.NEAT_DOCKER_E2E === '1' && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

async function checkout(test: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-rerun-e2e-'))
  dirs.push(dir)
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'made-up', version: '1.0.0', type: 'module', scripts: { test: 'node --test' } }))
  await fs.writeFile(path.join(dir, 'a.test.js'), `import { test } from 'node:test'\nimport { readFileSync } from 'node:fs'\ntest('always passes', () => {})\n${test}\n`)
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.email=e2e@neat.local', '-c', 'user.name=e2e', 'commit', '-qm', 'made up']]) {
    expect(spawnSync('git', args, { cwd: dir }).status).toBe(0)
  }
  return dir
}

const STEADY = "test('settles in time', () => {})"
const BROKEN = "test('settles in time', () => { throw new Error('broken by the change') })"
// Each run is a fresh container with no way to know which one it is, so the test reads that from the
// clock: it fails until the time given, and passes after it.
const failsUntil = (ms: number): string => `test('settles in time', () => { if (Date.now() < ${ms}) throw new Error('too early') })`

async function gate(base: string, head: string, exec: Exec = spawnExec) {
  const ran: string[] = []
  const tags: string[] = []
  const watched: Exec = async (cmd, args, opts) => {
    if (args[0] === 'build' || args[0] === 'run') ran.push(args[0])
    if (args[0] === 'build') tags.push(args[args.indexOf('--tag') + 1]!)
    return exec(cmd, args, opts)
  }
  const ctx = { baseDir: await checkout(base), headDir: await checkout(head), changedPaths: [] } as unknown as GateContext
  const r = await sandboxTestsProvider({ exec: watched, nameFailedTests: true }).run(ctx)
  for (const tag of tags) expect(spawnSync('docker', ['image', 'inspect', tag], { stdio: 'ignore' }).status, `${tag} is removed`).not.toBe(0)
  return { ...r, ev: r.evidence as SandboxTestsEvidence, ran }
}

describe.skipIf(!run)('the tests check re-runs a failure once, in real Docker', () => {
  it('fails a change whose test fails both times on head and passes on base', async () => {
    const r = await gate(STEADY, BROKEN)
    expect(r.status, r.detail).toBe('fail')
    expect(r.detail).toMatch(/fail again on a second run \(exit 1\)\. Failed both times: `settles in time`$/)
    expect(r.ev.rerun).toMatchObject({ outcome: 'failed', exitCode: 1 })
    expect(r.ran).toEqual(['build', 'run', 'build', 'run', 'run'])
  }, 900_000)

  it('is quarantined, never a fail, when the test fails on the first run and passes on the second', async () => {
    // Held after head's first run until the test's time has come.
    const until = Date.now() + 120_000
    let runs = 0
    const exec: Exec = async (cmd, args, opts) => {
      if (args[0] === 'run' && ++runs === 3) await new Promise((r) => setTimeout(r, Math.max(0, until - Date.now()) + 1000))
      return spawnExec(cmd, args, opts)
    }
    const r = await gate(STEADY, failsUntil(until), exec)
    expect(r, r.detail).toMatchObject({ status: 'unknown', reason: 'quarantined' })
    expect(r.ev).toMatchObject({ outcome: 'quarantined', exitCode: 1, failedTests: { names: ['settles in time'] }, rerun: { outcome: 'passed', exitCode: 0 } })
    expect(r.ran).toEqual(['build', 'run', 'build', 'run', 'run'])
  }, 900_000)
})
