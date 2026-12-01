// The two files a repo keeps for the sandboxed gate checks (ADR-286,
// docs/contracts/sandbox-qa.md): `.neat/qa.json`, which tells the sandbox how the app
// starts and which QA steps to run against it, and `.neat/traffic.json`, real requests
// the app has served, kept so the gate can send them again.

import { z } from 'zod'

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

export const TRAFFIC_LIMIT = 500

export const RecordedRequestSchema = z
  .object({
    method: z
      .string()
      .regex(/^[A-Za-z]+$/)
      .optional(),
    path: z.string().startsWith('/'),
    headers: z.record(z.string(), z.string()).optional(),
    // Sent as it was recorded.
    body: z.string().max(BODY_LIMIT).optional(),
    // The status seen when the request was recorded. Kept for the reader. The replay compares
    // head against base, both in the sandbox, and never against this.
    status: z.number().int().min(100).max(599).optional(),
  })
  .strict()

export type RecordedRequest = z.infer<typeof RecordedRequestSchema>

export const TrafficSchema = z.object({ requests: z.array(RecordedRequestSchema).max(TRAFFIC_LIMIT) }).strict()
