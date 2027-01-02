// Reading `neat.json` (ADR-333) for the readers that today read the old files. A repository with a valid
// `neat.json` is read from it; one without is read from the old files exactly as before. Each reader keeps
// its own base-and-head rule, since each reads one checkout at a time.
//
// A broken `neat.json` doesn't block (ADR-333 decision 5): the readers fall back to the old files, or to
// nothing, and `neatJsonState` says it is broken and where, for the run to report. Nothing NEAT stores
// stands in for it yet, since the backup waits behind the same switch as the other stored data.

import path from 'node:path'
import { NEAT_JSON_PATH, readNeatJson, unknownKeysNote, type NeatJson, type QaConfig, type ReconSuite, type StubFixture } from '@neat.is/types'
import { promises as fs } from 'node:fs'
import { leavesRepository, notReadText } from '../copy-links.js'
import type { GateConditionProvider } from '../gate-providers.js'

export type NeatJsonState = { state: 'absent' } | { state: 'ok'; value: NeatJson; unknownKeys?: string[] } | { state: 'broken'; reason: string }

// Larger than every part's own limits together (steps, cases and stubs at their caps come to under 4 MB), so a file
// over it is never a real settings file. It is reported as broken and never parsed.
export const NEAT_JSON_MAX_BYTES = 4 * 1024 * 1024

/**
 * `neat.json` at the root of `dir`: absent, valid, or broken. A broken file's reason names only the top-level part and
 * the kind of problem (`neat.json: steps: invalid_type`): deeper keys can be the repo's own (`app.env`, `headers`), so
 * they never reach a run's notes, and neither does any value. A top-level key NEAT doesn't know doesn't break the file.
 */
export async function neatJsonState(dir: string): Promise<NeatJsonState> {
  const file = path.join(dir, NEAT_JSON_PATH)
  if (await leavesRepository(dir, file)) return { state: 'broken', reason: notReadText(NEAT_JSON_PATH) }
  const st = await fs.stat(file).catch(() => null)
  if (!st) return { state: 'absent' }
  if (!st.isFile()) return { state: 'broken', reason: `${NEAT_JSON_PATH} is not a file` }
  if (st.size > NEAT_JSON_MAX_BYTES) return { state: 'broken', reason: `${NEAT_JSON_PATH} is larger than ${NEAT_JSON_MAX_BYTES / 1024} KB` }
  let raw: unknown
  try {
    raw = JSON.parse(await fs.readFile(file, 'utf8'))
  } catch {
    return { state: 'broken', reason: `${NEAT_JSON_PATH} is not valid JSON` }
  }
  const read = readNeatJson(raw)
  if (!read.ok) return { state: 'broken', reason: read.reason }
  return { state: 'ok', value: read.value, ...(read.unknownKeys.length > 0 ? { unknownKeys: read.unknownKeys } : {}) }
}

/** What a run says about a side's top-level keys NEAT doesn't know, or undefined. The rest of the file still counts. */
export async function unknownSettingsNote(dir: string, side: 'base' | 'head'): Promise<string | undefined> {
  const settings = await neatJsonState(dir)
  const note = settings.state === 'ok' ? unknownKeysNote(settings.unknownKeys ?? []) : undefined
  return note && `${side === 'base' ? 'on the base branch' : 'in this pull request'}, ${note}`
}

// Which part of neat.json stands for which old file. A part neat.json leaves out entirely is still read from the old
// file, so adding neat.json for one setting never drops another. A part it has, even empty (`stubs: []`), is the
// setting, and the old file is no longer read.
const QA_KEYS = ['app', 'routes', 'steps', 'cases'] as const

/** The settings `.neat/qa.json` held, from a valid `neat.json`, or undefined when it has none of those keys. */
export function qaFromNeatJson(file: NeatJson): QaConfig | undefined {
  if (!QA_KEYS.some((k) => file[k] !== undefined)) return undefined
  return {
    ...(file.app !== undefined ? { app: file.app } : {}),
    ...(file.routes !== undefined ? { routes: file.routes } : {}),
    ...(file.steps !== undefined ? { steps: file.steps } : {}),
    ...(file.cases !== undefined ? { cases: file.cases } : {}),
  }
}

/** The fixtures `.neat/stubs.json` held, from a valid `neat.json`, or undefined when it has none. */
export function stubsFromNeatJson(file: NeatJson): StubFixture[] | undefined {
  return file.stubs
}

/** The suite `.neat/recon.yml` held, from a valid `neat.json` (its `journeys` are the suite's `flows`), or undefined when it has neither. */
export function reconFromNeatJson(file: NeatJson): ReconSuite | undefined {
  if (file.recon === undefined && file.journeys === undefined) return undefined
  return {
    ...(file.recon ?? {}),
    ...(file.journeys !== undefined ? { flows: file.journeys } : {}),
  } as ReconSuite
}

const PARTS = [
  { file: '.neat/qa.json', keys: 'app, routes, steps or cases', has: (f: NeatJson) => qaFromNeatJson(f) !== undefined, atRoot: false },
  { file: '.neat/stubs.json', keys: 'stubs', has: (f: NeatJson) => f.stubs !== undefined, atRoot: false },
  { file: '.neat/recon.yml', keys: 'recon or journeys', has: (f: NeatJson) => reconFromNeatJson(f) !== undefined, atRoot: true },
] as const

/**
 * What a run says about where a side's settings came from, when a valid `neat.json` and an old file are both there:
 * the old file is still read (neat.json has no such part), or it is ignored (neat.json holds that part). Nothing when
 * there is no neat.json or no old file. `root` is the git root, where `.neat/recon.yml` is read.
 */
export async function settingsSourceNotes(dir: string, root: string, side: 'base' | 'head'): Promise<string[]> {
  const settings = await neatJsonState(dir)
  if (settings.state !== 'ok') return []
  const where = side === 'base' ? 'on the base branch' : 'in this pull request'
  const out: string[] = []
  for (const part of PARTS) {
    const present = await fs.access(path.join(part.atRoot ? root : dir, part.file)).then(() => true, () => false)
    if (!present) continue
    out.push(
      part.has(settings.value)
        ? `${part.file} ${where} is ignored: neat.json holds ${part.keys}`
        : `${part.file} ${where} is still read: neat.json has no ${part.keys}`,
    )
  }
  return out
}

/**
 * What a run says when a side's `neat.json` is broken (ADR-333 decision 5), or undefined when it isn't. Every
 * check's result carries it, so it is said on every run until the file is fixed, and it never blocks by itself.
 * The reason names the key path, never a value.
 */
export async function brokenNeatJsonNote(dir: string, side: 'base' | 'head', baseValid = false): Promise<string | undefined> {
  const settings = await neatJsonState(dir)
  if (settings.state !== 'broken') return undefined
  // When base's is valid, the run's `neat-json` condition says it instead, and it does block (brokenSettingsProvider).
  if (side === 'head' && baseValid) return undefined
  return side === 'base'
    ? `neat.json on the base branch is broken (${settings.reason}), so this run used the .neat/ files or NEAT's defaults instead; fix neat.json`
    : `this pull request's neat.json is broken (${settings.reason}), so its settings weren't used and the base branch's decide; this alone doesn't block`
}

/**
 * A pull request that turns the base branch's valid `neat.json` into a broken one (ADR-333 decision 5, as amended):
 * the run reads `unknown` until it's fixed, since once merged every later run would fall back to the old files or
 * NEAT's defaults. A first `neat.json` that is broken (base has none) doesn't block; the notes say so instead.
 */
export async function brokenSettingsDetail(baseDir: string, headDir: string): Promise<string | undefined> {
  const base = await neatJsonState(baseDir)
  if (base.state !== 'ok') return undefined
  const head = await neatJsonState(headDir)
  if (head.state !== 'broken') return undefined
  return `this pull request's neat.json can't be read (${head.reason}), and the base branch's can; fix it before merging, or every run after the merge falls back to the old files or NEAT's defaults`
}

/**
 * The run's `neat-json` condition, when a pull request breaks the base branch's valid `neat.json`: required, `unknown`
 * with `no-runtime-plan` (the repo's side, as a malformed `.neat/qa.json` is), and outside `checks`, so no `warn` lowers
 * it. None otherwise.
 */
export async function brokenSettingsProvider(baseDir: string, headDir: string): Promise<GateConditionProvider[]> {
  const detail = await brokenSettingsDetail(baseDir, headDir)
  if (!detail) return []
  return [{ name: 'neat-json', required: true, run: async () => ({ name: 'neat-json', status: 'unknown', reason: 'no-runtime-plan', detail }) }]
}

/**
 * Whether `dir` keeps its settings in `neat.json`. The tools that write the old files leave them alone
 * then: NEAT doesn't edit `neat.json` yet, and a write to an old file would never be read.
 */
export async function keepsNeatJson(dir: string): Promise<boolean> {
  try {
    await fs.access(path.join(dir, NEAT_JSON_PATH))
    return true
  } catch {
    return false
  }
}
