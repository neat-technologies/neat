import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderGate, mapTestsResult, gateOutcome, GATE_MARKER } from '../src/gate.mjs'

// The no-regression gate comment and input mapping (ADR-277,
// docs/contracts/no-regression-gate.md). renderGate and mapTestsResult are pure;
// gate-step.mjs runs the engine verb and posts the result.

const verdict = (over = {}) => ({
  conditions: [
    { name: 'blast-radius', status: 'pass', detail: '2 file(s), 1 service(s) (ceiling 50/10)' },
    { name: 'tests', status: 'pass', detail: 'test suite: pass' },
    { name: 'no-new-divergence', status: 'pass', detail: 'no new divergence' },
    { name: 'security', status: 'pass', detail: 'no known vulnerability introduced' },
  ],
  findings: [],
  passed: true,
  ...over,
})

test('mapTestsResult maps a GitHub job result to the gate vocabulary', () => {
  assert.equal(mapTestsResult('success'), 'pass')
  assert.equal(mapTestsResult('failure'), 'fail')
  assert.equal(mapTestsResult('pass'), 'pass')
  assert.equal(mapTestsResult('fail'), 'fail')
  // Neither green nor red: omit, so the gate's tests condition is unknown.
  assert.equal(mapTestsResult('cancelled'), '')
  assert.equal(mapTestsResult('skipped'), '')
  assert.equal(mapTestsResult(''), '')
  assert.equal(mapTestsResult(undefined), '')
})

test('a passing verdict renders all four conditions and does not block', () => {
  const r = renderGate(verdict(), 'fail')
  assert.ok(r.body.startsWith(GATE_MARKER))
  assert.match(r.body, /passed/)
  for (const label of ['Blast radius bounded', 'Test suite green', 'No new divergence', 'Security (dependency advisories only)']) {
    assert.ok(r.body.includes(label), `renders ${label}`)
  }
  assert.equal(r.blocks, false)
})

test('a verdict that did not pass blocks and shows all four conditions', () => {
  const r = renderGate(
    verdict({
      conditions: [
        { name: 'blast-radius', status: 'pass', detail: 'within ceiling' },
        { name: 'tests', status: 'unknown', detail: 'no test outcome provided' },
        { name: 'no-new-divergence', status: 'fail', detail: '1 new divergence(s)' },
        { name: 'security', status: 'pass', detail: 'clear' },
      ],
      findings: [{ kind: 'divergence' }],
      passed: false,
    }),
    'fail',
  )
  assert.match(r.body, /did not pass/)
  assert.match(r.body, /No new divergence/)
  assert.match(r.body, /1 finding a NEAT Sniper run can target/)
  assert.equal(r.blocks, true)
})

test('report mode says it is not blocking', () => {
  const r = renderGate(verdict(), 'report')
  assert.match(r.body, /Reporting only/)
})

test('a null verdict is a fail-closed block and explains why', () => {
  const r = renderGate(null, 'fail')
  assert.match(r.body, /could not evaluate/)
  assert.match(r.body, /fails closed/)
  assert.equal(r.blocks, true)
})

test('a null verdict in report mode still renders but the step will not block', () => {
  const r = renderGate(null, 'report')
  assert.match(r.body, /could not evaluate/)
  // renderGate reports blocks=true, but noRegressionGateStep only fails in 'fail' mode.
  assert.equal(r.blocks, true)
})

test('gateOutcome: a passing verdict is a success check and turns auto-merge on', () => {
  const o = gateOutcome(verdict(), 'fail', 'auto')
  assert.equal(o.conclusion, 'success')
  assert.equal(o.title, 'Passed')
  assert.equal(o.merge, 'enable')
  assert.ok(!o.summary.includes(GATE_MARKER))
})

test('gateOutcome: a verdict that did not pass fails the check when blocking and turns auto-merge off', () => {
  const failing = verdict({
    passed: false,
    conditions: [{ name: 'tests', status: 'unknown', detail: 'no test outcome provided' }],
  })
  const o = gateOutcome(failing, 'fail', 'auto')
  assert.equal(o.conclusion, 'failure')
  assert.match(o.title, /Did not pass: 1 condition/)
  assert.equal(o.merge, 'disable')
  // Reporting only: the check is neutral, never a failure.
  assert.equal(gateOutcome(failing, 'report', 'off').conclusion, 'neutral')
})

test('gateOutcome: no verdict at all fails closed and never merges', () => {
  const o = gateOutcome(null, 'fail', 'auto')
  assert.equal(o.conclusion, 'failure')
  assert.equal(o.title, 'Could not evaluate')
  assert.equal(o.merge, 'disable')
})

test('gateOutcome: merge-on-pass off leaves auto-merge alone', () => {
  assert.equal(gateOutcome(verdict(), 'fail', 'off').merge, 'none')
})

// ADR-325 (Deniz, 2026-12-24): a blast radius over NEAT's default limit, with no limit set, is in the
// verdict's `advisory` and never blocks. The row says so and names the inputs that make it block.
const warned = (over = {}) =>
  verdict({
    conditions: [
      { name: 'blast-radius', status: 'fail', detail: '63 file(s) (41 changed, 22 depend on them), 4 service(s) (ceiling 50/10)' },
      { name: 'tests', status: 'pass', detail: 'test suite: pass' },
      { name: 'no-new-divergence', status: 'pass', detail: 'no new divergence' },
      { name: 'security', status: 'pass', detail: 'no known vulnerability introduced' },
    ],
    passed: true,
    advisory: ['blast-radius'],
    ...over,
  })

test('an advisory blast radius shows its count, says it only warns, and does not block', () => {
  const { body, blocks } = renderGate(warned(), 'fail')
  assert.equal(blocks, false)
  assert.ok(body.includes('### NEAT no-regression gate: passed'))
  assert.ok(
    body.includes(
      "| ⚠️ | Blast radius bounded | 63 file(s) (41 changed, 22 depend on them), 4 service(s) (ceiling 50/10) Over NEAT's default limit, which only warns. Set `gate-max-files` / `gate-max-services` to make it block. |",
    ),
  )
})

test('gateOutcome: an advisory blast radius is a success check with the warning in the title, and merges on pass', () => {
  const o = gateOutcome(warned(), 'fail', 'auto')
  assert.equal(o.conclusion, 'success')
  assert.equal(o.title, 'Passed; blast radius over the default limit, which only warns')
  assert.equal(o.merge, 'enable')
})

test('gateOutcome: another condition failing still fails, and the count leaves the advisory one out', () => {
  const v = warned({
    passed: false,
    conditions: [
      { name: 'blast-radius', status: 'fail', detail: '63 file(s), 4 service(s) (ceiling 50/10)' },
      { name: 'tests', status: 'fail', detail: 'test suite: fail' },
      { name: 'no-new-divergence', status: 'pass', detail: 'no new divergence' },
      { name: 'security', status: 'pass', detail: 'no known vulnerability introduced' },
    ],
  })
  const o = gateOutcome(v, 'fail', 'auto')
  assert.equal(o.conclusion, 'failure')
  assert.equal(o.title, 'Did not pass: 1 condition(s) not passing')
  assert.equal(o.merge, 'disable')
})

test('a blast radius failing on a limit the repo set is a plain fail row, not a warning', () => {
  const { body, blocks } = renderGate(
    verdict({ passed: false, conditions: [{ name: 'blast-radius', status: 'fail', detail: '63 file(s), 4 service(s) (ceiling 50/10)' }] }),
    'fail',
  )
  assert.equal(blocks, true)
  assert.ok(body.includes('| ❌ | Blast radius bounded |'))
  assert.doesNotMatch(body, /only warns/)
})
