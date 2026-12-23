// The files a repo keeps for the sandboxed gate checks (ADR-286,
// docs/contracts/sandbox-qa.md): `.neat/qa.json`, which tells the sandbox how the app
// starts and which QA steps to run against it, and `.neat/traffic.json`, real requests
// the app has served, kept so the gate can send them again. `.neat/stubs.json` (Recon, neat#1987)
// holds the stub's fixtures for external hosts.

import { z } from 'zod'

const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)

const HttpStatus = z.number().int().min(100).max(599)
const BODY_LIMIT = 8000
export const STEPS_LIMIT = 100

// A hostname as a network alias carries it: labels of letters, digits and hyphens, no scheme,
// port or path.
export const StubHostSchema = z
  .string()
  .max(253)
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/)

// A request to the sandboxed app and what a passing answer looks like: the shape a QA step and a
// Recon case share (sandbox-qa.md §4), so the two never diverge.
export const QaRequestSchema = z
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
  .strict()

/** A status class a step can expect (recon-flows.md section 4). */
export const StatusClassSchema = z.enum(['2xx', '3xx', '4xx', '5xx'])
export type StatusClass = z.infer<typeof StatusClassSchema>

export const QaExpectSchema = z
  .object({
    // One status or a list of them. Without it (and without `class`), any status below 400 passes.
    status: z.union([HttpStatus, z.array(HttpStatus).min(1)]).optional(),
    // The status classes that pass (recon-flows.md section 4). Used instead of `status`, never with it.
    class: z.array(StatusClassSchema).min(1).optional(),
    bodyContains: z.string().min(1).max(1000).optional(),
  })
  .strict()
  .refine((e) => e.status === undefined || e.class === undefined, { message: 'expect.class is used instead of expect.status, never with it', path: ['class'] })

// A GET or HEAD carries no body, and a body is limited to BODY_LIMIT characters.
function checkRequestBody(request: z.infer<typeof QaRequestSchema>, ctx: z.RefinementCtx): void {
  const { method = 'GET', body } = request
  if (body === undefined) return
  if (['GET', 'HEAD'].includes(method.toUpperCase())) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['request', 'body'], message: 'a GET or HEAD request cannot carry a body' })
  }
  if ((typeof body === 'string' ? body : JSON.stringify(body)).length > BODY_LIMIT) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['request', 'body'], message: `a request body is limited to ${BODY_LIMIT} characters` })
  }
}

// One QA step: a request to the sandboxed app and what a passing answer looks like. Steps run
// in order against one running app, so a later step can read what an earlier one wrote.
export const QaStepSchema = z
  .object({
    name: z.string().min(1).max(100),
    // A compose service name (sandbox-qa.md §4): on a compose topology the step goes to it, else
    // to the root service. Ignored without a compose file.
    service: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/).max(63).optional(),
    request: QaRequestSchema,
    expect: QaExpectSchema.optional(),
  })
  .strict()
  .superRefine((step, ctx) => checkRequestBody(step.request, ctx))

export type QaStep = z.infer<typeof QaStepSchema>

// A Recon case (sandbox-qa.md §4 and §9, neat#1987): one request with a step's shape, the faults
// the stub injects while it runs, and the side effects that must hold afterwards. Read from base
// and head the way steps are.
export const CASES_LIMIT = 100

const FaultKindSchema = z.enum(['429', '500', '401', 'timeout', 'slow-once', 'observed'])
// A path template, `{name}` for a segment, as in `.neat/stubs.json`. No query string.
const StubPathSchema = z
  .string()
  .startsWith('/')
  .refine((p) => !p.includes('?') && !p.includes('#'), 'a path template carries no query string or fragment')
const MethodSchema = z.string().regex(/^[A-Za-z]+$/)

export const CaseFaultSchema = z
  .object({
    host: StubHostSchema,
    // Optional narrowing: without them, every request to the host gets the fault.
    method: MethodSchema.optional(),
    path: StubPathSchema.optional(),
    fault: FaultKindSchema,
  })
  .strict()

export const CaseEffectSchema = z
  .object({
    host: StubHostSchema,
    method: MethodSchema,
    path: StubPathSchema,
    exactly: z.number().int().min(0).optional(),
    atMost: z.number().int().min(0).optional(),
    recipients: z
      .object({
        // Request-body fields that name a recipient, as dotted paths: `to`, `message.to`.
        fields: z.array(z.string().regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/)).min(1).max(10),
        distinct: z.number().int().min(0).optional(),
        // Compared as salted hashes inside the run; never written to a verdict (sandbox-qa.md §2).
        values: z.array(z.string().min(1).max(320)).min(1).max(100).optional(),
      })
      .strict()
      .refine((r) => r.distinct !== undefined || r.values !== undefined, 'recipients needs distinct or values')
      .optional(),
  })
  .strict()
  .superRefine((e, ctx) => {
    if (e.exactly !== undefined && e.atMost !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'an effect has exactly or atMost, not both' })
    }
    if (e.exactly === undefined && e.atMost === undefined && e.recipients === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'an effect needs a count or recipients' })
    }
  })

// How many rows a case writes to a table of the run's seeded Postgres (sandbox-qa.md §9, neat-infra#488):
// inserted or updated while the case ran, and still there. The name is matched as Postgres stores it.
export const CaseRowsSchema = z
  .object({
    table: z.string().max(127).regex(/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?$/),
    exactly: z.number().int().min(0).optional(),
    atMost: z.number().int().min(0).optional(),
  })
  .strict()
  .refine((r) => (r.exactly === undefined) !== (r.atMost === undefined), 'a rows entry has exactly or atMost, one of them')

export const QaCaseSchema = z
  .object({
    name: z.string().min(1).max(100),
    // A compose service name. Without it, the case goes to the root app.
    service: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/).max(63).optional(),
    // Compose profiles to boot for this case (sandbox-qa.md §7).
    profiles: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/).max(63)).min(1).max(10).optional(),
    request: QaRequestSchema.optional(),
    // An n8n workflow case (sandbox-qa.md section 10): the workflow's key, run once with
    // `n8n execute`, in place of a request. It has no `expect`; its run is the outcome.
    workflow: z.string().min(1).max(300).optional(),
    expect: QaExpectSchema.optional(),
    faults: z.array(CaseFaultSchema).max(10).optional(),
    effects: z.array(CaseEffectSchema).max(20).optional(),
    rows: z.array(CaseRowsSchema).min(1).max(20).optional(),
  })
  .strict()
  .superRefine((c, ctx) => {
    if ((c.request === undefined) === (c.workflow === undefined)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'a case has a request or a workflow, exactly one' })
    }
    if (c.workflow !== undefined && (c.expect !== undefined || c.service !== undefined || c.profiles !== undefined)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'a workflow case has no expect, service or profiles' })
    }
    if (c.request) checkRequestBody(c.request, ctx)
  })

export type QaCase = z.infer<typeof QaCaseSchema>
export type CaseFault = z.infer<typeof CaseFaultSchema>
export type CaseEffect = z.infer<typeof CaseEffectSchema>
export type CaseRows = z.infer<typeof CaseRowsSchema>

/** The most services `tests.services` may name. */
export const TEST_SERVICES_LIMIT = 20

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
    // What the repo's own tests need beside them (sandbox-qa.md section 5, neat-infra#491).
    tests: z
      .object({
        // Compose service names. They and what they depend on are booted on the tests' network.
        services: z.array(z.string().min(1).max(100)).min(1).max(TEST_SERVICES_LIMIT),
        // Literal values for the test container, such as the URL of a service it reaches by name.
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
    cases: z.array(QaCaseSchema).max(CASES_LIMIT).optional(),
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

// `.neat/stubs.json` (sandbox-qa.md §8, neat#1987): fixtures the repo commits for the stub that
// stands in for external hosts on a Recon run. A request matching a fixture gets its status and
// body; anything else gets 200 and `{}`. Read from the base checkout only, so a change can't hand
// itself an easier stub.
export const STUB_FIXTURES_LIMIT = 200

export const StubFixtureSchema = z
  .object({
    host: StubHostSchema,
    method: z.string().regex(/^[A-Za-z]+$/),
    // A path template, `{name}` for a segment: `/v1/items/{id}`. No query string.
    path: z
      .string()
      .startsWith('/')
      .refine((p) => !p.includes('?') && !p.includes('#'), 'a fixture path carries no query string or fragment'),
    status: HttpStatus,
    // A string is served as it is. Anything else is served as JSON.
    body: z.unknown().optional(),
  })
  .strict()
  .superRefine((fixture, ctx) => {
    const { body } = fixture
    if (body !== undefined && (typeof body === 'string' ? body : JSON.stringify(body)).length > BODY_LIMIT) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `a fixture body is limited to ${BODY_LIMIT} characters` })
    }
  })

export type StubFixture = z.infer<typeof StubFixtureSchema>

/** The key two fixtures may not share: host and method compared case-insensitively, then the path. */
export function stubFixtureKey(f: Pick<StubFixture, 'host' | 'method' | 'path'>): string {
  return `${f.host.toLowerCase()} ${f.method.toUpperCase()} ${f.path}`
}

export const StubsFileSchema = z
  .object({ fixtures: z.array(StubFixtureSchema).max(STUB_FIXTURES_LIMIT) })
  .strict()
  .superRefine((file, ctx) => {
    const seen = new Set<string>()
    file.fixtures.forEach((f, i) => {
      const key = stubFixtureKey(f)
      if (seen.has(key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['fixtures', i], message: `two fixtures for ${key}` })
      seen.add(key)
    })
  })

export type StubsFile = z.infer<typeof StubsFileSchema>
