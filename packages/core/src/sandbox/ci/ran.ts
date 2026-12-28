// Whether a CI test command that exited 0 proves its tests passed (sandbox-qa.md section 5, ADR-326).
// The output is read inside the run, for a runner's own counts only, and never kept.

// Terminal colour codes.
const COLOUR = /\x1b\[[\d;]*m/g

const LINE_READ = 1000

// The files' own counts ("Test Files  1 passed") say nothing about the tests in them.
const FILES_LINE = /\bTest (?:Suites|Files):?[ \t]/

// What a task runner or `pnpm -r` puts before a line: "web:test: ", "packages/web test: ".
const PREFIX = '^(?:(?:\\S+ )?\\S+: )?'
// What follows a count in a summary, and not in a test's own name ("refuses 3 failed logins").
const COUNTED = '(?=\\s*(?:$|[,|;(=])|\\s+in [\\d.]+)'
const line = (body: string): RegExp => new RegExp(body, 'i')

/** A runner's own count of passed tests, above zero. */
const PASSED = [
  // Jest, Vitest, AVA, Playwright and pytest: "Tests: 1 skipped, 3 passed, 4 total", "3 passed in 1.2s", "3 tests passed".
  // Mocha and Cypress: "3 passing (12ms)".
  line(`(?<![\\w.])[1-9]\\d* (?:tests? )?pass(?:ed|ing)${COUNTED}`),
  // node:test: "# pass 3".
  line(`${PREFIX}(?:#|\\u2139) pass [1-9]`),
  // Karma.
  /\bExecuted [1-9]\d* of [1-9]\d*(?: \(skipped \d+\))? SUCCESS\b/,
]

/** A runner's own count of failed tests, above zero, under an exit code that said nothing of it. */
const FAILED = [
  line(`(?<![\\w.])[1-9]\\d* (?:tests? )?fail(?:ed|ing)${COUNTED}`),
  line(`${PREFIX}(?:#|\\u2139) fail [1-9]`),
  line(`${PREFIX}not ok \\d+(?!.*#\\s*(?:skip|todo))`),
  /^FAILED \((?:failures|errors)=/,
  /(?<![\w.])[1-9]\d* errors? in [\d.]+s\b/,
  /(?<![\w.])\d+ specs?, [1-9]\d* failures?\b/,
]

const TAP_PLAN = line(`${PREFIX} {0,12}1\\.\\.[1-9]`)
const TAP_OK = line(`${PREFIX} {0,12}ok \\d+(?!.*#\\s*(?:skip|todo))`)

/** Tests that ran less the ones skipped, for the runners that count them that way. */
function ranLessSkipped(lines: readonly string[]): boolean {
  // TAP, bats included: a line for each test.
  if (lines.some((l) => TAP_PLAN.test(l)) && lines.some((l) => TAP_OK.test(l))) return true
  let ran = 0
  for (const l of lines) {
    // unittest and Django: "Ran 3 tests in 0.1s", then "OK (skipped=3)".
    const count = l.match(/^Ran (\d+) tests? in /)
    if (count) ran = Number(count[1])
    const ok = l.match(/^OK(?: \((.*)\))?\s*$/)
    if (ok && ran > Number(ok[1]?.match(/skipped=(\d+)/)?.[1] ?? 0)) return true
    // Jasmine: "3 specs, 0 failures, 1 pending spec".
    const specs = l.match(/(?<![\w.])(\d+) specs?, 0 failures(?:, (\d+) pending)?/)
    if (specs && Number(specs[1]) > Number(specs[2] ?? 0)) return true
  }
  return false
}

/** Whether a run that exited 0 shows a test passing and none failing (section 5). */
export function testsPassed(output: string): boolean {
  const lines = output.split(/\r?\n/).map((l) => l.slice(0, LINE_READ).replace(COLOUR, ''))
  if (lines.some((l) => FAILED.some((re) => re.test(l)))) return false
  const tests = lines.filter((l) => !FILES_LINE.test(l))
  return tests.some((l) => PASSED.some((re) => re.test(l))) || ranLessSkipped(tests)
}
