import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import { runArgs, DEFAULT_LIMITS, type Exec, type ExecResult } from '../src/sandbox/docker.js'
import { planTests } from '../src/sandbox/runtime.js'
import { databaseFailures, sandboxTestsProvider, type SandboxTestsEvidence } from '../src/sandbox/tests-provider.js'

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

// Head's run first, then base's (neat#2214), then head's again when base passes (neat#2465): answer each test run in turn.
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


  it('fails when the tests exit non-zero on head, twice, and pass on base', async () => {
    await nodeApp()
    const docker = runsInTurn([1, 0, 1])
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
    expect(r.detail).toMatch(/^this change's tests fail \(exit 1\), and the base branch's tests couldn't be run to compare: the sandbox image did not build/)
    // Head did fail, so the reason is about the comparison, never base's bare one (a build that failed
    // is the repo's side).
    expect(r.reason).toBe('base-unrun')
    expect((r.evidence as SandboxTestsEvidence).outcome).toBe('base-unrun')
    expect((r.evidence as SandboxTestsEvidence).base).toEqual({ outcome: 'build-failed', exitCode: null })
  })

  it("keeps base's own reason when base couldn't run for NEAT's reason", async () => {
    await nodeApp()
    let versions = 0
    const docker = runsInTurn([1], {})
    const exec: Exec = async (cmd, args, o) => (args[0] === 'version' && ++versions === 2 ? ok({ code: 1 }) : docker.exec(cmd, args, o))
    const r = await sandboxTestsProvider({ exec }).run(ctx())
    expect(r.reason).toBe('sandbox-unavailable')
    expect(r.testNeeds).toBeUndefined()
  })

  it("says head's tests couldn't reach a database when base couldn't run", async () => {
    await nodeApp()
    let builds = 0
    let runs = 0
    const exec: Exec = async (_cmd, args) => {
      if (args[0] === 'build') return ok({ code: ++builds === 2 ? 1 : 0 })
      if (args[0] === 'run') return ++runs === 1 ? ok({ code: 1, stderr: 'E   psycopg.OperationalError: connection to server at "db" (10.0.0.2), port 5432 failed' }) : ok()
      if (args[0] === 'inspect') return ok({ stdout: 'false\n' })
      return ok()
    }
    const r = await sandboxTestsProvider({ exec }).run(ctx())
    expect(r).toMatchObject({ status: 'unknown', reason: 'base-unrun', testNeeds: 'database' })
    expect(r.detail).toMatch(/; on head the tests need a database, and the sandbox's test run doesn't provide one$/)
    // The output itself is never kept.
    expect(JSON.stringify(r)).not.toMatch(/psycopg|5432/)
  })

  it('says both sides failed only for want of a database when both outputs show it', async () => {
    await nodeApp()
    const out = { code: 1, stdout: "sqlalchemy.exc.OperationalError: (psycopg2.OperationalError) could not connect to server" }
    const exec: Exec = async (_cmd, args) => (args[0] === 'run' ? ok(out) : args[0] === 'inspect' ? ok({ stdout: 'false\n' }) : ok())
    const r = await sandboxTestsProvider({ exec }).run(ctx())
    expect(r).toMatchObject({ status: 'unknown', reason: 'failing-on-base', testNeeds: 'database' })
    expect(r.detail).toMatch(/on both the tests need a database, and the sandbox's test run doesn't provide one$/)
  })

  // Head fails, base passes: the output decides whether the failure is the change's (fail) or the
  // sandbox's missing database (unknown, NEAT's side).
  const headThenBase = (head: Partial<ExecResult>): Exec => {
    let runs = 0
    return async (_cmd, args) => (args[0] === 'run' ? (++runs === 2 ? ok() : ok({ code: 1, ...head })) : args[0] === 'inspect' ? ok({ stdout: 'false\n' }) : ok())
  }
  const DB_ERROR = 'ERROR tests/test_orders.py::test_orders - psycopg.OperationalError: [Errno -2] Name or service not known'
  // pytest's summary as it prints it: the header, the lines, and the closing totals.
  const summary = (lines: string[], totals: string): string => `${'='.repeat(30)} short test summary info ${'='.repeat(30)}\n${lines.join('\n')}\n${totals}\n`

  it("is unknown on NEAT's side, never a fail, when head's only failures are a database it can't reach", async () => {
    await nodeApp()
    const r = await sandboxTestsProvider({ exec: headThenBase({ stdout: `E   psycopg.OperationalError: connection to server at "db" (10.0.0.2), port 5432 failed\n${summary([DB_ERROR], '1 error in 0.08s')}` }) }).run(ctx())
    expect(r).toMatchObject({ status: 'unknown', reason: 'tests-need-database', testNeeds: 'database' })
    expect(r.detail).toBe("NEAT can't check these tests yet: this change's tests couldn't reach a database (exit 1), and the sandbox's test run doesn't provide one; they pass on base")
    expect(r.detail).not.toMatch(/re-?run/i)
    expect((r.evidence as SandboxTestsEvidence).outcome).toBe('needs-database')
  })

  it('stays a fail when other failures sit next to the database ones', async () => {
    await nodeApp()
    const r = await sandboxTestsProvider({ exec: headThenBase({ stdout: `${DB_ERROR}\nFAILED tests/test_math.py::test_add - assert 3 == 2\n1 failed, 1 error` }) }).run(ctx())
    expect(r.status).toBe('fail')
    expect(r.testNeeds).toBeUndefined()
  })

  it('stays a fail for a plain assertion failure in a repo that also uses a database', async () => {
    await nodeApp()
    const r = await sandboxTestsProvider({ exec: headThenBase({ stdout: 'import psycopg\nFAILED tests/test_math.py::test_add - assert 3 == 2\n1 failed' }) }).run(ctx())
    expect(r.status).toBe('fail')
  })

  it("says other failures may be present when it can't list them", async () => {
    await nodeApp()
    const r = await sandboxTestsProvider({ exec: headThenBase({ stderr: 'Error: connect ECONNREFUSED 127.0.0.1:5432' }) }).run(ctx())
    expect(r).toMatchObject({ status: 'unknown', reason: 'tests-need-database' })
    expect(r.detail).toMatch(/\. Other failures may be present$/)
  })

  it('passes a run that prints a connection error but exits 0', async () => {
    await nodeApp()
    const exec: Exec = async (_cmd, args) => (args[0] === 'run' ? ok({ stdout: 'psycopg.OperationalError: could not connect to server (retried)\n1 passed' }) : args[0] === 'inspect' ? ok({ stdout: 'false\n' }) : ok())
    const r = await sandboxTestsProvider({ exec }).run(ctx())
    expect(r.status).toBe('pass')
    expect((r.evidence as SandboxTestsEvidence).needs).toBeUndefined()
  })

  // Real pytest 8.3.4 -q summary lines (COLUMNS=10000), captured in Docker for neat-c7's review.
  const DB_LINE = 'ERROR tests/test_db.py::test_orders - psycopg.OperationalError: [Errno -2] Name or service not known'
  const DB_LONG_ID = 'ERROR tests/test_db.py::test_a_very_long_test_name_that_pushes_the_summary_line_well_past_eighty_columns_for_sure[a b] - psycopg.OperationalError: [Errno -2] Name or service not known'
  const SPACE_ID_BUG = "FAILED tests/test_app.py::test_x[a b] - AssertionError: assert 'a b' == 'c'"
  const DID_NOT_RAISE = "FAILED tests/test_app.py::test_raises - Failed: DID NOT RAISE <class 'psycopg2.OperationalError'>"
  const CUT_OFF = 'ERROR tests/test_db.py::test_a_very_long_test_name_that_pushes_the_summary_line_well_past_eighty_columns_for_sure[a b]'

  it('reads real pytest summaries: database-only, a spaced nodeid bug, a DID NOT RAISE, and a cut-off line', () => {
    expect(databaseFailures(summary([DB_LINE, DB_LONG_ID], '2 errors in 0.08s'))).toBe('only')
    expect(databaseFailures(summary([DB_LINE, DB_LONG_ID], '3 warnings, 2 errors in 0.08s'))).toBe('only')
    // Without the header, or the totals, or with fewer lines than the totals count: never 'only'.
    expect(databaseFailures(`${DB_LINE}\n${DB_LONG_ID}\n2 errors in 0.08s`)).toBe('unclear')
    expect(databaseFailures(summary([DB_LINE, DB_LONG_ID], ''))).toBe('unclear')
    expect(databaseFailures(summary([DB_LINE, DB_LONG_ID], '20 failed, 2 errors in 1.1s'))).toBe('unclear')
    // A cut inside the summary: unclear even when the counts happen to agree.
    expect(databaseFailures(`${'='.repeat(10)} short test summary info ${'='.repeat(10)}\n${DB_LINE}\n[... output cut ...]\n${DB_LONG_ID}\n2 errors in 1s\n`)).toBe('unclear')
    expect(databaseFailures(`${DB_LINE}\n${SPACE_ID_BUG}`)).toBe('mixed')
    expect(databaseFailures(`${DB_LINE}\n${DID_NOT_RAISE}`)).toBe('mixed')
    expect(databaseFailures(DID_NOT_RAISE)).toBe('mixed')
    // A line cut off before its exception can't be read as the database's.
    expect(databaseFailures(`${DB_LINE}\n${CUT_OFF}`)).toBe('mixed')
    expect(databaseFailures('Error: connect ECONNREFUSED 127.0.0.1:5432')).toBe('unclear')
  })

  it("never reads 'only' when a chatty run's cut drops the app's failures (20 app bugs, 600 database errors, a real child)", async () => {
    const { spawnExec } = await import('../src/sandbox/docker.js')
    // pytest's -rfE order: FAILED lines first, then ERROR lines, then the totals, at COLUMNS=10000.
    const script = `
      const sep = (t) => '='.repeat(4990) + ' ' + t + ' ' + '='.repeat(4990)
      let out = ''
      for (let i = 0; i < 620; i++) out += '_'.repeat(9990) + ' test_' + i + ' ' + '_'.repeat(9990) + '\\nE   boom\\n'
      out += sep('short test summary info') + '\\n'
      for (let i = 0; i < 20; i++) out += 'FAILED tests/test_app.py::test_bug_' + i + ' - AssertionError: assert 1 == 2\\n'
      for (let i = 0; i < 600; i++) out += 'ERROR tests/integration/test_orders_repository.py::test_order_repository_round_trips_every_field_' + i + ' - psycopg.OperationalError: [Errno -2] Name or service not known\\n'
      out += '20 failed, 600 errors in 9.10s\\n'
      process.stdout.write(out)`
    const r = await spawnExec(process.execPath, ['-e', script], { timeoutMs: 30_000, keepTail: true })
    expect(r.stdout).toContain('[... output cut ...]')
    expect(r.stdout).not.toContain('test_bug_0 ')
    expect(databaseFailures(r.stdout)).toBe('unclear')
  })

  it('keeps the Python image wide, so pytest never cuts the summary', async () => {
    await write('requirements.txt', 'pytest\n')
    const { planImage } = await import('../src/sandbox/runtime.js')
    const p = await planImage(dir)
    expect(p.ok && p.plan.dockerfile).toMatch(/^ENV .*\bCOLUMNS=10000\b/m)
  })

  it('names no database when only an ordinary failure fails both sides', async () => {
    await nodeApp()
    const r = await sandboxTestsProvider({ exec: runsInTurn([1, 1]).exec }).run(ctx())
    expect(r.reason).toBe('failing-on-base')
    expect(r.testNeeds).toBeUndefined()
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
    // Its own reason, naming the runner: never "no test command".
    expect(r).toMatchObject({ reason: 'no-tests-ran', testRunner: 'pytest' })
    expect(r.detail).toBe('the test command ran (python -m pytest), but it collected no tests')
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
    await write('package.json', JSON.stringify({ scripts: { test: 'vitest run' }, engines: { node: '22.x' } }))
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
      'no-tests-ran': 'no-tests-ran',
      'build-failed': 'build-failed',
      'context-failed': 'sandbox-unavailable',
      'build-timed-out': 'repo-timeout',
      'timed-out': 'repo-timeout',
      'out-of-memory': 'sandbox-unavailable',
      'tools-failed': 'sandbox-unavailable',
      'failing-on-base': 'failing-on-base',
      'needs-database': 'tests-need-database',
      'browser-unavailable': 'sandbox-unavailable',
      quarantined: 'quarantined',
      'no-time-to-rerun': 'budget',
      'rerun-unstarted': 'sandbox-unavailable',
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
    expect(runCommand(calls)[0]).toBe('status=0\nnpm run build -w a || exit 1\necho \'neat: tests of workspace a\'; echo \'neat: tests of workspace a\' >&2\nnpm run test -w a || status=1\necho \'neat: tests of workspace b\'; echo \'neat: tests of workspace b\' >&2\nnpm run test -w b || status=1\nexit $status')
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
    const docker = runsInTurn([1, 0, 1])
    const r = await sandboxTestsProvider({ exec: docker.exec, scope: 'blast-radius' }).run({ ...ctx(), changedPaths: ['packages/c/x.ts'] })
    expect(r.status).toBe('fail')
    const runs = docker.calls.filter((c) => c[1] === 'run').map((c) => c[c.length - 1])
    expect(runs).toEqual([runs[0], runs[0], runs[0]])
    expect(runs[0]).toContain('npm run test -w c')
  })
})

// What the check answers when no test ran (sandbox-qa.md section 5, neat#2461).
describe('a run in which no test ran', () => {
  const NONE = ok({ stdout: 'ℹ tests 0\nℹ pass 0\nℹ fail 0\nℹ skipped 0\n' })
  const SKIPPED = ok({ stdout: 'ℹ tests 2\nℹ pass 0\nℹ fail 0\nℹ skipped 2\n' })
  const SOME = ok({ stdout: 'ℹ tests 2\nℹ pass 2\nℹ fail 0\nℹ skipped 0\n' })
  const NONE_FOUND = ok({ code: 1, stderr: "Could not find 'tests/'\n" })
  const ONE_FAILS = ok({ code: 1, stderr: 'Tests:       1 failed, 1 total\n' })
  const PRINTS = ok({ stdout: 'no tests yet\n' })
  let leftMs = Infinity
  beforeEach(() => void (leftMs = Infinity))
  async function sides(...runs: ExecResult[]) {
    let n = 0
    const exec: Exec = async (_cmd, args) => (args[0] === 'run' ? runs[n++]! : args[0] === 'inspect' ? ok({ stdout: 'false\n' }) : ok())
    // As a run does it: the check, then its last question.
    const provider = sandboxTestsProvider({ exec })
    const first = await provider.run(ctx())
    const alone = n
    const r = (await provider.last!(ctx(), first, leftMs)) ?? first
    return { r, runs: n, alone }
  }
  const EMPTY = { note: 'no test ran', empty: 'nothing-to-check' }
  const GONE = { status: 'unknown', reason: 'no-tests-ran', testRunner: 'npm-test', coverage: { note: 'this change leaves no test to run' } }
  beforeEach(nodeApp)

  it('is a pass that checked nothing when base ran none either', async () => {
    for (const head of [NONE, SKIPPED]) {
      for (const base of [NONE, SKIPPED, NONE_FOUND]) {
        const { r, runs, alone } = await sides(head, base)
        expect(alone).toBe(1)
        expect(r).toMatchObject({ status: 'pass', coverage: EMPTY })
        expect('judged' in r).toBe(false)
        expect(r.detail).toContain('no test ran')
        expect(runs).toBe(2)
      }
    }
  })
  it('says NEAT could not check base when there is too little time, or base does not say', async () => {
    const UNCHECKED = "NEAT couldn't check whether base had tests"
    const kept = { status: 'pass', coverage: { ...EMPTY, note: `no test ran; ${UNCHECKED}` } }
    // Base prints no count, times out, or doesn't build.
    for (const base of [PRINTS, ok({ code: 1 }), ok({ code: null, timedOut: true })]) expect((await sides(NONE, base)).r).toMatchObject(kept)
    let builds = 0
    const unbuilt = sandboxTestsProvider({ exec: async (_c, a) => (a[0] === 'run' ? NONE : a[0] === 'build' && builds++ > 0 ? ok({ code: 1 }) : a[0] === 'inspect' ? ok({ stdout: 'false\n' }) : ok()) })
    const first = await unbuilt.run(ctx())
    expect(await unbuilt.last!(ctx(), first, Infinity)).toBeNull()
    expect(first).toMatchObject(kept)
    expect(builds).toBe(2)
    // Head took 2.4 s: base would need as much and a tenth more.
    leftMs = 2000
    const late = await sides(NONE, SOME)
    expect(late.r).toMatchObject(kept)
    expect(late.r.detail).toContain(UNCHECKED)
    expect(late.runs).toBe(1)
    leftMs = 60_000
    expect((await sides(NONE, SOME)).r).toMatchObject(GONE)
  })
  it('is never a pass or a fail when base ran some', async () => {
    for (const head of [NONE, SKIPPED, NONE_FOUND]) for (const base of [SOME, ONE_FAILS]) expect((await sides(head, base)).r).toMatchObject(GONE)
  })
  it('is not a failure of base when neither side has any', async () => {
    const { r } = await sides(NONE_FOUND, NONE_FOUND)
    expect(r).toMatchObject({ status: 'unknown', reason: 'no-tests-ran', testRunner: 'npm-test', coverage: { note: 'no tests were found' } })
    expect(r.detail).not.toContain('fail')
  })
  it('leaves a run with tests as it was, and base is not run for it', async () => {
    const { r, runs } = await sides(SOME)
    expect(r).toMatchObject({ status: 'pass', judged: true })
    expect(r.detail).not.toMatch(/no test|how many/)
    expect(r.coverage).toBeUndefined()
    expect(runs).toBe(1)
    expect((await sides(ONE_FAILS, SOME, ONE_FAILS)).r.status).toBe('fail')
    expect((await sides(ONE_FAILS, ONE_FAILS)).r).toMatchObject({ status: 'unknown', reason: 'failing-on-base' })
  })
  it('says it cannot tell when another command in the script may have run tests', async () => {
    const VITEST_NONE = ok({ stdout: 'No test files found, exiting with code 0\n' })
    const VITEST_SOME = ok({ stdout: '      Tests  2 passed (2)\n' })
    const script = (test: string): Promise<void> => write('package.json', JSON.stringify({ scripts: { test } }))
    for (const other of ['uvu', 'cypress run', 'go test ./...', 'node check.js']) {
      await script(`vitest run --passWithNoTests && ${other}`)
      const { r, runs } = await sides(VITEST_NONE, VITEST_SOME)
      expect(r, other).toMatchObject({ status: 'pass', judged: true, coverage: { note: "NEAT couldn't see how many tests ran" } })
      expect(r.detail).toContain("NEAT couldn't see how many tests ran")
      expect(runs).toBe(1)
    }
    await script('vitest run --passWithNoTests && tsc --noEmit')
    expect((await sides(VITEST_NONE, VITEST_SOME)).r).toMatchObject(GONE)
  })
  // One Vitest finds none, and a second one writes a report NEAT doesn't read: in one script, and in two workspaces.
  it.each(['one script', 'pnpm', "NEAT's own command"])('lets no runner speak for another start of it: %s', async (how) => {
    const [EMPTY_RUN, REPORT] = ['No test files found, exiting with code 0\n', '<testsuites name="vitest tests" tests="12" failures="0">\n</testsuites>\n']
    const [one, two] = ['vitest run --passWithNoTests', 'vitest run --reporter=junit']
    let head = EMPTY_RUN + REPORT
    let base = `      Tests  1 passed (1)\n${REPORT}`
    if (how === 'one script') await write('package.json', JSON.stringify({ scripts: { test: `${one} && ${two}` } }))
    else {
      await write('package.json', JSON.stringify({ name: 'root', workspaces: ['packages/*'], ...(how === 'pnpm' ? { scripts: { test: 'pnpm -r run test' } } : {}) }))
      for (const [n, test] of [['a', one], ['b', two]] as const) {
        await fs.mkdir(path.join(dir, 'packages', n), { recursive: true })
        await write(`packages/${n}/package.json`, JSON.stringify({ name: n, scripts: { test } }))
      }
      const say = (n: string, text: string): string => (how === 'pnpm' ? text.replace(/^(?=.)/gm, `packages/${n} test: `) : `neat: tests of workspace ${n}\n${text}`)
      ;[head, base] = [say('a', EMPTY_RUN) + say('b', REPORT), say('a', '      Tests  1 passed (1)\n') + say('b', REPORT)]
    }
    const { r, runs } = await sides(ok({ stdout: head }), ok({ stdout: base }))
    expect(r).toMatchObject({ status: 'pass', judged: true, coverage: { note: "NEAT couldn't see how many tests ran" } })
    expect(runs).toBe(1)
  })
  it('keeps a failure of a plain script beside a runner that found none', async () => {
    await write('package.json', JSON.stringify({ workspaces: ['packages/*'] }))
    for (const [n, test] of [['a', 'jest'], ['b', 'node check.js']] as const) {
      await fs.mkdir(path.join(dir, 'packages', n), { recursive: true })
      await write(`packages/${n}/package.json`, JSON.stringify({ name: n, scripts: { test } }))
    }
    const W = 'neat: tests of workspace '
    const base = ok({ stdout: `${W}a\nTests:       2 passed, 2 total\n${W}b\n` })
    for (const said of ['AssertionError [ERR_ASSERTION]: 1 == 2', 'wrong']) {
      const head = ok({ code: 1, stdout: `${W}a\nNo tests found, exiting with code 1\n${W}b\n${said}\n` })
      expect((await sides(head, base, head)).r.status, said).toBe('fail')
    }
  })
  it('says so when it cannot count them', async () => {
    const { r, runs } = await sides(PRINTS)
    // A hosted run keeps the note and not the detail.
    expect(r).toMatchObject({ status: 'pass', judged: true, coverage: { note: "NEAT couldn't see how many tests ran" } })
    expect(r.detail).toContain("NEAT couldn't see how many tests ran")
    expect(runs).toBe(1)
  })
  it('names the workspaces without', async () => {
    await write('package.json', JSON.stringify({ workspaces: ['packages/*'], scripts: { test: 'npm test --workspaces' } }))
    for (const n of ['a', 'b']) {
      await fs.mkdir(path.join(dir, 'packages', n), { recursive: true })
      await write(`packages/${n}/package.json`, JSON.stringify({ name: n, scripts: { test: 'node --test' } }))
    }
    const both = ok({ stdout: `> a@1.0.0 test\n${SOME.stdout}> b@1.0.0 test\n${NONE.stdout}` })
    const { r } = await sides(both)
    expect(r).toMatchObject({ status: 'pass', judged: true, coverage: { note: 'no test ran in `b`' } })
    expect(r.detail).toContain('no test ran in `b`')
    // A runner that exits 1 for none fails the run on both sides: the name says why.
    const without = ok({ code: 1, stdout: `> a@1.0.0 test\n${SOME.stdout}> b@1.0.0 test\n${NONE_FOUND.stderr}` })
    const failing = (await sides(without, without)).r
    expect(failing).toMatchObject({ status: 'unknown', reason: 'failing-on-base', coverage: { note: 'no test ran in `b`' } })
    expect(failing.detail).toContain('no test ran in `b`')
  })
  it('says which tests a .dockerignore kept from running', async () => {
    const SAID = "test files the repo's .dockerignore names did not run"
    await write('.dockerignore', 'node_modules\n**/*.test.js\n')
    expect((await sides(NONE, NONE)).r.coverage).toEqual({ ...EMPTY, note: `no test ran; ${SAID}` })
    expect((await sides(SOME)).r).toMatchObject({ status: 'pass', judged: true, coverage: { note: SAID } })
    expect((await sides(NONE_FOUND, NONE_FOUND)).r.coverage?.note).toBe(`no tests were found; ${SAID}`)
    expect((await sides(ONE_FAILS, SOME, ONE_FAILS)).r.detail).not.toContain(SAID)
    await write('.dockerignore', 'node_modules\n')
    expect((await sides(SOME)).r.coverage).toBeUndefined()
  })
})
