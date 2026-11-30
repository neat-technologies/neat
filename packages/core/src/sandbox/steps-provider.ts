import type { GateConditionProvider, GateProviderResult } from '../gate-providers.js'
import { withSandboxedApp, type AppRequest, type AppResponse, type BootFailure } from './app.js'
import { DEFAULT_LIMITS, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { QaStepSchema, readQaConfig, STEPS_LIMIT, type QaStep } from './qa-config.js'

// The gate's `steps` condition (#1777): run the QA steps a repo or its agent declared against
// the head checkout's app in the sandbox, and report pass or fail for each one.
//
// Steps come from `.neat/qa.json` in the head checkout, or from the caller, which is how an
// agent hands them over without committing a file. Each step is one request and what a passing
// answer looks like. They run in order against one running app. Response bodies are checked
// inside the sandbox and never copied into the verdict.

export interface SandboxStepsOptions {
  exec?: Exec
  limits?: Partial<SandboxLimits>
  installScripts?: boolean
  // Steps supplied by the caller. When given, they are run instead of the file's steps.
  steps?: unknown
}

export interface StepResult {
  name: string
  status: 'pass' | 'fail'
  // The HTTP status the app answered with, or null when it did not answer.
  httpStatus: number | null
  // Why the step failed. Absent on a pass.
  reason?: string
}

export interface SandboxStepsEvidence {
  outcome: 'passed' | 'failed' | 'no-steps' | 'bad-steps' | 'calls-failed' | BootFailure
  steps: StepResult[]
  bootMs: number | null
}

// Steps go to the request container a few at a time, so one call's arguments stay small.
const BATCH = 10

function toRequest(step: QaStep): AppRequest {
  const { method = 'GET', path, headers, body } = step.request
  const request: AppRequest = { method: method.toUpperCase(), path }
  if (body !== undefined) {
    const isText = typeof body === 'string'
    const named = Object.keys(headers ?? {}).some((h) => h.toLowerCase() === 'content-type')
    request.body = isText ? body : JSON.stringify(body)
    request.headers = isText || named ? headers : { 'content-type': 'application/json', ...headers }
  } else if (headers) {
    request.headers = headers
  }
  if (step.expect?.bodyContains !== undefined) request.contains = step.expect.bodyContains
  return request
}

/** Grade one step's answer against what the step expects. */
export function gradeStep(step: QaStep, response: AppResponse): StepResult {
  const base = { name: step.name, httpStatus: response.status }
  if (response.status === null) return { ...base, status: 'fail', reason: 'the app did not answer' }
  const wanted = step.expect?.status
  if (wanted === undefined) {
    if (response.status >= 400) return { ...base, status: 'fail', reason: `answered ${response.status}, expected a status below 400` }
  } else {
    const allowed = Array.isArray(wanted) ? wanted : [wanted]
    if (!allowed.includes(response.status)) {
      return { ...base, status: 'fail', reason: `answered ${response.status}, expected ${allowed.join(' or ')}` }
    }
  }
  if (step.expect?.bodyContains !== undefined && response.contains !== true) {
    return { ...base, status: 'fail', reason: 'the response body did not contain the expected text' }
  }
  return { ...base, status: 'pass' }
}

export function sandboxStepsProvider(options: SandboxStepsOptions = {}): GateConditionProvider {
  const exec = options.exec ?? spawnExec
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...options.limits }
  const result = (
    status: GateProviderResult['status'],
    detail: string,
    evidence: SandboxStepsEvidence,
  ): GateProviderResult => ({ name: 'steps', status, detail, evidence })

  return {
    name: 'steps',
    required: true,
    section: 'sandbox',
    async run(ctx) {
      const none = { steps: [], bootMs: null }
      let steps: QaStep[]
      if (options.steps !== undefined) {
        const parsed = QaStepSchema.array().max(STEPS_LIMIT).safeParse(options.steps)
        if (!parsed.success) {
          return result('unknown', 'the supplied steps do not match the expected shape', { ...none, outcome: 'bad-steps' })
        }
        steps = parsed.data
      } else {
        const qa = await readQaConfig(ctx.headDir)
        if (!qa.ok) return result('unknown', qa.reason, { ...none, outcome: 'bad-qa-config' })
        steps = qa.config.steps ?? []
      }
      if (steps.length === 0) {
        return result('unknown', 'no QA steps were declared, so there was nothing to run', { ...none, outcome: 'no-steps' })
      }

      const requests = steps.map(toRequest)
      const ran = await withSandboxedApp(
        ctx.headDir,
        { exec, limits, installScripts: options.installScripts },
        async (app) => {
          const responses: AppResponse[] = []
          for (let i = 0; i < requests.length; i += BATCH) {
            const batch = await app.send(requests.slice(i, i + BATCH))
            if (batch === null) return { responses: null, bootMs: app.bootMs }
            responses.push(...batch)
          }
          return { responses, bootMs: app.bootMs }
        },
      )
      if (!ran.ok) {
        return result('unknown', `the app could not be booted in the sandbox: ${ran.detail}`, { ...none, outcome: ran.failure })
      }
      const { responses, bootMs } = ran.value
      if (responses === null) {
        return result('unknown', 'the app booted, but the steps could not be run', { ...none, bootMs, outcome: 'calls-failed' })
      }
      const graded = steps.map((step, i) => gradeStep(step, responses[i] ?? { status: null, contains: null }))
      const failed = graded.filter((step) => step.status === 'fail')
      const noun = steps.length === 1 ? 'step' : 'steps'
      if (failed.length === 0) {
        return result('pass', `ran ${steps.length} QA ${noun} in the sandbox, all passed`, { steps: graded, bootMs, outcome: 'passed' })
      }
      return result('fail', `${failed.length} of ${steps.length} QA ${noun} failed in the sandbox: ${failed[0]!.name}`, {
        steps: graded,
        bootMs,
        outcome: 'failed',
      })
    },
  }
}
