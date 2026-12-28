import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext, GateProviderResult } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import { coverageOf } from '../src/recon-worker.js'
import { bootFailureReason, withSandboxedApp } from '../src/sandbox/app.js'
import { withWhy } from '../src/sandbox/compose-run.js'
import { DEFAULT_LIMITS, exitedOverForcedUser, testRunSize, testWorkers, type Exec, type ExecResult } from '../src/sandbox/docker.js'
import { sandboxReplayProvider } from '../src/sandbox/replay-provider.js'
import { sandboxStepsProvider } from '../src/sandbox/steps-provider.js'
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
    expect(p.ok && p.plan.testCommand[2]).toBe('status=0\nnpm run build -w lib || exit 1\nnpm run test -w api || status=1\nnpm run test -w web || status=1\nexit $status')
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
    expect(ran[1]).toBe('status=0\nnpm run test -w web || status=1\nexit $status')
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
      expect(await exitedOverForcedUser(logs(line), 'c', 'i')).toBe(true)
    }
    expect(await exitedOverForcedUser(logs('Error: no config'), 'c', 'i')).toBe(false)
    const notExecutable: Exec = async (_c, args) => ok(args[0] === 'inspect' ? { stdout: '126\n' } : { stderr: 'sh: 1: ./start.sh: Permission denied' })
    expect(await exitedOverForcedUser(notExecutable, 'c', 'i')).toBe(false)
  })

  // One tar entry, as `docker cp <container>:<path> -` writes it, with the extended header Docker may put first.
  const tar = (e: { type?: string; mode?: number; uid?: number; body?: string }): string => {
    const block = (type: string, mode: number, uid: number, body: string) => {
      const o = (n: number, w: number) => `${n.toString(8).padStart(w - 1, '0')}\0`
      const head = `${'x'.padEnd(100, '\0')}${o(mode, 8)}${o(uid, 8)}${o(uid, 8)}${o(body.length, 12)}${o(0, 12)}        ${type}${'\0'.repeat(100)}ustar\0`.padEnd(512, '\0')
      return head + body.padEnd(Math.ceil(body.length / 512) * 512, '\0')
    }
    return block('x', 0o644, 0, '30 mtime=1700000000.123456789\n') + block(e.type ?? '0', e.mode ?? 0o644, e.uid ?? 0, e.body ?? '')
  }
  const passwd = 'root:x:0:0:root:/root:/bin/sh\napp:x:1000:1000::/home/app:/bin/sh\n'
  const home = { '/root': { type: '5', mode: 0o700 }, '/root/.c': { type: '5', mode: 0o755 }, '/root/.c/list': {} }
  const said = (stderr: string, files: Record<string, Parameters<typeof tar>[0]>, user = '', withPasswd = true, table = passwd) => {
    const calls: string[][] = []
    const exec: Exec = async (_c, args, opts) => {
      calls.push(args)
      if (args[0] === 'cp') expect(opts.stopAtCap && opts.outputCap! <= 64 * 1024 && opts.timeoutMs <= 15_000).toBe(true)
      if (args[0] === 'logs') return ok({ stderr })
      if (args[0] === 'image') return ok({ stdout: `${user}\n` })
      if (args[0] !== 'cp') return ok()
      const file = args[1]!.replace(/^c:/, '')
      const entry = file === '/etc/passwd' && withPasswd ? { body: table } : files[file]
      return entry ? ok({ stdout: tar(entry) }) : ok({ code: 1, stderr: 'Could not find the file' })
    }
    return exitedOverForcedUser(exec, 'c', 'i').then((sign) => ({ sign, calls }))
  }
  it("is read from a file it names in the image user's home folder, only when it is there and NEAT's user can't read it", async () => {
    const line = 'list not found: /root/.c/list.'
    expect((await said(line, home)).sign).toBe(true)
    expect((await said(line, home, 'root:root')).sign).toBe(true)
    expect((await said(line, home, '0', false)).sign).toBe(true)
    // Not there; there and readable; readable folder, closed file; closed folder in between.
    expect((await said(line, { '/root': home['/root'] })).sign).toBe(false)
    const open = { '/root': { type: '5', mode: 0o755 }, '/root/.c': { type: '5', mode: 0o755 } }
    expect((await said(line, { ...open, '/root/.c/list': {} })).sign).toBe(false)
    expect((await said(line, { ...open, '/root/.c/list': { mode: 0o600 } })).sign).toBe(true)
    expect((await said(line, { ...open, '/root/.c/list': { mode: 0o600, uid: 65534 } })).sign).toBe(false)
    expect((await said(line, { ...open, '/root/.c': { type: '5', mode: 0o700 }, '/root/.c/list': {} })).sign).toBe(true)
    // The home folder of a user the image names; and names of nothing in it.
    expect((await said('no /home/app/list', { '/home/app': { type: '5', mode: 0o750 }, '/home/app/list': {} }, 'app')).sign).toBe(true)
    for (const other of ['no /srv/root/.c/list', 'cwd /root', 'no /root/../etc/list', 'no /rooted/list', 'list not found']) expect((await said(other, home)).sign).toBe(false)
    expect((await said('no /root/.c/list', home, 'app')).sign).toBe(false)
  })

  it('starts nothing to look, and asks for a few paths at most', async () => {
    const { calls } = await said(Array.from({ length: 50 }, (_, i) => `no /root/f${i}`).join('\n'), home)
    expect(new Set(calls.map((c) => c[0]))).toEqual(new Set(['inspect', 'logs', 'image', 'cp']))
    expect(calls.filter((c) => c[0] === 'cp').length).toBeLessThanOrEqual(6)
  })

  it('reads each file and folder once, and skips a home folder or a path too long to be one', async () => {
    const deep = Array.from({ length: 40 }, (_, i) => `d${i}`).join('/')
    const { calls } = await said(Array.from({ length: 5 }, (_, i) => `no /root/${deep}/f${i}`).join('\n'), { ...home, ...Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`/root/${deep}/f${i}`, {}])), '/root': { type: '5', mode: 0o755 } })
    const read = calls.filter((c) => c[0] === 'cp').map((c) => c[1])
    expect(read).toHaveLength(new Set(read).size)
    expect(read).toHaveLength(47)

    const started = performance.now()
    const long = '/h' + 'a'.repeat(60_000)
    expect((await said(`no ${long}/x`, { [`${long}/x`]: { mode: 0o600 } }, '', true, `root:x:0:0:root:${long}:/bin/sh\n`)).sign).toBe(false)
    expect((await said(`no /root/${'.'.repeat(60_000)}x`, home)).sign).toBe(false)
    expect((await said(`no /root/${'.'.repeat(60_000)}`, home)).sign).toBe(false)
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  it('says in every check that a changed user may be why the app stopped, first in the note, and changes no reason', async () => {
    const why = 'NEAT runs this image as an unprivileged user, not the one it asks for; that may be why it stopped.'
    await write('Dockerfile', 'FROM node:22-slim\nCOPY . .\nCMD ["node","x"]\n')
    await write('.neat/qa.json', { steps: [{ name: 'home', request: { path: '/' } }] })
    await write('.neat/traffic.json', { requests: [{ method: 'GET', path: '/a' }] })
    let user = ''
    let logs = 'list not found'
    let start = 0
    const exec: Exec = async (_c, args) => {
      if (args[0] === 'inspect') return ok({ stdout: 'false 1\n' })
      if (args[0] === 'logs') return ok({ stderr: logs })
      if (args[0] === 'image') return ok({ stdout: `${user}\n` })
      if (args[0] === 'run' && args.includes('--detach')) return ok({ code: start })
      return ok()
    }
    const all = async () => {
      const g = ctx()
      return [await sandboxStepsProvider({ exec }).run(g), await sandboxReplayProvider({ exec }).run(g)]
    }
    const note = (r: GateProviderResult) => coverageOf(r.coverage, r.status)?.note
    for (const r of await all()) {
      expect(r).toMatchObject({ status: 'unknown', reason: 'service-exited', detail: expect.stringContaining(why) })
      expect(note(r)).toBe(why)
    }
    logs = 'EACCES: permission denied'
    for (const r of await all()) expect([r.reason, note(r)]).toEqual(['sandbox-unavailable', why])
    // Docker couldn't run the command: still the repo's, and the user may still be why.
    start = 127
    for (const r of await all()) expect([r.reason, note(r)]).toEqual(['service-exited', why])
    start = 0
    // The image's own numeric user: NEAT changed nothing.
    user = '1000'
    for (const r of await all()) expect([r.reason, note(r)]).toEqual(['service-exited', undefined])
  })

  it('keeps a note that has other words within what a hosted run sends', () => {
    const r = (note: string) => withWhy({ name: 'x', status: 'unknown', detail: '', coverage: { note, covered: 1, total: 2 } }, 'why')
    expect(r('called 1 of 2').coverage).toEqual({ note: 'why; called 1 of 2', covered: 1, total: 2 })
    expect(r('n'.repeat(196)).coverage?.note).toBe('why')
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
