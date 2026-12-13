import { StubsFileSchema, type StubFixture } from '@neat.is/types'
import { readRepoJson } from './repo-json.js'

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

/**
 * The fixtures a run's stub serves. Base's file when base has one, malformed included, so a
 * change can never swap a broken base file for an easier one. Head's only when base has none.
 * A malformed file makes `cases` unknown; the reason never carries file content.
 */
export async function readStubFixtures(baseDir: string, headDir: string): Promise<StubsResult> {
  for (const [from, dir] of [['base', baseDir], ['head', headDir]] as const) {
    const read = await readRepoJson(dir, STUBS_PATH, StubsFileSchema)
    if (!read.found) continue
    return read.ok ? { ok: true, fixtures: read.value.fixtures, from } : { ok: false, reason: read.reason, from }
  }
  return { ok: true, fixtures: [], from: 'none' }
}
