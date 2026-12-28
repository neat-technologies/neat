import { redactEmails, redactSecretValues, relativizeHomePaths } from '../credential-scrub.js'

// The names of the tests a run failed, read from the runner's own failure lines (sandbox-qa.md
// section 2, neat#2465): node:test (TAP and spec), vitest, jest, mocha and pytest. Names only,
// never the message beside one, and never read by the verdict. A runner NEAT can't read, or a
// failure it printed no name for, gives none.

export interface FailedTests {
  names: string[]
  /** Failed tests named in the output past the ones kept. */
  leftOut?: number
  /** The output was cut, so there may be others. */
  cut?: true
}

/**
 * Whether failed tests are named at all, in the detail and in the evidence (sandbox-qa.md section
 * 2). The one switch: false, and nothing reads a name or carries one.
 */
export const NAME_FAILED_TESTS: boolean = true

const NAMES_KEPT = 20
const NAME_CHARS = 200
const NAMED_IN_DETAIL = 3
const DETAIL_NAME_CHARS = 80
// Past this a line holds no name worth reading.
const LINE_CHARS = 4000
// The names are the change author's to write and are read on the gate's own thread, where a slow
// read holds off the run's deadline: bound how long a name, how many are scrubbed and how deep.
const READ_NAME_CHARS = 1000
const NAMES_SCRUBBED = 100
const SUITE_LEVELS = 20
const CUT_LINE = '[... output cut ...]'

const ANSI = new RegExp(String.raw`\u001b\[[0-9;?]*[A-Za-z]`, 'g')
const CONTROL = /\p{Cc}+/gu
// A task runner's prefix on each line: turbo's `web:test: `, pnpm's `packages/web test: `. pytest's own
// `FAILED test_x.py::test_y` reads like one and isn't.
const TASK_PREFIX = /^(?!(?:FAILED|ERROR) )(?:@?[\w./-]+:test[\w:.-]*: ?|@?[\w./-]+ test[\w:.-]*: ?)/
const DURATION = / \(\d[\d.]* ?m?s\)$/
const JS_FILE = /\.[cm]?[jt]sx?\b/

/** The failed tests a run's output names, or undefined when it names none. `hide` rewrites each name before anything keeps it. */
export function failedTests(output: string, hide: (name: string) => string = (n) => n): FailedTests | undefined {
  const { lines, cut } = linesOf(output)
  const read = [...tapFailures(lines), ...specFailures(lines), ...jsFailures(lines), ...mochaFailures(lines), ...pytestFailures(lines)]
  const found = new Set(read.filter((n) => n.length <= READ_NAME_CHARS))
  // A suite fails because a test in it did: the test is the one to name.
  const suites = new Set<string>()
  for (const name of found) {
    for (let at = name.indexOf(' > '), level = 0; at !== -1 && level < SUITE_LEVELS; at = name.indexOf(' > ', at + 3), level++) suites.add(name.slice(0, at))
  }
  const tests = [...found].filter((n) => !suites.has(n))
  const names = [...new Set(tests.slice(0, NAMES_SCRUBBED).map((n) => clean(hide(n))))].filter((n) => n !== '')
  if (names.length === 0) return undefined
  const leftOut = Math.max(0, names.length - NAMES_KEPT) + Math.max(0, tests.length - NAMES_SCRUBBED)
  return { names: names.slice(0, NAMES_KEPT), ...(leftOut > 0 ? { leftOut } : {}), ...(cut ? { cut: true as const } : {}) }
}

/** `a > b, c and 4 more`, fit for a public pull request, or '' with nothing to name. */
export function namedFailures(failed: FailedTests | undefined): string {
  const plain = (failed?.names ?? []).map(plainText).filter((n) => n !== '')
  if (!failed || plain.length === 0) return ''
  const shown = plain.slice(0, NAMED_IN_DETAIL)
  const more = plain.length - shown.length + (failed.leftOut ?? 0)
  return `${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}${failed.cut ? ' (the output was cut, so there may be others)' : ''}`
}

/** The tests both runs failed, or undefined when their names share none. */
export function failedInBoth(a: FailedTests | undefined, b: FailedTests | undefined): FailedTests | undefined {
  const names = (a?.names ?? []).filter((n) => b?.names.includes(n))
  return names.length > 0 ? { names } : undefined
}

function linesOf(output: string): { lines: string[]; cut: boolean } {
  const raw = output.split('\n')
  // A line next to a cut may be half of one, and half a credential isn't recognised as one.
  const beside = new Set<number>()
  raw.forEach((line, i) => {
    if (line === CUT_LINE) for (const at of [i - 1, i, i + 1]) beside.add(at)
  })
  const lines = raw.filter((_, i) => !beside.has(i)).map((line) => line.slice(0, LINE_CHARS).replace(ANSI, '').replace(/\r$/, '').replace(TASK_PREFIX, ''))
  return { lines, cut: beside.size > 0 }
}

function clean(name: string): string {
  // Credentials first: a URL's `user:secret@host` would read as an email address and keep half the secret.
  const scrubbed = relativizeHomePaths(redactEmails(redactSecretValues(name.replace(/^\/app\//, ''))))
  return scrubbed.replace(CONTROL, ' ').trim().slice(0, NAME_CHARS)
}

// The detail lands in a Markdown table on a pull request, and a test's name is the change
// author's to write: no link, mention, issue reference, HTML or table cell can come out of one.
// The code span is what stops `_www.host`, `GH-12`, a commit's sha and `__name__`, which GitHub
// links or formats from characters an ordinary test name needs.
function plainText(name: string): string {
  const plain = name.replace(/:\/\/|\bwww\./gi, ' ').replace(/[^\p{L}\p{N} .,:;/_>()'"=+%-]/gu, ' ').replace(/\s+/g, ' ').trim()
  if (plain === '') return ''
  return `\`${plain.length > DETAIL_NAME_CHARS ? `${plain.slice(0, DETAIL_NAME_CHARS).trimEnd()}...` : plain}\``
}

// TAP nests a subtest under `# Subtest: <name>`, four spaces deeper each time.
function tapFailures(lines: string[]): string[] {
  const out: string[] = []
  const open: { indent: number; name: string }[] = []
  const unescape = (s: string): string => s.replace(/\\([\\#])/g, '$1')
  for (const line of lines) {
    const sub = /^( *)# Subtest: (.+)$/.exec(line)
    const failed = /^( *)not ok \d+ - (.+)$/.exec(line)
    const indent = (sub ?? failed)?.[1]!.length
    if (indent === undefined) continue
    while (open.length > 0 && open[open.length - 1]!.indent >= indent) open.pop()
    if (sub) open.push({ indent, name: unescape(sub[2]!) })
    else if (!/(?<!\\)# (?:TODO|SKIP)\b/i.test(failed![2]!)) {
      // Its suites' names repeat on every failure under them, so one too long is never built.
      const long = open.reduce((n, o) => n + o.name.length + 3, failed![2]!.length) > READ_NAME_CHARS
      if (!long) out.push([...open.map((o) => o.name), unescape(failed![2]!)].join(' > '))
    }
  }
  return out
}

// Node's spec reporter lists the failures again at the end, each on its own.
function specFailures(lines: string[]): string[] {
  const start = lines.lastIndexOf('✖ failing tests:')
  if (start === -1) return []
  return lines.slice(start + 1).flatMap((line) => (line.startsWith('✖ ') ? [line.slice(2).replace(DURATION, '')] : []))
}

// vitest: ` FAIL  <file> > <suite> > <test>`. jest: `FAIL <file>`, then `  ● <suite> › <test>` for each.
function jsFailures(lines: string[]): string[] {
  const out: string[] = []
  let file: string | null = null
  for (const line of lines) {
    const fail = /^ ?FAIL {1,3}(\S.*)$/.exec(line)
    if (fail && JS_FILE.test(fail[1]!)) {
      const name = fail[1]!.replace(DURATION, '').replace(/ \[ .* \]$/, '')
      out.push(name)
      file = name.includes(' > ') ? null : name
      continue
    }
    if (/^ ?PASS /.test(line)) file = null
    const test = file !== null ? /^ {2}● (.+)$/.exec(line)?.[1] : undefined
    if (test && test !== 'Console' && test !== 'Test suite failed to run') out.push(`${file} > ${test.replace(/ › /g, ' > ')}`)
  }
  return out
}

// mocha's closing list: `  1) <suite>`, a deeper line per level, the last ending in a colon.
function mochaFailures(lines: string[]): string[] {
  const out: string[] = []
  let i = lines.findIndex((line) => /^ {2}\d+ failing$/.test(line))
  if (i === -1) return out
  for (i++; i < lines.length; i++) {
    const first = /^ {2}\d+\) (.+)$/.exec(lines[i]!)?.[1]
    if (first === undefined) continue
    const parts = [first]
    while (!parts[parts.length - 1]!.endsWith(':') && parts.length < 10 && /^ {7,}\S/.test(lines[i + 1] ?? '')) parts.push(lines[++i]!.trim())
    if (parts[parts.length - 1]!.endsWith(':')) out.push(parts.join(' > ').slice(0, -1))
  }
  return out
}

// pytest's short summary. A parametrized test's `[...]` holds the values it was given, so it goes.
function pytestFailures(lines: string[]): string[] {
  return lines.flatMap((line) => {
    const id = /^(?:FAILED|ERROR) (\S.*)$/.exec(line)?.[1]!.split(/\[| - /)[0]!.trim()
    return id && /\.py(?:::|$)/.test(id) ? [id] : []
  })
}
