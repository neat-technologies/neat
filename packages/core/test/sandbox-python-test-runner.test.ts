import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { planImage, planTests } from '../src/sandbox/runtime.js'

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
