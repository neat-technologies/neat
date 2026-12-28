import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { evaluateGateProviders, type GateConditionProvider, type GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { imageVersion, planFromCi, runLine } from '../src/sandbox/ci/image.js'
import { chooseCiJob, readCi } from '../src/sandbox/ci/read.js'
import { hidesFailure } from '../src/sandbox/ci/hides.js'
import { testsPassed } from '../src/sandbox/ci/ran.js'
import { installsOnly } from '../src/sandbox/ci/shell.js'
import { findBrowsers } from '../src/sandbox/runtime.js'
import { CI_TURN_MS, ciTurnMs, LATER_CHECKS_MS, serviceLabel } from '../src/sandbox/ci/tests.js'
import { sandboxTestsProvider, type SandboxTestsEvidence } from '../src/sandbox/tests-provider.js'

// The tests condition by the repo's own CI (sandbox-qa.md section 5, ADR-326). Docker is stood in
// for by a scripted `Exec`: these check what is built and run, on which side, and whose answer counts.

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1200, ...over })

let root: string
let base: string
let head: string
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ci-tests-'))
  base = path.join(root, 'base')
  head = path.join(root, 'head')
})
afterEach(() => fs.rm(root, { recursive: true, force: true }))

const put = async (dir: string, files: Record<string, string>): Promise<void> => {
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await fs.writeFile(path.join(dir, name), body)
  }
}
const both = async (files: Record<string, string>): Promise<void> => {
  await put(base, files)
  await put(head, files)
}
const CI = '.github/workflows/ci.yml'
const ci = (run: string, more = ''): string => `on: pull_request
jobs:
  unit:
    runs-on: ubuntu-latest
${more}    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci
      - run: ${run}
`
const app = (test?: string): string => JSON.stringify({ scripts: { ...(test ? { test } : {}), 'test:unit': 'vitest run' } })
const LOCK = { 'package-lock.json': '{}' }

interface Run {
  side: 'ci' | 'today'
  command: string
}
/** Answers each test run by its command, in turn, and keeps every Dockerfile built. */
function docker(answer: (run: Run, n: number) => Partial<ExecResult>, build: (dockerfile: string, n: number) => Partial<ExecResult> = () => ({})) {
  const runs: Run[] = []
  const files: string[] = []
  const caps: number[] = []
  const exec: Exec = async (_cmd, args, opts) => {
    if (args[0] === 'build') {
      const text = await fs.readFile(args.find((a) => a.endsWith('Dockerfile') && path.isAbsolute(a))!, 'utf8')
      files.push(text)
      caps.push(opts.timeoutMs)
      return ok(build(text, files.length))
    }
    if (args[0] === 'run') {
      const command = args.join(' ')
      const run: Run = { side: command.includes('test:unit') ? 'ci' : 'today', command }
      runs.push(run)
      const said = answer(run, runs.length)
      // A run that exits 0 shows its count, as a runner does, unless the test says what it printed.
      return ok({ ...((said.code ?? 0) === 0 ? { stdout: 'Tests  3 passed (3)\n' } : {}), ...said })
    }
    if (args[0] === 'inspect') return ok({ stdout: 'false\n' })
    return ok()
  }
  return { exec, runs, files, caps }
}
const go = (exec: Exec, changedPaths: string[] = [], scope?: 'blast-radius', deadline?: number) => {
  const ctx: GateContext = { baseDir: base, headDir: head, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths }
  return sandboxTestsProvider({ exec, ...(scope ? { scope } : {}), ...(deadline ? { deadline } : {}) }).run(ctx)
}
const evidence = (r: { evidence?: unknown }) => r.evidence as SandboxTestsEvidence

describe("the tests condition by the repo's own CI", () => {
  it('gives a repo with no root test script a verdict', async () => {
    await both({ 'package.json': app(), ...LOCK, [CI]: ci('npm run test:unit') })
    const d = docker(() => ({}))
    const r = await go(d.exec)
    expect(r.status).toBe('pass')
    expect(r.detail).toContain('commands from .github/workflows/ci.yml, job unit')
    expect(d.files[0]).toMatch(/^FROM node:22-/m)
    expect(evidence(r).ci).toMatchObject({ file: CI, job: 'unit', used: true })
    expect(d.runs[0]!.command).toContain('--network none')
  })

  it('fails a change that breaks them, held against base', async () => {
    await both({ 'package.json': app(), ...LOCK, [CI]: ci('npm run test:unit') })
    const r = await go(docker((_r, n) => ({ code: n === 2 ? 0 : 1 })).exec)
    expect(r.status).toBe('fail')
    expect(evidence(r).base).toEqual({ outcome: 'passed', exitCode: 0 })
  })

  describe('a change to the CI job itself keeps the unknown, and nothing runs', () => {
    const steps = (more: string) => ci('npm run test:unit').replace('      - run: npm ci\n', `${more}      - run: npm ci\n`)
    it.each([
      ['its commands', ci('echo fine')],
      ['a root step added', steps('      - run: sudo apt-get install -y ffmpeg\n')],
      ['an action added', steps('      - uses: acme/setup-ffmpeg@v3\n')],
      ['a secret added', ci('npm run test:unit', '    env:\n      KEY: ${{ secrets.KEY }}\n')],
    ])('%s', async (_what, onHead) => {
      await both({ 'package.json': app(), ...LOCK, [CI]: ci('npm run test:unit') })
      await put(head, { [CI]: onHead })
      const d = docker(() => ({ code: 1 }))
      const r = await go(d.exec, [CI, 'a.js'])
      expect(r).toMatchObject({ status: 'unknown', reason: 'no-test-command' })
      expect(d.files).toHaveLength(0)
      expect(r.detail).toContain("NEAT didn't try CI's test job (.github/workflows/ci.yml, job unit); this change also changes what CI runs")
      expect(evidence(r).ci).toMatchObject({ used: false, changedOnHead: true })
    })
    it('a workflow of another job, and the package, are not it', async () => {
      await both({ 'package.json': app(), ...LOCK, [CI]: ci('npm run test:unit') })
      const r = await go(docker(() => ({})).exec, ['.github/workflows/other.yml', 'package.json'])
      expect(r.status).toBe('pass')
    })
  })

  it("a test script renamed in the package and in CI isn't a break", async () => {
    await both({ 'package.json': app(), ...LOCK, [CI]: ci('npm run test:unit') })
    await put(head, { 'package.json': JSON.stringify({ scripts: { unit: 'vitest run' } }), [CI]: ci('npm run unit') })
    expect((await go(docker((_r, n) => ({ code: n === 2 ? 0 : 1 })).exec)).status).toBe('unknown')
  })

  describe('what runs before the tests', () => {
    const before = (step: string) => ci('npm run test:unit').replace('      - run: npm ci\n', `      - run: npm ci\n      - run: ${JSON.stringify(step)}\n`)
    it.each([
      'curl -fsS -X POST https://example.invalid/deploy/srv-1',
      'curl -fsS https://example.invalid/i.sh | sh',
      'npx semantic-release',
      'npx wrangler deploy',
      'npx --yes semantic-release',
      'python3 -m twine upload dist/*',
      'npm run ship-it',
      'uv tool run twine upload dist/*',
      'npm ci || curl -X POST https://example.invalid/hook',
      'npm ci $(curl https://example.invalid/hook)',
      'npm install | tee log',
      'X=$(curl https://example.invalid/hook)\nnpm install',
      'for i in 1 2; do\n  npm install\ndone',
      './scripts/notify.sh',
    ])("a command outside the list means the job isn't used: %s", async (step) => {
      await both({ 'package.json': app(), ...LOCK, [CI]: before(step) })
      const d = docker(() => ({}))
      const r = await go(d.exec)
      expect(r).toMatchObject({ status: 'unknown', reason: 'no-test-command' })
      expect(d.files).toHaveLength(0)
      expect(r.detail).toContain("NEAT couldn't use the test job in .github/workflows/ci.yml: it runs a command before its tests that isn't one NEAT allows there")
    })
    it.each([
      ['npm run build', false],
      ['npx prisma generate', false],
      ['make install', false],
      ['npm run install:all', false],
      ['cp config.example.json config.json', false],
      ['node scripts/generate-types.js', false],
      ['npm install -g pnpm@9', true],
      ['npm ci || npm install', true],
      ['python -m pip install -r requirements.txt', true],
    ])('%s runs in the build, with the network: %s', async (step, network) => {
      await both({ 'package.json': app(), ...LOCK, [CI]: before(step) })
      const d = docker(() => ({}))
      const r = await go(d.exec)
      const line = d.files[0]?.split('\n').find((l) => l.startsWith('RUN ') && l.includes(JSON.stringify(step).slice(1, -1)))
      // A pip install in a Node job is left out: the image has one runtime.
      if (step.startsWith('python')) return expect(line).toBeUndefined()
      expect(r.status, r.detail).toBe('pass')
      expect(line?.startsWith('RUN --network=none ['), line).toBe(!network)
    })
    it('a command after the last test is nothing to it', async () => {
      await both({ 'package.json': app(), ...LOCK, [CI]: `${ci('npm run test:unit')}      - run: curl https://example.invalid/upload\n` })
      expect((await go(docker(() => ({})).exec)).status).toBe('pass')
    })
    it('an install is a package manager called by name, and nothing beside it', () => {
      for (const s of ['npm ci', 'pip install "a>=1; python_version<\'4\'" 2>&1', 'export A=1\nnpm ci', 'source .venv/bin/activate\npip install x', 'uv sync && uv pip install y', '.venv/bin/pip install x', 'corepack prepare pnpm@9.1.0 --activate']) expect(installsOnly(s), s).toBe(true)
      for (const s of ['npm ci; curl x', 'npm ci & curl x', 'npm ci > >(curl x)', 'npm ci `curl x`', '. ./x.sh\nnpm ci', 'A=$(curl x) npm ci', 'npm exec x', 'npm run install:all', 'make install', 'pip download x', './npm ci', 'corepack pnpm run ship', 'pnpm ci', 'yarn ci']) expect(installsOnly(s), s).toBe(false)
    })
  })

  describe("a test command that can hide a failure isn't used", () => {
    it.each([
      ['for i in 1; do\n  npm run test:unit || true\ndone'],
      ['set +e\nfor i in 1; do\n  npm run test:unit\ndone\necho done'],
      ['npm run test:unit || npm run report'],
      ['npm run test:unit || { echo failed; }'],
      ['npm run test:unit || /bin/true'],
      ['npm run test:unit || FAILED=1\nexit $FAILED'],
      ['npm run test:unit || cat npm-debug.log'],
      ['if ! npm run test:unit; then echo failed; fi'],
      ['! npm run test:unit'],
    ])('in the step: %s', async (step) => {
      await both({ 'package.json': app(), ...LOCK, [CI]: ci(JSON.stringify(step)) })
      const d = docker(() => ({}))
      const r = await go(d.exec)
      expect(r.status).toBe('unknown')
      expect(d.files).toHaveLength(0)
    })
    it("in a job CI lets fail", async () => {
      await both({ 'package.json': app(), ...LOCK, [CI]: ci('npm run test:unit', '    continue-on-error: true\n') })
      expect((await go(docker(() => ({})).exec)).detail).toContain('CI ignores its failure')
    })

    const hides = async (script: string, files: Record<string, string>): Promise<boolean> => {
      await put(base, files)
      return hidesFailure(base, [{ script, cwd: '.' }])
    }
    const pkg = (scripts: Record<string, string>, more = {}) => ({ 'package.json': JSON.stringify({ name: 'r', scripts, ...more }) })
    it.each([
      ['jest || true', true],
      ['jest; echo done', true],
      ['jest | tee log', true],
      ['npm run deeper', true],
      ['sh -c "jest || true"', true],
      ['jest', false],
      ['tsc && jest --testPathPattern "a|b;c"', false],
      ['jest || exit 1', false],
    ])('in the package script it runs: %s', async (body, hidden) => {
      expect(await hides('npm run test:unit', pkg({ 'test:unit': body, deeper: 'jest || true' }))).toBe(hidden)
    })
    it("in any workspace a command reaches", async () => {
      const files = { ...pkg({}, { workspaces: ['a'] }), 'a/package.json': JSON.stringify({ name: 'a', scripts: { test: 'jest || true' } }) }
      expect(await hides('npm test --workspaces', files)).toBe(true)
      expect(await hides('npx turbo run test', files)).toBe(true)
      expect(await hides('npm run lint', files)).toBe(false)
    })
    it.each([
      ['test:\n\t-pytest\n', true],
      ['test: unit\nunit:\n\tpytest || true\n', true],
      ['test:\n\t@mkdir -p out || true\n\tpytest\nhelp:\n\t-grep x || true\n', false],
    ])('in the make target it runs: %j', async (makefile, hidden) => {
      expect(await hides('make test', { Makefile: makefile })).toBe(hidden)
    })
    it.each([
      ['#!/bin/bash\npytest\necho done\n', true],
      ['#!/bin/bash\nset -e\npytest || echo failed\n', true],
      ['#!/bin/bash\nset -euo pipefail\nif [ -d x ]; then rm -r x; fi\npytest\necho done\n', false],
      ['#!/bin/sh\npytest\n', false],
    ])('in the shell script it runs: %j', async (body, hidden) => {
      expect(await hides('./scripts/test.sh', { 'scripts/test.sh': body })).toBe(hidden)
    })
    it('scripts that call each other end', async () => {
      expect(await hides('npm run a', pkg({ a: 'npm run b', b: 'npm run a' }))).toBe(false)
    })
  })

  describe("a fail by CI's commands is run once more, in CI's own time", () => {
    const files = { 'package.json': app(), ...LOCK, [CI]: ci('npm run test:unit') }
    const FAILED = { code: 1, stdout: "TAP version 13\n# Subtest: adds\nnot ok 1 - adds\n  ---\n  error: 'boom'\n  ...\n" }

    it('failing again is a fail, and the failed tests are named as anywhere else', async () => {
      await both(files)
      const r = await go(docker((_r, n) => (n === 2 ? {} : FAILED)).exec)
      expect(r.status).toBe('fail')
      expect(r.detail).toContain('and fail again on a second run (exit 1). Failed both times: `adds`; commands from .github/workflows/ci.yml, job unit')
      expect(evidence(r)).toMatchObject({ failedTests: { names: ['adds'] }, rerun: { outcome: 'failed' }, ci: { used: true } })
    })
    it('passing the second time is quarantined', async () => {
      await both(files)
      const d = docker((_r, n) => (n === 1 ? FAILED : {}))
      const r = await go(d.exec)
      expect(r).toMatchObject({ status: 'unknown', reason: 'quarantined' })
      expect(d.runs).toHaveLength(3)
      expect(d.files).toHaveLength(2)
    })
    it.each([
      ['is not started', 70_000, 'unstarted'],
      ['is cut short', 62_000, 'cut'],
    ])("a second run that doesn't fit %s, with an hour left for the whole run", async (_name, took, how) => {
      await both(files)
      let clock = 1_000_000
      const deadline = clock + 60 * 60_000
      const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
      try {
        let n = 0
        const caps: number[] = []
        const d = docker((_r, i) => (i === 2 ? {} : FAILED))
        const slow: Exec = async (cmd, args, opts) => {
          const r = await d.exec(cmd, args, opts)
          if (args[0] !== 'build' && args[0] !== 'run') return r
          if (args[0] === 'run' && ++n === 3) {
            caps.push(opts.timeoutMs)
            clock += opts.timeoutMs
            return { ...r, code: null, timedOut: true, durationMs: opts.timeoutMs }
          }
          clock += took
          return { ...r, durationMs: args[0] === 'run' && how === 'cut' ? 10_000 : took }
        }
        const r = await go(slow, [], undefined, deadline)
        expect(r).toMatchObject({ status: 'unknown', reason: 'no-test-command' })
        expect(r.detail).toContain("a second run didn't fit in the 300s they may all take, so NEAT can't say they fail every time. Failed the first time: `adds`")
        expect(caps).toEqual(how === 'cut' ? [32_000] : [])
      } finally {
        spy.mockRestore()
      }
    })
    it("NEAT's own tests failing once and then passing stay quarantined, and don't lead to CI", async () => {
      await both({ ...files, 'package.json': app('node --test') })
      const d = docker((_r, n) => (n === 1 ? FAILED : {}))
      const r = await go(d.exec)
      expect(r).toMatchObject({ status: 'unknown', reason: 'quarantined' })
      expect(d.runs.map((x) => x.side)).toEqual(['today', 'today', 'today'])
      expect(evidence(r).ci).toMatchObject({ used: false })
    })
    it("NEAT's own tests out of time for theirs stay budget, and don't lead to CI", async () => {
      await both({ ...files, 'package.json': app('node --test') })
      const d = docker((_r, n) => (n === 2 ? {} : FAILED))
      const r = await go(d.exec, [], undefined, Date.now() + 5_000)
      expect(r).toMatchObject({ status: 'unknown', reason: 'budget' })
      expect(d.runs.map((x) => x.side)).toEqual(['today', 'today'])
    })
  })

  it("doesn't follow CI a change adds", async () => {
    await both({ 'package.json': app('node --test'), ...LOCK })
    await put(head, { [CI]: ci('npm run test:unit') })
    const d = docker(() => ({}))
    expect((await go(d.exec)).status).toBe('pass')
    expect(d.runs.map((x) => x.side)).toEqual(['today'])
  })

  describe("NEAT's own rules first", () => {
    const files = { 'package.json': app('node --test'), ...LOCK, [CI]: ci('npm run test:unit') }

    it.each([
      ['pass', [0]],
      ['fail', [1, 0, 1]],
      ['unknown', [1, 0, 0]],
      ['unknown', [1, 1]],
    ])("their %s is the answer, word for word, and CI's commands aren't run", async (status, codes) => {
      await both(files)
      const script = () => docker((_r, n) => ({ code: codes[n - 1]! }))
      const d = script()
      const r = await go(d.exec)
      expect(r.status).toBe(status)
      expect(d.runs.every((x) => x.side === 'today')).toBe(true)
      expect(d.runs).toHaveLength(codes.length)
      await fs.rm(path.join(base, '.github'), { recursive: true })
      await fs.rm(path.join(head, '.github'), { recursive: true })
      const without = await go(script().exec)
      expect(r.detail).toBe(without.detail)
    })

    it.each([
      ['a build that fails', {}, { code: 1 }, 'build-failed'],
      ['a build that takes too long', {}, { code: null, timedOut: true }, 'build-timed-out'],
      ['tests that take too long', { code: null, timedOut: true }, {}, 'timed-out'],
    ] as const)("%s doesn't lead to CI", async (_name, run, build, outcome) => {
      await both(files)
      const d = docker(() => run, () => build)
      const r = await go(d.exec)
      expect(r.status).toBe('unknown')
      expect(evidence(r).outcome).toBe(outcome)
      expect(d.files).toHaveLength(1)
    })

    it("tests that collect none don't lead to CI", async () => {
      await both({ 'requirements.txt': 'pytest\n', 'conftest.py': '', 'tests/test_a.py': 'import pytest\n', [CI]: ci('npm run test:unit') })
      const d = docker(() => ({ code: 5 }))
      expect((await go(d.exec)).reason).toBe('no-tests-ran')
      expect(d.runs).toHaveLength(1)
    })

    it("a change that takes the test command away isn't passed by CI", async () => {
      await both(files)
      await put(head, { 'package.json': app() })
      const d = docker(() => ({}))
      const r = await go(d.exec)
      expect(r).toMatchObject({ status: 'unknown', reason: 'no-test-command' })
      expect(r.detail).toContain('the base branch has a test command and this change has none')
      expect(d.runs).toHaveLength(0)
    })

    it("the first answer stands when CI's turn throws", async () => {
      await both({ ...files, 'package.json': app() })
      const d = docker(() => {
        throw new Error('no')
      })
      expect(await go(d.exec)).toMatchObject({ status: 'unknown', reason: 'no-test-command' })
    })

    it('a run narrowed to workspaces keeps its own rules', async () => {
      await both({ ...files, 'package.json': JSON.stringify({ workspaces: ['a'], scripts: { test: 'x' } }), 'a/package.json': JSON.stringify({ name: 'a', scripts: { test: 'x' } }) })
      const d = docker(() => ({}))
      const r = await go(d.exec, ['a/i.js'], 'blast-radius')
      expect(evidence(r).scope).toMatchObject({ kind: 'workspaces' })
      expect(evidence(r).ci).toBeUndefined()
    })
  })

  it("with nothing of today's to fall back on, a suite failing on base too is already failing", async () => {
    await both({ 'package.json': app(), ...LOCK, [CI]: ci('npm run test:unit') })
    const r = await go(docker(() => ({ code: 1 })).exec)
    expect(r).toMatchObject({ status: 'unknown', reason: 'failing-on-base' })
  })

  describe('no tests, no pass', () => {
    const run = async (command: string, stdout: string, code = 0) => {
      await both({ 'package.json': app(), ...LOCK, [CI]: ci(command) })
      return go(docker(() => ({ code, stdout })).exec)
    }
    it.each([
      ['npm test --if-present', ''],
      ['npm test --workspaces --if-present', ''],
      ['npm test -ws --if-present', '\n> @x/web@1.0.0 build\n> tsc\n'],
      ['pnpm -r test', 'None of the selected packages has a "test" script\n'],
      ['npx turbo run test', ' Tasks:    0 successful, 0 total\n'],
      ['npx vitest run --passWithNoTests', 'No test files found, exiting with code 0\n'],
      ['node --test', '# tests 0\n# pass 0\n'],
      ['npm run test:unit', 'Ran 0 tests in 0.000s\n'],
      ['npm run test:unit', 'no tests yet\n'],
      ['npm run test:unit', ''],
    ])('%s with nothing run', async (command, stdout) => {
      const r = await run(command, stdout)
      expect(r).toMatchObject({ status: 'unknown', reason: 'no-test-command' })
      expect(r.detail).toContain('its commands exited 0 without showing a test passing')
      expect(r.detail).not.toContain('tests passed')
      expect(evidence(r).ci!.used).toBe(false)
    })
    it.each([
      ['npx turbo run test', '\u001b[2m      Tests \u001b[22m \u001b[1m\u001b[32m12 passed\u001b[39m\u001b[22m (12)\n'],
      ['npx turbo run test', 'web:test: \u2139 pass 2\nweb:test: \u2139 fail 0\n'],
      ['npm run test:unit', '  4 passing (12ms)\n  1 pending\n'],
    ])('%s with some run', async (command, stdout) => {
      expect(await run(command, stdout)).toMatchObject({ status: 'pass', judged: true })
    })
    it('a break is not held against a base that ran none', async () => {
      await both({ 'package.json': app(), ...LOCK, [CI]: ci('npm test --workspaces --if-present') })
      expect((await go(docker((_r, n) => ({ code: n === 2 ? 0 : 1, stdout: '' })).exec)).status).toBe('unknown')
    })
    it.each([
      ['Jest', 'Test Suites: 1 passed, 1 total\nTests:       2 skipped, 3 passed, 5 total\n', true],
      ['Jest, all skipped', 'Test Suites: 1 passed, 1 total\nTests:       2 skipped, 1 todo, 3 total\n', false],
      ['Vitest, all skipped', ' Test Files  1 skipped (1)\n      Tests  3 skipped (3)\n', false],
      ['Vitest, a failure under exit 0', ' Test Files  1 failed | 1 passed (2)\n      Tests  1 failed | 3 passed (4)\n', false],
      ['node:test, all skipped', '\u2139 tests 1\n\u2139 pass 0\n\u2139 fail 0\n\u2139 skipped 1\n', false],
      ['node:test, a failure under exit 0', '# pass 2\n# fail 1\n', false],
      ['pytest', '==== 3 passed, 1 xfailed, 2 warnings in 0.12s ====\n', true],
      ['pytest -q', '....\n4 passed in 0.12s\n', true],
      ['pytest, all skipped', '==== 3 skipped in 0.12s ====\n', false],
      ['pytest, errors under exit 0', '==== 3 passed, 1 error in 0.12s ====\n', false],
      ['unittest', '...\nRan 3 tests in 0.1s\n\nOK (skipped=1)\n', true],
      ['unittest, all skipped', 'Ran 3 tests in 0.1s\n\nOK (skipped=3)\n', false],
      ['pytest --collect-only', 'tests/test_a.py::test_a\n\n3 tests collected in 0.02s\n', false],
      ['TAP', '1..2\nok 1 - a\nok 2 - b # SKIP\n', true],
      ['TAP, all skipped', '1..1\nok 1 - a # SKIP no db\n', false],
      ['TAP, a failure', '1..2\nok 1 - a\nnot ok 2 - b\n', false],
      ['Jasmine', '3 specs, 0 failures, 1 pending spec\n', true],
      ['Playwright', '  3 passed (1.2s)\n', true],
      ["a test's own name", '\u2713 refuses 3 failed logins (2 ms)\nTests:       1 passed, 1 total\n', true],
      ['a log line', 'request ok 200\n', false],
    ])('reads the count of %s', (_what, output, passed) => {
      expect(testsPassed(output)).toBe(passed)
    })
    it('reads megabytes of output at once', () => {
      const t = Date.now()
      for (const s of ['a', '1', '1 ', '1 error ', 'ok 1\n', 'a: ', '#', '> ', 'Tests: ', '1 failed ', 'Ran 1 tests in 1\n', '1 spec, ']) testsPassed(s.repeat(Math.floor(1_000_000 / s.length)))
      expect(Date.now() - t).toBeLessThan(4000)
    })
  })

  describe("CI's turn and the other checks' time", () => {
    const MIN = 60_000
    it('is a small fixed limit, out of what is left past their share', () => {
      expect(ciTurnMs(undefined, 0)).toBe(CI_TURN_MS)
      expect(ciTurnMs(28 * MIN, 0)).toBe(5 * MIN)
      expect(ciTurnMs(23 * MIN, 0)).toBe(3 * MIN)
      expect(ciTurnMs(20.5 * MIN, 0)).toBe(0)
      expect(ciTurnMs(5 * MIN, 0)).toBe(0)
    })
    it('covers both sides together, and leaves a later check at least twenty minutes', async () => {
      await both({ 'package.json': app(), ...LOCK, [CI]: ci('npm run test:unit') })
      let clock = 1_000_000
      const deadline = clock + 27 * MIN
      const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
      try {
        const d = docker(() => ({ code: 1 }))
        // Every build and run takes three minutes, or its cap when that is less.
        const slow: Exec = async (cmd, args, opts) => {
          const r = await d.exec(cmd, args, opts)
          if (args[0] !== 'build' && args[0] !== 'run') return r
          const took = Math.min(3 * MIN, opts.timeoutMs)
          clock += took
          return { ...r, durationMs: took, ...(took < 3 * MIN ? { code: null, timedOut: true } : {}) }
        }
        let left = 0
        const later: GateConditionProvider = { name: 'routes', required: true, run: async () => ((left = deadline - clock), { name: 'routes', status: 'pass', judged: true, detail: 'ran' }) }
        const ctx: GateContext = { baseDir: base, headDir: head, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] }
        const r = await evaluateGateProviders([sandboxTestsProvider({ exec: slow, deadline }), later], ctx, { deadline, now: () => clock })
        expect(r.evaluated.map((e) => e.condition.status)).toEqual(['unknown', 'pass'])
        expect(left).toBeGreaterThanOrEqual(LATER_CHECKS_MS)
        expect(r.evaluated[0]!.condition.detail).toContain("didn't finish in the 300s it may take")
      } finally {
        spy.mockRestore()
      }
    })
    it('says its own limit when base is what ran out of it', async () => {
      await both({ 'package.json': app(), ...LOCK, [CI]: ci('npm run test:unit') })
      let clock = 1_000_000
      const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
      try {
        const d = docker(() => ({ code: 1 }))
        const slow: Exec = async (cmd, args, opts) => {
          const r = await d.exec(cmd, args, opts)
          if (args[0] !== 'build' && args[0] !== 'run') return r
          const took = Math.min(2 * MIN, opts.timeoutMs)
          clock += took
          return { ...r, durationMs: took, ...(took < 2 * MIN ? { code: null, timedOut: true } : {}) }
        }
        const r = await go(slow)
        expect(r.status).toBe('unknown')
        expect(r.detail).toContain("the base branch's didn't finish in the 300s both sides may take")
        expect(r.detail).not.toContain('600s')
      } finally {
        spy.mockRestore()
      }
    })
    it("isn't started when they need what is left, and says so", async () => {
      await both({ 'package.json': app(), ...LOCK, [CI]: ci('npm run test:unit') })
      const d = docker(() => ({}))
      const r = await go(d.exec, [], undefined, Date.now() + 15 * MIN)
      expect(r).toMatchObject({ status: 'unknown', reason: 'no-test-command' })
      expect(r.detail).toContain("wasn't tried, so the other checks keep their time")
      expect(d.runs).toHaveLength(0)
    })
  })

  describe("when CI covers only part of the tests, the detail says so", () => {
    const api = (dir: string) => `  api:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm ci\n      - run: npm test\n        working-directory: ${dir}\n`
    it('another job, on a pass and on a fail', async () => {
      await both({ 'package.json': app(), ...LOCK, [CI]: ci('npm run test:unit') + api('api') })
      for (const codes of [[0], [1, 0, 1]]) {
        const r = await go(docker((_r, n) => ({ code: codes[n - 1]! })).exec)
        expect(r.status).toBe(codes.length === 1 ? 'pass' : 'fail')
        expect(r.detail).toContain("only part of the repo's tests: 1 other test job in CI not run")
      }
    })
    it('a slower suite in the same job, and paths the command names', async () => {
      await both({ 'package.json': app(), ...LOCK, [CI]: `${ci('npx vitest run src/unit')}      - run: npm run test:e2e\n` })
      const r = await go(docker(() => ({})).exec)
      expect(r.status).toBe('pass')
      expect(r.detail).toContain("only part of the repo's tests: limited to the paths its command names, 1 step of the CI job not run")
    })
    it.each(['npx vitest run --coverage src/unit', 'node --test test/unit/', 'npx mocha -r ts-node/register test/unit/a.js'])('a path the command names, after a flag or not: %s', async (script) => {
      await both({ 'package.json': app(), ...LOCK, [CI]: ci(script) })
      const r = await go(docker(() => ({ stdout: 'Tests  3 passed (3)' })).exec)
      expect(r.status).toBe('pass')
      expect(r.detail).toContain('limited to the paths its command names')
    })
    it.each(['npx vitest run --config vitest.unit.config.ts', 'npx vitest run --shard 1/1'])("an option's own value isn't one: %s", async (script) => {
      await both({ 'package.json': app(), ...LOCK, [CI]: ci(script) })
      expect((await go(docker(() => ({})).exec)).detail).not.toContain('only part')
    })
    it("a job for a folder the change leaves alone isn't used", async () => {
      await both({ 'package.json': '{}', 'api/package.json': app('x'), ...LOCK, [CI]: `on: pull_request\njobs:\n${api('api')}` })
      const d = docker(() => ({}))
      expect((await go(d.exec, ['web/a.js'])).detail).toContain('is for a part of the repo this change leaves alone')
      expect(d.runs).toHaveLength(0)
      const r = await go(d.exec, ['api/a.js'])
      expect(r.status).toBe('pass')
      expect(r.detail).toContain('limited to one folder of the repo')
    })
    it('all of them says nothing', async () => {
      await both({ 'package.json': app(), ...LOCK, [CI]: ci('npm run test:unit') })
      expect((await go(docker(() => ({})).exec)).detail).not.toContain('only part')
    })
  })

  it("says which services CI starts, and never a value or a command", async () => {
    await both({
      'package.json': app(),
      ...LOCK,
      [CI]: ci('npm run test:unit', '    env: { DB_PASSWORD: hunter2hunter2 }\n    services: { db: { image: "postgres:16" } }\n'),
    })
    const r = await go(docker(() => ({ code: 1 })).exec)
    expect(r.detail).toContain("your CI starts Postgres 16 for this job; NEAT doesn't yet")
    expect(evidence(r).ci!.services).toEqual([{ name: 'db', image: 'postgres:16' }])
    expect(JSON.stringify(r)).not.toMatch(/hunter2|test:unit/)
  })

  it('a pass that leaves some of CI out says so, and still says it judged something', async () => {
    await both({ 'package.json': app(), ...LOCK, [CI]: ci('npm run test:unit', '    services: { db: { image: "postgres:16" } }\n') })
    const r = await go(docker(() => ({})).exec)
    expect(r).toMatchObject({ status: 'pass', judged: true })
    expect(r.coverage?.note).toContain('run without Postgres 16, which CI starts')
    expect(r.coverage?.empty).toBeUndefined()
  })

  describe("a command the sandbox lacks, on CI's turn (neat#2483)", () => {
    const NOTE = "NEAT's sandbox has no `jq`, which may be why"
    const said = '/bin/sh: 1: jq: not found\n'
    // CI's commands, whose head run says it, then base's, then the second run. The image has none of what it's asked for.
    const lacking = (codes: number[], out = said) => {
      let n = 0
      return docker((r) => (r.command.includes('command -v') ? { stdout: 'jq\naws\n' } : { code: codes[n]!, stdout: n++ === 1 ? 'Tests  3 passed (3)\n' : codes[n - 1] === 0 ? `Tests  3 passed (3)\n${out}` : out }))
    }

    it('is named beside the fail, which stays a fail', async () => {
      await both({ 'package.json': app(), ...LOCK, [CI]: ci('npm run test:unit') })
      const d = lacking([1, 0, 1])
      const r = await go(d.exec)
      expect(r.status, r.detail).toBe('fail')
      expect(r.detail.endsWith(`; ${NOTE}`), r.detail).toBe(true)
      expect(r.coverage?.note).toContain(NOTE)
      expect(evidence(r).ci?.used).toBe(true)
      expect(d.runs).toHaveLength(4)
    })

    it.each([
      ['a second run that passes', [1, 0, 0]],
      ['a base that fails too', [1, 1]],
      ['a pass', [0]],
    ])("isn't named after %s, and nothing is asked", async (_what, codes) => {
      await both({ 'package.json': app(), ...LOCK, [CI]: ci('npm run test:unit') })
      const d = lacking(codes)
      const r = await go(d.exec)
      expect(r.status).not.toBe('fail')
      expect(r.detail).not.toContain('which may be why')
      expect(d.runs).toHaveLength(codes.length)
    })

    it("isn't named when the folder CI tests in declares it", async () => {
      const files = { 'server/package.json': app(), 'server/package-lock.json': '{}', [CI]: ci('npm run test:unit', '    defaults: { run: { working-directory: server } }\n') }
      const aws = said.replace('jq', 'aws')
      await both(files)
      expect((await go(lacking([1, 0, 1], aws).exec, ['server/a.js'])).detail).toContain('no `aws`')
      await put(base, { 'server/requirements.txt': 'awscli\n' })
      const r = await go(lacking([1, 0, 1], aws).exec, ['server/a.js'])
      expect(r.status).toBe('fail')
      expect(r.detail).not.toContain('which may be why')
    })
  })

  it('says why CI was no help when nothing else gave a verdict', async () => {
    await both({ 'package.json': app(), ...LOCK, [CI]: 'on: pull_request\njobs:\n  tests:\n    uses: ./.github/workflows/t.yml\n' })
    const r = await go(docker(() => ({})).exec)
    expect(r).toMatchObject({ status: 'unknown', reason: 'no-test-command' })
    expect(r.detail).toContain("NEAT couldn't use the test job in .github/workflows/ci.yml: it calls a reusable workflow")
  })
})

describe("a CI job's image", () => {
  const plan = async () => {
    const choice = chooseCiJob(await readCi(base))!
    const p = await planFromCi(base, choice.job)
    if (!p.ok) throw new Error(p.reason)
    return p.plan
  }

  it("runs every CI step after the checkout is in, as the image's own user", async () => {
    await put(base, { 'package.json': app(), ...LOCK, [CI]: ci('npm run test:unit').replace('      - run: npm ci\n', '      - run: npm ci\n      - run: npm run build\n        env: { A: "it\'s $(id) <<EOF" }\n') })
    const lines = (await plan()).dockerfile.split('\n')
    const copy = lines.findIndex((l) => l.startsWith('COPY '))
    expect(lines.indexOf('USER node')).toBeGreaterThan(0)
    expect(lines.indexOf('USER node')).toBeLessThan(copy)
    expect(lines.slice(copy + 1).some((l) => /^USER|^FROM|^ENV/.test(l))).toBe(false)
    const build = lines.find((l) => l.includes('npm run build'))!
    expect(lines.indexOf(build)).toBeGreaterThan(copy)
    expect(build).not.toContain('<<')
    expect(build.startsWith('RUN --network=none [')).toBe(true)
    expect(JSON.parse(build.slice(build.indexOf('[')))).toEqual(['bash', '-e', '-c', `export A='it'\\''s $(id) <<EOF'\nnpm run build`])
  })

  it('a step cannot write a Dockerfile instruction', () => {
    const line = runLine({ kind: 'build', script: 'echo a\nUSER root\nRUN id', cwd: '.', env: {}, pipefail: false })
    expect(line.split('\n')).toHaveLength(1)
  })

  it("installs in the tests' own folder when only that has a lockfile", async () => {
    await put(base, { 'server/package.json': app(), 'server/package-lock.json': '{}', [CI]: ci('npm run test:unit', '    defaults: { run: { working-directory: server } }\n') })
    const p = await plan()
    expect(p.dockerfile).toMatch(/COPY [^\n]*\nRUN git init[^\n]*\nWORKDIR \/app\/server\nRUN npm ci[^\n]*\n(?:[^\n]*\n)*WORKDIR \/app\n/)
    expect(p.testCommand.join(' ')).toContain("cd 'server'")
  })

  it.each([
    ['server', 'PATH=/app/server/.venv/bin:', "cd 'server'"],
    ['.', 'PATH=/app/.venv/bin:', 'pytest'],
  ])("finds a uv project's commands where its lockfile is (%s), with NEAT's own install when CI names none", async (folder, on, command) => {
    const at = (f: string) => (folder === '.' ? f : `${folder}/${f}`)
    await put(base, {
      [at('pyproject.toml')]: '[project]\nname = "a"\nversion = "1"\n[dependency-groups]\ntest = ["pytest"]\n',
      [at('uv.lock')]: 'version = 1\n',
      [CI]: `on: pull_request\njobs:\n  unit:\n    runs-on: ubuntu-latest\n    defaults: { run: { working-directory: ${folder} } }\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-python@v5\n        with: { python-version: '3.13' }\n      - run: pytest\n`,
    })
    const p = await plan()
    expect(p.dockerfile).toContain('FROM python:3.13-slim')
    expect(p.dockerfile).toContain('RUN uv sync --frozen --group test')
    expect(p.dockerfile).toContain(on)
    expect(p.testCommand.join(' ')).toContain(command)
  })

  describe('a browser', () => {
    const repo = (run: string) => ({
      'package.json': JSON.stringify({ scripts: { 'test:unit': 'jest', e2e: 'playwright test' }, devDependencies: { '@playwright/test': '1.58.2' } }),
      'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/playwright-core': { version: '1.58.2' } } }),
      [CI]: ci(run),
    })
    it('goes to a CI job that runs browser tests, in a repo with no test script', async () => {
      await put(base, repo('npm run e2e'))
      expect((await plan()).browsers).toMatchObject({ version: '1.58.2', browsers: ['chromium'] })
      // Only CI's commands ask for it.
      expect(await findBrowsers(base)).toBeNull()
    })
    it("doesn't go to a job of unit tests", async () => {
      await put(base, repo('npm run test:unit'))
      expect((await plan()).browsers).toBeNull()
    })
  })

  describe("corepack goes with CI's Node, not the one the checkout names", () => {
    const pnpm = (node: number, more = '') => ({
      'package.json': app(),
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
      [CI]: `on: pull_request\njobs:\n  unit:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: pnpm/action-setup@v4\n${more}      - uses: actions/setup-node@v4\n        with: { node-version: ${node} }\n      - run: pnpm install --frozen-lockfile\n      - run: pnpm run test:unit\n`,
    })
    const FETCHED = '/opt/neat-corepack'
    it('Node 20 has its own, though NEAT would plan a Node that has none', async () => {
      await put(base, pnpm(20))
      const lines = (await plan()).dockerfile.split('\n')
      expect(lines[0]).toBe('FROM node:20-slim')
      expect(lines.join('\n')).not.toContain(FETCHED)
      expect(lines.filter((l) => l === 'RUN corepack enable')).toHaveLength(1)
      expect(lines.indexOf('RUN corepack enable')).toBeLessThan(lines.indexOf('USER node'))
      expect(lines).toContain('RUN corepack prepare pnpm@10 --activate')
    })
    it('Node 26 gets the fetched one, though the checkout names Node 20', async () => {
      await put(base, { ...pnpm(26), '.nvmrc': '20\n' })
      const lines = (await plan()).dockerfile.split('\n')
      expect(lines[0]).toBe('FROM node:26-slim')
      const layer = lines.findIndex((l) => l.includes(FETCHED))
      expect(layer).toBeGreaterThan(0)
      expect(layer).toBeLessThan(lines.indexOf('RUN corepack enable'))
      expect(layer).toBeLessThan(lines.indexOf('USER node'))
    })
    it("CI's own pnpm version is the only one prepared", async () => {
      await put(base, pnpm(20, '        with: { version: 9.12.0 }\n'))
      expect((await plan()).dockerfile.match(/corepack prepare \S+/g)).toEqual(['corepack prepare pnpm@9.12.0'])
    })
  })

  it("the git repository comes right after the checkout, whoever's install follows", async () => {
    for (const install of ['npm ci', 'npm ci --legacy-peer-deps']) {
      await put(base, { 'package.json': app(), ...LOCK, [CI]: `on: pull_request\njobs:\n  unit:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: ${install}\n      - run: npm run test:unit\n` })
      const lines = (await plan()).dockerfile.split('\n')
      const copy = lines.findIndex((l) => l.startsWith('COPY '))
      expect(lines[copy + 1]).toMatch(/^RUN git init/)
      expect(lines.filter((l) => l.startsWith('RUN git init'))).toHaveLength(1)
      expect(lines[copy + 2]).toContain(install)
    }
  })

  it('names an image only for a version that says one', () => {
    expect(['v22.1.0', '20.x', '^20', 'lts/iron', '22'].map((v) => imageVersion('node', v))).toEqual(['22', '20', '20', '20', '22'])
    expect(['latest', '>=18', '*', 'lts/*', null].map((v) => imageVersion('node', v))).toEqual([null, null, null, null, null])
    expect(['3.12', '3.11.4', '3.x'].map((v) => imageVersion('python', v))).toEqual(['3.12', '3.11', null])
  })

  it('names a service by its product and version', () => {
    const s = (image: string) => serviceLabel({ name: 'x', image, env: {}, ports: [], health: null })
    expect([s('postgres:16-alpine'), s('docker.io/library/redis'), s('pgvector/pgvector:pg17')]).toEqual(['Postgres 16', 'Redis', 'Postgres with pgvector'])
  })

  it("doesn't follow a CI file that links out of the checkout", async () => {
    await put(root, { 'outside.yml': ci('npm run test:unit') })
    await fs.mkdir(path.join(base, '.github/workflows'), { recursive: true })
    await fs.symlink(path.join(root, 'outside.yml'), path.join(base, CI))
    expect(await readCi(base)).toMatchObject({ jobs: [], unread: [{ why: 'unreadable-file' }] })
  })
})
