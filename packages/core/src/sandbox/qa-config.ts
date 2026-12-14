import { QaConfigSchema, type QaConfig } from '@neat.is/types'
import { readRepoJson } from './repo-json.js'

// The repo's own QA file, `.neat/qa.json` (#1777). It is how a repo tells the sandbox what
// NEAT cannot read from the code: how the app starts, where it listens, when it is ready,
// and the steps to run against it. Every field is optional; what is missing falls back to
// what the checkout itself declares.

export const QA_CONFIG_PATH = '.neat/qa.json'

export {
  CASES_LIMIT,
  QaCaseSchema,
  QaConfigSchema,
  QaStepSchema,
  STEPS_LIMIT,
  type CaseEffect,
  type CaseFault,
  type QaCase,
  type QaConfig,
  type QaStep,
} from '@neat.is/types'

export type QaConfigResult = { ok: true; config: QaConfig } | { ok: false; reason: string }

/** Read the QA file from a checkout. A missing file is an empty config; a malformed one is an error. */
export async function readQaConfig(dir: string): Promise<QaConfigResult> {
  const read = await readRepoJson(dir, QA_CONFIG_PATH, QaConfigSchema)
  if (!read.found) return { ok: true, config: {} }
  return read.ok ? { ok: true, config: read.value } : { ok: false, reason: read.reason }
}
