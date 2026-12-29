import { REDACTED, redactEmails, redactSecretValues, relativizeHomePaths } from '../credential-scrub.js'

// The names of the tests a run failed, read from the runner's own failure lines (sandbox-qa.md
// section 2, neat#2465): node:test (TAP and spec), vitest, jest, mocha and pytest. Names only,
// never the message beside one, and never read by the verdict. A runner NEAT can't read, or a
// failure it printed no name for, gives none.

export interface FailedTests {
  names: string[]
  /** Failed tests in the output past the ones kept, those left out because their name may hold a credential among them. */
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

/** The failed tests a run's output names, or undefined when it names none. */
export function failedTests(output: string): FailedTests | undefined {
  const { lines, cut } = linesOf(output)
  const lists = [...tapFailures(lines), ...specFailures(lines), ...jsFailures(lines), ...mochaFailures(lines), ...pytestFailures(lines)]
  const found = new Set(lists.filter((n) => n.length <= READ_NAME_CHARS))
  // A suite fails because a test in it did: the test is the one to name.
  const suites = new Set<string>()
  for (const name of found) {
    for (let at = name.indexOf(' > '), level = 0; at !== -1 && level < SUITE_LEVELS; at = name.indexOf(' > ', at + 3), level++) suites.add(name.slice(0, at))
  }
  const tests = [...found].filter((n) => !suites.has(n))
  const read = tests.slice(0, NAMES_SCRUBBED).map(clean)
  const names = [...new Set(read)].filter((n): n is string => !!n)
  const unsafe = read.filter((n) => n === undefined).length
  if (names.length + unsafe === 0) return undefined
  const leftOut = unsafe + Math.max(0, names.length - NAMES_KEPT) + Math.max(0, tests.length - NAMES_SCRUBBED)
  return { names: names.slice(0, NAMES_KEPT), ...(leftOut > 0 ? { leftOut } : {}), ...(cut ? { cut: true as const } : {}) }
}

/** `a > b, c and 4 more`, fit for a public pull request, the count alone when every name was left out, or '' with nothing to say. `both`: of two runs' names. */
export function namedFailures(failed: FailedTests | undefined, both = false): string {
  const plain = (failed?.names ?? []).map(plainText).filter((n) => n !== '')
  if (!failed) return ''
  const cut = failed.cut ? ' (the output was cut, so there may be others)' : ''
  if (plain.length === 0) {
    const n = failed.leftOut ?? 0
    return n === 0 ? '' : `${n} ${n === 1 ? 'test whose name was' : 'tests whose names were'} left out${cut}`
  }
  const shown = plain.slice(0, NAMED_IN_DETAIL)
  const more = plain.length - shown.length + (failed.leftOut ?? 0)
  // Two runs' left-out names can't be matched, so how many failed both times isn't known.
  const upTo = both && failed.leftOut ? 'up to ' : ''
  return `${shown.join(', ')}${more > 0 ? ` and ${upTo}${more} more` : ''}${cut}`
}

/**
 * The tests both runs failed, or undefined when their names share none. A name left out can't be compared, so the
 * smaller of the two runs' counts stands for those: an estimate, which the detail words as "up to".
 */
export function failedInBoth(a: FailedTests | undefined, b: FailedTests | undefined): FailedTests | undefined {
  const names = (a?.names ?? []).filter((n) => b?.names.includes(n))
  const leftOut = Math.min(a?.leftOut ?? 0, b?.leftOut ?? 0)
  return names.length > 0 ? { names, ...(leftOut > 0 ? { leftOut } : {}) } : undefined
}

/** The failed tests as the Recon worker sends them beside the `tests` condition (recon-worker.md rule 6, neat#2580). */
export interface SentFailedTests {
  /** Empty when every one was left out: then `more` alone says how many failed. */
  names: string[]
  more?: number
  cut?: true
}

/**
 * Which tests to name for a `tests` check that didn't pass, from its evidence in the gate's record: the ones that
 * failed both times when it was run twice and the names overlap, otherwise the first run's, as the detail says it.
 * Undefined when the evidence names none.
 */
export function sentFailedTests(evidence: unknown): SentFailedTests | undefined {
  const e = evidence as { failedTests?: unknown; rerun?: { failedTests?: unknown } } | null | undefined
  const first = readFailedTests(e?.failedTests)
  if (!first) return undefined
  const failed = failedInBoth(first, readFailedTests(e?.rerun?.failedTests)) ?? first
  // Checked again here, before plainName takes out the `://` and `@` a credential is told by: this is where names leave.
  const safe = failed.names.map(safeName)
  const names = [...new Set(safe.map((n) => plainName(n ?? '')))].filter((n) => n !== '')
  const more = names.length - Math.min(names.length, NAMED_IN_DETAIL) + (failed.leftOut ?? 0) + safe.filter((n) => n === undefined).length
  if (names.length + more === 0) return undefined
  return { names: names.slice(0, NAMED_IN_DETAIL).map(shortName), ...(more > 0 ? { more } : {}), ...(failed.cut ? { cut: true as const } : {}) }
}

/** `failedTests` out of a stored record, which is JSON by then and typed by nobody. */
function readFailedTests(v: unknown): FailedTests | undefined {
  const f = v as { names?: unknown; leftOut?: unknown; cut?: unknown } | null | undefined
  if (!Array.isArray(f?.names) || !f.names.every((n) => typeof n === 'string')) return undefined
  const leftOut = Number.isSafeInteger(f.leftOut) && (f.leftOut as number) > 0 ? (f.leftOut as number) : 0
  return { names: f.names as string[], ...(leftOut > 0 ? { leftOut } : {}), ...(f.cut === true ? { cut: true as const } : {}) }
}

// The dots count towards the limit here: the control plane holds each name to it.
function shortName(name: string): string {
  const chars = [...name]
  return chars.length > DETAIL_NAME_CHARS ? `${chars.slice(0, DETAIL_NAME_CHARS - 3).join('').trimEnd()}...` : name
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

/** A name as it is kept, or undefined when it is left out whole and only counted. */
function clean(name: string): string | undefined {
  return safeName(name.replace(/^\/app\//, ''))?.replace(CONTROL, ' ').trim().slice(0, NAME_CHARS)
}

/** The name without emails and home paths, or undefined when it may hold a credential. */
function safeName(name: string): string | undefined {
  return mayHoldCredential(name) ? undefined : relativizeHomePaths(redactEmails(name))
}

// What a colon with no space after it means in an ordinary test name. Anything else may join a user to a password.
const ORDINARY_COLONS = new RegExp(
  [
    // A URL with no userinfo, and a local address.
    String.raw`(?<![\w:])[a-z][a-z0-9+.-]{1,20}:\/\/[\w.-]+(?::\d{2,5})?(?=[/?#\s,;)'"\]]|$)(?!\S*@)`,
    String.raw`(?<![\w.:@/-])(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d{2,5}(?![\w:@])`,
    // pytest's `a.py::Class::test`, and a file with its line.
    String.raw`\.py(?:::[\p{L}\p{N}_]+)+`,
    String.raw`\.(?:[cm]?[jt]sx?|py):\d+(?::\d+)?(?![\w:@])`,
    // A time, a date with one, a ratio.
    String.raw`(?<![\w:.-])(?:\d{4}-\d\d-\d\dT)?\d{1,2}:\d{1,2}(?::\d{2}(?:\.\d+)?)?Z?(?![\w:@])`,
    // Node's own modules.
    String.raw`(?<![\w:@.-])node:(?:assert|buffer|child_process|crypto|events|fs|http|https|net|os|path|process|sqlite|stream|test|timers|url|util|worker_threads)(?![\w:@])`,
    // A route's parameters: `/orders/:id`, `/users:id`.
    String.raw`(?<![\w:@.-])\/(?:[\w.~*{}()/-]|:[A-Za-z_]{1,32}(?![\w@:])(?![^\s/:]*\d))*`,
  ].join('|'),
  'gu',
)
const GLUED_COLON = /:\S|%3a\S/i
const NAMED_SECRET = /(?:passw(?:or)?d|passphrase|pwd|secret|token|api[ _-]?key|credentials?)["'`\])]*\s*(?:=\s*\S|:\s*(?=\S*\d)\S)/i
// The short words, whole or as the end of a camel-case one: `bypass` and `passes` are neither.
const NAMED_PASS = /(?:(?<![A-Za-z])(?:[Pp]ass|PASS|[Pp]w|PW)|(?<=[a-z\d])P(?:ass|w))["'`\])]*\s*(?:=\s*\S|:\s*(?=\S*\d)\S)/
// A provider's token stuck to the word before it, where the shared scrub, which starts at a word's edge, sees none.
const GLUED_TOKEN = /(?:gh[pousr]_|github_pat_|glpat-|xox[abprs]-|[sr]k_(?:live|test)_|whsec_|AIza|npm_|AKIA|ASIA|eyJ)(?=[\w-]*\d)[\w-]{8,}/

/**
 * In doubt the answer is yes: a missing name costs little, a password on a public pull request a lot. The shared scrub
 * would keep the rest of the name, and a rest it misjudged with it.
 */
function mayHoldCredential(name: string): boolean {
  if (name.includes(REDACTED) || redactSecretValues(name) !== name) return true
  return GLUED_COLON.test(name.replace(ORDINARY_COLONS, ' ')) || NAMED_SECRET.test(name) || NAMED_PASS.test(name) || GLUED_TOKEN.test(name)
}

/**
 * A name with every character that could link, mention, format or end a code span taken out, and every one that shows
 * as nothing. Combining marks stay: Hindi and others can't be read without them.
 */
function plainName(name: string): string {
  return name.replace(/:\/\/|\bwww\./gi, ' ').replace(/\p{Default_Ignorable_Code_Point}|[^\p{L}\p{M}\p{N} .,:;/_>()'"=+%-]/gu, ' ').replace(/\s+/g, ' ').trim()
}

// The detail lands in a Markdown table on a pull request, and a test's name is the change
// author's to write: no link, mention, issue reference, HTML or table cell can come out of one.
// The code span is what stops `_www.host`, `GH-12`, a commit's sha and `__name__`, which GitHub
// links or formats from characters an ordinary test name needs.
function plainText(name: string): string {
  const plain = plainName(name)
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
