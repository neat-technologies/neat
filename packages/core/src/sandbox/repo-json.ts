import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { ZodType, ZodTypeDef } from 'zod'

// One reader for the JSON files a repo keeps under `.neat/` for the sandbox (sandbox-qa.md §4,
// §8): `qa.json`, `traffic.json` and `stubs.json`. A file that isn't there is `found: false`,
// and each caller says what that means. A file that is there but isn't valid JSON, or doesn't
// match its schema, gets one of two fixed reasons. A reason never carries file content
// (sandbox-qa.md §2).

export type RepoJsonRead<T> =
  | { found: false }
  | { found: true; ok: true; value: T }
  | { found: true; ok: false; reason: string }

export async function readRepoJson<T>(
  dir: string,
  relPath: string,
  schema: ZodType<T, ZodTypeDef, unknown>,
): Promise<RepoJsonRead<T>> {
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
  if (!result.success) return { found: true, ok: false, reason: `${relPath} does not match the expected shape` }
  return { found: true, ok: true, value: result.data }
}
