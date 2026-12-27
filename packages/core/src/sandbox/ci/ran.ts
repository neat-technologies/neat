import type { CiStep } from './plan.js'

// Whether a CI test command that exited 0 ran any test (sandbox-qa.md section 5, ADR-326). The
// output is read inside the run, for counts and script names only, and never kept.

/** Commands that exit 0 when no package has the script, or no file holds a test. */
const MAY_RUN_NOTHING =
  /\s--if-present(?=\s|$)|--pass-?with-?no-?tests|\s(?:-r|--recursive|-ws|--workspaces|--filter|-F)(?=[\s=]|$)|\bworkspaces\s|(?:^|[\s;|&(])(?:turbo|nx|lerna|moon|rush|wireit)\s/i

// Terminal colour codes.
// eslint-disable-next-line no-control-regex
const COLOUR = /\x1b\[[\d;]*m/g

/** A runner's own count of tests, above zero. */
const SOME_RAN = [
  // Jest, Vitest: "Tests:  3 passed, 3 total", "Tests  3 passed (3)".
  /\bTests:?[ \t]{1,20}(?:\d+ \w+[,|]? (?:\| )?){0,6}?[1-9]\d* (?:passed|failed|total)\b/,
  // Mocha, AVA, Jasmine, Karma, Cypress and Playwright.
  /\b[1-9]\d* (?:passing|tests? passed|specs?\b|passed \()/,
  /\bExecuted [1-9]\d* of [1-9]/,
  // node:test and TAP.
  /(?:#|\u2139) (?:tests|pass) [1-9]/,
  /^(?:\S+ ){0,3}ok [1-9]\d*\b/m,
  // pytest and unittest.
  /\b[1-9]\d* passed\b/,
  /\bRan [1-9]\d* tests?\b/,
]

/** A runner's own word that it found none. */
const NONE_RAN = [
  /\bRan 0 tests\b/,
  /(?:#|\u2139) tests 0\b/,
  /\bNo tests? (?:found|files? found|to run)\b/i,
  /\b0 passing\b/,
  /\bTests:[ \t]{1,20}0 total\b/,
  /\bcollected 0 items\b|\bno tests ran\b/,
  /\bNone of the selected packages has an? /,
  /\bNo (?:tasks|projects|packages) (?:were|found|matched|in scope)\b/i,
]

const TEST_NAME = /test|spec|unit|coverage|vitest|jest|mocha/i
const LINE_READ = 1000

/** Whether a package manager or a task runner says it starts a script named for tests. Each line is read once. */
function scriptStarted(text: string): boolean {
  const lines = text.split(/\r?\n/)
  return lines.some((whole, i) => {
    const line = whole.slice(0, LINE_READ)
    const name =
      // npm and pnpm: "> @x/web@1.0.0 test", then the command on a line of its own.
      (lines[i + 1]?.startsWith('> ') ? line.match(/^> \S+ (\S+)/)?.[1] : undefined) ??
      // pnpm -r: "packages/web test$ vitest run".
      line.match(/^\S+ ([^\s$]+)\$ /)?.[1] ??
      // Nx and Lerna: "> nx run web:test", "> @x/web:test".
      line.match(/^ {0,4}> (?:nx run )?[^\s:]+:(\S+)/)?.[1] ??
      // Turborepo: "web:test: ...".
      line.match(/^[^\s:]+:(\S+): /)?.[1]
    return name !== undefined && TEST_NAME.test(name)
  })
}

/** Whether the run shows a test having run. A plain command is taken at its exit code unless its own output says none did. */
export function ranTests(tests: readonly Pick<CiStep, 'script'>[], output: string): boolean {
  const text = output.replace(COLOUR, '')
  if (SOME_RAN.some((re) => re.test(text))) return true
  if (NONE_RAN.some((re) => re.test(text))) return false
  // One step that always runs something is enough.
  if (tests.some((t) => !MAY_RUN_NOTHING.test(t.script))) return true
  return scriptStarted(text)
}
