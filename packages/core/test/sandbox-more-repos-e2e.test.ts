import { afterAll, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { makeGraph } from '../src/graph.js'
import { sandboxTestsProvider } from '../src/sandbox/tests-provider.js'

// Repo shapes the tests sandbox couldn't install or find tests in, each run for real as a no-op pair
// that must pass and a broken pair that must fail. Opt in with NEAT_DOCKER_E2E=1; it needs network.

process.env.DOCKER_CONFIG ??= path.join(os.userInfo().homedir, '.docker')
const run = process.env.NEAT_DOCKER_E2E === '1' && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

type Files = Record<string, string>

async function checkout(files: Files): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-more-e2e-'))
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

async function judge(base: Files, change: Files, scope: 'blast-radius' | 'full' = 'blast-radius') {
  const r = await sandboxTestsProvider({ scope }).run({
    baseDir: await checkout(base),
    headDir: await checkout({ ...base, ...change }),
    baseGraph: makeGraph(),
    headGraph: makeGraph(),
    changedPaths: Object.keys(change),
  })
  console.log(`  ${r.status}${r.reason ? ` (${r.reason})` : ''}: ${r.detail}`)
  return r
}

const ADD = 'def add(a, b):\n    return a + b\n'
const ADD_BROKEN = 'def add(a, b):\n    return a - b\n'
const CASE = 'import unittest\nfrom lib import add\n\nclass AddTest(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(1, 2), 3)\n'
const pkg = (v: unknown): string => JSON.stringify(v)

const DJANGO_APPS: Files = {
  'requirements.txt': 'django==5.2\n',
  'server/manage.py': "import os, sys\nos.environ.setdefault('DJANGO_SETTINGS_MODULE', 'settings')\nfrom django.core.management import execute_from_command_line\nexecute_from_command_line(sys.argv)\n",
  'server/settings.py': "SECRET_KEY = 'test'\nINSTALLED_APPS = ['shop']\nDATABASES = {'default': {'ENGINE': 'django.db.backends.sqlite3', 'NAME': ':memory:'}}\n",
  'server/lib.py': ADD,
  'server/shop/__init__.py': '',
  'server/shop/tests/__init__.py': '',
  'server/shop/tests/test_add.py': CASE.replace('import unittest\n', 'from django.test import TestCase\n').replace('unittest.TestCase', 'TestCase'),
}

const FIXTURES: Array<{ name: string; files: Files; noop: Files; broken: Files }> = [
  {
    // Two top-level folders and no build system: pip can't install it, and its tests need a group.
    name: 'a uv project with a test group',
    files: {
      'pyproject.toml': '[project]\nname = "shop"\nversion = "1.0.0"\nrequires-python = ">=3.12"\ndependencies = []\n\n[dependency-groups]\ntest = ["iniconfig==2.0.0"]\n',
      'uv.lock': UV_LOCK(),
      'lib.py': ADD,
      'alembic/env.py': '',
      'app/__init__.py': '',
      'tests/test_lib.py': "import sys\nsys.path.insert(0, '.')\nimport iniconfig\nfrom lib import add\n\ndef test_add():\n    assert add(1, 2) == 3\n",
    },
    noop: { 'NOTES.txt': 'x\n' },
    broken: { 'lib.py': ADD_BROKEN },
  },
  {
    name: 'a Python project with only a root tests.py',
    files: { 'requirements.txt': '', 'lib.py': ADD, 'tests.py': CASE },
    noop: { 'NOTES.txt': 'x\n' },
    broken: { 'lib.py': ADD_BROKEN },
  },
  {
    name: 'a Django project with src/<app>/tests.py',
    files: {
      'requirements.txt': 'django==5.2\n',
      'src/manage.py': "import os, sys\nos.environ.setdefault('DJANGO_SETTINGS_MODULE', 'settings')\nfrom django.core.management import execute_from_command_line\nexecute_from_command_line(sys.argv)\n",
      'src/settings.py': "SECRET_KEY = 'test'\nINSTALLED_APPS = ['shop']\nDATABASES = {'default': {'ENGINE': 'django.db.backends.sqlite3', 'NAME': ':memory:'}}\n",
      'src/lib.py': ADD,
      'src/shop/__init__.py': '',
      'src/shop/tests.py': CASE.replace('import unittest\n', 'from django.test import TestCase\n').replace('unittest.TestCase', 'TestCase'),
    },
    noop: { 'NOTES.txt': 'x\n' },
    broken: { 'src/lib.py': ADD_BROKEN },
  },
  {
    name: 'a Django project one folder down, with its tests in its app folders',
    files: DJANGO_APPS,
    noop: { 'NOTES.txt': 'x\n' },
    broken: { 'server/lib.py': ADD_BROKEN },
  },
  {
    name: 'the same project set up for pytest',
    files: { ...DJANGO_APPS, 'requirements.txt': 'django==5.2\npytest-django==4.11.1\n', 'server/pytest.ini': '[pytest]\nDJANGO_SETTINGS_MODULE = settings\n' },
    noop: { 'NOTES.txt': 'x\n' },
    broken: { 'server/lib.py': ADD_BROKEN },
  },
  {
    // The packages have no build of their own: the root compiles them all.
    name: 'a workspace monorepo compiled from the root',
    files: {
      'package.json': pkg({ name: 'root', private: true, engines: { node: '22.x' }, workspaces: ['packages/*'], scripts: { build: 'node build.js', test: 'npm test -ws' } }),
      'build.js': "const fs = require('node:fs')\nfor (const p of ['lib', 'api']) fs.cpSync(`packages/${p}/src`, `packages/${p}/dist`, { recursive: true })\n",
      'packages/lib/package.json': pkg({ name: '@shop/lib', version: '1.0.0', exports: { '.': './dist/index.js' } }),
      'packages/lib/src/index.js': 'exports.add = (a, b) => a + b\n',
      'packages/api/package.json': pkg({ name: '@shop/api', version: '1.0.0', exports: './dist/index.js', scripts: { test: 'node --test' }, dependencies: { '@shop/lib': '*' } }),
      'packages/api/src/index.js': "module.exports = require('@shop/lib')\n",
      'packages/api/src/api.test.js': "require('node:test')('adds', () => require('node:assert').equal(require('./index.js').add(1, 2), 3))\n",
    },
    noop: { 'packages/lib/NOTES.txt': 'x\n' },
    broken: { 'packages/lib/src/index.js': 'exports.add = (a, b) => a - b\n' },
  },
  {
    // The packages have no build of their own: the root compiles them all.
    name: 'a workspace monorepo compiled from the root, whose root has no test script',
    files: {
      'package.json': pkg({ name: 'root', private: true, engines: { node: '22.x' }, workspaces: ['packages/*'], scripts: { build: 'node build.js' } }),
      'build.js': "const fs = require('node:fs')\nfor (const p of ['lib', 'api']) fs.cpSync(`packages/${p}/src`, `packages/${p}/dist`, { recursive: true })\n",
      'packages/lib/package.json': pkg({ name: '@shop/lib', version: '1.0.0', exports: { '.': './dist/index.js' } }),
      'packages/lib/src/index.js': 'exports.add = (a, b) => a + b\n',
      'packages/api/package.json': pkg({ name: '@shop/api', version: '1.0.0', exports: './dist/index.js', scripts: { test: 'node --test' }, dependencies: { '@shop/lib': '*' } }),
      'packages/api/src/index.js': "module.exports = require('@shop/lib')\n",
      'packages/api/src/api.test.js': "require('node:test')('adds', () => require('node:assert').equal(require('./index.js').add(1, 2), 3))\n",
    },
    noop: { 'packages/lib/NOTES.txt': 'x\n' },
    broken: { 'packages/lib/src/index.js': 'exports.add = (a, b) => a - b\n' },
  },
]

function UV_LOCK(): string {
  return `version = 1
requires-python = ">=3.12"

[[package]]
name = "iniconfig"
version = "2.0.0"
source = { registry = "https://pypi.org/simple" }
wheels = [
    { url = "https://files.pythonhosted.org/packages/ef/a6/62565a6e1cf69e10f5727360368e451d4b7f58beeac6173dc9db836a5b46/iniconfig-2.0.0-py3-none-any.whl", hash = "sha256:b6a85871a79d2e3b22d2d1b94ac2824226a63c6b741c88f7ae975f18b6778374" },
]

[[package]]
name = "shop"
version = "1.0.0"
source = { virtual = "." }

[package.dev-dependencies]
test = [
    { name = "iniconfig" },
]

[package.metadata]

[package.metadata.requires-dev]
test = [{ name = "iniconfig", specifier = "==2.0.0" }]
`
}

describe.skipIf(!run)('repo shapes the tests sandbox runs, in real Docker', () => {
  for (const f of FIXTURES) {
    it(`${f.name}: the no-op pair passes`, async () => {
      const r = await judge(f.files, f.noop, f.name.includes('no test script') ? 'full' : 'blast-radius')
      expect(r.status, r.detail).toBe('pass')
    }, 900_000)
    it(`${f.name}: the broken pair fails`, async () => {
      const r = await judge(f.files, f.broken, f.name.includes('no test script') ? 'full' : 'blast-radius')
      expect(r.status, r.detail).toBe('fail')
    }, 900_000)
  }

  it("doesn't pass a Django project whose tests.py is startapp's empty stub", async () => {
    const django = FIXTURES.find((f) => f.name.startsWith('a Django'))!
    const r = await judge({ ...django.files, 'src/shop/tests.py': 'from django.test import TestCase\n\n# Create your tests here.\n' }, django.broken)
    expect(r).toMatchObject({ status: 'unknown', reason: 'no-tests-ran' })
  }, 900_000)

  it("doesn't pass a Django project whose runner finds none of its app tests", async () => {
    // Django's discovery only walks packages, and these folders have no __init__.py.
    const { 'server/shop/__init__.py': _shop, 'server/shop/tests/__init__.py': _tests, ...files } = DJANGO_APPS
    const r = await judge(files, { 'server/lib.py': ADD_BROKEN })
    expect(r).toMatchObject({ status: 'unknown', reason: 'no-tests-ran' })
  }, 900_000)

  it("names NEAT's own command when the install fails", async () => {
    const r = await judge({ 'package.json': pkg({ name: 'x', engines: { node: '22.x' }, scripts: { test: 'node --test' }, dependencies: { 'no-such-package-neat-e2e': 'file:./missing' } }), 'package-lock.json': '{}' }, { 'NOTES.txt': 'x\n' })
    expect(r).toMatchObject({ status: 'unknown', reason: 'build-failed' })
    expect(r.detail).toContain('`npm ci --no-audit --no-fund` exited 1')
  }, 900_000)
})
