import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import { spawnExec, type Exec } from '../src/sandbox/docker.js'
import { sandboxTestsProvider, type SandboxTestsEvidence } from '../src/sandbox/tests-provider.js'

// A change whose tests call a command the sandbox image doesn't have, in real Docker through the
// real provider (neat#2483). Opt in with NEAT_DOCKER_E2E=1.
const run = process.env.NEAT_DOCKER_E2E === '1' && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

type Files = Record<string, string>
async function checkout(files: Files): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-missing-e2e-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await fs.writeFile(path.join(dir, name), text)
  }
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.email=e2e@neat.local', '-c', 'user.name=e2e', 'commit', '-qm', 'made up']]) {
    expect(spawnSync('git', args, { cwd: dir }).status).toBe(0)
  }
  return dir
}

async function gate(base: Files, change: Files) {
  let runs = 0
  const exec: Exec = async (cmd, args, opts) => {
    if (args[0] === 'run' && !args.some((a) => a.includes('command -v'))) runs++
    return spawnExec(cmd, args, opts)
  }
  const ctx = { baseDir: await checkout(base), headDir: await checkout({ ...base, ...change }), changedPaths: Object.keys(change) } as unknown as GateContext
  const r = await sandboxTestsProvider({ exec }).run(ctx)
  console.log(`  ${r.status}: ${r.detail}`)
  return { ...r, ev: r.evidence as SandboxTestsEvidence, runs }
}

const NODE: Files = {
  'package.json': JSON.stringify({ name: 'made-up', version: '1.0.0', scripts: { test: 'node --test' } }),
  'a.test.js': "require('node:test')('passes', () => {})\n",
}
const calls = (tool: string): string => `require('node:test')('calls a tool', () => { require('node:child_process').execFileSync('${tool}', ['--version']) })\n`
const PYTHON: Files = { 'requirements.txt': 'pytest==8.4.2\n', 'tests/test_a.py': 'def test_passes():\n    pass\n' }
const WORKSPACES: Files = {
  'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
  ...Object.fromEntries(
    ['a', 'b'].flatMap((n) => [
      [`packages/${n}/package.json`, JSON.stringify({ name: n, version: '1.0.0', scripts: { test: 'node --test' } })],
      [`packages/${n}/x.test.js`, "require('node:test')('passes', () => {})\n"],
    ]),
  ),
}

describe.skipIf(!run)('a command only the sandbox lacks, in real Docker', () => {
  it.each([
    ['Node', NODE, { 'b.test.js': calls('jq') }],
    ['Python', PYTHON, { 'tests/test_b.py': "import subprocess\n\ndef test_tool():\n    subprocess.run(['jq', '--version'], check=True)\n" }],
    ['a workspace monorepo', WORKSPACES, { 'packages/b/y.test.js': calls('jq') }],
  ])('%s: a new test calling jq is unknown, names it, and is not run again', async (_what, base, change) => {
    const r = await gate(base, change)
    expect(r, r.detail).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable', evidence: { outcome: 'command-missing', missingCommands: ['jq'] } })
    expect(r.detail).toContain('`jq`')
    expect(r.runs).toBe(2)
  }, 900_000)

  it('stays a fail for a misspelled command, and names it', async () => {
    const r = await gate(NODE, { 'b.test.js': calls('jqq') })
    expect(r.status, r.detail).toBe('fail')
    expect(r.detail).toContain('`jqq`')
    expect(r.runs).toBe(3)
  }, 900_000)

  it('stays a fail with a real failure beside the missing command', async () => {
    const r = await gate(NODE, { 'b.test.js': calls('jq'), 'c.test.js': "require('node:test')('breaks', () => { throw new Error('broken by the change') })\n" })
    expect(r.status, r.detail).toBe('fail')
    expect(r.detail).toContain('`jq`')
  }, 900_000)

  it('stays a fail with a real failure in another workspace', async () => {
    const r = await gate(WORKSPACES, { 'packages/a/x.test.js': "require('node:test')('passes', () => { throw new Error('broken') })\n", 'packages/b/y.test.js': calls('jq') })
    expect(r.status, r.detail).toBe('fail')
  }, 900_000)
})
