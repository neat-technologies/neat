import { promises as fs } from 'node:fs'
import path from 'node:path'
import { StubsFileSchema, type StubFixture } from '@neat.is/types'

// A repo's stub fixtures, `.neat/stubs.json` (sandbox-qa.md §8, neat#1987): what the stub answers
// for a request to an external host on a Recon run. Read from the base checkout only, so a change
// can't make its own cases pass by editing them. On the change that first adds the file, base has
// none and head's are read.

export const STUBS_PATH = '.neat/stubs.json'
export {
  STUB_FIXTURES_LIMIT,
  StubFixtureSchema,
  StubsFileSchema,
  stubFixtureKey,
  type StubFixture,
  type StubsFile,
} from '@neat.is/types'

export type StubsResult =
  | { ok: true; fixtures: StubFixture[]; from: 'base' | 'head' | 'none' }
  | { ok: false; reason: string; from: 'base' | 'head' }

type FileRead = { found: false } | { found: true; result: { ok: true; fixtures: StubFixture[] } | { ok: false; reason: string } }

async function readStubsFile(dir: string): Promise<FileRead> {
  let raw: string
  try {
    raw = await fs.readFile(path.join(dir, STUBS_PATH), 'utf8')
  } catch {
    return { found: false }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { found: true, result: { ok: false, reason: `${STUBS_PATH} is not valid JSON` } }
  }
  const result = StubsFileSchema.safeParse(parsed)
  if (!result.success) return { found: true, result: { ok: false, reason: `${STUBS_PATH} does not match the expected shape` } }
  return { found: true, result: { ok: true, fixtures: result.data.fixtures } }
}

/**
 * The fixtures a run's stub serves. Base's file when base has one, malformed included, so a
 * change can never swap a broken base file for an easier one. Head's only when base has none.
 * A malformed file makes `cases` unknown; the reason never carries file content.
 */
export async function readStubFixtures(baseDir: string, headDir: string): Promise<StubsResult> {
  const base = await readStubsFile(baseDir)
  if (base.found) return { ...base.result, from: 'base' }
  const head = await readStubsFile(headDir)
  if (head.found) return { ...head.result, from: 'head' }
  return { ok: true, fixtures: [], from: 'none' }
}
