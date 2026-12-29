import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateCheckResult, GateVerdictFile, NoRegressionGateVerdict } from '@neat.is/types'
import { runGateCommand, type GateCommandDeps } from '../src/gate-cli.js'
import { runGateCheckCommand } from '../src/gate-verdict-file.js'
import { digestOf, digestOfFiles, readCoveredTree } from '../src/recon-subject.js'

// The verdict file and `neat gate check` (no-regression-gate.md section 7, neat-infra#490), over
// real git repositories. Only the gate's own evaluation is stood in for.

const DAY = 86_400_000
const RAN = new Date('2026-12-01T00:00:00.000Z')
const later = (ms: number) => new Date(RAN.getTime() + ms)

let root: string
let repo: string
let file: string
const gitIn = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, stdio: 'pipe' }).toString().trim()
const git = (...args: string[]) => gitIn(repo, ...args)
const write = (rel: string, body: string) => fs.writeFile(path.join(repo, rel), body)

async function initRepo(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true })
  gitIn(dir, 'init', '-q', '-b', 'main')
  gitIn(dir, 'config', 'user.email', 't@example.com')
  gitIn(dir, 'config', 'user.name', 't')
  gitIn(dir, 'config', 'core.autocrlf', 'false')
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'verdict-file-'))
  repo = path.join(root, 'app')
  file = path.join(repo, '.neat', 'verdict.json')
  await initRepo(repo)
  await write('.gitignore', 'ignored.log\n')
  await write('a.ts', 'export const a = 1\n')
  await fs.mkdir(path.join(repo, 'src'))
  await write('src/b.ts', 'export const b = 1\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'base')
})

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

const verdict = (tests: 'pass' | 'fail' | 'unknown' = 'pass'): NoRegressionGateVerdict => ({
  conditions: [
    { name: 'tests', status: tests, detail: 'a detail that must not be written', ...(tests === 'unknown' ? { reason: 'sandbox-unavailable' as const } : {}) },
  ],
  findings: [],
  passed: tests === 'pass',
})

async function gate(args: string[] = [], over: Partial<GateCommandDeps> = {}): Promise<{ code: number; err: string }> {
  const err: string[] = []
  const code = await runGateCommand(['--sandbox', '--verdict-file', '.neat/verdict.json', ...args], {
    cwd: repo,
    now: () => RAN,
    env: {},
    out: () => undefined,
    err: (s) => err.push(s),
    gate: async () => verdict(),
    ...over,
  })
  return { code, err: err.join('') }
}

async function check(args: string[] = [], now = later(DAY), cwd = repo): Promise<{ code: number; result: GateCheckResult }> {
  const out: string[] = []
  const code = await runGateCheckCommand([...args, '--json'], { cwd, now: () => now, out: (s) => out.push(s), err: () => undefined })
  return { code, result: JSON.parse(out.join('') || '{}') as GateCheckResult }
}

const readFile = async () => JSON.parse(await fs.readFile(file, 'utf8')) as GateVerdictFile
async function rewrite(edit: (v: GateVerdictFile) => void): Promise<void> {
  const v = await readFile()
  edit(v)
  await fs.writeFile(file, JSON.stringify(v))
}

describe('writing a verdict file', () => {
  it('names the hash of every covered file, under the digest the subject uses, and nothing from the conditions but their outcome', async () => {
    expect((await gate()).code).toBe(0)
    const v = await readFile()
    const sha = (s: string) => createHash('sha256').update(s).digest('hex')
    expect(v.files).toEqual([
      { path: '.gitignore', hash: sha('ignored.log\n') },
      { path: 'a.ts', hash: sha('export const a = 1\n') },
      { path: 'src/b.ts', hash: sha('export const b = 1\n') },
    ])
    expect(v.digest).toBe(digestOf(v.files.map((f) => ({ path: Buffer.from(f.path), hash: f.hash }))))
    expect(v.commit).toBe(git('rev-parse', 'HEAD'))
    expect(v.conditions).toEqual([{ name: 'tests', status: 'pass', required: true }])
    expect(v.expiresAt).toBe(later(14 * DAY).toISOString())
    expect(await fs.readFile(file, 'utf8')).not.toContain('must not be written')
  })

  it('never names an env file, an ignored file or installed dependencies', async () => {
    await write('.env', 'TOKEN=x\n')
    await write('src/.env.local', 'TOKEN=x\n')
    await write('ignored.log', 'x\n')
    await fs.mkdir(path.join(repo, 'node_modules'))
    await write('node_modules/x.js', 'x\n')
    await gate()
    expect((await readFile()).files.map((f) => f.path)).toEqual(['.gitignore', 'a.ts', 'src/b.ts'])
  })

  it('covers a committed example env file, which the run got, and never a real or an uncommitted one', async () => {
    await write('.env.example', 'TOKEN=\n')
    await write('.env.test', 'TOKEN=x\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'env')
    await write('src/.env.sample', 'TOKEN=\n')
    await gate()
    expect((await readFile()).files.map((f) => f.path)).toEqual(['.env.example', '.gitignore', 'a.ts', 'src/b.ts'])
    await write('.env.test', 'TOKEN=y\n')
    expect(await check()).toMatchObject({ code: 0, result: { ok: true } })
    await write('.env.example', 'TOKEN=changed\n')
    expect(await check()).toMatchObject({ code: 1, result: { ok: false, reason: 'stale' } })
  })

  it('writes a run that did not pass as one, over an earlier pass', async () => {
    await gate()
    expect((await gate([], { gate: async () => verdict('unknown') })).code).toBe(1)
    const v = await readFile()
    expect(v.passed).toBe(false)
    expect(v.conditions).toEqual([{ name: 'tests', status: 'unknown', reason: 'sandbox-unavailable', required: true }])
  })

  it('keeps a blast radius over the default limit as not required, and the file still counts (ADR-325)', async () => {
    const warned: NoRegressionGateVerdict = { ...verdict(), advisory: ['blast-radius'] }
    warned.conditions.push({ name: 'blast-radius', status: 'fail', detail: '61 files' })
    expect((await gate([], { gate: async () => warned })).code).toBe(0)
    expect((await readFile()).conditions).toContainEqual({ name: 'blast-radius', status: 'fail', required: false })
    expect(await check()).toMatchObject({ code: 0, result: { ok: true } })
  })

  it('writes nothing, and exits 1, when a file moved during the run', async () => {
    const r = await gate([], {
      gate: async () => {
        await write('a.ts', 'moved\n')
        return verdict()
      },
    })
    expect(r.code).toBe(1)
    expect(r.err).toContain('changed during the run')
    await expect(fs.stat(file)).rejects.toThrow()
  })

  it('is misuse without the sandbox, on another ref, at a narrowed scope, past the age cap, or over a file that is not a verdict', async () => {
    const ran = async (argv: string[], env = {}) =>
      runGateCommand(argv, { cwd: repo, env, out: () => undefined, err: () => undefined, gate: async () => verdict() })
    expect(await ran(['--verdict-file', 'v.json', '--tests', 'pass'])).toBe(2)
    expect(await ran(['--sandbox', '--verdict-file', 'v.json', '--head', 'HEAD'])).toBe(2)
    expect(await ran(['--sandbox', '--verdict-file', 'v.json'], { NEAT_GATE_SCOPE: 'blast-radius' })).toBe(2)
    expect(await ran(['--sandbox', '--verdict-file', 'v.json', '--max-age', '91'])).toBe(2)
    expect(await ran(['--sandbox', '--max-age', '5'])).toBe(2)
    expect(await ran(['--sandbox', '--verdict-file', 'a.ts'])).toBe(2)
    expect(await fs.readFile(path.join(repo, 'a.ts'), 'utf8')).toBe('export const a = 1\n')
  })
})

describe('neat gate check', () => {
  it('passes on the same files, after the verdict is committed, from a subdirectory, and in a fresh clone', async () => {
    await gate()
    expect((await check()).result).toMatchObject({ ok: true })
    git('add', '-A')
    git('commit', '-q', '-m', 'verdict')
    expect((await check()).code).toBe(0)
    expect((await check(['../.neat/verdict.json'], later(DAY), path.join(repo, 'src'))).code).toBe(0)
    const clone = path.join(root, 'clone')
    gitIn(root, 'clone', '-q', '--depth', '1', `file://${repo}`, clone)
    expect((await check([], later(DAY), clone)).code).toBe(0)
  })

  it('is stale when a covered file changed, went, or a new one came, and names them', async () => {
    await gate()
    await write('a.ts', 'export const a = 2\n')
    await fs.rm(path.join(repo, 'src/b.ts'))
    await write('new.ts', 'x\n')
    const { code, result } = await check()
    expect(code).toBe(1)
    expect(result).toMatchObject({
      ok: false,
      reason: 'stale',
      changedCount: 3,
      changed: [
        { path: 'a.ts', change: 'changed' },
        { path: 'new.ts', change: 'added' },
        { path: 'src/b.ts', change: 'missing' },
      ],
    })
  })

  it('sees an edit git is told not to look for', async () => {
    await gate()
    git('update-index', '--assume-unchanged', 'a.ts')
    await write('a.ts', 'export const a = 2\n')
    expect((await check()).result.reason).toBe('stale')
  })

  it('expires at its own age, and a shorter --max-age wins but a longer one does not', async () => {
    await gate(['--max-age', '5'])
    expect((await check([], later(5 * DAY - 1))).code).toBe(0)
    expect((await check([], later(5 * DAY))).result.reason).toBe('expired')
    expect((await check(['--max-age', '2'], later(3 * DAY))).result.reason).toBe('expired')
    expect((await check(['--max-age', '30'], later(6 * DAY))).result.reason).toBe('expired')
  })

  it('refuses a missing file, one that is not JSON, and one that is not a verdict', async () => {
    expect(await check()).toMatchObject({ code: 1, result: { ok: false, reason: 'missing' } })
    await fs.mkdir(path.dirname(file))
    for (const body of ['', '{', '[]', '{"passed":true}']) {
      await fs.writeFile(file, body)
      expect(await check()).toMatchObject({ code: 1, result: { ok: false, reason: 'unreadable' } })
    }
  })

  it('refuses a run that did not pass, and names the condition', async () => {
    await gate([], { gate: async () => verdict('fail') })
    const { code, result } = await check()
    expect(code).toBe(1)
    expect(result.reason).toBe('not-passed')
    expect(result.detail).toContain('tests')
  })

  it('refuses a file edited into contradicting itself', async () => {
    const edits: Array<(v: GateVerdictFile) => void> = [
      (v) => void (v.conditions[0]!.status = 'fail'),
      (v) => void (v.conditions[0]!.name = 'other'),
      (v) => void v.files.pop(),
      (v) => void (v.expiresAt = later(400 * DAY).toISOString()),
      (v) => {
        v.computedAt = later(10 * DAY).toISOString()
        v.expiresAt = later(20 * DAY).toISOString()
      },
    ]
    for (const edit of edits) {
      await gate()
      await rewrite(edit)
      expect((await check()).result.reason).toBe('unreadable')
    }
  })

  // The limit the contract states: the check compares files and can't tell a forged verdict.
  it('accepts a verdict nobody ran when its hashes are right, as the contract says', async () => {
    await gate([], { gate: async () => verdict('fail') })
    await write('a.ts', 'broken\n')
    const tree = await readCoveredTree(repo, file)
    await rewrite((v) => {
      v.passed = true
      v.conditions[0]!.status = 'pass'
      v.files = tree.files
      v.digest = digestOfFiles(tree.files)
    })
    expect((await check()).code).toBe(0)
  })

  it('exits 2 on misuse and outside a checkout', async () => {
    const run = (argv: string[], cwd = repo) => runGateCheckCommand(argv, { cwd, out: () => undefined, err: () => undefined })
    expect(await run(['--max-age', '0'])).toBe(2)
    expect(await run(['--max-age'])).toBe(2)
    expect(await run(['--force'])).toBe(2)
    expect(await run(['a', 'b'])).toBe(2)
    expect(await run([], root)).toBe(2)
  })
})

describe('a submodule', () => {
  it('counts as its commit, and one with uncommitted changes cannot be covered', async () => {
    const lib = path.join(root, 'lib')
    await initRepo(lib)
    await fs.writeFile(path.join(lib, 'x.txt'), 'x\n')
    gitIn(lib, 'add', '-A')
    gitIn(lib, 'commit', '-q', '-m', 'lib')
    git('submodule', '--quiet', 'add', lib, 'vendor')
    git('commit', '-q', '-m', 'submodule')
    expect((await gate()).code).toBe(0)
    expect((await check()).code).toBe(0)
    git('add', '-A')
    git('commit', '-q', '-m', 'verdict')
    // Cloned without its submodules: the directory is there, and what the run covered isn't.
    const clone = path.join(root, 'clone')
    gitIn(root, 'clone', '-q', repo, clone)
    expect((await check([], later(DAY), clone)).result).toMatchObject({ reason: 'stale', changed: [{ path: 'vendor', change: 'missing' }] })

    await fs.writeFile(path.join(repo, 'vendor/x.txt'), 'edited\n')
    expect((await check()).result.reason).toBe('checkout-unreadable')
    const r = await gate()
    expect(r.code).toBe(1)
    expect(r.err).toContain('vendor')
  })
})
