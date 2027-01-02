import assert from 'node:assert/strict'
import { test } from 'node:test'
import { judge, judgeProduction, outcome } from './judge.mjs'

const spec = { cases: ['list', 'write'], breaks: 'write', says: '500' }
const ok = (name) => ({ name, status: 'pass', detail: 'fine' })
const listed = { name: 'list', status: 'pass' }
const wrote = { name: 'write', status: 'pass' }
const failed = { name: 'write', status: 'fail', detail: 'answered 500, expected 201; it passes on base', base: { status: 'pass' } }

/** What `neat gate` printed and how it ended. */
const ran = ({ conditions = [ok('routes'), ok('cases')], cases = [listed, wrote], passed = conditions.every((c) => c.status === 'pass'), advisory, called = 1 } = {}) => ({
  code: passed ? 0 : 1,
  stdout: JSON.stringify({ verdict: { passed, conditions, ...(advisory ? { advisory } : {}) }, sandbox: { cases: { cases }, routes: { called } } }),
})
const casesFail = { name: 'cases', status: 'fail', detail: '1 of 2 cases failed' }
const caught = { conditions: [ok('routes'), casesFail], cases: [listed, failed] }
const answer = (change, run) => outcome(judge(change, spec, run))

test('a good change NEAT passes, and a broken one it catches', () => {
  assert.equal(answer('good', ran()), 'PASS')
  assert.equal(answer('broken', ran(caught)), 'PASS')
})

test('a false alarm and a miss fail', () => {
  assert.equal(answer('good', ran(caught)), 'FAIL')
  assert.equal(answer('broken', ran()), 'FAIL')
})

test('no verdict is not proven, for either change', () => {
  for (const change of ['good', 'broken']) {
    for (const stdout of ['', 'neat gate: could not build the gate verdict', '{}', 'null']) {
      assert.equal(answer(change, { code: 1, stdout }), 'NOT PROVEN')
    }
    assert.equal(answer(change, { code: null, stdout: '' }), 'NOT PROVEN')
  }
})

test('an unknown anywhere is not proven, though the gate stopped the change', () => {
  const unknown = { name: 'ui', status: 'unknown', reason: 'sandbox-unavailable', detail: 'no Docker' }
  assert.equal(answer('good', ran({ conditions: [ok('routes'), ok('cases'), unknown] })), 'NOT PROVEN')
  assert.equal(answer('broken', ran({ ...caught, conditions: [...caught.conditions, unknown] })), 'NOT PROVEN')
})

test('a broken change stopped only because NEAT could not look is not proven', () => {
  const cases = [listed, { name: 'write', status: 'unknown', reason: 'test-data-unavailable' }]
  assert.equal(answer('broken', ran({ conditions: [ok('routes'), { name: 'cases', status: 'unknown', detail: 'no database' }], cases })), 'NOT PROVEN')
})

test('a broken change stopped for another reason fails', () => {
  const other = { name: 'replay', status: 'fail', detail: 'GET / changed' }
  assert.equal(answer('broken', ran({ conditions: [ok('routes'), ok('cases'), other] })), 'FAIL')
  assert.equal(answer('broken', ran({ ...caught, conditions: [...caught.conditions, other] })), 'FAIL')
  assert.equal(answer('broken', ran({ ...caught, cases: [listed, { ...failed, detail: '0 rows were written' }] })), 'FAIL')
})

test('a broken change that fails without the change too is not proven', () => {
  assert.equal(answer('broken', ran({ ...caught, cases: [listed, { ...failed, base: { status: 'fail' } }] })), 'NOT PROVEN')
})

test('a pass that never ran the cases is not proven', () => {
  assert.equal(answer('good', ran({ cases: [] })), 'NOT PROVEN')
  assert.equal(answer('good', ran({ conditions: [ok('cases')] })), 'NOT PROVEN')
  assert.equal(answer('good', ran({ called: 0 })), 'NOT PROVEN')
})

test('an advisory condition decides nothing', () => {
  const visual = { name: 'visual', status: 'unknown', detail: 'not proven yet' }
  assert.equal(answer('good', { ...ran({ conditions: [ok('routes'), ok('cases'), visual], passed: true, advisory: ['visual'] }) }), 'PASS')
})

test("the app's own tests are never part of the verdict", () => {
  assert.equal(answer('good', ran({ conditions: [ok('routes'), ok('cases'), ok('tests')] })), 'FAIL')
})

test('a change that deletes a route has to be reported as one', () => {
  const says = { ...spec, reports: 'removed by this change: POST /write' }
  const told = { ...ok('routes'), detail: 'called 1 route in the sandbox, none errored; removed by this change: POST /write' }
  const gone = (routes) => outcome(judge('removed', says, ran({ ...caught, conditions: [routes, casesFail] })))
  assert.equal(gone(told), 'PASS')
  assert.equal(gone(ok('routes')), 'FAIL')
  // Removing a route on purpose is no break by itself, so the check that reports it must not fail for it.
  assert.equal(gone({ ...told, status: 'fail' }), 'FAIL')
})

test('a deleted route is a break when production used it, and a mention when it did not', () => {
  const route = { method: 'POST', pathTemplate: '/write' }
  const said = (status, detail) => ({ code: 1, stdout: JSON.stringify({ verdict: { passed: false, conditions: [{ name: 'recon-observed-breaks', status, detail }] }, sandbox: { 'recon-observed-breaks': { working: 1, broken: 0 } } }) })
  const answer = (used, run) => outcome(judgeProduction(used, route, run))
  const [broke, told] = [said('fail', 'This change removes POST /write. It was last used in production 2 hours ago.'), said('pass', 'This change also removes POST /write. NEAT saw no one use it')]
  assert.equal(answer(true, broke), 'PASS')
  assert.equal(answer(false, told), 'PASS')
  assert.equal(answer(true, told), 'FAIL')
  assert.equal(answer(false, broke), 'FAIL')
  assert.equal(answer(true, said('unknown', 'x')), 'NOT PROVEN')
  assert.equal(answer(true, { code: 2, stdout: '' }), 'NOT PROVEN')
})
