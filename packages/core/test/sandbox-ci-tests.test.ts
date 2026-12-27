import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { imageVersion, planFromCi, runLine } from '../src/sandbox/ci/image.js'
import { chooseCiJob, readCi } from '../src/sandbox/ci/read.js'
import { CI_TURN_MS, serviceLabel } from '../src/sandbox/ci/tests.js'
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
      return ok(answer(run, runs.length))
    }
    if (args[0] === 'inspect') return ok({ stdout: 'false\n' })
    return ok()
  }
  return { exec, runs, files, caps }
}
const go = (exec: Exec, changedPaths: string[] = [], scope?: 'blast-radius') => {
  const ctx: GateContext = { baseDir: base, headDir: head, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths }
  return sandboxTestsProvider({ exec, ...(scope ? { scope } : {}) }).run(ctx)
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
    const r = await go(docker((_r, n) => ({ code: n === 1 ? 1 : 0 })).exec)
    expect(r.status).toBe('fail')
    expect(evidence(r).base).toEqual({ outcome: 'passed', exitCode: 0 })
  })

  it("runs base's commands when head's CI drops them, and says so", async () => {
    await both({ 'package.json': app(), ...LOCK, [CI]: ci('npm run test:unit') })
    await put(head, { [CI]: ci('echo fine') })
    const d = docker((_r, n) => ({ code: n === 1 ? 1 : 0 }))
    const r = await go(d.exec)
    expect(r.status).toBe('fail')
    expect(d.runs.every((x) => x.side === 'ci')).toBe(true)
    expect(d.runs.some((x) => x.command.includes('echo fine'))).toBe(false)
    expect(r.detail).toContain("this change also changes what CI runs, and NEAT ran the base branch's commands")
    expect(evidence(r).ci!.changedOnHead).toBe(true)
  })

  it("doesn't follow CI a change adds", async () => {
    await both({ 'package.json': app('node --test'), ...LOCK })
    await put(head, { [CI]: ci('npm run test:unit') })
    const d = docker(() => ({}))
    expect((await go(d.exec)).status).toBe('pass')
    expect(d.runs.map((x) => x.side)).toEqual(['today'])
  })

  describe('never less than before', () => {
    const files = { 'package.json': app('node --test'), ...LOCK, [CI]: ci('npm run test:unit') }

    it("CI's commands don't pass on base: today's rules, and their pass", async () => {
      await both(files)
      const d = docker((x) => ({ code: x.side === 'ci' ? 1 : 0 }))
      const r = await go(d.exec)
      expect(r.status).toBe('pass')
      expect(d.runs.map((x) => x.side)).toEqual(['ci', 'ci', 'today'])
      expect(r.detail).toContain("its commands don't pass on the base branch in the sandbox")
      expect(evidence(r).ci!.used).toBe(false)
    })

    it("and their fail", async () => {
      await both(files)
      let todays = 0
      const r = await go(docker((x) => ({ code: x.side === 'ci' ? 1 : ++todays === 1 ? 1 : 0 })).exec)
      expect(r.status).toBe('fail')
    })

    it("CI's image doesn't build on head: today's rules", async () => {
      await both(files)
      const d = docker(() => ({}), (_f, n) => ({ code: n === 1 ? 1 : 0 }))
      const r = await go(d.exec)
      expect(r.status).toBe('pass')
      expect(d.runs.map((x) => x.side)).toEqual(['today'])
      expect(r.detail).toContain("its commands couldn't be run on this change")
    })

    it("the same plan as today's isn't run twice", async () => {
      await both({ 'package.json': app('node --test'), ...LOCK, [CI]: ci('npm test'), '.nvmrc': '22' })
      const d = docker(() => ({ code: 1 }))
      expect((await go(d.exec)).reason).toBe('failing-on-base')
      expect(d.runs).toHaveLength(2)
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

  it("keeps CI's turn to its own time", async () => {
    await both({ 'package.json': app('node --test'), ...LOCK, [CI]: ci('npm run test:unit') })
    const d = docker((x) => ({ code: x.side === 'ci' ? 1 : 0 }))
    await go(d.exec)
    expect(d.caps.slice(0, 2).every((ms) => ms <= CI_TURN_MS)).toBe(true)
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
    expect(JSON.parse(build.slice(4))).toEqual(['bash', '-e', '-c', `export A='it'\\''s $(id) <<EOF'\nnpm run build`])
  })

  it('a step cannot write a Dockerfile instruction', () => {
    const line = runLine({ kind: 'build', script: 'echo a\nUSER root\nRUN id', cwd: '.', env: {}, pipefail: false })
    expect(line.split('\n')).toHaveLength(1)
  })

  it("installs in the tests' own folder when only that has a lockfile", async () => {
    await put(base, { 'server/package.json': app(), 'server/package-lock.json': '{}', [CI]: ci('npm run test:unit', '    defaults: { run: { working-directory: server } }\n') })
    const p = await plan()
    expect(p.dockerfile).toMatch(/WORKDIR \/app\/server\nRUN npm ci[^\n]*\n(?:[^\n]*\n)*WORKDIR \/app\n/)
    expect(p.testCommand.join(' ')).toContain("cd 'server'")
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
