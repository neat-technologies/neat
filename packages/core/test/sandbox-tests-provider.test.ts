import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import { runArgs, DEFAULT_LIMITS, type Exec, type ExecResult } from '../src/sandbox/docker.js'
import { planTests } from '../src/sandbox/runtime.js'
import { sandboxTestsProvider, type SandboxTestsEvidence } from '../src/sandbox/tests-provider.js'

// The sandboxed tests condition (#1777). Docker is stood in for by a scripted `Exec`, so
// these check the decisions (what counts as pass, fail and unknown, and that the container
// and image are always removed), not Docker itself.

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({
  code: 0,
  timedOut: false,
  stdout: '',
  stderr: '',
  durationMs: 1200,
  ...over,
})

// A fake docker: answers by subcommand, records every call.
function fakeDocker(answers: Partial<Record<string, ExecResult>> = {}) {
  const calls: string[][] = []
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args])
    return answers[args[0]!] ?? ok()
  }
  const ran = (sub: string): boolean => calls.some((c) => c[1] === sub)
  return { exec, calls, ran }
}

let dir: string
const ctx = (): GateContext => ({
  baseDir: dir,
  headDir: dir,
  baseGraph: makeGraph(),
  headGraph: makeGraph(),
  changedPaths: [],
})
const write = (name: string, body: string): Promise<void> => fs.writeFile(path.join(dir, name), body)
const nodeApp = (): Promise<void> => write('package.json', JSON.stringify({ scripts: { test: 'node --test' } }))

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sandbox-test-'))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

// Head's run first, then base's (neat#2214): answer each test run in turn.
function runsInTurn(codes: number[], over: Partial<Record<string, ExecResult>> = {}) {
  const calls: string[][] = []
  let n = 0
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args])
    if (args[0] === 'run') return ok({ code: codes[n++] ?? 0 })
    if (args[0] === 'inspect') return ok({ stdout: 'false\n' })
    return over[args[0]!] ?? ok()
  }
  return { exec, calls, runs: () => n }
}

describe('the sandboxed tests provider', () => {
  it('replaces the built-in tests condition and is required', () => {
    const p = sandboxTestsProvider({ exec: fakeDocker().exec })
    expect(p.name).toBe('tests')
    expect(p.required).toBe(true)
    expect(p.section).toBe('sandbox')
  })

  it('passes when the tests exit 0', async () => {
    await nodeApp()
    const docker = fakeDocker({ inspect: ok({ stdout: 'false\n' }) })
    const r = await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(r.status).toBe('pass')
    expect((r.evidence as SandboxTestsEvidence).outcome).toBe('passed')
  })


  it('fails when the tests exit non-zero on head and pass on base', async () => {
    await nodeApp()
    const docker = runsInTurn([1, 0])
    const r = await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(r.status).toBe('fail')
    expect(r.detail).toContain('exit 1')
    expect(r.detail).toContain('they pass on base')
    expect((r.evidence as SandboxTestsEvidence).base).toEqual({ outcome: 'passed', exitCode: 0 })
  })

  it('is unknown, already failing, when the tests fail on base too, never a fail on head', async () => {
    await nodeApp()
    const docker = runsInTurn([1, 2])
    const r = await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(r.status).toBe('unknown')
    expect(r.detail).toMatch(/tests fail on base too \(exit 2 on base, 1 on head\)/)
    expect(r.reason).toBe('failing-on-base')
    expect((r.evidence as SandboxTestsEvidence).outcome).toBe('failing-on-base')
  })

  it("is unknown when head's tests fail and base's can't be run to compare", async () => {
    await nodeApp()
    let builds = 0
    const docker = runsInTurn([1], {})
    const exec: Exec = async (cmd, args, o) => (args[0] === 'build' && ++builds === 2 ? ok({ code: 1 }) : docker.exec(cmd, args, o))
    const r = await sandboxTestsProvider({ exec }).run(ctx())
    expect(r.status).toBe('unknown')
    expect(r.detail).toMatch(/base's could not be run to compare: the sandbox image did not build/)
    // Base's own reason: a build that failed is the repo's side.
    expect(r.reason).toBe('build-failed')
    expect((r.evidence as SandboxTestsEvidence).outcome).toBe('base-unrun')
  })

  it('never runs base when head passes', async () => {
    await nodeApp()
    const docker = runsInTurn([0, 1])
    const r = await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(r.status).toBe('pass')
    expect(docker.runs()).toBe(1)
  })

  it('is unknown without Docker, and builds nothing', async () => {
    await nodeApp()
    const docker = fakeDocker({ version: ok({ code: 1 }) })
    const r = await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(r.status).toBe('unknown')
    expect((r.evidence as SandboxTestsEvidence).outcome).toBe('no-docker')
    expect(docker.ran('build')).toBe(false)
  })

  it('is unknown when the checkout has no tests, and builds nothing', async () => {
    await write('package.json', JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }))
    const docker = fakeDocker()
    const r = await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(r.status).toBe('unknown')
    expect(r.detail).toContain('no test script')
    expect(docker.ran('build')).toBe(false)
  })

  it('is unknown when the image does not build, and still removes the image', async () => {
    await nodeApp()
    const docker = fakeDocker({ build: ok({ code: 1 }) })
    const r = await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(r.status).toBe('unknown')
    expect((r.evidence as SandboxTestsEvidence).outcome).toBe('build-failed')
    expect(docker.ran('run')).toBe(false)
    expect(docker.ran('rmi')).toBe(true)
  })

  it('is unknown on the time cap, and force-removes the container', async () => {
    await nodeApp()
    const docker = fakeDocker({ run: ok({ code: null, timedOut: true }) })
    const r = await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(r.status).toBe('unknown')
    expect((r.evidence as SandboxTestsEvidence).outcome).toBe('timed-out')
    expect(docker.calls.some((c) => c[1] === 'rm' && c.includes('--force'))).toBe(true)
  })

  it('is unknown, not fail, when the run was killed at the memory cap', async () => {
    await nodeApp()
    const docker = fakeDocker({ run: ok({ code: 137 }), inspect: ok({ stdout: 'true\n' }) })
    const r = await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(r.status).toBe('unknown')
    expect((r.evidence as SandboxTestsEvidence).outcome).toBe('out-of-memory')
  })

  it('is unknown when a Python runner collected no tests', async () => {
    await write('requirements.txt', 'pytest\n')
    await fs.mkdir(path.join(dir, 'tests'))
    const docker = fakeDocker({ run: ok({ code: 5 }), inspect: ok({ stdout: 'false\n' }) })
    const r = await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(r.status).toBe('unknown')
    expect((r.evidence as SandboxTestsEvidence).outcome).toBe('no-tests-ran')
  })

  it('always removes the container and the image, and writes nothing to the checkout', async () => {
    await nodeApp()
    const docker = fakeDocker({ inspect: ok({ stdout: 'false\n' }) })
    await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(docker.ran('rm')).toBe(true)
    expect(docker.ran('rmi')).toBe(true)
    expect(await fs.readdir(dir)).toEqual(['package.json'])
  })

  it('never carries test output in the condition or the evidence', async () => {
    await nodeApp()
    const secret = 'AKIA-LEAKED-IN-TEST-OUTPUT'
    const docker = fakeDocker({ run: ok({ code: 1, stdout: secret, stderr: secret }), inspect: ok({ stdout: 'false\n' }) })
    const r = await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(JSON.stringify(r)).not.toContain(secret)
  })
})

describe('the sandbox run flags', () => {
  const args = runArgs({ image: 'img', name: 'box', command: ['npm', 'test'], limits: DEFAULT_LIMITS })

  it('cuts the network and caps memory, CPU and processes', () => {
    expect(args.slice(args.indexOf('--network'), args.indexOf('--network') + 2)).toEqual(['--network', 'none'])
    expect(args).toContain('--memory')
    expect(args).toContain('--cpus')
    expect(args).toContain('--pids-limit')
    expect(args.slice(args.indexOf('--cap-drop'), args.indexOf('--cap-drop') + 2)).toEqual(['--cap-drop', 'ALL'])
  })

  it('mounts nothing and passes no environment', () => {
    for (const flag of ['-v', '--volume', '--mount', '-e', '--env', '--env-file', '--privileged']) {
      expect(args).not.toContain(flag)
    }
  })
})

describe('planning a test run', () => {
  it('reads the Node version and the package manager from the checkout', async () => {
    await write('package.json', JSON.stringify({ scripts: { test: 'vitest run' }, engines: { node: '>=22' } }))
    await write('pnpm-lock.yaml', '')
    const r = await planTests(dir)
    expect(r.ok && r.plan.runtime).toBe('node')
    expect(r.ok && r.plan.dockerfile).toContain('FROM node:22-slim')
    expect(r.ok && r.plan.dockerfile).toContain('RUN pnpm install --frozen-lockfile\n')
    expect(r.ok && r.plan.testCommand).toEqual(['pnpm', 'test'])
  })

  it('runs install scripts unless they are turned off', async () => {
    await nodeApp()
    await write('package-lock.json', '{}')
    const on = await planTests(dir)
    const off = await planTests(dir, { installScripts: false })
    expect(on.ok && on.plan.dockerfile).not.toContain('--ignore-scripts')
    expect(off.ok && off.plan.dockerfile).toContain('npm ci --no-audit --no-fund --ignore-scripts')
  })

  it('plans pytest for a Python checkout that names it', async () => {
    await write('requirements.txt', 'flask\npytest\n')
    await write('.python-version', '3.11.9\n')
    await fs.mkdir(path.join(dir, 'tests'))
    const r = await planTests(dir)
    expect(r.ok && r.plan.dockerfile).toContain('FROM python:3.11-slim')
    expect(r.ok && r.plan.testCommand).toEqual(['python', '-m', 'pytest', '-q'])
  })

  it('falls back to unittest when pytest is not named', async () => {
    await write('requirements.txt', 'flask\n')
    await write('test_app.py', '')
    const r = await planTests(dir)
    expect(r.ok && r.plan.testCommand).toEqual(['python', '-m', 'unittest', 'discover'])
  })

  it('has no plan for a Python checkout with no tests, or for an unknown runtime', async () => {
    expect(await planTests(dir)).toMatchObject({ ok: false })
    await write('requirements.txt', 'flask\n')
    expect(await planTests(dir)).toEqual({ ok: false, reason: 'no Python tests were found', noTests: true })
  })

})

describe('the reason on each unknown (neat#2214)', () => {
  it('maps every unknown outcome to its closed-list reason, and passes and fails carry none', async () => {
    const { TESTS_UNKNOWN_REASON } = await import('../src/sandbox/tests-provider.js')
    expect(TESTS_UNKNOWN_REASON).toEqual({
      'no-docker': 'sandbox-unavailable',
      'no-plan': 'no-runtime-plan',
      'no-test-command': 'no-test-command',
      'no-tests-ran': 'no-test-command',
      'build-failed': 'build-failed',
      'context-failed': 'sandbox-unavailable',
      'build-timed-out': 'repo-timeout',
      'timed-out': 'repo-timeout',
      'out-of-memory': 'capacity',
      'failing-on-base': 'failing-on-base',
      'browser-unavailable': 'sandbox-unavailable',
    })
  })

  it('carries sandbox-unavailable without Docker, and no-test-command with no tests', async () => {
    await nodeApp()
    const noDocker = await sandboxTestsProvider({ exec: fakeDocker({ version: ok({ code: 1 }) }).exec }).run(ctx())
    expect(noDocker).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    await write('package.json', JSON.stringify({ scripts: {} }))
    const none = await sandboxTestsProvider({ exec: fakeDocker().exec }).run(ctx())
    expect(none.status).toBe('unknown')
    expect(['no-test-command', 'no-runtime-plan']).toContain(none.reason)
  })
})

describe('the scope (neat#2217)', () => {
  const monorepo = async () => {
    await write('package.json', JSON.stringify({ name: 'root', workspaces: ['packages/*'], scripts: { test: 'turbo test' } }))
    await write('package-lock.json', '{}')
    for (const [name, deps] of [['a', {}], ['b', { a: '*' }], ['c', {}]] as const) {
      await fs.mkdir(path.join(dir, 'packages', name), { recursive: true })
      await write(`packages/${name}/package.json`, JSON.stringify({ name, dependencies: deps, scripts: { test: 'vitest run', build: 'tsup' } }))
    }
  }
  const runCommand = (calls: string[][]) => calls.filter((c) => c[1] === 'run').map((c) => c[c.length - 1])

  it('tests only the workspaces a blast-radius change reaches, and says so', async () => {
    await monorepo()
    const calls: string[][] = []
    let n = 0
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args])
      if (args[0] === 'run') return ok({ code: n++ === 0 ? 0 : 0 })
      if (args[0] === 'inspect') return ok({ stdout: 'false\n' })
      return ok()
    }
    const r = await sandboxTestsProvider({ exec, scope: 'blast-radius' }).run({ ...ctx(), changedPaths: ['packages/a/src/x.ts'] })
    expect(r.status).toBe('pass')
    expect(runCommand(calls)[0]).toBe('status=0\nnpm run build -w a || exit 1\nnpm run test -w a || status=1\nnpm run test -w b || status=1\nexit $status')
    expect(r.detail).toMatch(/blast-radius: 2 of 3 workspaces with tests: a, b; skipped c \(the change doesn't reach it\)/)
    expect((r.evidence as SandboxTestsEvidence).scope).toEqual({ kind: 'workspaces', workspaces: ['a', 'b'], of: 3, skipped: [{ name: 'c', why: 'not-reached' }] })
    expect(r.coverage).toMatchObject({ covered: 2, total: 3, note: expect.stringMatching(/1 skipped/) })
  })

  it('runs the full command when the run is full, or the change is outside every workspace', async () => {
    await monorepo()
    const full = runsInTurn([0])
    await sandboxTestsProvider({ exec: full.exec }).run({ ...ctx(), changedPaths: ['packages/a/src/x.ts'] })
    expect(full.calls.filter((c) => c[1] === 'run').map((c) => c.slice(-2).join(' '))[0]).toBe('npm test')
    const outside = runsInTurn([0])
    const r = await sandboxTestsProvider({ exec: outside.exec, scope: 'blast-radius' }).run({ ...ctx(), changedPaths: ['package-lock.json'] })
    expect(r.detail).toMatch(/full: a changed file is outside every workspace/)
  })

  it('runs the same workspaces on base when head fails', async () => {
    await monorepo()
    const docker = runsInTurn([1, 0])
    const r = await sandboxTestsProvider({ exec: docker.exec, scope: 'blast-radius' }).run({ ...ctx(), changedPaths: ['packages/c/x.ts'] })
    expect(r.status).toBe('fail')
    const runs = docker.calls.filter((c) => c[1] === 'run').map((c) => c[c.length - 1])
    expect(runs).toEqual([runs[0], runs[0]])
    expect(runs[0]).toContain('npm run test -w c')
  })
})

