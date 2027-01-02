// Reads one `neat gate --json` run and says whether NEAT was right about a practice change.
// A check is true (holds), false (NEAT was wrong) or null (NEAT didn't say, so nothing is proven).

const AGREED = { pass: true, fail: false }
/** The answer a list of checks gives. Only all true is a PASS. */
export const outcome = (checks) =>
  checks.length > 0 && checks.every((c) => c.ok === true) ? 'PASS' : checks.some((c) => c.ok === false) ? 'FAIL' : 'NOT PROVEN'

/** The gate run in `stdout`, or null when NEAT printed no verdict. */
export function readRun(stdout) {
  try {
    const run = JSON.parse(stdout)
    return Array.isArray(run?.verdict?.conditions) && typeof run.verdict.passed === 'boolean' ? run : null
  } catch {
    return null
  }
}

/**
 * @param {'good' | 'broken'} change which change NEAT looked at
 * @param {{ cases: string[], breaks: string, says: string }} spec the app's `neat` block in practice.json
 * @param {{ code: number | null, stdout: string }} ran how `neat gate` ended
 */
export function judge(change, spec, { code, stdout }) {
  const checks = []
  const check = (name, ok, seen = '') => void checks.push({ name, ok, seen: String(seen) })
  const run = readRun(stdout)
  check('NEAT gave a verdict', run ? true : null, run ? '' : `exit ${code}, no verdict printed`)
  if (!run) return checks

  const { verdict } = run
  const advisory = new Set(verdict.advisory ?? [])
  const required = verdict.conditions.filter((c) => !advisory.has(c.name))
  const condition = (name) => required.find((c) => c.name === name)
  const say = (c) => (c ? `${c.status}${c.reason ? ` (${c.reason})` : ''}: ${c.detail}` : 'not in the verdict')
  const judged = run.sandbox?.cases?.cases ?? []
  const caseOf = (name) => judged.find((c) => c.name === name)
  const sayCase = (c) => (c ? `${c.status}${c.detail ? `: ${c.detail}` : ''}` : 'not in the evidence')

  // The app's own tests pass on every side, so a change is never judged by them alone.
  check("the app's own tests ran and pass", AGREED[condition('tests')?.status] ?? null, say(condition('tests')))
  for (const name of spec.cases.filter((n) => change === 'good' || n !== spec.breaks)) {
    check(`the case "${name}" ran and passes`, AGREED[caseOf(name)?.status] ?? null, sayCase(caseOf(name)))
  }

  const expected = change === 'good' ? new Set() : new Set(['cases'])
  if (change === 'good') {
    check('NEAT passes the change', verdict.passed && code === 0 ? true : required.some((c) => c.status === 'fail') ? false : null, `exit ${code}`)
  } else {
    check('NEAT does not pass the change', verdict.passed || code === 0 ? false : true, `exit ${code}`)
    const broke = caseOf(spec.breaks)
    const caught = broke?.status === 'fail' ? true : broke?.status === 'pass' ? false : null
    check(`NEAT says the case "${spec.breaks}" fails`, caught, sayCase(broke))
    check('and that it passes without the change', caught !== true ? null : broke.base?.status === 'pass' ? true : null, broke?.base?.status ?? 'not said')
    check(`and what went wrong: ${spec.says}`, caught !== true ? null : (broke.detail ?? '').includes(spec.says), broke?.detail ?? '')
    check('that fails the required check "cases"', AGREED[condition('cases')?.status] === undefined ? null : condition('cases').status === 'fail', say(condition('cases')))
  }
  // Nothing else may fail, or the change was stopped for a reason that isn't there. Nothing may be
  // unknown either: an unknown is NEAT not having looked.
  const others = required.filter((c) => !expected.has(c.name) && c.status !== 'pass')
  check(
    change === 'good' ? 'nothing fails or is unknown' : 'nothing else fails or is unknown',
    others.length === 0 ? true : others.some((c) => c.status === 'fail') ? false : null,
    others.map((c) => `${c.name} ${say(c)}`).join('; '),
  )
  return checks
}
