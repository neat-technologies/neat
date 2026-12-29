import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import { bootFailureReason, withSandboxedApp } from '../src/sandbox/app.js'
import { DEFAULT_LIMITS, exitedOverForcedUser, testRunSize, testWorkers, type Exec, type ExecResult } from '../src/sandbox/docker.js'
import { planImage, planTests } from '../src/sandbox/runtime.js'
import { readWorkspaces } from '../src/sandbox/test-scope.js'
import { sandboxTestsProvider } from '../src/sandbox/tests-provider.js'

// What the sandbox gives a repo that its CI does (neat#2457): the decisions, with Docker stood in
// for. sandbox-matches-ci-e2e.test.ts runs the same causes in real Docker.

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 5, ...over })
let dir: string
const write = async (rel: string, body: unknown): Promise<void> => {
  await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
  await fs.writeFile(path.join(dir, rel), typeof body === 'string' ? body : JSON.stringify(body))
}
const ctx = (changedPaths: string[] = []): GateContext => ({ baseDir: dir, headDir: dir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths })
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-matches-ci-'))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

describe('the Node version', () => {
  const from = async (pkg: object, files: Record<string, string> = {}): Promise<string> => {
    for (const f of ['.nvmrc', '.node-version']) await fs.rm(path.join(dir, f), { force: true })
    for (const [f, body] of Object.entries(files)) await write(f, body)
    await write('package.json', pkg)
    const p = await planImage(dir)
    return p.ok ? /^FROM node:(\d+)-slim/.exec(p.plan.dockerfile)![1]! : p.reason
  }
  it('comes from the version files, then Volta, then engines, then the current LTS', async () => {
    const pkg = { volta: { node: '22.12.0' }, engines: { node: '24.x' } }
    expect(await from(pkg, { '.nvmrc': 'v20.11.1\n', '.node-version': '18\n' })).toBe('20')
    expect(await from(pkg, { '.node-version': '18.20.0\n' })).toBe('18')
    expect(await from(pkg)).toBe('22')
    expect(await from({ engines: { node: '24.x' } })).toBe('24')
    expect(await from({})).toBe('26')
  })
  it('reads the names nvm takes, and passes over a version it has no plan for', async () => {
    expect(await from({}, { '.nvmrc': 'lts/jod' })).toBe('22')
    expect(await from({}, { '.nvmrc': 'lts/*' })).toBe('26')
    expect(await from({ engines: { node: '20' } }, { '.nvmrc': '12.4' })).toBe('20')
  })
  it('takes the current LTS from a range that allows it, else the newest LTS it allows', async () => {
    expect(await from({ engines: { node: '>=18' } })).toBe('26')
    expect(await from({ engines: { node: '^20.9 || ^22' } })).toBe('22')
    expect(await from({ engines: { node: '>=18 <20' } })).toBe('18')
    expect(await from({ engines: { node: 'whatever' } })).toBe('26')
  })
})

describe('the planned image', () => {
  it('installs git and the build tools before anything of the repo enters', async () => {
    await write('package.json', { scripts: { test: 'x' } })
    const node = await planImage(dir)
    await fs.rm(path.join(dir, 'package.json'))
    await write('requirements.txt', 'flask')
    const python = await planImage(dir)
    for (const p of [node, python]) {
      const lines = p.ok ? p.plan.dockerfile.split('\n') : []
      const tools = lines.findIndex((l) => /apt-get install .* git .*make g\+\+/.test(l))
      for (const name of ['curl', 'gnupg', 'openssh-client', 'procps', 'jq']) expect(lines[tools]!.split(' ')).toContain(name)
      expect(tools).toBeGreaterThan(0)
      expect(tools).toBeLessThan(lines.findIndex((l) => l.startsWith('USER ')))
      expect(tools).toBeLessThan(lines.findIndex((l) => l.startsWith('COPY ')))
    }
  })

  it('takes the package manager from packageManager with no lockfile, and fetches corepack where Node ships none', async () => {
    await write('package.json', { packageManager: 'pnpm@10.28.0', scripts: { test: 'x' } })
    const p = await planImage(dir)
    expect(p).toMatchObject({ ok: true, plan: { testCommand: ['pnpm', 'test'] } })
    const text = p.ok ? p.plan.dockerfile : ''
    expect(text).toContain('RUN pnpm install --no-frozen-lockfile\n')
    expect(text.indexOf('corepack@')).toBeGreaterThan(0)
    expect(text.indexOf('corepack@')).toBeLessThan(text.indexOf('USER node'))
    await write('.nvmrc', '24')
    const older = await planImage(dir)
    expect(older.ok && older.plan.dockerfile).not.toContain('corepack@')
    // The lockfile still decides when there is one.
    await write('package-lock.json', '{}')
    expect(await planImage(dir)).toMatchObject({ ok: true, plan: { testCommand: ['npm', 'test'] } })
  })

  it('pins the pnpm major that reads the lockfile and engines.pnpm allows, unless packageManager names one', async () => {
    const pnpm = async (lockfile: string, pkg: object) => {
      await write('package.json', { scripts: { test: 'x' }, ...pkg })
      await write('pnpm-lock.yaml', lockfile)
      const p = await planImage(dir)
      return p.ok ? (/corepack prepare pnpm@(\S+)/.exec(p.plan.dockerfile)?.[1] ?? null) : p.reason
    }
    expect(await pnpm('lockfileVersion: 5.4\n', {})).toBe('7')
    expect(await pnpm("lockfileVersion: '6.0'\n", {})).toBe('8')
    expect(await pnpm("lockfileVersion: '9.0'\n", {})).toBe('10')
    expect(await pnpm("lockfileVersion: '9.0'\n", { engines: { pnpm: '^9.1.0' } })).toBe('9')
    expect(await pnpm("lockfileVersion: '9.0'\n", { packageManager: 'pnpm@9.15.0' })).toBeNull()
  })

  it('makes the copy a git repository after the checkout enters and before the install', async () => {
    await write('package.json', { scripts: { test: 'x' } })
    const p = await planImage(dir)
    const lines = p.ok ? p.plan.dockerfile.split('\n') : []
    const at = (start: string) => lines.findIndex((l) => l.startsWith(start))
    expect(at('COPY ')).toBeLessThan(at('RUN git init'))
    expect(at('RUN git init')).toBeLessThan(at('RUN npm install'))
  })

  it("is NEAT's side when its own tools layer doesn't build, and the repo's for any other step", async () => {
    await write('package.json', { scripts: { test: 'x' } })
    const failing = (step: string): Exec => async (_c, args) => (args[0] === 'build' ? ok({ code: 1, stderr: `ERROR: failed to solve: process "/bin/sh -c ${step}" did not complete successfully: exit code: 100` }) : ok())
    const p = await planImage(dir)
    const tools = /^RUN (apt-get .*)$/m.exec(p.ok ? p.plan.dockerfile : '')![1]!
    expect(await sandboxTestsProvider({ exec: failing(tools) }).run(ctx())).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect(await sandboxTestsProvider({ exec: failing('npm install') }).run(ctx())).toMatchObject({ status: 'unknown', reason: 'build-failed' })
  })
})

describe('a workspace root with no test script', () => {
  beforeEach(async () => {
    await write('package.json', { private: true, workspaces: ['packages/*', '!packages/old'] })
    await write('packages/lib/package.json', { name: 'lib', scripts: { build: 'b' } })
    await write('packages/api/package.json', { name: 'api', scripts: { test: 't' }, dependencies: { lib: '*' } })
    await write('packages/web/package.json', { name: 'web', scripts: { test: 't' } })
    await write('packages/old/package.json', { name: 'old', scripts: { test: 't' } })
  })

  it("runs every workspace's own tests, after a build of what they depend on", async () => {
    const p = await planTests(dir)
    expect(p).toMatchObject({ ok: true, plan: { testRunner: 'npm-test', testWorkspaces: ['api', 'web'] } })
    expect(p.ok && p.plan.testCommand[2]).toBe('status=0\nnpm run build -w lib || exit 1\necho \'neat: tests of workspace api\'; echo \'neat: tests of workspace api\' >&2\nnpm run test -w api || status=1\necho \'neat: tests of workspace web\'; echo \'neat: tests of workspace web\' >&2\nnpm run test -w web || status=1\nexit $status')
    expect((await readWorkspaces(dir))!.map((w) => w.name)).not.toContain('old')
  })

  it('names them in a full run, and narrows them under blast-radius', async () => {
    const ran: string[] = []
    const exec: Exec = async (_c, args) => {
      if (args[0] === 'run') ran.push(args[args.length - 1]!)
      return ok()
    }
    const full = await sandboxTestsProvider({ exec }).run(ctx())
    expect(full.detail).toMatch(/the root has no test script, so each workspace's own ran: api, web$/)
    const narrowed = await sandboxTestsProvider({ exec, scope: 'blast-radius' }).run(ctx(['packages/web/index.js']))
    expect(narrowed.status).toBe('pass')
    expect(narrowed.detail).not.toContain('the root has no test script')
    expect(ran[1]).toBe('status=0\necho \'neat: tests of workspace web\'; echo \'neat: tests of workspace web\' >&2\nnpm run test -w web || status=1\nexit $status')
  })

  it('still has no test command when no workspace has tests either', async () => {
    for (const w of ['api', 'web']) await write(`packages/${w}/package.json`, { name: w })
    expect(await planTests(dir)).toEqual({ ok: false, reason: 'neither package.json nor any workspace has a test script', noTests: true })
  })
})

describe("the test run's memory", () => {
  const machine = (mb: number, cpus: number): Exec => async () => ok({ stdout: `${mb * 1024 * 1024} ${cpus}\n` })
  it('is most of the machine, and never less than the default', async () => {
    expect(await testRunSize(machine(8192, 8))).toEqual({ memoryMb: 6144, cpus: 8 })
    expect(await testRunSize(machine(32768, 16))).toEqual({ memoryMb: 24576, cpus: 16 })
    expect(await testRunSize(machine(3000, 2))).toEqual({ memoryMb: 2048, cpus: 2 })
    expect(await testRunSize(async () => ok({ code: 1 }))).toEqual({ memoryMb: 2048, cpus: 2 })
  })
  it('caps the workers by memory and by CPUs', () => {
    expect(testWorkers({ memoryMb: 6144, cpus: 8 })).toBe(6)
    expect(testWorkers({ memoryMb: 24576, cpus: 16 })).toBe(16)
    expect(testWorkers({ memoryMb: 512, cpus: 1 })).toBe(1)
  })

  const killed = (oom: boolean[], codes: number[] = []) => {
    const runs: string[][] = []
    const exec: Exec = async (_c, args) => {
      if (args[0] === 'info') return ok({ stdout: `${8192 * 1024 * 1024} 8` })
      if (args[0] === 'run') {
        runs.push(args)
        const i = runs.length - 1
        return ok({ code: codes[i] ?? (oom[i] ? 137 : 0) })
      }
      if (args[0] === 'inspect') return ok({ stdout: String(oom[runs.length - 1] ?? false) })
      return ok()
    }
    return { exec, runs }
  }
  it('runs once more with half the workers after a kill, and takes that answer', async () => {
    await write('package.json', { scripts: { test: 'x' } })
    const d = killed([true, false])
    const r = await sandboxTestsProvider({ exec: d.exec }).run(ctx())
    expect(r.status).toBe('pass')
    expect(r.detail).toContain('ran out of memory on 6 CPUs, so they ran again on 3')
    expect(d.runs[0]).toEqual(expect.arrayContaining(['--memory', '6144m', '--cpuset-cpus', '0-5', 'PYTEST_XDIST_AUTO_NUM_WORKERS=6']))
    expect(d.runs[1]).toEqual(expect.arrayContaining(['--cpuset-cpus', '0-2', 'PYTEST_XDIST_AUTO_NUM_WORKERS=3']))
    // Vitest's maximum would raise a repo that asks for one worker, so it is never set.
    for (const args of d.runs) expect(args.join(' ')).not.toContain('VITEST_MAX')
  })
  it("is NEAT's side when the second run is killed too, and never a third run", async () => {
    await write('package.json', { scripts: { test: 'x' } })
    const d = killed([true, true])
    expect(await sandboxTestsProvider({ exec: d.exec }).run(ctx())).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect(d.runs).toHaveLength(2)
  })
  it("runs on every CPU when Docker won't pin them, and never reads the refusal as failed tests", async () => {
    await write('package.json', { scripts: { test: 'x' } })
    const d = killed([false, false], [125, 0])
    expect((await sandboxTestsProvider({ exec: d.exec }).run(ctx())).status).toBe('pass')
    expect(d.runs[1]).not.toContain('--cpuset-cpus')
  })
})

describe('an exit over the user NEAT forced', () => {
  it('is read from the output, and only from words that say a permission was refused', async () => {
    const logs = (stderr: string): Exec => async () => ok({ stderr })
    for (const line of ["Error: EACCES: permission denied, open '/data/db'", 'chown: /var/lib/x: Operation not permitted', 'this service must be run as root']) {
      expect(await exitedOverForcedUser(logs(line), 'c')).toBe(true)
    }
    expect(await exitedOverForcedUser(logs('Error: no config'), 'c')).toBe(false)
    const notExecutable: Exec = async (_c, args) => ok(args[0] === 'inspect' ? { stdout: '126\n' } : { stderr: 'sh: 1: ./start.sh: Permission denied' })
    expect(await exitedOverForcedUser(notExecutable, 'c')).toBe(false)
  })
})

describe("an app that stopped over a file NEAT added to its planned image (neat#2533)", () => {
  it("is NEAT's side, and any other missing module stays the repo's", async () => {
    await write('package.json', { scripts: { start: 'node server.js' } })
    const side = async (missing: string, folder?: string) => {
      const exec: Exec = async (_c, args) => {
        if (args[0] === 'inspect') return ok({ stdout: 'false 1\n' })
        if (args[0] === 'logs') return ok({ stderr: `Error: Cannot find module '${missing}' imported from /app/` })
        return ok()
      }
      const r = await withSandboxedApp(dir, { exec, limits: DEFAULT_LIMITS, beforeStart: async ({ image }) => ({ image, ...(folder ? { folder } : {}) }) }, async () => 'up')
      return r.ok ? 'up' : bootFailureReason(r.failure)
    }
    expect(await side('/neat/register.mjs', '/neat')).toBe('sandbox-unavailable')
    expect(await side('./routes', '/neat')).toBe('service-exited')
    expect(await side('/neat/register.mjs')).toBe('service-exited')
  })
})
