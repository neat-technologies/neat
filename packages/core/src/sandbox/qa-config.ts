import { promises as fs } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

// The repo's own QA file, `.neat/qa.json` (#1777). It is how a repo tells the sandbox what
// NEAT cannot read from the code: how the app starts, where it listens, when it is ready,
// and the steps to run against it. Every field is optional; what is missing falls back to
// what the checkout itself declares.

export const QA_CONFIG_PATH = '.neat/qa.json'

const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)

const HttpStatus = z.number().int().min(100).max(599)
const BODY_LIMIT = 8000
export const STEPS_LIMIT = 100

// One QA step: a request to the sandboxed app and what a passing answer looks like. Steps run
// in order against one running app, so a later step can read what an earlier one wrote.
export const QaStepSchema = z
  .object({
    name: z.string().min(1).max(100),
    request: z
      .object({
        // Any method is allowed here. The request only ever goes to the app in the sandbox.
        method: z
          .string()
          .regex(/^[A-Za-z]+$/)
          .optional(),
        path: z.string().startsWith('/'),
        headers: z.record(z.string(), z.string()).optional(),
        // A string is sent as it is. Anything else is sent as JSON.
        body: z.unknown().optional(),
      })
      .strict(),
    expect: z
      .object({
        // One status or a list of them. Without it, any status below 400 passes.
        status: z.union([HttpStatus, z.array(HttpStatus).min(1)]).optional(),
        bodyContains: z.string().min(1).max(1000).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((step, ctx) => {
    const { method = 'GET', body } = step.request
    if (body === undefined) return
    if (['GET', 'HEAD'].includes(method.toUpperCase())) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'a GET or HEAD step cannot carry a body' })
    }
    if ((typeof body === 'string' ? body : JSON.stringify(body)).length > BODY_LIMIT) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `a step body is limited to ${BODY_LIMIT} characters` })
    }
  })

export type QaStep = z.infer<typeof QaStepSchema>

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
    routes: z
      .object({
        // The HTTP methods the route calls may use. Without it, GET and HEAD only.
        methods: z.array(z.string().regex(/^[A-Za-z]+$/)).min(1).optional(),
      })
      .strict()
      .optional(),
    steps: z.array(QaStepSchema).max(STEPS_LIMIT).optional(),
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
