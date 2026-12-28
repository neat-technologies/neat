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
