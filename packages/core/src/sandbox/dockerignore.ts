import { promises as fs } from 'node:fs'
import path from 'node:path'

// The `.dockerignore` lines that name test files, taken out of the tests image's copy (sandbox-qa.md section 3,
// neat#2542). Lines are only ever removed: an added `!` line would reach into folders the repo leaves out whole.

const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'e2e', '__mocks__', '__snapshots__', '__fixtures__'])

const SOURCE = String.raw`(?:[cm]?(?:[jt]|\[(?:jt|tj)\])sx?\*?|py)`
const TEST_FILES = [
  new RegExp(String.raw`^.*\.(?:test|spec|e2e|e2e-spec|cy)\.${SOURCE}$`),
  new RegExp(String.raw`^.*_test\.${SOURCE}$`),
  new RegExp(String.raw`^test_.*\.${SOURCE}$`),
  // A wildcard ending counts only when the rest names no file: `secrets.test.*` may be there to drop a secret.
  /^\*\.(?:test|spec|e2e|e2e-spec|cy)\.\*$/,
  /^\*_test\.\*$/,
  /^test_\*(?:\.\*)?$/,
  new RegExp(String.raw`^(?:jest|vitest|playwright|cypress)\.config\.(?:\*|json|${SOURCE})$`),
  /^\.mocharc(?:\*|\..+)?$/,
  /^(?:pytest\.ini|conftest\.py)$/,
]

const isWildcard = (part: string): boolean => /^\*+$/.test(part)

/** A line's pattern in parts, as Docker reads it, or null for a comment, a blank line and a `!` line. */
function patternOf(line: string): string[] | null {
  if (line.startsWith('#')) return null
  const pattern = line.trim()
  if (pattern === '' || pattern.startsWith('!')) return null
  return pattern.split('/').filter((p) => p !== '' && p !== '.')
}

function namesTests(parts: string[]): boolean {
  if (parts.includes('..')) return false
  const named = [...parts]
  while (named.length > 0 && isWildcard(named.at(-1)!)) named.pop()
  const last = named.at(-1)
  if (last === undefined) return false
  return TEST_DIRS.has(last) || (named.length === parts.length && TEST_FILES.some((re) => re.test(last)))
}

/** `text` without the lines that name test files, every other byte as it was. */
export function withoutTestLines(text: string): string {
  const mark = text.startsWith('\uFEFF') ? '\uFEFF' : ''
  const lines = (text.slice(mark.length).match(/[^\n]*\n|[^\n]+$/g) ?? []).map((raw) => ({ raw, parts: patternOf(raw) }))
  // A file that drops everything lists what to keep.
  if (lines.some(({ parts }) => parts !== null && parts.length > 0 && parts.every(isWildcard))) return text
  return mark + lines.filter(({ parts }) => parts === null || !namesTests(parts)).map(({ raw }) => raw).join('')
}

/** Let the build's copy at `contextDir` send its tests to the image. The checkout itself is never touched. */
export async function keepTests(contextDir: string): Promise<void> {
  const file = path.join(contextDir, '.dockerignore')
  const stat = await fs.lstat(file).catch(() => null)
  if (!stat?.isFile()) return
  const bytes = await fs.readFile(file)
  const text = bytes.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(bytes)) return
  const kept = withoutTestLines(text)
  if (kept !== text) await fs.writeFile(file, kept)
}
