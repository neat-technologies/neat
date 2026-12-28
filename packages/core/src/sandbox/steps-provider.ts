import type { GateUnknownReason } from '@neat.is/types'
import { emptyPass, providerStatus, type GateConditionProvider, type GateProviderResult, type ProviderStatus } from '../gate-providers.js'
import { bootFailureReason, sendAll, withSandboxedApp, type AppRequest, type AppResponse, type BootFailure } from './app.js'
import { DEFAULT_LIMITS, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { QaStepSchema, readQaConfig, STEPS_LIMIT, type QaStep } from './qa-config.js'
import { planQaSteps, type DeniedStep } from './flow-steps.js'
import { composeFileOf, withComposeTopology, withWhy } from './compose-run.js'
import { currentSettingsRun } from './settings-run.js'

// The gate's `steps` condition (#1777): run the QA steps a repo or its agent declared against
// the head checkout's app in the sandbox, and report pass or fail for each one.
//
// Steps come from `.neat/qa.json` in the base checkout and in the head checkout, and from the
// caller, which is how an agent hands them over without committing a file. Base's steps always
// run, so a change can add steps and cannot drop or loosen one that was already there. On the
// change that first adds the file, base has none and head's steps are the ones that run.
//
// Each step is one request and what a passing answer looks like. They run in order against one
// running app: base's, then head's, then the caller's. Response bodies are checked inside the
// sandbox and never copied into the verdict.

export interface SandboxStepsOptions {
  exec?: Exec
  limits?: Partial<SandboxLimits>
  installScripts?: boolean
  // Steps supplied by the caller. They are run after the checkouts' own steps, never instead.
  steps?: unknown
  // Accepted Recon flows (the resolved `flows.add`) and, on a run that has one, D4's selection
  // (recon-flows.md section 5). A step named `flow:<id> n/k ...` runs only when its flow is
  // selected; with no selection every accepted flow runs. Absent: no flow is accepted, so a
  // step using the reserved prefix makes the QA file malformed.
  flows?: { accepted: readonly string[]; selected?: readonly string[]; skip?: readonly string[] }
  // Base's deny words (`suiteDenyWords`), added to core's list. Every GET or HEAD step is judged
  // against the list at run time, committed flow steps included (recon-flows.md section 5).
  denyWords?: readonly string[]
}

export type StepSource = 'base' | 'head' | 'caller'

export interface StepResult {
  name: string
  // Where the step was declared.
  from: StepSource
  status: 'pass' | 'fail'
  // The HTTP status the app answered with, or null when it did not answer.
  httpStatus: number | null
  // Why the step failed. Absent on a pass.
  reason?: string
  // What the same step did on base, on a failed step of a run that asked base (section 11).
  onBase?: 'pass' | 'fail'
}

export interface SandboxStepsEvidence {
  outcome: 'passed' | 'failed' | 'no-steps' | 'no-selected-flows' | 'all-denied' | 'bad-steps' | 'calls-failed' | 'base-not-bootable' | 'base-calls-failed' | BootFailure
  steps: StepResult[]
  bootMs: number | null
  // Why base could not be booted, when that is the outcome.
  baseFailure?: BootFailure
  // The accepted flows this run walked, and those selection left out. Absent with none accepted.
  flows?: { ran: string[]; skipped: string[] }
  // Flows and steps base's deny list or `flows.skip` left out at run time (recon-flows.md section 5). Absent with none.
  denied?: DeniedStep[]
  // On a compose topology: steps whose target couldn't be judged (a service that isn't in the
  // topology, runs only under a profile, or isn't ready). Absent with none.
  unjudged?: Array<{ name: string; service: string }>
}

/** A QA step's (or a case's, or a Recon finding's) request as the driver sends it: JSON for a non-string body. One owner, shared with `cases` and `recon-repro`, so a case and a finding are sent exactly as a step is. */
export function toRequest(step: Pick<QaStep, 'request' | 'expect'>): AppRequest {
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
export function gradeStep(step: QaStep, response: AppResponse, from: StepSource = 'head'): StepResult {
  const base = { name: step.name, from, httpStatus: response.status }
  if (response.status === null) return { ...base, status: 'fail', reason: 'the app did not answer' }
  const wanted = step.expect?.status
  const classes = step.expect?.class
  if (classes !== undefined) {
    const seen = `${Math.floor(response.status / 100)}xx`
    if (!(classes as readonly string[]).includes(seen)) {
      return { ...base, status: 'fail', reason: `answered ${response.status}, expected ${classes.join(' or ')}` }
    }
  } else if (wanted === undefined) {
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
  // Every unknown carries a reason (no-regression-gate.md section 5, ADR-315): its outcome's, unless a
  // more precise one is spread over it.
  const result = (
    status: ProviderStatus,
    detail: string,
    evidence: SandboxStepsEvidence,
  ): GateProviderResult => ({
    name: 'steps',
    ...providerStatus(status),
    detail,
    evidence,
    ...(status === 'unknown' ? { reason: stepsUnknownReason(evidence.outcome) } : {}),
  })

  return {
    name: 'steps',
    required: true,
    section: 'sandbox',
    async run(ctx) {
      const notes = new Set<string>()
      const out = await (async (): Promise<GateProviderResult> => {
        const none = { steps: [], bootMs: null }
        const sourced: Array<{ step: QaStep; from: StepSource }> = []
        const seen = new Set<string>()
        const add = (list: QaStep[], from: StepSource): void => {
          for (const step of list) {
            // A step head kept exactly as base had it runs once.
            const key = JSON.stringify(step)
            if (seen.has(key)) continue
            seen.add(key)
            sourced.push({ step, from })
          }
        }
        for (const from of ['base', 'head'] as const) {
          const qa = await readQaConfig(from === 'base' ? ctx.baseDir : ctx.headDir)
          if (!qa.ok) return result('unknown', `${qa.reason} (${from})`, { ...none, outcome: 'bad-qa-config' })
          add(qa.config.steps ?? [], from)
        }
        if (options.steps !== undefined) {
          const parsed = QaStepSchema.array().max(STEPS_LIMIT).safeParse(options.steps)
          if (!parsed.success) {
            return result('unknown', 'the supplied steps do not match the expected shape', { ...none, outcome: 'bad-steps' })
          }
          add(parsed.data, 'caller')
        }
        const plan = planQaSteps(sourced, options.flows ?? { accepted: [] }, options.denyWords)
        if (!plan.ok) return result('unknown', `.neat/qa.json: ${plan.reason}`, { ...none, outcome: 'bad-qa-config' })
        const flowsRun = {
          ...((options.flows?.accepted.length ?? 0) > 0 ? { flows: { ran: plan.ranFlows, skipped: plan.skippedFlows } } : {}),
          ...(plan.denied.length > 0 ? { denied: plan.denied } : {}),
        }
        const toRun = plan.run
        if (toRun.length === 0 && plan.denied.length > 0 && plan.skippedFlows.length === 0) {
          // Every step that would run is a destructive GET under base's deny list, or in its flows.skip. Nothing to walk
          // is not a failure (sandbox-qa.md section 5), so it passes and says so.
          // `total` counts steps, a flow's every step included, so it reads in the same unit as `covered`.
          const total = plan.denied.reduce((n, d) => n + d.steps, 0)
          const bySuite = plan.denied.filter((d) => d.reason === 'suite-skip').length
          const why = bySuite === 0 ? 'as destructive GETs under the deny list' : bySuite === plan.denied.length ? "by the suite's flows.skip" : "by the deny list or the suite's flows.skip"
          const note = `${total} step${total === 1 ? '' : 's'} skipped ${why}, none left to run`
          return emptyPass('steps', note, { note, covered: 0, total, empty: 'nothing-to-check' }, { evidence: { ...none, outcome: 'all-denied', ...flowsRun } })
        }
        if (toRun.length === 0 && plan.skippedFlows.length > 0) {
          // Steps were declared, but every one belongs to a flow this change's selection left out.
          // Nothing to walk is not a failure (sandbox-qa.md section 5), so it passes and says so.
          const note = 'no accepted flow in this change\'s selection'
          return emptyPass('steps', note, { note, covered: 0, total: plan.skippedFlows.length, empty: 'nothing-to-check' }, {
            evidence: { ...none, outcome: 'no-selected-flows', ...flowsRun },
          })
        }
        const steps = toRun.map((s) => s.step)
        if (steps.length === 0) {
          return result('unknown', 'no QA steps were declared, so there was nothing to run', { ...none, outcome: 'no-steps' })
        }

        // A compose topology (sandbox-qa.md section 5): each step goes to its service, else the root.
        const compose = await composeFileOf(ctx.headDir)
        if (compose) {
          const ran = await withComposeTopology(exec, ctx.headDir, compose, async (topology) => {
            const graded: StepResult[] = []
            const unjudged: Array<{ name: string; service: string; reason?: GateUnknownReason; detail: string; mayBeWhy?: string }> = []
            for (const { step, from } of toRun) {
              const target = topology.target(step.service)
              if (!target.ok) {
                unjudged.push({ name: step.name, service: target.service, ...(target.reason ? { reason: target.reason } : {}), detail: target.detail, ...(target.mayBeWhy ? { mayBeWhy: target.mayBeWhy } : {}) })
                continue
              }
              graded.push(gradeStep(step, (await target.send(toRequest(step))) ?? { status: null, contains: null }, from))
            }
            return { graded, unjudged }
          })
          for (const n of ran.notes) notes.add(n)
          if (!ran.ok) {
            return { ...result('unknown', `the compose topology could not be booted: ${ran.detail}`, { ...none, outcome: 'not-ready' }), ...(ran.reason ? { reason: ran.reason } : {}) }
          }
          const { graded, unjudged } = ran.value
          const evidence = { steps: graded, bootMs: null, ...flowsRun, ...(unjudged.length > 0 ? { unjudged: unjudged.map(({ name, service }) => ({ name, service })) } : {}) }
          const failed = graded.filter((s) => s.status === 'fail')
          const noun = steps.length === 1 ? 'step' : 'steps'
          // A fail anywhere still fails; a step that can't be judged never passes (section 5).
          if (failed.length > 0) {
            return result('fail', `${failed.length} of ${steps.length} QA ${noun} failed in the sandbox: ${failed[0]!.name}`, { ...evidence, outcome: 'failed' })
          }
          if (unjudged.length > 0) {
            const first = unjudged[0]!
            const mayBeWhy = unjudged.find((u) => u.mayBeWhy)?.mayBeWhy
            return withWhy({
              ...result('unknown', `${unjudged.length} QA ${unjudged.length === 1 ? 'step' : 'steps'} couldn't be judged: ${first.name}: ${first.detail}`, { ...evidence, outcome: 'not-ready' }),
              // compose-run names whose each unjudged step is; with none, NEAT's runner couldn't place it.
              reason: first.reason ?? 'sandbox-unavailable',
            }, mayBeWhy)
          }
          return result('judged', `ran ${steps.length} QA ${noun} in the sandbox, all passed`, { ...evidence, outcome: 'passed' })
        }

        const requests = steps.map(toRequest)
        const ran = await withSandboxedApp(
          ctx.headDir,
          { exec, limits, installScripts: options.installScripts },
          async (app) => ({ responses: await sendAll(app, requests), bootMs: app.bootMs }),
        )
        for (const n of ran.notes) notes.add(n)
        if (!ran.ok) {
          return result('unknown', `the app could not be booted in the sandbox: ${ran.detail}`, { ...none, outcome: ran.failure })
        }
        const { responses, bootMs } = ran.value
        if (responses === null) {
          return result('unknown', 'the app booted, but the steps could not be run', { ...none, bootMs, outcome: 'calls-failed' })
        }
        const graded = toRun.map(({ step, from }, i) => gradeStep(step, responses[i] ?? { status: null, contains: null }, from))
        const failed = graded.filter((step) => step.status === 'fail')
        const noun = steps.length === 1 ? 'step' : 'steps'
        if (failed.length === 0) {
          return result('judged', `ran ${steps.length} QA ${noun} in the sandbox, all passed`, { steps: graded, bootMs, outcome: 'passed', ...flowsRun })
        }
        const fails = `${failed.length} of ${steps.length} QA ${noun} failed in the sandbox: ${failed[0]!.name}`
        const evidence = { steps: graded, bootMs, ...flowsRun }
        // With example settings and an empty database, base is asked the same steps: one that needs a row
        // fails there too, and says nothing about the change (section 11).
        const way = currentSettingsRun()
        if (!way || way.alone) return result('fail', fails, { ...evidence, outcome: 'failed' })
        const asked = await withSandboxedApp(ctx.baseDir, { exec, limits, installScripts: options.installScripts }, (app) => sendAll(app, requests))
        for (const n of asked.notes) notes.add(n)
        if (!asked.ok) {
          return { ...result('unknown', `${fails}, and base could not be booted to compare`, { ...evidence, outcome: 'base-not-bootable', baseFailure: asked.failure }), reason: bootFailureReason(asked.failure) } as GateProviderResult
        }
        const answers = asked.value
        if (answers === null) return result('unknown', `${fails}, and the steps could not be run on base`, { ...evidence, outcome: 'base-calls-failed' })
        const compared = graded.map((s, i): StepResult => (s.status === 'pass' ? s : { ...s, onBase: gradeStep(toRun[i]!.step, answers[i] ?? { status: null, contains: null }).status }))
        const newly = compared.filter((s) => s.onBase === 'pass')
        way.onBase = newly.length > 0 ? 'passed' : 'failed'
        const both = failed.length - newly.length
        return result('fail', newly.length === 0 ? fails : `${newly.length} of ${steps.length} QA ${noun} failed in the sandbox and passed on base: ${newly[0]!.name}${both > 0 ? `; ${both} more ${both === 1 ? 'fails' : 'fail'} on base too` : ''}`, { ...evidence, steps: compared, outcome: 'failed' })
      })()
      // Whatever the outcome, the report says what it couldn't do (a Dockerfile built
      // without stage labels).
      return notes.size === 0 ? out : { ...out, detail: `${out.detail}; ${[...notes].join('; ')}` }
    },
  }
}

/** The reason a steps outcome carries when it leaves the check unknown (neat#2238). */
export function stepsUnknownReason(outcome: SandboxStepsEvidence['outcome']): GateUnknownReason {
  switch (outcome) {
    // The steps runner and its driver are NEAT's.
    case 'calls-failed':
    case 'base-calls-failed':
      return 'sandbox-unavailable'
    // What the repo declared couldn't be run as declared.
    case 'bad-steps':
    case 'no-steps':
    case 'no-selected-flows':
    case 'all-denied':
    case 'passed':
    case 'failed':
    case 'base-not-bootable':
      return 'no-runtime-plan'
    default:
      return bootFailureReason(outcome)
  }
}
