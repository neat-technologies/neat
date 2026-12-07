import { promises as fs } from 'node:fs'
import path from 'node:path'
import { QaConfigSchema, type QaConfig } from '@neat.is/types'

// The repo's own QA file, `.neat/qa.json` (#1777). It is how a repo tells the sandbox what
// NEAT cannot read from the code: how the app starts, where it listens, when it is ready,
// and the steps to run against it. Every field is optional; what is missing falls back to
// what the checkout itself declares.

export const QA_CONFIG_PATH = '.neat/qa.json'

export { QaConfigSchema, QaStepSchema, STEPS_LIMIT, type QaConfig, type QaStep } from '@neat.is/types'

export type QaConfigResult = { ok: true; config: QaConfig } | { ok: false; reason: string }

/** Read the QA file from a checkout. A missing file is an empty config; a malformed one is an error. */
export async function readQaConfig(dir: string): Promise<QaConfigResult> {
  let raw: string
  try {
    raw = await fs.readFile(path.join(dir, QA_CONFIG_PATH), 'utf8')
  } catch {
    return { ok: true, config: {} }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, reason: `${QA_CONFIG_PATH} is not valid JSON` }
  }
  const result = QaConfigSchema.safeParse(parsed)
  if (!result.success) return { ok: false, reason: `${QA_CONFIG_PATH} does not match the expected shape` }
  return { ok: true, config: result.data }
}
