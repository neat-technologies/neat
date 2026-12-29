import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { failedInBoth, failedTests, namedFailures } from '../src/sandbox/failed-tests.js'

// Which tests failed, read from the runner's output (neat#2465). The fixtures are each runner's own
// output with no terminal and CI=true, the way the sandbox runs it: one suite with a failing test at
// the top, one inside `cart` and one inside `cart > tax`, beside a file that throws as it loads.

const output = (name: string): string => readFileSync(path.join(__dirname, 'fixtures', 'runner-output', `${name}.txt`), 'utf8')
const names = (text: string): string[] => failedTests(text)?.names ?? []

describe('the failed tests in real runner output', () => {
  it('reads node:test, as TAP and as the spec reporter Node 24 uses', () => {
    expect(names(output('node20'))).toEqual(['top fails', 'cart > rounds # half', 'cart > tax > is added', 'nt/b.test.mjs'])
    expect(names(output('node24'))).toEqual(['top fails', 'rounds # half', 'is added', 'b.test.mjs'])
  })

  it.each(['vitest2', 'vitest3', 'vitest4'])('reads %s, colours and all', (runner) => {
    expect(names(output(runner))).toEqual(['b.test.js', 'a.test.js > top fails', 'a.test.js > cart > rounds', 'a.test.js > cart > tax > is added'])
  })

  it('reads jest, and never its Console heading', () => {
    expect(names(output('jest29'))).toEqual(['./b.test.js', './a.test.js > top fails', './a.test.js > cart > rounds', './a.test.js > cart > tax > is added'])
  })

  it('reads mocha', () => {
    expect(names(output('mocha10'))).toEqual(['top fails', 'cart > rounds', 'cart > tax > is added'])
  })

  it('names a pytest failure in a file at the root, which reads like a task runner prefix', () => {
    expect(failedTests('FAILED test_p.py::test_run - assert 1 == 2\nERROR test_q.py::test_two - boom\n')?.names).toEqual(['test_p.py::test_run', 'test_q.py::test_two'])
  })

  it("reads pytest's summary without the values a parametrized test was given, and never a log line", () => {
    expect(names(output('pytest'))).toEqual([
      'tests/test_b.py',
      'tests/test_a.py::test_top',
      'tests/test_a.py::test_login',
      'tests/test_a.py::TestCart::test_total',
      'tests/test_a.py::test_db',
    ])
  })

  it('never carries the message beside a name', () => {
    for (const f of ['node20', 'node24', 'vitest2', 'vitest3', 'vitest4', 'jest29', 'mocha10', 'pytest']) {
      expect(JSON.stringify(failedTests(output(f))), f).not.toMatch(/the message|hunter2|expected|assert/i)
    }
  })

  it("reads through a task runner's prefix", () => {
    expect(names('web:test:  FAIL  src/a.test.ts > adds\n@acme/api:test: not ok 3 - pays\npackages/ui test:  FAIL  src/b.test.tsx > draws')).toEqual([
      'pays',
      'src/a.test.ts > adds',
      'src/b.test.tsx > draws',
    ])
  })
})

describe('what a name may carry', () => {
  it('gives nothing for output that names no failure', () => {
    for (const text of ['', 'ok 1 - adds\n', 'FAIL to connect\nERROR something went wrong\n  1) not a list\n', 'not ok 1 - later # TODO\nnot ok 2 - skipped # SKIP why\n']) {
      expect(failedTests(text), text).toBeUndefined()
    }
  })

  it('scrubs emails and home paths, and leaves a name with a credential out whole, counted', () => {
    const secret = `ghp_${'a1B2'.repeat(9)}`
    const got = failedTests([`not ok 1 - uses ${secret}`, 'not ok 2 - calls https://bob:pa$$word@db.example.com/x', 'not ok 3 - mails jane@example.com', 'not ok 4 - reads /Users/jane/notes'].join('\n'))
    expect(got).toEqual({ names: ['mails [email]', 'reads ~/notes'], leftOut: 2 })
    expect(failedTests(`not ok 1 - uses ${secret}`)).toEqual({ names: [], leftOut: 1 })
    expect(namedFailures(failedTests(`not ok 1 - uses ${secret}`))).toBe('1 test whose name was left out')
    expect(namedFailures({ names: [], leftOut: 2, cut: true })).toBe('2 tests whose names were left out (the output was cut, so there may be others)')
    expect(namedFailures({ names: [] })).toBe('')
    const both = failedInBoth({ names: ['a', 'b'], leftOut: 3 }, { names: ['a'], leftOut: 2 })
    expect(namedFailures(both, true)).toBe('`a` and up to 2 more')
    expect(namedFailures(failedInBoth({ names: ['a'] }, { names: ['a'], leftOut: 2 }), true)).toBe('`a`')
  })

  it('never keeps the half of a line a cut left, where half a credential would go unseen', () => {
    const got = failedTests(`not ok 1 - whole\nnot ok 2 - uses ghp_a1B2\n[... output cut ...]\nnot ok 3 - tail half\nnot ok 4 - after`)
    expect(got).toEqual({ names: ['whole', 'after'], cut: true })
  })

  it('keeps 20 names of 200 characters and counts the rest', () => {
    const got = failedTests(Array.from({ length: 50 }, (_, i) => `not ok ${i} - test ${i} ${'x'.repeat(500)}`).join('\n'))!
    expect(got.names).toHaveLength(20)
    expect(got.leftOut).toBe(30)
    expect(Math.max(...got.names.map((n) => n.length))).toBe(200)
    const line = namedFailures(got)
    expect(line).toMatch(/ and 47 more$/)
    expect(line.length).toBeLessThan(300)
  })

  it('takes out of the detail anything that could be a link, a mention or markup', () => {
    const line = namedFailures(failedTests('not ok 1 - @org/team [x](https://evil.example) www.evil.example | <img src=x> `y` closes #12 **b**\n'))
    expect(line.slice(1, -1)).not.toMatch(/[@#[\]|<`*!]|:\/\/|www\./)
    expect(line).toBe('`org/team x (https evil.example) evil.example img src=x> y closes 12 b`')
  })

  it('puts each name in a code span, where GitHub links and formats nothing', () => {
    const line = namedFailures(failedTests('not ok 1 - _www.evil.example/login\nnot ok 2 - see GH-12\nnot ok 3 - __init__ `works`\n'))
    expect(line).toBe('`_www.evil.example/login`, `see GH-12`, `__init__ works`')
  })

  it.each([
    ['deep TAP suites over many tests', `${Array.from({ length: 16 }, (_, i) => `${' '.repeat(i)}# Subtest: ${' > a'.repeat(900)}\n`).join('')}${Array.from({ length: 2500 }, (_, i) => `${' '.repeat(16)}not ok ${i} - x${i}\n`).join('')}`],
  ])('reads %s quickly', (_, text) => {
    const started = Date.now()
    failedTests(text)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('reads a long hostile output quickly', () => {
    const started = Date.now()
    failedTests(`${'not ok 1 - '.repeat(12_000)}\n${' FAIL  '.repeat(20_000)}\n${'FAILED a - '.repeat(12_000)}\n${'  1) a\n'.repeat(20_000)}`)
    expect(Date.now() - started).toBeLessThan(2000)
  })
})
