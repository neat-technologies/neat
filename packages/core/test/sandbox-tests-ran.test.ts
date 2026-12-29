import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { leavesTestsOut, testsRan, WORKSPACE_LINE } from '../src/sandbox/tests-ran.js'

// What each runner printed, captured from real runs of real versions: with no test files, one passing test, only a
// skipped one, a passing and a skipped one, a failing one, a file that doesn't load, and a file with no test in it.
const CAPTURED = JSON.parse(readFileSync(path.join(__dirname, 'fixtures/test-output/runners.json'), 'utf8')) as Record<string, { code: number; stdout: string; stderr: string }>

const expected = (id: string): 'some' | 'none' | 'unknown' => {
  const [runner, kind] = id.split('/') as [string, string]
  if (runner === 'jasmine') return 'unknown'
  if (kind === 'pass' || kind === 'some' || kind === 'fail') return 'some'
  if (kind === 'none' || kind === 'skipped') return kind === 'none' && runner === 'unittest' ? 'unknown' : 'none'
  // Playwright prints nothing at all when it is told to allow none.
  if (kind === 'allowed') return runner.startsWith('playwright') ? 'unknown' : 'none'
  // Never "none" for a file that doesn't load, whatever the runner goes on to say.
  if (kind === 'load') return /^(?:mocha|playwright)/.test(runner) ? 'unknown' : 'some'
  // A file with no test in it: Node counts the file, Jest and Vitest fail it.
  if (/^(?:mocha|playwright)/.test(runner)) return 'none'
  return 'some'
}

describe('how many tests ran', () => {
  // pytest and unittest exit 5 for none, and the check knows that code itself.
  it.each(Object.keys(CAPTURED).filter((id) => id !== 'pytest/none'))('%s', (id) => {
    const { stdout, stderr, code } = CAPTURED[id]!
    expect(testsRan(stdout, stderr, code).ran).toBe(expected(id))
  })
  it('counts one run as one, whatever it printed', () => {
    for (const [id, { stdout, stderr, code }] of Object.entries(CAPTURED)) {
      for (const [by, runs] of Object.values(testsRan(stdout, stderr, code).read).flatMap((r) => [...r])) expect(runs, `${id} ${by}`).toBe(1)
    }
    const empty = 'No test files found, exiting with code 0\n'
    expect(testsRan(empty + empty, '', 0).read['']!.get('vitest')).toBe(2)
    expect(testsRan(`${empty}      Tests  no tests\n`, '', 0).read['']!.get('vitest')).toBe(1)
  })
  it('is unknown for output with no summary, a cut one, and another runner beside it', () => {
    const none = '# tests 0\n# pass 0\n# fail 0\n'
    expect(testsRan(none, '', 0).ran).toBe('none')
    expect(testsRan('no tests yet\n', '', 0).ran).toBe('unknown')
    expect(testsRan('', '', 0).ran).toBe('unknown')
    expect(testsRan(`# tests 0\n[... output cut ...]\n${none}`, '', 0).ran).toBe('unknown')
    for (const other of ['1 spec, 0 failures', '  3 tests passed', '# { total: 1, pass: 1 }']) expect(testsRan(`${other}\n${none}`, '', 0).ran, other).toBe('unknown')
  })
  it('is unknown for a run that failed after a runner found none', () => {
    const tsc = "a.ts(1,1): error TS2304: Cannot find name 'x'.\n"
    expect(testsRan('No tests found, exiting with code 0\n', '', 2).ran).toBe('unknown')
    expect(testsRan('# tests 0\n# pass 0\n', '', 2).ran).toBe('unknown')
    expect(testsRan(`No tests found, exiting with code 1\n${tsc}`, '', 2).ran).toBe('unknown')
    expect(testsRan('No tests found, exiting with code 1\n', 'npm error code 1\n', 1).ran).toBe('none')
  })
  it('names the workspaces without', () => {
    const [some, none] = ['# tests 1\n# pass 1\n', '# tests 0\n# pass 0\n']
    expect(testsRan(`${WORKSPACE_LINE}a\n${some}${WORKSPACE_LINE}@x/b\n${none}`, `${WORKSPACE_LINE}a\n${WORKSPACE_LINE}@x/b\n`, 0)).toMatchObject({ ran: 'some', without: ['@x/b'] })
    expect(testsRan(`\n> root@1.0.0 test\n> npm test --workspaces\n\n> a@1.0.0 test\n> node --test\n\n${some}\n> b@1.0.0 test\n> node --test\n\n${none}`, '', 0).without).toEqual(['b'])
    expect(testsRan('web:test: # tests 1\nweb:test: # pass 1\napi:test: # tests 0\n', '', 0).without).toEqual(['api'])
    expect(testsRan('packages/a test: # pass 2\npackages/b test: # tests 0\n', '', 0).without).toEqual(['packages/b'])
    // One stream says it passed, the other says nothing of who.
    expect(testsRan(`${WORKSPACE_LINE}a\n`, `${WORKSPACE_LINE}a\nTests:       1 passed, 1 total\n`, 0)).toMatchObject({ ran: 'some', without: [] })
  })
})

describe('a workspace that also counts tests in words NEAT has no reader for', () => {
  it('is not named', () => {
    expect(testsRan(`${WORKSPACE_LINE}a\n# pass 1\n${WORKSPACE_LINE}b\nNo test files found, exiting with code 0\n  3 tests passed\n`, '', 0).without).toEqual([])
  })
})

describe('a .dockerignore that names test files', () => {
  it.each(['tests', 'test/', '**/__tests__/**', '/e2e', 'packages/*/test', '**/*.test.ts', '*.spec.*', '**/test_*.py', '# x\r\ntests\r', '\uFEFFtests'])('%j does', (text) => expect(leavesTestsOut(`dist\n${text}\n`.replace('dist\n\uFEFF', '\uFEFF'))).toBe(true))
  it.each(['# tests', 'latest', 'tests/keys', '**/*.pem', 'jest.config.js', 'config/secrets.test.js', '*\n!src\ntests', 'tests\n!tests', '**/*.test.ts\n!**/*.test.ts', ''])('%j does not', (text) => expect(leavesTestsOut(`dist\n${text}\n`)).toBe(false))
})
