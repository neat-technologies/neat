import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sandboxTestsProvider, type SandboxTestsEvidence } from '../src/sandbox/tests-provider.js'
import type { GateContext } from '../src/gate-providers.js'

// The tests check on Python layouts, in real Docker through the real provider (neat#2436). Generic
// layouts only. Opt in with NEAT_DOCKER_E2E=1; it needs network for pip.
const run = process.env.NEAT_DOCKER_E2E === '1' && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

type Layout = Record<string, string>
// Plain pytest functions in tests/, no __init__.py, pytest named nowhere.
const PLAIN: Layout = {
  'requirements.txt': '',
  'tests/test_math.py': 'def test_add():\n    assert 1 + 1 == 2\n',
}
// A root pytest.ini, dev requirements pulling the main ones and pytest, a database driver, and a
// conftest whose fixture connects to a database the sandbox doesn't have.
const NEEDS_DB: Layout = {
  'pytest.ini': '[pytest]\n',
  'requirements.txt': 'psycopg[binary]==3.2.3\n',
  'requirements-dev.txt': '-r requirements.txt\npytest==8.3.4\n',
  'tests/conftest.py':
    'import os, psycopg, pytest\n\n@pytest.fixture(scope="session")\ndef db():\n    with psycopg.connect(os.environ.get("DATABASE_URL", "postgresql://app:app@db:5432/app"), connect_timeout=3) as c:\n        yield c\n',
  'tests/test_orders.py': 'def test_orders(db):\n    assert db is not None\n',
  'tests/test_math.py': 'def test_add():\n    assert 1 + 1 == 2\n',
}

async function checkout(layout: Layout): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-py-e2e-'))
  dirs.push(dir)
  for (const [rel, body] of Object.entries(layout)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), body)
  }
  // The build context is NEAT's own git listing of the checkout.
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.email=e2e@neat.local', '-c', 'user.name=e2e', 'commit', '-qm', 'layout']]) {
    expect(spawnSync('git', args, { cwd: dir }).status).toBe(0)
  }
  return dir
}

const gate = async (base: Layout, head: Layout) => {
  const ctx = { baseDir: await checkout(base), headDir: await checkout(head), changedPaths: [] } as unknown as GateContext
  const r = await sandboxTestsProvider().run(ctx)
  return { ...r, ev: r.evidence as SandboxTestsEvidence }
}

describe.skipIf(!run)('the tests check on Python layouts, in real Docker', () => {
  it('runs plain pytest functions with pytest, which pass', async () => {
    const r = await gate(PLAIN, PLAIN)
    expect(r.status, r.detail).toBe('pass')
  }, 900_000)

  it("reads a change whose tests can't reach a database as NEAT's unknown, against a base that now runs (the reported pair)", async () => {
    const r = await gate(PLAIN, NEEDS_DB)
    expect(r, r.detail).toMatchObject({ status: 'unknown', reason: 'tests-need-database', testNeeds: 'database' })
    expect(r.ev.base).toEqual({ outcome: 'passed', exitCode: 0 })
    // Read from pytest's whole summary, against its own totals: every failure is the database's.
    expect(r.ev.failures).toBe('only')
    expect(r.detail).not.toMatch(/Other failures may be present/)
    expect(r.detail).not.toMatch(/no test command/)
  }, 900_000)

  it('keeps a real failure next to the database one a fail', async () => {
    const r = await gate(PLAIN, { ...NEEDS_DB, 'tests/test_math.py': 'def test_add():\n    assert 1 + 1 == 3\n' })
    expect(r.status, r.detail).toBe('fail')
    expect(r.ev.failures).toBe('mixed')
  }, 900_000)

  it('says both sides need a database when both fail for it', async () => {
    const r = await gate(NEEDS_DB, NEEDS_DB)
    expect(r, r.detail).toMatchObject({ status: 'unknown', reason: 'failing-on-base', testNeeds: 'database' })
  }, 900_000)

  it('names the runner when tests ran and collected nothing', async () => {
    const empty: Layout = { 'requirements.txt': 'pytest==8.3.4\n', 'tests/helpers.py': 'X = 1\n' }
    const r = await gate(empty, empty)
    expect(r, r.detail).toMatchObject({ status: 'unknown', reason: 'no-tests-ran', testRunner: 'pytest' })
    expect(r.detail).toBe('the test command ran (python -m pytest), but it collected no tests')
  }, 900_000)

  it('runs TestCase-only tests with unittest from the tests folder, with no __init__.py', async () => {
    const tc: Layout = { 'requirements.txt': '', 'tests/test_a.py': 'import unittest\n\nclass T(unittest.TestCase):\n    def test_a(self):\n        self.assertEqual(1 + 1, 2)\n' }
    const r = await gate(tc, tc)
    expect(r.status, r.detail).toBe('pass')
  }, 900_000)

  it('passes a test that prints a connection error and passes', async () => {
    const noisy: Layout = { 'requirements.txt': 'pytest==8.3.4\n', 'tests/test_retry.py': 'def test_retry():\n    print("psycopg.OperationalError: could not connect to server (retrying)")\n    assert True\n' }
    const r = await gate(noisy, noisy)
    expect(r.status, r.detail).toBe('pass')
  }, 900_000)

  it('still says a repo with no tests has no test command (the control)', async () => {
    const none: Layout = { 'requirements.txt': '', 'app.py': 'print("hi")\n' }
    const r = await gate(none, none)
    expect(r, r.detail).toMatchObject({ status: 'unknown', reason: 'no-test-command' })
  }, 900_000)
})
