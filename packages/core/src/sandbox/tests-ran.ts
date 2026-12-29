import { promises as fs } from 'node:fs'
import path from 'node:path'

// How many tests a run's own output says ran (sandbox-qa.md section 5, No test ran, neat#2461): one
// reader per runner. A summary NEAT doesn't recognise is "unknown", never zero.

/** The runners NEAT reads a count from. */
export type TestsReader = 'node' | 'jest' | 'vitest' | 'mocha' | 'playwright' | 'pytest' | 'unittest'

export interface TestsRan {
  ran: 'some' | 'none' | 'unknown'
  /** Workspaces in which none ran, when some did elsewhere. */
  without: string[]
  /** How many runs of each runner summed up, by workspace ('' where the output doesn't say). */
  read: Record<string, ReadonlyMap<TestsReader, number>>
}

const ANSI = new RegExp(String.raw`\u001b\[[0-9;?]*[A-Za-z]`, 'g')
const CUT_LINE = '[... output cut ...]'
// Past this a line is no summary.
const LINE_CHARS = 1000

/** The line NEAT's own per-workspace command prints before each workspace's tests (test-scope.ts). */
export const WORKSPACE_LINE = 'neat: tests of workspace '
const MARKED = new RegExp(`^${WORKSPACE_LINE}(@?[\\w./~-]+)$`)
// `> web@1.0.0 test`, before a script's output: npm and pnpm.
const SCRIPT = /^> (@?[\w./~-]+)@\S+ [\w:.-]+(?: \S+)?$/
// Turbo's `web:test: ` and pnpm's `packages/web test: `, on each line.
const PREFIX = /^(@?[\w./~-]+)(?::test[\w:.-]*:| test[\w:.-]*:) ?/

const sum = (text: string, words: string): number => [...text.matchAll(new RegExp(`(\\d+) (?:${words})\\b`, 'g'))].reduce((n, m) => n + Number(m[1]), 0)

/**
 * What one line says of the tests that ran: a count, and whether it is a runner's own "no tests found".
 * `sums` marks the one line a run of that runner prints once: its closing count, or that it found none.
 */
interface Said { ran: number; none?: true; sums?: 'count' | 'empty' }
type Reader = (line: string) => Said | null
const NONE: Said = { ran: 0, none: true, sums: 'empty' }
/** Told to allow none, the runner exits 0: a run that then failed did so for another reason. */
const noneFound = (m: RegExpExecArray | null): Said | null => (m === null ? null : m[1] === '0' ? { ran: 0, sums: 'empty' } : NONE)
const closing = (ran: number): Said => ({ ran, sums: 'count' })

const READERS: Array<[TestsReader, Reader]> = [
  // TAP and spec, and tape: `# pass 1`. A todo test runs too.
  ['node', (l) => {
    const m = /^[#ℹ] +(tests|pass|fail|cancelled|todo) +(\d+)$/.exec(l)
    if (m) return m[1] === 'tests' ? closing(0) : { ran: Number(m[2]) }
    return /^Could not find '.+'$/.test(l) ? NONE : null
  }],
  // Jest. A suite that didn't load is a failure of its own: `Tests:       0 total` alone would hide it.
  ['jest', (l) => {
    if (/^Tests: +(?:\d+ [a-z]+, )*\d+ total$/.test(l)) return closing(sum(l, 'passed|failed'))
    if (/^Test Suites: .*\d+ total$/.test(l)) return { ran: sum(l, 'failed') }
    return noneFound(/^No tests found, exiting with code (\d+)$/.exec(l))
  }],
  // The same.
  ['vitest', (l) => {
    if (/^ *Tests {2}(?:no tests|.+ \(\d+\))$/.test(l)) return closing(sum(l, 'passed|failed'))
    if (/^ *Test Files {2}(?:no test files|.+ \(\d+\))$/.test(l)) return { ran: sum(l, 'failed') }
    // One line per file, with its own count.
    if (/^ *[✓↓❯×] .+\(\d+ tests?(?: \| .+)?\)(?: .+)?$/.test(l)) return { ran: 0 }
    return noneFound(/^ *No test files found, exiting with code (\d+)$/.exec(l))
  }],
  ['mocha', (l) => {
    if (/^ {2}\d+ passing \(.+\)$/.test(l)) return closing(sum(l, 'passing'))
    if (/^ {2}\d+ failing$/.test(l)) return { ran: sum(l, 'failing') }
    return /^Error: No test files found(?:: .+)?$/.test(l) ? NONE : null
  }],
  // `Running 1 test` counts skipped ones too.
  ['playwright', (l) => {
    if (/^ {2}\d+ (?:passed|failed|flaky|skipped|interrupted|did not run)(?: \(.+\))?$/.test(l)) return { ran: sum(l, 'passed|failed|flaky|interrupted') }
    if (/^Running \d+ tests? using \d+ workers?$/.test(l)) return closing(0)
    return /^Error: No tests found$/.test(l) ? NONE : null
  }],
  // Its closing line.
  ['pytest', (l) => {
    const m = /^=* ?((?:\d+ [a-z]+, )*\d+ [a-z]+|no tests ran) in [\d.]+s\b/.exec(l)
    return m ? closing(sum(m[1]!, 'passed|failed|errors?|xfailed|xpassed')) : null
  }],
]
// unittest: `Ran 3 tests in 0.1s`, then `OK (skipped=3)`.
const UNITTEST = /^Ran (\d+) tests? in [\d.]+s$/
const UNITTEST_END = /^(?:OK|FAILED)(?: \((.+)\))?$/
// A count in the words of a runner with no reader here: `1 spec, 0 failures`, `3 tests passed`.
const COUNTED = /\b[1-9]\d* (?:tests?|specs?|pass(?:ed|es|ing)?|ok)\b|\bpass(?:ed)?: ?[1-9]|\bexecuted [1-9]/i
const ERROR = /^\s*(?:\w*Error(?: \[\w+\])?|Exception[\w ]*): |\berror TS\d+: /

interface Seen {
  by: Map<TestsReader, { count: number; empty: number }>
  ran: number
  /** It also counts tests in another runner's words. */
  other: boolean
}

export function testsRan(stdout: string, stderr: string, exitCode: number | null): TestsRan {
  const all = new Map<string, Seen>()
  const of = (who: string): Seen => {
    const seen = all.get(who) ?? { by: new Map(), ran: 0, other: false }
    all.set(who, seen)
    return seen
  }
  let [cut, foundNone, errors] = [false, false, false]
  for (const stream of [stdout, stderr]) {
    let current = ''
    let unittest = 0
    for (const raw of stream.split('\n')) {
      if (raw === CUT_LINE) cut = true
      if (raw.length > LINE_CHARS) continue
      const plain = raw.replace(ANSI, '').replace(/\s+$/, '')
      const prefix = PREFIX.exec(plain)
      const line = prefix ? plain.slice(prefix[0].length) : plain
      const named = (MARKED.exec(line) ?? SCRIPT.exec(line))?.[1]
      if (named) {
        current = named
        continue
      }
      const who = prefix?.[1] ?? current
      const add = (by: TestsReader, { ran, sums }: Said): void => {
        const seen = of(who)
        const runs = seen.by.get(by) ?? { count: 0, empty: 0 }
        if (sums) runs[sums]++
        seen.by.set(by, runs)
        seen.ran += ran
      }
      const count = UNITTEST.exec(line)
      const end = count ? null : UNITTEST_END.exec(line)
      if (count) add('unittest', closing((unittest = Number(count[1]))))
      else if (end && unittest > 0) {
        // The skipped ones were in the count.
        add('unittest', { ran: -Math.min(unittest, Number(/skipped=(\d+)/.exec(end[1] ?? '')?.[1] ?? 0)) })
        unittest = 0
      } else {
        let said: Said | null = null
        const by = READERS.find(([, read]) => (said = read(line)) !== null)?.[0]
        const got = said as Said | null
        if (by && got) {
          add(by, got)
          foundNone ||= got.none === true
        } else {
          if (COUNTED.test(line)) of(who).other = true
          errors ||= ERROR.test(line)
        }
      }
    }
  }
  const seen = [...all]
  // One run could say both that it found none and a count, so the two are never added up. A runner that said
  // anything ran at least once.
  const read = Object.fromEntries(seen.map(([name, s]) => [name, new Map([...s.by].map(([by, n]) => [by, Math.max(n.count, n.empty, 1)] as const))]))
  if (seen.some(([, s]) => s.ran > 0)) {
    return { ran: 'some', without: cut ? [] : seen.filter(([name, s]) => name !== '' && s.by.size > 0 && s.ran === 0 && !s.other).map(([name]) => name).sort(), read }
  }
  // A run that failed ran none only when the runner says that is why, and nothing else went wrong.
  const failed = exitCode !== 0 && !(foundNone && !errors)
  const other = seen.some(([, s]) => s.other)
  return { ran: !seen.some(([, s]) => s.by.size > 0) || cut || other || failed ? 'unknown' : 'none', without: [], read }
}

const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'e2e'])
const TEST_FILES = /^(?:\*\.(?:test|spec|e2e|e2e-spec|cy)\.|\*_test\.|test_\*).*$/
const isWildcard = (part: string): boolean => /^\*+$/.test(part)

/** Whether a `.dockerignore` has a line that names test files, with none that takes them back in (neat#2542). */
export function leavesTestsOut(dockerignore: string): boolean {
  let out = false
  for (const raw of dockerignore.replace(/^\uFEFF/, '').split('\n')) {
    if (raw.startsWith('#') || raw.trim() === '') continue
    const back = raw.trim().startsWith('!')
    const parts = raw.trim().replace(/^!/, '').split('/').filter((p) => p !== '' && p !== '.')
    if (!back && parts.length > 0 && parts.every(isWildcard)) return false
    const whole = parts.length
    while (parts.length > 0 && isWildcard(parts.at(-1)!)) parts.pop()
    const last = parts.at(-1) ?? ''
    if (!TEST_DIRS.has(last) && !(whole === parts.length && TEST_FILES.test(last))) continue
    if (back) return false
    out = true
  }
  return out
}

/** The same, for a checkout. A link, or a file too large to be one, is not read. */
export async function ignoresTests(dir: string): Promise<boolean> {
  const file = path.join(dir, '.dockerignore')
  const st = await fs.lstat(file).catch(() => null)
  return st !== null && st.isFile() && st.size <= 64 * 1024 && leavesTestsOut(await fs.readFile(file, 'utf8').catch(() => ''))
}
