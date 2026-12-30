import { StubsFileSchema, type StubFixture } from '@neat.is/types'
import { readRepoJson } from './repo-json.js'
import { neatJsonState, stubsFromNeatJson } from './neat-json-read.js'
import { templateLiteralCount, templatesOverlap } from '../ingest/route.js'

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

export const STUBS_TIED_REASON = `${STUBS_PATH} has two fixtures that tie for one request`

/**
 * Two fixtures tie when one request could match both and neither has more literal segments:
 * the same host and method (without case), templates that overlap, and the same literal count
 * (sandbox-qa.md §8). Found when the file is read, never per request.
 */
export function hasTiedFixtures(fixtures: readonly StubFixture[]): boolean {
  for (let i = 0; i < fixtures.length; i++) {
    for (let j = i + 1; j < fixtures.length; j++) {
      const a = fixtures[i]!
      const b = fixtures[j]!
      if (a.host.toLowerCase() !== b.host.toLowerCase() || a.method.toUpperCase() !== b.method.toUpperCase()) continue
      if (templatesOverlap(a.path, b.path) && templateLiteralCount(a.path) === templateLiteralCount(b.path)) return true
    }
  }
  return false
}

/**
 * The fixtures a run's stub serves. Base's file when base has one, malformed included, so a
 * change can never swap a broken base file for an easier one. Head's only when base has none.
 * A malformed file makes `cases` unknown; the reason never carries file content.
 */
export async function readStubFixtures(baseDir: string, headDir: string): Promise<StubsResult> {
  for (const [from, dir] of [['base', baseDir], ['head', headDir]] as const) {
    // A valid neat.json with stubs holds this side's fixtures (ADR-333); without them, the old file.
    const settings = await neatJsonState(dir)
    const fromNeatJson = settings.state === 'ok' ? stubsFromNeatJson(settings.value) : undefined
    if (settings.state === 'ok' && fromNeatJson === undefined) continue
    if (fromNeatJson !== undefined) {
      if (hasTiedFixtures(fromNeatJson)) return { ok: false, reason: 'neat.json has two stub fixtures that tie for one request', from }
      return { ok: true, fixtures: fromNeatJson, from }
    }
    const read = await readRepoJson(dir, STUBS_PATH, StubsFileSchema)
    if (!read.found) continue
    if (!read.ok) return { ok: false, reason: read.reason, from }
    if (hasTiedFixtures(read.value.fixtures)) return { ok: false, reason: STUBS_TIED_REASON, from }
    return { ok: true, fixtures: read.value.fixtures, from }
  }
  return { ok: true, fixtures: [], from: 'none' }
}
