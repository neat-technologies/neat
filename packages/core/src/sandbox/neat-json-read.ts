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

/** The settings `.neat/qa.json` held, from a valid `neat.json`. */
export function qaFromNeatJson(file: NeatJson): QaConfig {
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

/** The suite `.neat/recon.yml` held, from a valid `neat.json`: its `journeys` are the suite's `flows`. */
export function reconFromNeatJson(file: NeatJson): ReconSuite {
  return {
    ...(file.recon ?? {}),
    ...(file.journeys !== undefined ? { flows: file.journeys } : {}),
  } as ReconSuite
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
