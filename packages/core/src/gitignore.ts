/**
 * `.gitignore` automation for the init flow (ADR-073 §6).
 *
 * Init writes a snapshot under `<projectDir>/neat-out/`. Un-ignored, that
 * directory leaks the snapshot into git history within one commit. A plain
 * `neat init` also writes its SDK install plan to `<projectDir>/neat.patch`
 * for review, which otherwise sits untracked in the repo (#1975). The helper
 * here ensures both lines are in `<projectDir>/.gitignore`: it appends the
 * missing ones under a NEAT comment header, creates the file when absent, and
 * no-ops when both are there. Nothing is ever deleted.
 *
 * Idempotency rule, per line: an exact match (`neat-out/` or `neat-out`;
 * `neat.patch` or `/neat.patch`; surrounding whitespace ignored) counts as
 * already present. No duplicate line is written on a re-run.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

export const NEAT_OUT_LINE = 'neat-out/'
const NEAT_HEADER = '# NEAT — machine-local snapshots and events'

export interface EnsureNeatOutResult {
  // 'added' when the line was appended to an existing .gitignore.
  // 'created' when the file did not exist and was created with a single line.
  // 'unchanged' when the line was already present.
  action: 'added' | 'created' | 'unchanged'
  // Absolute path to the .gitignore file, regardless of action.
  file: string
}

export const NEAT_PATCH_LINE = 'neat.patch'

// Each line NEAT keeps in .gitignore, with the spellings that already count as it.
const NEAT_IGNORE_LINES: ReadonlyArray<{ line: string; matches: readonly string[] }> = [
  { line: NEAT_OUT_LINE, matches: ['neat-out/', 'neat-out'] },
  { line: NEAT_PATCH_LINE, matches: ['neat.patch', '/neat.patch'] },
]

export async function ensureNeatOutIgnored(projectDir: string): Promise<EnsureNeatOutResult> {
  const file = path.join(projectDir, '.gitignore')
  let existing: string | null = null
  try {
    existing = await fs.readFile(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }

  if (existing === null) {
    await fs.writeFile(file, `${NEAT_HEADER}\n${NEAT_IGNORE_LINES.map((l) => l.line).join('\n')}\n`, 'utf8')
    return { action: 'created', file }
  }

  const present = new Set(existing.split(/\r?\n/).map((l) => l.trim()))
  const missing = NEAT_IGNORE_LINES.filter((l) => !l.matches.some((m) => present.has(m))).map((l) => l.line)
  if (missing.length === 0) return { action: 'unchanged', file }

  // Append with a leading newline if the file doesn't already end in one,
  // so the comment header sits on its own line.
  const needsLeadingNewline = existing.length > 0 && !existing.endsWith('\n')
  const appended = `${needsLeadingNewline ? '\n' : ''}\n${NEAT_HEADER}\n${missing.join('\n')}\n`
  await fs.writeFile(file, existing + appended, 'utf8')
  return { action: 'added', file }
}
