import ignore, { type Ignore } from 'ignore'
import { Minimatch, braceExpand } from 'minimatch'
import { foldCase, linearTest } from './linear-regex.js'

// Every glob a repository hands NEAT: `.gitignore` lines, workspace globs and CODEOWNERS
// patterns (static-extraction.md, §A repository's globs). The two libraries still decide
// what a pattern means, and each turns it into regular expressions. The engine runs
// the ones of a few shapes it is known to be quick on, and linear-regex.ts all the others,
// since the engine can take a power of the name's length over them.

/** The longest pattern read. This limit and the ones below are set above what real repositories hold. */
export const MAX_PATTERN_CHARS = 512
/** The most `**` left in one glob once neighbours are merged. */
export const MAX_GLOBSTARS = 6
/**
 * The most `!(...)` groups in one glob. The library writes the rest of the
 * name into each one, so every further group multiplies the expression's size.
 */
export const MAX_NEGATED_GROUPS = 2
/** The most globs one pattern's braces stand for. */
export const MAX_EXPANSIONS = 256

/**
 * The most a path's `.gitignore` files hold together, comments and blank lines left out: the one in
 * every folder from the repository's root down to it. Each of their lines may be tried on the path.
 */
export const MAX_IGNORE_LINES = 10_000
export const MAX_IGNORE_CHARS = 131_072
/**
 * The most lines with a wildcard: each of them is tried on the path, where one without is looked up.
 */
export const MAX_IGNORE_WILDCARD_LINES = 2_000
/**
 * The most of the lines with several wildcards, counted in the repetitions of their expressions and
 * in characters: they take the longest, and real files hold few.
 */
export const MAX_IGNORE_REPETITIONS = 750
export const MAX_IGNORE_REPEATING_CHARS = 8_000

/** A pattern NEAT doesn't read. What it would have matched isn't known, so no check may pass on it. */
export class RefusedPatternError extends Error {
  constructor(pattern: string | null, why: string) {
    super(pattern === null ? `its patterns were not read: ${why}` : `the pattern ${JSON.stringify(pattern.length > 80 ? `${pattern.slice(0, 80)}...` : pattern)} was not read: ${why}`)
    this.name = 'RefusedPatternError'
  }
}

/** A regular expression with each escape and class as one plain character. */
const outline = (source: string): string => source.replace(/\\.|\[(?:\\.|[^\]\\])*\]/g, '.')

/** How many repetitions a regular expression holds. */
const repetitions = (source: string): number => outline(source).match(/[*+]/g)?.length ?? 0

/**
 * The shapes the engine is left to run. Each has a fixed number of places to start from, or one for
 * each folder, and at most one repetition, of a single character: a character or class at a time from
 * the start, the same after any folder, where the repetition stays within one, and a name or path
 * after `**`/. The two lookaheads are minimatch's, for a leading dot.
 */
const QUICK = (() => {
  const one = String.raw`(?:\\[^1-9ckpP]|\[(?:\\[^pP]|[^\]\\])*\]|[^\\[\](){}*+?^$|])`
  const start = String.raw`\^(?:\(\?!\\\.\)|\(\?!\(\?:\^\|\\\/\)\\\.\\\.\?\(\?:\$\|\\\/\)\))?`
  const end = String.raw`(?:\$|\(\?=\$\|\\\/\$\))?`
  return [
    `${start}${one}+(?:[*+]\\??${one}*)?`,
    String.raw`\(\?:\^\|\\\/\)${one}+(?:(?<=\[\^\\?\/\])[*+]\??${one}*)?`.replaceAll('${one}', one),
    String.raw`\^\(\?:\.\*\\\/\)\?${one}+`.replace('${one}', one),
  ].map((shape) => new RegExp(`^${shape}${end}$`))
})()

function testFor(re: RegExp, pattern: string): ((text: string) => boolean) | null {
  if (QUICK.some((shape) => shape.test(re.source))) return null
  const test = linearTest(re)
  if (!test) throw new RefusedPatternError(pattern, 'it uses a form NEAT does not read')
  return test
}

function checkLength(pattern: string): void {
  if (pattern.length > MAX_PATTERN_CHARS) throw new RefusedPatternError(pattern, `it is over ${MAX_PATTERN_CHARS} characters`)
}

const MATCHERS = new Map<string, (path: string) => boolean>()
const MAX_CACHED = 10_000

/** A glob's matcher, answering as `minimatch(path, pattern, options)` does. Throws RefusedPatternError. */
export function globMatcher(pattern: string, options: { dot?: boolean } = {}): (path: string) => boolean {
  const key = `${options.dot ? 'dot' : ''}\0${pattern}`
  const known = MATCHERS.get(key)
  if (known) return known
  checkLength(pattern)
  if (pattern.split('!(').length - 1 > MAX_NEGATED_GROUPS) throw new RefusedPatternError(pattern, `it holds over ${MAX_NEGATED_GROUPS} "!(...)" groups`)
  if (braceExpand(pattern, { braceExpandMax: MAX_EXPANSIONS + 1 }).length > MAX_EXPANSIONS) throw new RefusedPatternError(pattern, `its braces stand for over ${MAX_EXPANSIONS} globs`)
  let glob: Minimatch
  try {
    glob = new Minimatch(pattern, options)
  } catch {
    // The library makes an expression the engine rejects out of a few odd patterns.
    throw new RefusedPatternError(pattern, 'it is not a valid pattern')
  }
  for (const parts of glob.globParts) {
    if (parts.filter((p) => p === '**').length > MAX_GLOBSTARS) throw new RefusedPatternError(pattern, `it holds over ${MAX_GLOBSTARS} "**"`)
  }
  for (const part of glob.set.flat()) {
    // A part with a test of its own is one of the library's shortcuts, which don't use the expression.
    if (!(part instanceof RegExp) || Object.hasOwn(part, 'test')) continue
    const test = testFor(part, pattern)
    if (test) Object.defineProperty(part, 'test', { value: test })
  }
  const matcher = (path: string): boolean => glob.match(path)
  if (MATCHERS.size >= MAX_CACHED) MATCHERS.clear()
  MATCHERS.set(key, matcher)
  return matcher
}

// The part of an `ignore` instance this file reaches into: its rules, each with the
// expression it tests a path with, and the pass over them. The library has no public way
// to them, so its version is pinned, and an instance that doesn't look like this is an
// error rather than a guess.
interface IgnoreRule {
  pattern: string
  negative: boolean
  readonly regex: RegExp
}
interface RuleManager {
  _rules?: IgnoreRule[]
  test?: (path: string, checkUnignored: boolean, mode: string) => { ignored: boolean; unignored: boolean }
}

// The expression of a line with no wildcard: a name at any depth, or a path from the file's own folder.
const PLAIN_LINE = /^(\(\?:\^\|\\\/\)|\^)((?:[^\\[\](){}.*+?^$|]|\\[^A-Za-z0-9])+?)(\(\?=\$\|\\\/\$\)|\\\/\$)$/

/**
 * What the library's own pass over the rules gives, without trying each one. The last rule that
 * matches decides, so the search starts from the end, and lines with no wildcard are looked up by name.
 */
function lastMatch(rules: readonly IgnoreRule[], tests: ReadonlyMap<IgnoreRule, (path: string) => boolean>): NonNullable<RuleManager['test']> {
  // For each name or path, the last line that holds it: of those for anything, and of those for folders only.
  const plain = { name: [new Map<string, number>(), new Map<string, number>()], path: [new Map<string, number>(), new Map<string, number>()] }
  const others: number[] = []
  rules.forEach((rule, at) => {
    const m = PLAIN_LINE.exec(rule.regex.source)
    const text = m?.[2]!.replace(/\\(.)/g, '$1')
    if (!m || text === undefined || (m[1] !== '^' && text.includes('/'))) others.push(at)
    else plain[m[1] === '^' ? 'path' : 'name'][m[3] === '\\/$' ? 1 : 0]!.set(foldCase(text), at)
  })
  return (path) => {
    const folder = path.endsWith('/')
    const whole = foldCase(folder ? path.slice(0, -1) : path)
    const name = whole.slice(whole.lastIndexOf('/') + 1)
    let found = -1
    for (const [maps, key] of [[plain.name, name], [plain.path, whole]] as const) {
      found = Math.max(found, maps[0]!.get(key) ?? -1, (folder ? maps[1]!.get(key) : undefined) ?? -1)
    }
    for (let i = others.length - 1; i >= 0 && others[i]! > found; i--) {
      if (tests.get(rules[others[i]!]!)!(path)) found = others[i]!
    }
    const negative = found >= 0 && rules[found]!.negative
    return { ignored: found >= 0 && !negative, unignored: negative }
  }
}

/** The lines of a `.gitignore` that hold a pattern. */
const patternLines = (text: string): string[] => text.split(/\r?\n/).filter((line) => !line.startsWith('#') && line.trim() !== '')

/** How much a `.gitignore` holds, held against the limits above. */
export interface IgnoreSize {
  lines: number
  chars: number
  wildcardLines: number
  /** Of the lines with several wildcards. */
  repetitions: number
  repeatingChars: number
}
export const NO_SIZE: IgnoreSize = { lines: 0, chars: 0, wildcardLines: 0, repetitions: 0, repeatingChars: 0 }

/** The refusal of a whole `.gitignore` when these files, those of one path, hold too much together, or null. */
export function refusedTogether(sizes: readonly IgnoreSize[]): RefusedPatternError | null {
  const total = (of: keyof IgnoreSize): number => sizes.reduce((sum, s) => sum + s[of], 0)
  const why = 'with the .gitignore files above it, '
  if (total('lines') > MAX_IGNORE_LINES || total('chars') > MAX_IGNORE_CHARS) return new RefusedPatternError(null, `${why}they are over ${MAX_IGNORE_LINES} lines or ${MAX_IGNORE_CHARS} characters`)
  if (total('wildcardLines') > MAX_IGNORE_WILDCARD_LINES) return new RefusedPatternError(null, `${why}they hold over ${MAX_IGNORE_WILDCARD_LINES} lines with a wildcard`)
  if (total('repetitions') > MAX_IGNORE_REPETITIONS || total('repeatingChars') > MAX_IGNORE_REPEATING_CHARS) return new RefusedPatternError(null, `${why}their lines with several wildcards hold over ${MAX_IGNORE_REPETITIONS} wildcards or ${MAX_IGNORE_REPEATING_CHARS} characters`)
  return null
}

/** The rules of one `.gitignore`, answering as `ignore().add(text)` does, and the lines that weren't read. */
export function ignoreRules(text: string): { rules: Ignore; refused: RefusedPatternError[]; size: IgnoreSize } {
  const all = patternLines(text)
  const size: IgnoreSize = { ...NO_SIZE, lines: all.length, chars: all.reduce((sum, line) => sum + line.length, 0) }
  const whole = refusedTogether([size])
  if (whole) return { rules: ignore(), refused: [whole], size: NO_SIZE }
  const refused: RefusedPatternError[] = []
  const lines = all.filter((line) => {
    if (line.length <= MAX_PATTERN_CHARS) return true
    refused.push(new RefusedPatternError(line, `it is over ${MAX_PATTERN_CHARS} characters`))
    return false
  })
  const rules = ignore().add(lines)
  const manager = (rules as unknown as { _rules?: RuleManager })._rules
  const list = manager?._rules
  if (!manager || !Array.isArray(list) || typeof manager.test !== 'function') throw new Error('the ignore package is not the version NEAT was built with')
  const tests = new Map<IgnoreRule, (path: string) => boolean>()
  for (const rule of list) {
    try {
      const { regex } = rule
      if (!PLAIN_LINE.test(regex.source)) size.wildcardLines++
      const count = repetitions(regex.source)
      if (count > 1) {
        size.repetitions += count
        size.repeatingChars += rule.pattern.length
      }
      tests.set(rule, testFor(regex, rule.pattern) ?? ((path) => regex.test(path)))
    } catch (err) {
      refused.push(err instanceof RefusedPatternError ? err : new RefusedPatternError(rule.pattern, 'it is not a valid pattern'))
    }
  }
  const tooMuch = refusedTogether([size])
  if (tooMuch) return { rules: ignore(), refused: [tooMuch], size: NO_SIZE }
  manager._rules = list.filter((rule) => tests.has(rule))
  manager.test = lastMatch(manager._rules, tests)
  return { rules, refused, size }
}
