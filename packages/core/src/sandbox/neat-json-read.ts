// Reading `neat.json` (ADR-333) for the readers that today read the old files. A repository with a valid
// `neat.json` is read from it; one without is read from the old files exactly as before. Each reader keeps
// its own base-and-head rule, since each reads one checkout at a time.
//
// A broken `neat.json` doesn't block (ADR-333 decision 5): the readers fall back to the old files, or to
// nothing, and `neatJsonState` says it is broken and where, for the run to report. Nothing NEAT stores
// stands in for it yet, since the backup waits behind the same switch as the other stored data.

import path from 'node:path'
import { NEAT_JSON_PATH, NeatJsonSchema, type NeatJson, type QaConfig, type ReconSuite, type StubFixture } from '@neat.is/types'
import { promises as fs } from 'node:fs'
import { readRepoJson } from './repo-json.js'

export type NeatJsonState = { state: 'absent' } | { state: 'ok'; value: NeatJson } | { state: 'broken'; reason: string }

/** `neat.json` at the root of `dir`: absent, valid, or broken with a reason that names a key path, never a value. */
export async function neatJsonState(dir: string): Promise<NeatJsonState> {
  const read = await readRepoJson(dir, NEAT_JSON_PATH, NeatJsonSchema)
  if (!read.found) return { state: 'absent' }
  return read.ok ? { state: 'ok', value: read.value } : { state: 'broken', reason: read.reason }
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
export async function brokenNeatJsonNote(dir: string, side: 'base' | 'head'): Promise<string | undefined> {
  const settings = await neatJsonState(dir)
  if (settings.state !== 'broken') return undefined
  return side === 'base'
    ? `neat.json on the base branch is broken (${settings.reason}), so this run used the .neat/ files or NEAT's defaults instead; fix neat.json`
    : `this pull request's neat.json is broken (${settings.reason}), so its settings weren't used and the base branch's decide; this alone doesn't block`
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
