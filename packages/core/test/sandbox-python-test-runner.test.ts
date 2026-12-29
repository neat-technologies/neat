import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { failedPlannedStep } from '../src/sandbox/docker.js'
import { planImage, planTests } from '../src/sandbox/runtime.js'
import { sandboxTestsProvider } from '../src/sandbox/tests-provider.js'
import { makeGraph } from '../src/graph.js'

// Which runner a Python checkout's tests get (sandbox-qa.md section 3, "Tests"). Generic layouts only.
let dir: string
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-py-runner-'))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

const put = async (rel: string, body: string): Promise<void> => {
  await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
  await fs.writeFile(path.join(dir, rel), body)
}
const plan = async () => {
  const p = await planImage(dir)
  if (!p.ok) throw new Error(p.reason)
  return p.plan
}

describe('the test runner a Python checkout gets', () => {
  it('picks pytest from top-level test functions, which unittest never collects, with pytest named nowhere', async () => {
    await put('requirements.txt', '')
    await put('tests/test_math.py', 'def test_add():\n    assert 1 + 1 == 2\n')
    const p = await plan()
    expect(p.testCommand).toEqual(['python', '-m', 'pytest', '-q'])
    expect(p.testRunner).toBe('pytest')
    // pytest is installed when the project doesn't list it.
    expect(p.dockerfile).toContain('python -c "import pytest" || pip install --no-cache-dir pytest')
  })

  it('picks pytest from a conftest.py anywhere under the tests, or `import pytest`', async () => {
    await put('requirements.txt', '')
    await put('tests/api/conftest.py', 'import os\n')
    await put('tests/api/test_api.py', 'class TestApi:\n    pass\n')
    expect((await plan()).testRunner).toBe('pytest')
    await fs.rm(path.join(dir, 'tests/api/conftest.py'))
    await put('tests/api/test_api.py', 'import pytest\n\nclass TestApi:\n    pass\n')
    expect((await plan()).testRunner).toBe('pytest')
  })

  it('picks pytest from setup.cfg or tox.ini sections', async () => {
    await put('requirements.txt', '')
    await put('tests/test_a.py', 'import unittest\nclass T(unittest.TestCase):\n    def test_a(self):\n        pass\n')
    await put('setup.cfg', '[metadata]\nname = x\n\n[tool:pytest]\naddopts = -q\n')
    expect((await plan()).testRunner).toBe('pytest')
  })

  it('keeps unittest for TestCase-only tests, and starts discovery in the tests folder', async () => {
    await put('requirements.txt', '')
    await put('tests/test_a.py', 'import unittest\n\nclass T(unittest.TestCase):\n    def test_a(self):\n        self.assertTrue(True)\n')
    const p = await plan()
    expect(p.testCommand).toEqual(['python', '-m', 'unittest', 'discover', '-s', 'tests'])
    expect(p.testRunner).toBe('unittest')
  })

  it('discovers from the root when the test modules sit there', async () => {
    await put('requirements.txt', '')
    await put('test_a.py', 'import unittest\n\nclass T(unittest.TestCase):\n    def test_a(self):\n        pass\n')
    expect((await plan()).testCommand).toEqual(['python', '-m', 'unittest', 'discover'])
  })

  it("uses test/ when tests/ holds no test module", async () => {
    await put('requirements.txt', '')
    await put('tests/fixtures/data.json', '{}')
    await put('test/test_a.py', 'import unittest\n\nclass T(unittest.TestCase):\n    def test_a(self):\n        pass\n')
    expect((await plan()).testCommand).toEqual(['python', '-m', 'unittest', 'discover', '-s', 'test'])
  })

  it('still says there are no tests when there are none', async () => {
    await put('requirements.txt', 'flask\n')
    await put('app.py', 'print("hi")\n')
    const p = await planTests(dir)
    expect(p).toMatchObject({ ok: false, noTests: true, reason: 'no Python tests were found' })
  })

  it('names the Node runner from the package manager', async () => {
    await put('package.json', JSON.stringify({ scripts: { test: 'node --test' } }))
    await put('pnpm-lock.yaml', "lockfileVersion: '9.0'\n")
    expect((await plan()).testRunner).toBe('pnpm-test')
  })
})

describe('tests.py, uv and a failed build', () => {
  const CASE = 'import unittest\n\nclass T(unittest.TestCase):\n    def test_a(self):\n        pass\n'

  it('finds tests.py at the root and in src/<app>/, only when there is no other test', async () => {
    await put('requirements.txt', '')
    await put('tests.py', CASE)
    expect((await plan()).testCommand).toEqual(['python', '-m', 'unittest', 'discover'])
    await fs.rm(path.join(dir, 'tests.py'))
    await put('src/shop/tests.py', CASE)
    expect((await plan()).testCommand).toEqual(['python', '-m', 'unittest', 'discover', '-s', 'src'])
    await put('src/manage.py', '')
    expect((await plan()).testCommand).toEqual(['sh', '-c', 'cd src && python manage.py test'])
    await put('requirements.txt', 'pytest-django\n')
    expect((await plan()).testCommand).toEqual(['python', '-m', 'pytest', '-q', 'src/shop/tests.py'])
    await put('tests/test_a.py', CASE)
    expect((await plan()).testCommand).toEqual(['python', '-m', 'pytest', '-q'])
  })

  it('installs a uv project from its lockfile with its test groups, and only a uv project', async () => {
    await put('pyproject.toml', '[project]\nname = "a"\nversion = "1"\n[project.optional-dependencies]\ndev = []\ndocs = []\n[dependency-groups]\ntest = ["pytest"]\nlint = []\n[tool.uv.workspace]\nmembers = ["b"]\n')
    await put('tests/test_a.py', CASE)
    expect((await plan()).dockerfile).toContain('RUN pip install --no-cache-dir -e .\n')
    await put('uv.lock', 'version = 1\n')
    const { dockerfile } = await plan()
    expect(dockerfile).toContain('RUN uv sync --frozen --all-packages --group test --extra dev\n')
    expect(dockerfile).toContain('PATH=/app/.venv/bin:/home/sandbox/.local/bin:$PATH')
    expect(dockerfile).not.toContain('-e .')
    await put('requirements-dev.txt', 'pytest\n')
    expect((await plan()).dockerfile).toContain('--extra dev\nRUN uv pip install -r requirements-dev.txt || true\n')
  })

  it("never passes a Django run that found no tests, which exits 0", async () => {
    await put('requirements.txt', 'django\n')
    await put('manage.py', '')
    await put('shop/tests.py', 'from django.test import TestCase\n\n# Create your tests here.\n')
    const judge = (stderr: string) =>
      sandboxTestsProvider({ exec: async (_c, args) => ({ code: 0, timedOut: false, durationMs: 5, stdout: '', stderr: args[0] === 'run' ? stderr : '' }) })
        .run({ baseDir: dir, headDir: dir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] })
    expect(await judge('\nRan 0 tests in 0.000s\n\nNO TESTS RAN\n')).toMatchObject({ status: 'unknown', reason: 'no-tests-ran', testRunner: 'unittest' })
    expect((await judge('\nRan 3 tests in 0.010s\n\nOK\n')).status).toBe('pass')
  })

  it("names NEAT's own build command that failed, and nothing else the build said", () => {
    const planned = 'FROM x\nRUN npm ci --no-audit --no-fund\nRUN python -c "import pytest" || pip install pytest\n'
    const said = (command: string) => ({ stdout: '', stderr: `#9 1.2 token=abc\nERROR: failed to build: failed to solve: process "/bin/sh -c ${command}" did not complete successfully: exit code: 1` })
    expect(failedPlannedStep(said('npm ci --no-audit --no-fund'), planned)).toBe('`npm ci --no-audit --no-fund` exited 1')
    expect(failedPlannedStep(said('python -c \\"import pytest\\" || pip install pytest'), planned)).toBe('`python -c "import pytest" || pip install pytest` exited 1')
    expect(failedPlannedStep(said('curl https://user:pw@example.test'), planned)).toBe('')
  })
})

describe("a Django project's tests inside its app folders", () => {
  const MANAGE = "import sys\nfrom django.core.management import execute_from_command_line\nexecute_from_command_line(sys.argv)\n"
  const CASE = 'from django.test import TestCase\n\nclass T(TestCase):\n    def test_a(self):\n        pass\n'
  const project = async (manage: string, test: string, body = CASE) => {
    await put('requirements.txt', 'django\n')
    await put(manage, MANAGE)
    await put(test, body)
  }
  const tests = () => planTests(dir)
  const byManage = (folder: string) => ['sh', '-c', `cd ${folder} && python manage.py test`]

  it.each([
    ['at the root', 'manage.py', 'shop/orders/tests/test_views.py', '.'],
    ['as a deeper tests.py', 'manage.py', 'apps/shop/tests.py', '.'],
    ['in src/', 'src/manage.py', 'src/shop/tests/test_views.py', 'src'],
    ['one folder down', 'server/manage.py', 'server/shop/tests/test_views.py', 'server'],
  ])('runs them with manage.py %s', async (_name, manage, test, folder) => {
    await project(manage, test)
    expect(await plan()).toMatchObject({ testCommand: byManage(folder), testRunner: 'unittest' })
  })
  it('finds them beside a root tests/ that holds none', async () => {
    await project('manage.py', 'shop/tests/test_views.py')
    await put('tests/data.json', '{}')
    expect((await plan()).testCommand).toEqual(byManage('.'))
  })

  it.each<[string, string, string]>([
    ['pytest-django', 'requirements.txt', 'django\npytest-django\n'],
    ['a pytest.ini', 'pytest.ini', '[pytest]\nDJANGO_SETTINGS_MODULE = settings\n'],
    ['a pytest section in pyproject', 'pyproject.toml', '[tool.pytest.ini_options]\nDJANGO_SETTINGS_MODULE = "settings"\n'],
    ['a conftest.py in an app', 'shop/tests/conftest.py', ''],
  ])('uses pytest when the project is set up for it: %s', async (_name, file, body) => {
    await project('manage.py', 'shop/tests/test_views.py')
    await put(file, body)
    expect(await plan()).toMatchObject({ testCommand: ['python', '-m', 'pytest', '-q'], testRunner: 'pytest' })
  })
  it("runs pytest from the root when its settings are there, else from the project's folder", async () => {
    await project('server/manage.py', 'server/shop/tests/test_views.py')
    await put('server/pytest.ini', '[pytest]\n')
    expect((await plan()).testCommand).toEqual(['sh', '-c', 'cd server && python -m pytest -q'])
    await put('pytest.ini', '[pytest]\npythonpath = server\n')
    expect((await plan()).testCommand).toEqual(['python', '-m', 'pytest', '-q'])
  })
  it('stays with manage.py when pytest is only a word in the requirements', async () => {
    await project('manage.py', 'shop/tests/test_views.py')
    await put('requirements-dev.txt', 'pytest\n')
    expect((await plan()).testCommand).toEqual(byManage('.'))
  })

  it.each<[string, () => Promise<void>]>([
    ["a manage.py that isn't Django's", async () => (await project('manage.py', 'shop/tests/test_views.py'), put('manage.py', 'from flask_script import Manager\n'))],
    ['no manage.py', async () => (await project('manage.py', 'shop/tests/test_views.py'), fs.rm(path.join(dir, 'manage.py')))],
    ['two projects', async () => (await project('a/manage.py', 'a/shop/tests/test_views.py'), put('b/manage.py', MANAGE))],
    ['only a settings module named like a test', () => project('manage.py', 'shop/test_settings.py', "SECRET_KEY = 'x'\n")],
    ['tests only in a virtualenv', () => project('manage.py', 'venv/lib/pkg/test_a.py')],
  ])('still finds none with %s', async (_name, make) => {
    await make()
    expect(await tests()).toMatchObject({ ok: false, noTests: true, reason: 'no Python tests were found' })
  })
  it('leaves a project whose tests are found today as it was', async () => {
    await project('manage.py', 'shop/orders/tests/test_views.py')
    await put('tests/test_a.py', 'import unittest\n\nclass T(unittest.TestCase):\n    def test_a(self):\n        pass\n')
    expect((await plan()).testCommand).toEqual(['python', '-m', 'unittest', 'discover', '-s', 'tests'])
  })
  // Each of these has a test outside the apps that main's way runs.
  it.each<[string, string, Record<string, string>, string[]]>([
    ['tests/testApi.py beside server/manage.py', 'server/', { 'tests/testApi.py': CASE }, ['python', '-m', 'unittest', 'discover', '-s', 'tests']],
    ['tests/tests.py beside server/manage.py', 'server/', { 'tests/tests.py': CASE }, ['python', '-m', 'unittest', 'discover', '-s', 'tests']],
    ['tests/tests.py beside a root manage.py', '', { 'tests/tests.py': CASE }, ['python', '-m', 'unittest', 'discover', '-s', 'tests']],
    ['a named pytest, tests/ without tests, server/manage.py', 'server/', { 'requirements-dev.txt': 'pytest\n', 'tests/helpers.py': '', 'libs/test_lib.py': CASE }, ['python', '-m', 'pytest', '-q']],
    ['a named pytest, tests/ without tests, a root manage.py', '', { 'requirements-dev.txt': 'pytest\n', 'tests/helpers.py': '', 'libs/test_lib.py': CASE }, ['python', '-m', 'pytest', '-q']],
    ['server/pytest.ini, tests/ without tests', 'server/', { 'requirements-dev.txt': 'pytest-django\n', 'server/pytest.ini': '[pytest]\n', 'tests/helpers.py': '', 'libs/test_lib.py': CASE }, ['python', '-m', 'pytest', '-q']],
  ])('keeps the command that finds tests today: %s', async (_name, at, files, command) => {
    await project(`${at}manage.py`, `${at}shop/tests/test_shop.py`)
    for (const [file, body] of Object.entries(files)) await put(file, body)
    expect((await plan()).testCommand).toEqual(command)
  })

  describe('names the folders with tests that the run did not reach', () => {
    const packages = async (...folders: string[]) => {
      for (const f of folders) await put(`${f}/__init__.py`, '')
    }
    const notRun = async () => (await plan()).testsNotRun
    it('outside the project, and folders that are no package', async () => {
      await project('server/manage.py', 'server/shop/tests/test_shop.py')
      await packages('server/shop', 'server/shop/tests')
      expect(await notRun()).toBeUndefined()
      await put('libs/test_lib.py', CASE)
      await put('server/loose/tests/test_b.py', CASE)
      await put('server/shop/tests/more_tests.py', CASE)
      expect(await notRun()).toEqual(['libs', 'server/loose/tests', 'server/shop/tests'])
    })
    it('outside the folder pytest runs from', async () => {
      await project('server/manage.py', 'server/shop/tests/test_shop.py')
      await put('server/pytest.ini', '[pytest]\n')
      await put('libs/test_lib.py', CASE)
      expect(await notRun()).toEqual(['libs'])
    })
    it('beside a root tests/ that unittest runs', async () => {
      await project('manage.py', 'shop/tests/test_shop.py')
      await put('tests/test_a.py', CASE)
      expect(await notRun()).toEqual(['shop/tests'])
    })
    it('beside the files pytest is given by name, and never when pytest runs from the root', async () => {
      await project('manage.py', 'shop/orders/tests/test_views.py')
      await put('requirements-dev.txt', 'pytest-django\n')
      expect(await notRun()).toBeUndefined()
      await put('shop/tests.py', CASE)
      expect(await notRun()).toEqual(['shop/orders/tests'])
    })
    it('in one line of a pass, and of its coverage note', async () => {
      await project('server/manage.py', 'server/shop/tests/test_shop.py')
      await packages('server/shop', 'server/shop/tests')
      await put('libs/test_lib.py', CASE)
      const r = await sandboxTestsProvider({ exec: async (_c, args) => ({ code: 0, timedOut: false, durationMs: 5, stdout: '', stderr: args[0] === 'run' ? '\nRan 3 tests in 0.010s\n\nOK\n' : '' }) })
        .run({ baseDir: dir, headDir: dir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] })
      expect(r).toMatchObject({ status: 'pass', judged: true, coverage: { note: 'tests in `libs` were not run' } })
      expect(r.detail).toContain('; tests in `libs` were not run')
      // Beside what the run's own count says (neat#2461).
      const said = async (stderr: string) =>
        sandboxTestsProvider({ exec: async (_c, args) => ({ code: 0, timedOut: false, durationMs: 5, stdout: '', stderr: args[0] === 'run' ? stderr : '' }) }).run({ baseDir: dir, headDir: dir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] })
      expect((await said('')).coverage).toEqual({ note: "tests in `libs` were not run; NEAT couldn't see how many tests ran" })
      expect((await said('\nRan 3 tests in 0.010s\n\nOK (skipped=3)\n')).coverage).toMatchObject({ note: expect.stringMatching(/^no test ran; tests in `libs` were not run/), empty: 'nothing-to-check' })
    })
  })
  it('stops looking after 2,000 folders', async () => {
    await project('manage.py', 'zz/tests/test_a.py')
    await Promise.all(Array.from({ length: 2_100 }, (_, i) => fs.mkdir(path.join(dir, 'aa', `d${i}`), { recursive: true })))
    expect(await tests()).toMatchObject({ ok: false, noTests: true })
  })

  it.each<[string, string, string, number]>([
    ['manage.py test', 'django\n', '\nRan 0 tests in 0.000s\n\nOK\n', 0],
    ['pytest', 'pytest-django\n', '\nno tests ran in 0.01s\n', 5],
  ])('never passes a run that found none: %s', async (_name, requirements, said, code) => {
    await project('manage.py', 'shop/tests/test_views.py')
    await put('requirements.txt', requirements)
    const r = await sandboxTestsProvider({ exec: async (_c, args) => ({ code: args[0] === 'run' ? code : 0, timedOut: false, durationMs: 5, stdout: '', stderr: args[0] === 'run' ? said : '' }) })
      .run({ baseDir: dir, headDir: dir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] })
    expect(r).toMatchObject({ status: 'unknown', reason: 'no-tests-ran' })
  })
})
