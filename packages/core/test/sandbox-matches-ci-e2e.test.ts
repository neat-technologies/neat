import { afterAll, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { makeGraph } from '../src/graph.js'
import type { GateContext } from '../src/gate-providers.js'
import { bootFailureReason, withSandboxedApp } from '../src/sandbox/app.js'
import { DEFAULT_LIMITS, spawnExec, type SandboxLimits } from '../src/sandbox/docker.js'
import { sandboxTestsProvider } from '../src/sandbox/tests-provider.js'

// Small repos whose tests pass in an ordinary CI and once couldn't in the sandbox (neat#2457), each
// run for real as two pairs: a change that touches nothing its tests look at must pass, and one that
// breaks a test must fail. Opt in with NEAT_DOCKER_E2E=1; it needs network for the builds.

process.env.DOCKER_CONFIG ??= path.join(os.userInfo().homedir, '.docker')
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const run = process.env.NEAT_DOCKER_E2E === '1' && dockerUp
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

type Files = Record<string, string>
const json = (v: unknown): string => JSON.stringify(v)

/** A committed checkout holding `files`. */
async function checkout(files: Files): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ci-e2e-'))
  dirs.push(dir)
  for (const [rel, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), body)
  }
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=e2e', '-c', 'user.email=e2e@example.test', ...args], { stdio: 'ignore' })
  git('init', '-q')
  git('add', '-A', '-f')
  git('commit', '-qm', 'files')
  return dir
}

async function judge(base: Files, change: Files, limits?: Partial<SandboxLimits>) {
  const ctx: GateContext = {
    baseDir: await checkout(base),
    headDir: await checkout({ ...base, ...change }),
    baseGraph: makeGraph(),
    headGraph: makeGraph(),
    changedPaths: Object.keys(change),
  }
  const r = await sandboxTestsProvider({ ...(limits ? { limits } : {}) }).run(ctx)
  console.log(`  ${r.status}${r.reason ? ` (${r.reason})` : ''}: ${r.detail}`)
  return r
}

const nodeTest = (body: string): string => `const test = require('node:test')\nconst assert = require('node:assert')\n${body}\n`
const LIB = "exports.add = (a, b) => a + b\n"
const LIB_TEST = nodeTest("test('adds', () => assert.equal(require('./lib').add(1, 2), 3))")
const NOOP: Files = { 'NOTES.txt': 'nothing the tests read\n' }
const BROKEN: Files = { 'lib.js': 'exports.add = (a, b) => a - b\n' }

/** A Vitest 2 repo with this `test` config. */
const vitest2 = (config: string, more: Files = {}): Files => ({
  'package.json': json({ name: 'vitest2', type: 'module', engines: { node: '22.x' }, scripts: { test: 'vitest run' }, devDependencies: { vitest: '2.1.9' } }),
  'vitest.config.js': `export default { test: ${config} }\n`,
  'lib.js': 'export const add = (a, b) => a + b\n',
  'lib.test.js': "import { expect, test } from 'vitest'\nimport { add } from './lib.js'\ntest('adds', () => expect(add(1, 2)).toBe(3))\n",
  ...more,
})
const BROKEN_ESM: Files = { 'lib.js': 'export const add = (a, b) => a - b\n' }

const FIXTURES: Array<{ name: string; files: Files; broken?: Files; limits?: Partial<SandboxLimits>; says?: RegExp }> = [
  {
    name: 'a suite that reads a committed example env file',
    files: {
      'package.json': json({ name: 'env-files', scripts: { test: 'node --test' } }),
      '.env': 'REAL=1\n',
      '.env.example': 'PORT=\n',
      'test/fixtures/.env': 'NAME=fixture\n',
      'lib.js': LIB,
      'lib.test.js': LIB_TEST,
      'env.test.js': nodeTest(
        "const fs = require('node:fs')\ntest('has the example and no real one', () => {\n  assert.match(fs.readFileSync('.env.example', 'utf8'), /PORT/)\n  for (const f of ['.env', 'test/fixtures/.env']) assert.equal(fs.existsSync(f), false)\n})",
      ),
    },
    says: /1 committed example env file used in the sandbox: \.env\.example; 2 committed env files left out of the sandbox: \.env, test\/fixtures\/\.env$/,
  },
  {
    name: 'a suite that asks git about its checkout, on install too, with a native module',
    files: {
      'package.json': json({ name: 'native', engines: { node: '22.x' }, scripts: { test: 'node --test', prepare: 'git rev-parse --show-toplevel' } }),
      'binding.gyp': json({ targets: [{ target_name: 'seven', sources: ['seven.c'] }] }),
      'seven.c':
        '#include <node_api.h>\nstatic napi_value init(napi_env env, napi_value exports) {\n  napi_value n;\n  napi_create_int32(env, 7, &n);\n  napi_set_named_property(env, exports, "seven", n);\n  return exports;\n}\nNAPI_MODULE(NODE_GYP_MODULE_NAME, init)\n',
      'lib.js': LIB,
      'lib.test.js': LIB_TEST,
      'tools.test.js': nodeTest(
        "test('native', () => assert.equal(require('./build/Release/seven.node').seven, 7))\ntest('git', () => assert.match(require('node:child_process').execFileSync('git', ['ls-tree', '--name-only', 'HEAD'], { encoding: 'utf8' }), /lib\\.js/))",
      ),
    },
  },
  {
    name: 'a Python suite that calls git',
    files: {
      'requirements.txt': 'pytest==8.3.4\n',
      'lib.py': 'def add(a, b):\n    return a + b\n',
      'tests/test_lib.py': "import subprocess\nimport sys\nsys.path.insert(0, '.')\nfrom lib import add\n\ndef test_add():\n    assert add(1, 2) == 3\n\ndef test_git():\n    assert b'git version' in subprocess.check_output(['git', '--version'])\n",
    },
    broken: { 'lib.py': 'def add(a, b):\n    return a - b\n' },
  },
  {
    // No lockfile and no Node version either: pnpm from `packageManager`, on the current LTS, which
    // ships no corepack.
    name: 'a pnpm workspace whose root has no test script',
    files: {
      'package.json': json({ name: 'root', private: true, packageManager: 'pnpm@10.28.0' }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/lib/package.json': json({ name: '@shop/lib', version: '1.0.0', main: 'dist/lib.js', scripts: { build: "node -e \"fs.cpSync('lib.js','dist/lib.js')\"" } }),
      'packages/lib/lib.js': LIB,
      'packages/api/package.json': json({ name: '@shop/api', version: '1.0.0', scripts: { test: 'node --test' }, dependencies: { '@shop/lib': 'workspace:*' } }),
      'packages/api/api.test.js': nodeTest("test('adds', () => assert.equal(require('@shop/lib').add(1, 2), 3))"),
    },
    broken: { 'packages/lib/lib.js': BROKEN['lib.js']! },
    says: /the root has no test script, so each workspace's own ran: @shop\/api/,
  },
  {
    // The newest pnpm fails this install over a dependency's install script nobody approved.
    name: 'a pnpm lockfile with no pnpm version named',
    files: {
      'package.json': json({ name: 'lockfile', engines: { node: '22.x' }, scripts: { test: 'node --test' }, dependencies: { 'core-js-pure': '3.38.0' } }),
      'pnpm-lock.yaml': 'lockfileVersion: \'9.0\'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .:\n    dependencies:\n      core-js-pure:\n        specifier: 3.38.0\n        version: 3.38.0\n\npackages:\n\n  core-js-pure@3.38.0:\n    resolution: {integrity: sha512-8balb/HAXo06aHP58mZMtXgD8vcnXz9tUDePgqBgJgKdmTlMt+jw3ujqniuBDQXMvTzxnMpxHFeuSM3g1jWQuQ==}\n\nsnapshots:\n\n  core-js-pure@3.38.0: {}\n',
      'lib.js': LIB,
      'lib.test.js': LIB_TEST,
    },
  },
  {
    name: 'a suite that needs more than 2 GB',
    files: {
      'package.json': json({ name: 'large', scripts: { test: 'node --test' } }),
      'lib.js': LIB,
      'lib.test.js': LIB_TEST,
      'large.test.js': nodeTest("test('fills 2.5 GB', () => {\n  const held = Array.from({ length: 25 }, () => Buffer.alloc(100 * 1024 * 1024, 1))\n  assert.equal(held.length, 25)\n})"),
    },
  },
  {
    // `node --test` runs one file fewer at once than the CPUs it sees: two on the first run, which
    // don't fit in 3 GB together, and one on the repeat.
    name: 'a suite whose files fit one at a time and not all at once',
    limits: { memoryMb: 3072, cpus: 4 },
    files: {
      'package.json': json({ name: 'parallel', scripts: { test: 'node --test' } }),
      'lib.js': LIB,
      'lib.test.js': LIB_TEST,
      ...Object.fromEntries(
        [1, 2, 3, 4].map((n) => [
          `big${n}.test.js`,
          nodeTest("test('holds 1.7 GB for a while', async () => {\n  const held = Array.from({ length: 17 }, () => Buffer.alloc(100 * 1024 * 1024, 1))\n  await new Promise((r) => setTimeout(r, 3000))\n  assert.equal(held.length, 17)\n})"),
        ]),
      ),
    },
    says: /ran out of memory on 3 CPUs, so they ran again on 1/,
  },
  {
    // A minimum above the CPUs it sees makes Vitest 2 run nothing.
    name: 'a Vitest 2 suite that asks for more workers than the cap',
    limits: { memoryMb: 2048, cpus: 4 },
    files: vitest2('{ poolOptions: { forks: { minForks: 8 }, threads: { minThreads: 8 } } }'),
    broken: BROKEN_ESM,
  },
  {
    // The two files hold the same lock, so they pass only one at a time, as the repo asks.
    name: 'a Vitest 2 suite that asks for one worker',
    files: vitest2('{ minWorkers: 1, maxWorkers: 1 }', {
      ...Object.fromEntries(
        ['a', 'b'].map((n) => [
          `${n}.test.js`,
          "import { mkdirSync, rmdirSync } from 'node:fs'\nimport { test } from 'vitest'\ntest('has the lock to itself', async () => {\n  mkdirSync('/tmp/lock')\n  await new Promise((r) => setTimeout(r, 3000))\n  rmdirSync('/tmp/lock')\n})\n",
        ]),
      ),
    }),
    broken: BROKEN_ESM,
  },
  {
    name: 'a suite that needs the Node version Volta names',
    files: {
      'package.json': json({ name: 'volta', volta: { node: '22.12.0' }, scripts: { test: 'node --test' } }),
      'lib.js': LIB,
      'lib.test.js': LIB_TEST,
      'node.test.js': nodeTest("test('Node 22', () => assert.match(process.version, /^v22\\./))"),
    },
  },
]

describe.skipIf(!run)('a repo whose tests pass in CI, in the real sandbox', () => {
  for (const f of FIXTURES) {
    it(`${f.name}: the no-op pair passes`, async () => {
      const r = await judge(f.files, NOOP, f.limits)
      expect(r.status, r.detail).toBe('pass')
      if (f.says) expect(r.detail).toMatch(f.says)
    }, 900_000)
    it(`${f.name}: the broken-test pair fails`, async () => {
      const r = await judge(f.files, f.broken ?? BROKEN, f.limits)
      expect(r.status, r.detail).toBe('fail')
    }, 900_000)
  }
})

describe.skipIf(!run)('whose side a boot that failed is, in the real sandbox', () => {
  const reasonFor = async (files: Files) => {
    const r = await withSandboxedApp(await checkout({ '.neat/qa.json': json({ app: { ready: { timeoutSeconds: 8 } } }), ...files }), { exec: spawnExec, limits: DEFAULT_LIMITS }, async () => 'up')
    if (r.ok) return 'ready'
    console.log(`  ${bootFailureReason(r.failure)}: ${r.detail}`)
    return bootFailureReason(r.failure)
  }
  const image = (js: string): Files => ({ Dockerfile: 'FROM node:22-slim\nRUN mkdir /data\nCOPY app.js /app.js\nEXPOSE 3000\nCMD ["node", "/app.js"]\n', 'app.js': js })

  it("is NEAT's when the user it forced can't write what the image's own user can", async () => {
    expect(await reasonFor(image("require('node:fs').writeFileSync('/data/db', 'x')\nrequire('node:http').createServer((q, s) => s.end('ok')).listen(3000)\n"))).toBe('sandbox-unavailable')
  }, 300_000)

  it("stays the repo's when the app exits for a reason of its own", async () => {
    expect(await reasonFor(image("throw new Error('no config')\n"))).toBe('service-exited')
  }, 300_000)

  it("stays the repo's when its start script isn't executable, which root couldn't run either", async () => {
    for (const start of ['ENTRYPOINT ["./start.sh"]', 'CMD ./start.sh']) {
      expect(await reasonFor({ Dockerfile: `FROM node:22-slim\nWORKDIR /app\nCOPY start.sh .\nEXPOSE 3000\n${start}\n`, 'start.sh': '#!/bin/sh\nexec node -e 1\n' }), start).toBe('service-exited')
    }
  }, 300_000)

  it("is NEAT's when the app listens on a port nothing declared", async () => {
    const files = { 'package.json': json({ name: 'port', engines: { node: '22.x' }, scripts: { start: 'node app.js' } }), 'app.js': "require('node:http').createServer((q, s) => s.end('ok')).listen(8080)\n" }
    expect(await reasonFor(files)).toBe('sandbox-unavailable')
  }, 300_000)
})
