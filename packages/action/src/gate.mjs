// The pre-merge no-regression gate on a pull request (ADR-277,
// docs/contracts/no-regression-gate.md). Pure rendering and input mapping;
// gate-step.mjs runs the engine's `neat gate` verb in its checkout form and posts the comment.
//
// The verdict is a NoRegressionGateVerdict from @neat.is/types: four tri-state
// conditions (blast-radius, tests, no-new-divergence, security) and a parallel
// findings list. `passed` is true only when all four pass (fail-closed); an
// unevaluable condition is `unknown` and never a pass.

import { codeNames } from './security.mjs'

export const GATE_MARKER = '<!-- neat-action:no-regression-gate -->'

// A blast radius over the gate's default limit, which the verdict lists in `advisory`: shown, and
// never blocking, because the repo set no limit for what it exceeds (ADR-325).
const blastWarns = (verdict, c) =>
  c.name === 'blast-radius' && c.status === 'fail' && Array.isArray(verdict.advisory) && verdict.advisory.includes(c.name)
const BLAST_WARNS_TEXT =
  "Over NEAT's default limit, which only warns. Set `gate-max-files` / `gate-max-services` to make it block."

const STATUS_ICON = { pass: '✅', fail: '❌', unknown: '⚠️' }

const CONDITION_LABEL = {
  'blast-radius': 'Blast radius bounded',
  tests: 'Test suite green',
  'no-new-divergence': 'No new divergence',
  security: 'Security (dependency advisories only)',
}

/**
 * The workflow's test-job result, mapped to what the gate's `--tests` flag takes.
 * `success` is a green suite; `failure` is a red one. Anything else (a cancelled
 * or skipped job, or no value) maps to '' (omit the flag). See `holdForTests`.
 */
export function mapTestsResult(raw) {
  const v = String(raw || '').trim().toLowerCase()
  if (v === 'success' || v === 'pass' || v === 'passed') return 'pass'
  if (v === 'failure' || v === 'fail' || v === 'failed') return 'fail'
  return ''
}

/**
 * The verdict, held when the workflow wired a test job whose result is neither green nor red (cancelled,
 * skipped). An engine from ADR-348 on leaves `tests` out of a verdict it was given no outcome for, so the
 * action says it here: a test job that gave no answer never reads as a pass. An older engine lists `tests`
 * as unknown itself. With no `tests-result` at all, the verdict stands.
 */
export function holdForTests(verdict, raw) {
  const given = String(raw || '').trim().toLowerCase()
  if (!verdict || !Array.isArray(verdict.conditions) || given === '' || mapTestsResult(given) !== '') return verdict
  if (verdict.conditions.some((c) => c.name === 'tests')) return verdict
  const why = given === 'cancelled' || given === 'skipped' ? `the test job was ${given}` : 'the test job gave no result'
  return { ...verdict, passed: false, conditions: [...verdict.conditions, { name: 'tests', status: 'unknown', detail: why }] }
}

/**
 * The gate comment. Always lists all four conditions, whatever the verdict (so a repo
 * sees the answers before it opts in to blocking). Returns the sticky marker, the body
 * and whether this verdict blocks a merge (true when it did not pass, or could not be
 * evaluated at all, since a null verdict fails closed).
 */
export function renderGate(verdict, mode) {
  const L = [GATE_MARKER]
  if (!verdict || !Array.isArray(verdict.conditions)) {
    L.push('### NEAT no-regression gate: could not evaluate')
    L.push('')
    L.push(
      'NEAT could not build the base and head graphs for this pull request, so none of the four conditions could be checked. A full checkout (`fetch-depth: 0`) lets the gate read the base commit.',
    )
    if (mode === 'fail') L.push('\nThe gate is set to **fail**, and a gate it cannot evaluate fails closed.')
    return { marker: GATE_MARKER, body: L.join('\n'), blocks: true }
  }

  const passed = verdict.passed === true
  L.push(`### NEAT no-regression gate: ${passed ? 'passed' : 'did not pass'}`)
  L.push('')
  L.push('|  | Condition | Result |')
  L.push('| --- | --- | --- |')
  for (const c of verdict.conditions) {
    const warns = blastWarns(verdict, c)
    L.push(`| ${warns ? '⚠️' : (STATUS_ICON[c.status] ?? '•')} | ${CONDITION_LABEL[c.name] ?? c.name} | ${c.name === 'security' ? codeNames(c.detail) : c.detail}${warns ? ` ${BLAST_WARNS_TEXT}` : ''} |`)
  }

  const findings = Array.isArray(verdict.findings) ? verdict.findings : []
  if (findings.length) {
    L.push('')
    L.push(`${findings.length} finding${findings.length === 1 ? '' : 's'} a NEAT Sniper run can target.`)
  }

  L.push('')
  if (mode === 'report') {
    L.push(
      '_Reporting only. This gate is not set to block. Set `no-regression-gate: fail` to block a merge when it does not pass._',
    )
  } else if (!passed) {
    L.push(
      '_This gate is set to **fail**; a condition that is not a pass (including one NEAT could not evaluate) blocks the merge._',
    )
  }

  return { marker: GATE_MARKER, body: L.join('\n'), blocks: !passed }
}

/**
 * What the action does with a verdict besides the comment: the named check's conclusion and text,
 * and the merge-on-pass action. Pure, so the decision is tested apart from the API calls.
 *
 * - The check concludes `success` only on a verdict that passed. A verdict that did not pass, or
 *   none at all, is `failure` when the gate blocks (`fail`) and `neutral` when it only reports.
 * - Merge on pass enables auto-merge only on a verdict that passed and lists the tests as passed, and
 *   disables it otherwise, so a later commit that fails can't merge on an earlier enable. The gate alone
 *   read the code and ran nothing, so without the workflow's own green tests it never merges. With
 *   merge-on-pass off it does nothing.
 */
// The conditions that count toward `passed`: those the verdict doesn't list in `advisory`.
const blocking = (verdict) => {
  const advisory = new Set(Array.isArray(verdict.advisory) ? verdict.advisory : [])
  return verdict.conditions.filter((c) => !advisory.has(c.name))
}

const testsPassed = (verdict) => verdict.conditions.some((c) => c.name === 'tests' && c.status === 'pass')

export function gateOutcome(verdict, mode, mergeOnPass) {
  const rendered = renderGate(verdict, mode)
  const passed = !rendered.blocks
  const conclusion = passed ? 'success' : mode === 'fail' ? 'failure' : 'neutral'
  const title = !verdict || !Array.isArray(verdict.conditions)
    ? 'Could not evaluate'
    : passed
      ? verdict.conditions.some((c) => blastWarns(verdict, c))
        ? 'Passed; blast radius over the default limit, which only warns'
        : 'Passed'
      : `Did not pass: ${blocking(verdict).filter((c) => c.status !== 'pass').length} condition(s) not passing`
  const summary = rendered.body.replace(GATE_MARKER, '').trim()
  const merge = mergeOnPass !== 'auto' ? 'none' : passed && testsPassed(verdict) ? 'enable' : 'disable'
  return { rendered, conclusion, title, summary, merge }
}
