import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import { spawnExec, type Exec } from '../src/sandbox/docker.js'
import { sandboxTestsProvider } from '../src/sandbox/tests-provider.js'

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
  return { ...r, runs }
}

const NODE: Files = {
  'package.json': JSON.stringify({ name: 'made-up', version: '1.0.0', scripts: { test: 'node --test' } }),
  'a.test.js': "require('node:test')('passes', () => {})\n",
}
const NOTE = "NEAT's sandbox has no `helm`, which may be why"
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

describe.skipIf(!run)('a change whose tests call a command only the sandbox lacks, in real Docker', () => {
  it.each([
    ['Node', NODE, { 'b.test.js': calls('helm') }],
    ['Python', PYTHON, { 'tests/test_b.py': "import subprocess\n\ndef test_tool():\n    subprocess.run(['helm', '--version'], check=True)\n" }],
    ['a workspace monorepo', WORKSPACES, { 'packages/b/y.test.js': calls('helm') }],
  ])('%s: stays a fail, run again, that names the command', async (_what, base, change) => {
    const r = await gate(base, change)
    expect(r.status, r.detail).toBe('fail')
    expect(r.detail).toContain(NOTE)
    expect(r.coverage?.note).toContain(NOTE)
    expect(r.runs).toBe(3)
  }, 900_000)

  it.each([
    ['a misspelled command', { 'b.test.js': calls('helmm') }],
    ['a command the image has', { 'b.test.js': "require('node:test')('breaks', () => { throw new Error('spawnSync git ENOENT') })\n" }],
  ])('says nothing of %s', async (_what, change) => {
    const r = await gate(NODE, change)
    expect(r.status, r.detail).toBe('fail')
    expect(r.detail).not.toContain('which may be why')
  }, 900_000)

  it('passes a change whose tests call no such command', async () => {
    const r = await gate(NODE, { 'b.test.js': calls('git') })
    expect(r.status, r.detail).toBe('pass')
  }, 900_000)
})

// The tools every planned image has for tests to call (neat#2520), all run offline.
const TOOLS = 'curl wget gpg openssl ssh-keygen unzip zip xz bzip2 file ps patch jq git make g++ python3'
const signs = (expected: string): string => `const { test } = require('node:test')
const assert = require('node:assert')
const { execFileSync, execSync } = require('node:child_process')
const fs = require('node:fs')
test('signs a file and checks it', () => {
  const home = fs.mkdtempSync('/tmp/gpg-')
  const gpg = (...args) => execFileSync('gpg', ['--homedir', home, '--batch', '--pinentry-mode', 'loopback', '--passphrase', '', ...args], { encoding: 'utf8' })
  gpg('--quick-gen-key', 'made-up@example.test', 'default', 'default', 'never')
  fs.writeFileSync(home + '/note', 'hello')
  gpg('--output', home + '/note.gpg', '--sign', home + '/note')
  assert.equal(gpg('--decrypt', home + '/note.gpg'), '${expected}')
})
test('has the everyday tools', () => {
  for (const name of '${TOOLS}'.split(' ')) execSync('command -v ' + name)
})
`
const signsPython = (expected: string): string => `import subprocess, tempfile, pathlib

def test_signs():
    home = tempfile.mkdtemp()
    def gpg(*args):
        return subprocess.run(["gpg", "--homedir", home, "--batch", "--pinentry-mode", "loopback", "--passphrase", "", *args], check=True, capture_output=True, text=True).stdout
    gpg("--quick-gen-key", "made-up@example.test", "default", "default", "never")
    note = pathlib.Path(home, "note")
    note.write_text("hello")
    gpg("--output", f"{home}/note.gpg", "--sign", str(note))
    assert gpg("--decrypt", f"{home}/note.gpg") == "${expected}"

def test_tools():
    for name in "${TOOLS}".split():
        subprocess.run(["sh", "-c", f"command -v {name}"], check=True)
`

describe.skipIf(!run)('a change whose tests call gpg, in real Docker', () => {
  it.each([
    ['Node', NODE, (expected: string): Files => ({ 'b.test.js': signs(expected) })],
    ['Python', PYTHON, (expected: string): Files => ({ 'tests/test_b.py': signsPython(expected) })],
  ])('%s: passes, and fails when what it checks is wrong', async (_what, base, change) => {
    const good = await gate(base, change('hello'))
    expect(good.status, good.detail).toBe('pass')
    const bad = await gate(base, change('goodbye'))
    expect(bad.status, bad.detail).toBe('fail')
    expect(bad.detail).not.toContain('which may be why')
  }, 900_000)
})
