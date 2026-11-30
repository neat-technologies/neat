import { promises as fs } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

// The repo's own QA file, `.neat/qa.json` (#1777). It is how a repo tells the sandbox what
// NEAT cannot read from the code: how the app starts, where it listens, when it is ready.
// Every field is optional; what is missing falls back to what the checkout itself declares.

export const QA_CONFIG_PATH = '.neat/qa.json'

const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)

export const QaConfigSchema = z
  .object({
    app: z
      .object({
        // Run through `sh -c` in the app's container.
        start: z.string().min(1).optional(),
        port: z.number().int().min(1).max(65535).optional(),
        ready: z
          .object({
            // The app counts as booted once this path answers with any HTTP status.
            path: z.string().startsWith('/').optional(),
            timeoutSeconds: z.number().int().min(1).max(600).optional(),
          })
          .strict()
          .optional(),
        // Literal values for the app's container. The host's environment is never passed in.
        env: z.record(EnvName, z.string()).optional(),
      })
      .strict()
      .optional(),
  })
  .passthrough()

export type QaConfig = z.infer<typeof QaConfigSchema>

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
