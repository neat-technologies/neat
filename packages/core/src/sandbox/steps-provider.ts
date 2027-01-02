import type { GateUnknownReason } from '@neat.is/types'
import { type AppAnswer, emptyPass, providerStatus, withNote, type GateConditionProvider, type GateProviderResult, type ProviderStatus } from '../gate-providers.js'
import { bootFailureReason, sendAll, withSandboxedApp, type AppRequest, type AppResponse, type BootFailure } from './app.js'
import { DEFAULT_LIMITS, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { namesAppStart, namesCompose, QaStepSchema, readQaConfig, STEPS_LIMIT, type QaStep } from './qa-config.js'
import { planQaSteps, type DeniedStep } from './flow-steps.js'
import { composeFileOf, withComposeTopology, withWhy } from './compose-run.js'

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
  // What base's app said to the same step, on a step that failed and was asked of base too.
  onBase?: 'pass' | 'fail'
}

export interface SandboxStepsEvidence {
  outcome: 'passed' | 'failed' | 'no-steps' | 'no-selected-flows' | 'all-denied' | 'bad-steps' | 'calls-failed' | 'base-not-bootable' | 'base-calls-failed' | 'failing-on-base' | BootFailure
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

/** What the app answered to requests the repository declares, once each answered as declared. */
export function declaredAnswers(list: ReadonlyArray<{ request: { method?: string; path: string } }>): AppAnswer[] {
  return list.map(({ request }) => ({ ran: true, method: (request.method ?? 'GET').toUpperCase(), path: request.path.split(/[?#]/)[0]! }))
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
        if (toRun.length === 0) {
          return result('unknown', 'no QA steps were declared, so there was nothing to run', { ...none, outcome: 'no-steps' })
        }

        const compose = await composeFileOf(ctx.headDir)
        const appStart = await namesAppStart(ctx.baseDir)
        // A compose topology (sandbox-qa.md section 5): each step goes to its service, else the root.
        const runOnCompose = async (compose: string, steps: PlannedStep[]): Promise<GateProviderResult> => {
          const ran = await withComposeTopology(exec, ctx.headDir, compose, async (topology) => {
            const graded: StepResult[] = []
            const unjudged: Array<{ name: string; service: string; reason?: GateUnknownReason; detail: string; mayBeWhy?: string }> = []
            for (const { step, from } of steps) {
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
          return { ...result('judged', `ran ${steps.length} QA ${noun} in the sandbox, all passed`, { ...evidence, outcome: 'passed' }), answers: declaredAnswers(steps.map((s) => s.step)) }
        }

        const runOnApp = async (steps: PlannedStep[]): Promise<GateProviderResult> => {
          const requests = steps.map((s) => toRequest(s.step))
          const say = (r: GateProviderResult): GateProviderResult => (compose ? withNote(r, WITHOUT_COMPOSE) : r)
          const ran = await withSandboxedApp(
            ctx.headDir,
            { exec, limits, installScripts: options.installScripts, configDir: ctx.baseDir },
            async (app) => ({ responses: await sendAll(app, requests), bootMs: app.bootMs }),
          )
          for (const n of ran.notes) notes.add(n)
          if (!ran.ok) {
            return say(result('unknown', `the app could not be booted in the sandbox: ${ran.detail}`, { ...none, outcome: ran.failure }))
          }
          const { responses, bootMs } = ran.value
          if (responses === null) {
            return result('unknown', 'the app booted, but the steps could not be run', { ...none, bootMs, outcome: 'calls-failed' })
          }
          const graded = steps.map(({ step, from }, i) => gradeStep(step, responses[i] ?? { status: null, contains: null }, from))
          const failed = graded.filter((step) => step.status === 'fail')
          const noun = steps.length === 1 ? 'step' : 'steps'
          if (failed.length === 0) {
            return { ...result('judged', `ran ${steps.length} QA ${noun} in the sandbox, all passed`, { steps: graded, bootMs, outcome: 'passed', ...flowsRun }), answers: declaredAnswers(steps.map((s) => s.step)) }
          }
          const fails = `${failed.length} of ${steps.length} QA ${noun} failed in the sandbox: ${failed[0]!.name}`
          const evidence = { steps: graded, bootMs, ...flowsRun }
          if (!compose) return result('fail', fails, { ...evidence, outcome: 'failed' })
          // An app started from `app.start` doesn't get what a compose file gives it, so base is asked too (section 5, neat#2548).
          const asked = await withSandboxedApp(
            ctx.baseDir,
            { exec, limits, installScripts: options.installScripts, configDir: ctx.baseDir },
            (app) => sendAll(app, requests),
          )
          for (const n of asked.notes) notes.add(n)
          if (!asked.ok) {
            return say({
              ...result('unknown', `${fails}, and base could not be booted to compare`, { ...evidence, outcome: 'base-not-bootable', baseFailure: asked.failure }),
              reason: bootFailureReason(asked.failure),
            } as GateProviderResult)
          }
          const answers = asked.value
          if (answers === null) return say(result('unknown', `${fails}, and the steps could not be run on base`, { ...evidence, outcome: 'base-calls-failed' }))
          const onBase = steps.map(({ step }, i) => gradeStep(step, answers[i] ?? { status: null, contains: null }))
          const compared = graded.map((s, i): StepResult => (s.status === 'pass' ? s : { ...s, onBase: onBase[i]!.status }))
          // Only the same failure on base takes a fail away.
          const newly = graded.filter((s, i) => s.status === 'fail' && (s.httpStatus !== onBase[i]!.httpStatus || s.reason !== onBase[i]!.reason))
          if (newly.length === 0) {
            const [it, fail] = failed.length === 1 ? ['it', 'it fails'] : ['them', 'they fail']
            return say(result('unknown', `${fails}, and ${fail} on base the same way, so NEAT can't say whether this change broke ${it}`, { ...evidence, steps: compared, outcome: 'failing-on-base' }))
          }
          const both = failed.length - newly.length
          const more = both === 0 ? '' : `; ${both} more ${both === 1 ? 'fails' : 'fail'} on base too`
          return say(result('fail', `${newly.length} of ${steps.length} QA ${noun} failed in the sandbox and not the same way on base: ${newly[0]!.name}${more}`, { ...evidence, steps: compared, outcome: 'failed' }))
        }

        // Base's `app.start` takes every step that names no compose service (sandbox-qa.md section 5, neat#2548).
        const onCompose = compose ? toRun.filter((s) => !appStart || namesCompose(s.step)) : []
        const onApp = toRun.filter((s) => !onCompose.includes(s))
        if (onCompose.length === 0) return runOnApp(onApp)
        if (onApp.length === 0) return runOnCompose(compose!, onCompose)
        return bothParts(await runOnApp(onApp), await runOnCompose(compose!, onCompose), toRun)
      })()
      // Whatever the outcome, the report says what it couldn't do (a Dockerfile built
      // without stage labels).
      return notes.size === 0 ? out : { ...out, detail: `${out.detail}; ${[...notes].join('; ')}` }
    },
  }
}

/** Said when a step got no pass from the app `app.start` names, and the repo has a compose file too. */
const WITHOUT_COMPOSE = "the app was started from app.start, without the compose file's services"

type PlannedStep = { step: QaStep; from: StepSource }

/** The app's steps and the compose services' as one answer: a fail in either is a fail, and neither passes for the other. */
function bothParts(app: GateProviderResult, compose: GateProviderResult, order: readonly PlannedStep[]): GateProviderResult {
  const decides = [app, compose].find((p) => p.status === 'fail') ?? [app, compose].find((p) => p.status === 'unknown') ?? app
  const [a, c] = [app.evidence as SandboxStepsEvidence, compose.evidence as SandboxStepsEvidence]
  const at = new Map(order.map((s, i) => [s.step.name, i]))
  const steps = [...a.steps, ...c.steps].sort((x, y) => (at.get(x.name) ?? 0) - (at.get(y.name) ?? 0))
  const evidence: SandboxStepsEvidence = { ...c, ...a, outcome: (decides.evidence as SandboxStepsEvidence).outcome, steps }
  // Each part's note says something the other's doesn't, so both are kept.
  const coverage = app.coverage && compose.coverage ? withNote(compose, app.coverage.note).coverage : (app.coverage ?? compose.coverage)
  const answers = [...(app.answers ?? []), ...(compose.answers ?? [])]
  return { ...decides, ...(answers.length > 0 ? { answers } : {}), detail: `the app: ${app.detail}; the compose services: ${compose.detail}`, evidence, ...(coverage ? { coverage } : {}) } as GateProviderResult
}

/** The reason a steps outcome carries when it leaves the check unknown (neat#2238). */
export function stepsUnknownReason(outcome: SandboxStepsEvidence['outcome']): GateUnknownReason {
  switch (outcome) {
    // The steps runner and its driver are NEAT's.
    case 'calls-failed':
    case 'base-calls-failed':
    // Carries the reason base's boot failed for, spread over this one.
    case 'base-not-bootable':
      return 'sandbox-unavailable'
    case 'failing-on-base':
      return 'failing-on-base'
    // What the repo declared couldn't be run as declared.
    case 'bad-steps':
    case 'no-steps':
    case 'no-selected-flows':
    case 'all-denied':
    case 'passed':
    case 'failed':
      return 'no-runtime-plan'
    default:
      return bootFailureReason(outcome)
  }
}
