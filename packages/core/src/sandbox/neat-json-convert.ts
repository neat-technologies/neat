// The old settings files to `neat.json` (ADR-333 decision 6). One pure function: the files' text in,
// the new file out, with what it couldn't carry named by file and key path, never by value. Nothing here
// reads or writes a file, and no reader uses `neat.json` yet.
//
// - `.neat/qa.json` gives `app`, `routes`, `steps` and `cases`.
// - `.neat/stubs.json` gives `stubs`.
// - `.neat/recon.yml` gives `journeys` (its `flows`) and `recon` (the rest).
// - `policy.json` gives `policies`.
// - `.neat/traffic.json` and `.neat/conditions.json` stay out of the file: NEAT stores them (ADR-333
//   decision 2). They are handed back untouched for that store.
//
// A malformed old file gives nothing, and the reason says so, as its own reader would. A missing one
// gives nothing and no reason.

import { NeatJsonSchema, PolicyFileSchema, QaConfigSchema, StubsFileSchema, type NeatJson } from '@neat.is/types'
import type { ZodType, ZodTypeDef } from 'zod'
import { QA_CONFIG_PATH } from './qa-config.js'
import { parseReconSuite } from './recon-suite.js'
import { schemaReason } from './repo-json.js'
import { STUBS_PATH } from './stubs.js'

const RECON_LABEL = '.neat/recon.yml'
const POLICY_LABEL = 'policy.json'
const QA_KEYS = ['app', 'routes', 'steps', 'cases'] as const

/** The old files' text, each absent when the repository doesn't have it. */
export interface OldSettingsFiles {
  qa?: string
  recon?: string
  stubs?: string
  policy?: string
  traffic?: string
  conditions?: string
}

export interface NeatJsonConversion {
  /** The new file, valid against NeatJsonSchema. */
  neatJson: NeatJson
  /** The new file as written: two-space JSON and a trailing newline. */
  text: string
  /** The old files whose settings went into it. */
  carried: string[]
  /** What couldn't be carried: `<file>: <key path>: <problem>`, never a value. */
  problems: string[]
  /** Text NEAT stores instead of the file (ADR-333 decision 2), passed on untouched. */
  stored: { traffic?: string; conditions?: string }
}

function parseJsonFile<T>(label: string, text: string, schema: ZodType<T, ZodTypeDef, unknown>): { ok: true; value: T } | { ok: false; reason: string } {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, reason: `${label}: not valid JSON` }
  }
  const result = schema.safeParse(raw)
  return result.success ? { ok: true, value: result.data } : { ok: false, reason: schemaReason(label, result.error.issues[0]!) }
}

export function convertToNeatJson(files: OldSettingsFiles): NeatJsonConversion {
  const out: NeatJson = { version: 1 }
  const carried: string[] = []
  const problems: string[] = []

  if (files.qa !== undefined) {
    const read = parseJsonFile(QA_CONFIG_PATH, files.qa, QaConfigSchema)
    if (!read.ok) {
      problems.push(read.reason)
    } else {
      for (const key of QA_KEYS) {
        if (read.value[key] !== undefined) Object.assign(out, { [key]: read.value[key] })
      }
      // qa.json lets unknown top-level keys through; neat.json doesn't, so each is named and left out.
      for (const key of Object.keys(read.value)) {
        if (!(QA_KEYS as readonly string[]).includes(key)) problems.push(`${QA_CONFIG_PATH}: ${key}: not a neat.json key, left out`)
      }
      carried.push(QA_CONFIG_PATH)
    }
  }

  if (files.stubs !== undefined) {
    const read = parseJsonFile(STUBS_PATH, files.stubs, StubsFileSchema)
    if (!read.ok) {
      problems.push(read.reason)
    } else {
      if (read.value.fixtures.length > 0) out.stubs = read.value.fixtures
      carried.push(STUBS_PATH)
    }
  }

  if (files.recon !== undefined) {
    const read = parseReconSuite(files.recon)
    if (!read.ok) {
      problems.push(read.reason)
    } else {
      const { version: _version, flows, ...recon } = read.suite
      if (flows && Object.keys(flows).length > 0) out.journeys = flows
      if (Object.keys(recon).length > 0) out.recon = recon
      carried.push(RECON_LABEL)
    }
  }

  if (files.policy !== undefined) {
    const read = parseJsonFile(POLICY_LABEL, files.policy, PolicyFileSchema)
    if (!read.ok) {
      problems.push(read.reason)
    } else {
      if (read.value.policies.length > 0) out.policies = read.value.policies
      carried.push(POLICY_LABEL)
    }
  }

  // Every part was validated by its own file's schema, which neat.json reuses, so this holds. A
  // failure here is a bug in the converter, not in the repository.
  const neatJson = NeatJsonSchema.parse(out)
  const stored: NeatJsonConversion['stored'] = {
    ...(files.traffic !== undefined ? { traffic: files.traffic } : {}),
    ...(files.conditions !== undefined ? { conditions: files.conditions } : {}),
  }
  return { neatJson, text: `${JSON.stringify(neatJson, null, 2)}\n`, carried, problems, stored }
}
