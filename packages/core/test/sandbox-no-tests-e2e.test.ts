import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { evaluateGateProviders, type GateContext } from '../src/gate-providers.js'
import { sandboxTestsProvider } from '../src/sandbox/tests-provider.js'

// A run in which no test ran, in real Docker through the real gate loop, which asks about base last (neat#2461, neat#2542). Opt in with NEAT_DOCKER_E2E=1.
const run = process.env.NEAT_DOCKER_E2E === '1' && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

type Files = Record<string, string | null>
async function checkout(files: Files): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-none-e2e-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) {
    if (text === null) continue
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await fs.writeFile(path.join(dir, name), text)
  }
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.email=e2e@neat.local', '-c', 'user.name=e2e', 'commit', '-qm', 'made up']]) {
    expect(spawnSync('git', args, { cwd: dir }).status).toBe(0)
  }
  return dir
}
async function gate(base: Files, change: Files) {
  const ctx = { baseDir: await checkout(base), headDir: await checkout({ ...base, ...change }), changedPaths: Object.keys(change) } as unknown as GateContext
  const r = (await evaluateGateProviders([sandboxTestsProvider()], ctx)).evaluated[0]!.condition
  console.log(`  ${r.status} ${r.status === 'unknown' ? r.reason : ''}: ${r.detail}`)
  return r
}

const TEST = "require('node:test')('works', () => {})\n"
const app = (test: string): string => JSON.stringify({ name: 'made-up', version: '1.0.0', scripts: { test } })
const NODE: Files = { 'package.json': app('node --test'), 'a.test.js': TEST }
const README: Files = { 'README.md': 'hello\n' }

describe.runIf(run)('a run in which no test ran', () => {
  it('is unknown when the change deletes the only test', async () => {
    expect(await gate(NODE, { 'a.test.js': null })).toMatchObject({ status: 'unknown', reason: 'no-tests-ran', coverage: { note: 'this change leaves no test to run' } })
  }, 900_000)

  it('is a pass that checked nothing when there were none', async () => {
    expect(await gate({ ...NODE, 'a.test.js': null }, README)).toMatchObject({ status: 'pass', coverage: { note: 'no test ran', empty: 'nothing-to-check' } })
  }, 900_000)

  it("says which tests the repo's .dockerignore kept out", async () => {
    const r = await gate({ ...NODE, '.dockerignore': '**/*.test.js\n' }, README)
    expect(r).toMatchObject({ status: 'pass', coverage: { note: "no test ran; test files the repo's .dockerignore names did not run", empty: 'nothing-to-check' } })
  }, 900_000)

  it('names the workspace without any, for a runner that sums up on the other stream', async () => {
    const jest = { scripts: { test: 'jest --passWithNoTests' }, devDependencies: { jest: '30.0.0' } }
    const r = await gate(
      {
        'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
        'packages/a/package.json': JSON.stringify({ name: 'a', version: '1.0.0', ...jest }),
        'packages/a/a.test.js': "test('works', () => {})\n",
        'packages/b/package.json': JSON.stringify({ name: 'b', version: '1.0.0', ...jest }),
        'packages/b/b.test.js': "test.skip('later', () => {})\n",
      },
      README,
    )
    expect(r).toMatchObject({ status: 'pass', coverage: { note: 'no test ran in `b`' } })
  }, 900_000)

  it('still passes a run with tests and says nothing more', async () => {
    const r = await gate(NODE, README)
    expect(r.status).toBe('pass')
    expect(r.coverage).toBeUndefined()
  }, 900_000)
})
