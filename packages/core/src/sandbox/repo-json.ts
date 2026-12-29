import { promises as fs } from 'node:fs'
import path from 'node:path'
import { leavesRepository, notReadText } from '../copy-links.js'
import type { z } from 'zod'

// One reader for the JSON files a repo keeps under `.neat/` for the sandbox (sandbox-qa.md §4,
// §8): `qa.json`, `traffic.json` and `stubs.json`. A file that isn't there is `found: false`,
// and each caller says what that means. A file that isn't valid JSON gets a fixed reason; one
// that doesn't match its schema gets schemaReason's file, key path and kind of problem. A reason
// never carries file content (sandbox-qa.md §2).

/** The kind of problem, in the words a reason has always used: people read them, and a check's detail keeps them. */
function problemKind(issue: z.core.$ZodIssue): string {
  if (issue.code === 'invalid_format') return 'invalid_string'
  // The one literal these files hold is `version: 1`; every other fixed value is a list of words.
  if (issue.code === 'invalid_value') return issue.values.length === 1 && typeof issue.values[0] !== 'string' ? 'invalid_literal' : 'invalid_enum_value'
  return issue.code
}

/**
 * Why a committed file fails its schema: the file, the key path and the kind of problem, never
 * the value. The schema library's own messages are not used, because some quote the value they
 * rejected; a custom refinement's message is NEAT's own text and is kept. The one formatter for
 * every committed file NEAT validates (`.neat/qa.json`, `traffic.json`, `stubs.json`, `recon.yml`).
 */
export function schemaReason(file: string, issue: z.core.$ZodIssue): string {
  const where = issue.path.length > 0 ? issue.path.join('.') : '(top level)'
  const what = issue.code === 'custom' ? issue.message : problemKind(issue)
  return `${file}: ${where}: ${what}`
}

export type RepoJsonRead<T> =
  | { found: false }
  | { found: true; ok: true; value: T }
  | { found: true; ok: false; reason: string }

export async function readRepoJson<T>(
  dir: string,
  relPath: string,
  schema: z.ZodType<T>,
): Promise<RepoJsonRead<T>> {
  if (await leavesRepository(dir, path.join(dir, relPath))) return { found: true, ok: false, reason: notReadText(relPath) }
  let raw: string
  try {
    raw = await fs.readFile(path.join(dir, relPath), 'utf8')
  } catch {
    return { found: false }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { found: true, ok: false, reason: `${relPath} is not valid JSON` }
  }
  const result = schema.safeParse(parsed)
  if (!result.success) return { found: true, ok: false, reason: schemaReason(relPath, result.error.issues[0]!) }
  return { found: true, ok: true, value: result.data }
}
