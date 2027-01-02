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
 * @param {string} change which change NEAT looked at: `good`, or the name of a broken one
 * @param {{ cases: string[], breaks?: string, says?: string, reports?: string }} spec the app's cases, and what this
 *   change breaks: the case, what NEAT must say went wrong, and what `routes` must report beside it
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

  // NEAT has to have run the app. Its own tests are its CI's, and no part of the verdict (ADR-348).
  const routes = run.sandbox?.routes
  check('the app started and its routes answered', condition('routes')?.status === 'pass' && routes?.called > 0 ? true : AGREED[condition('routes')?.status] === false ? false : null, `${routes?.called ?? 0} called, ${say(condition('routes'))}`)
  check("the app's own tests are left to its CI", condition('tests') === undefined ? true : false, say(condition('tests')))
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
    if (spec.reports) check(`and NEAT reports: ${spec.reports}`, condition('routes') ? condition('routes').detail.includes(spec.reports) : null, say(condition('routes')))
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

/**
 * Whether NEAT compared a change that deletes `route` with production rightly: a break when production used it,
 * and only a mention when it didn't (production-comparison.md section 3).
 */
export function judgeProduction(used, route, { code, stdout }) {
  const when = used ? 'production used it' : 'production never used it'
  const run = readRun(stdout)
  if (!run) return [{ name: `${when}: NEAT gave a verdict`, ok: null, seen: `exit ${code}, no verdict printed` }]
  const c = run.verdict.conditions.find((x) => x.name === 'recon-observed-breaks')
  const seen = c ? `${c.status}: ${c.detail}` : 'not in the verdict'
  const name = `${route.method} ${route.pathTemplate}`
  const answered = c && c.status !== 'unknown'
  const evidence = run.sandbox?.['recon-observed-breaks']
  return [
    { name: `${when}: the check ${used ? 'fails' : 'passes'}`, ok: answered ? c.status === (used ? 'fail' : 'pass') : null, seen },
    { name: `${when}: NEAT names the route`, ok: answered ? c.detail.includes(`This change ${used ? '' : 'also '}removes ${name}.`) : null, seen },
    { name: `${when}: a route production uses still works`, ok: answered ? evidence?.working > 0 : null, seen: `${evidence?.working ?? 0} working, ${evidence?.broken ?? 0} broken` },
  ]
}
