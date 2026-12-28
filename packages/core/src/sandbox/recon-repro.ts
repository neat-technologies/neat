import { createHash } from 'node:crypto'
import {
  ReconReplaySetSchema,
  type GateUnknownReason,
  type ReconFinding,
  type ReconFindingCode,
  type ReconReproOutcome,
} from '@neat.is/types'
import { emptyPass, providerStatus, type GateConditionProvider, type GateProviderResult, type ProviderStatus } from '../gate-providers.js'
import { reportStep } from '../gate-progress.js'
import { canonicalJson } from '../spec-diff.js'
import { bootFailureReason, bootFailureText, onlyHeadRanOut, sendUntil, withSandboxedApp, type BootedApp, type AppRequest, type AppResponse, type BootFailure } from './app.js'
import { withWhy } from './compose-run.js'
import { DEFAULT_LIMITS, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { isDeniedStep } from './flow-steps.js'
import { gradeStep, toRequest, type StepResult } from './steps-provider.js'

// A Recon QA agent's findings, judged (recon-findings.md, Recon S4, neat-infra#505).
//
// The agent runs on the user's own Claude, outside NEAT's sandbox, and hands over what it thinks is
// broken with the steps it took. Its own call is `recon-agent`, which never affects `passed`. Whether
// a finding blocks is `recon-repro`'s: the sandbox replays the steps on base and head with no model,
// and a finding blocks only when a step that passes on base fails on head.
//
// Nothing the agent wrote reaches a verdict: not a step's name, a path or a body. A finding is named
// by its id, its code and its step indexes.

export interface ReconReproOptions {
  // The agent pass's result as handed over, unparsed. Absent: neither condition is in the run.
  pass?: unknown
  exec?: Exec
  limits?: Partial<SandboxLimits>
  installScripts?: boolean
  // Base's deny words (`suiteDenyWords`), added to core's destructive-GET list.
  denyWords?: readonly string[]
  // The gate's deadline (epoch ms, NEAT_GATE_DEADLINE). The replay stops sending before it, so it can still
  // report the findings that finished (recon-findings.md section 3).
  deadline?: number
  now?: () => number
}

/** The longest one batch can take: ten requests at the driver's 10 s each (`sandbox/app.ts`). */
const BATCH_MAX_MS = 100_000
/** Kept back from the gate's deadline: a batch already sent, then the sandbox's teardown and filing the condition. */
export const REPRO_STOP_MARGIN_MS = BATCH_MAX_MS + 60_000

/** A finding's stable id: `finding:` plus 12 hex of the sha256 of its code and steps. */
export function reconFindingId(finding: Pick<ReconFinding, 'code' | 'steps'>): string {
  const digest = createHash('sha256').update(canonicalJson({ code: finding.code, steps: finding.steps })).digest('hex')
  return `finding:${digest.slice(0, 12)}`
}

export interface ReplayedStep {
  index: number
  base: { status: StepResult['status']; httpStatus: number | null }
  head: { status: StepResult['status']; httpStatus: number | null }
}

export interface ReproFinding {
  id: string
  code: ReconFindingCode
  outcome: ReconReproOutcome
  // The steps that failed on head, with both sides' answers. Empty when nothing failed or the finding
  // was refused.
  failing: ReplayedStep[]
}

export interface ReconReproEvidence {
  outcome: 'judged' | 'bad-findings' | 'no-findings' | 'calls-failed' | 'base-not-bootable' | BootFailure
  findings: ReproFinding[]
  /** Findings the replay didn't finish before the deadline, by id: no outcome, never judged. */
  notReplayed?: string[]
  /** Findings head failed where base gave no answer, by id: no outcome, since nothing could be compared. */
  uncompared?: string[]
  baseFailure?: BootFailure
}

/**
 * One finding's outcome from its steps graded on base and head, in the same order
 * (recon-findings.md section 3).
 */
export function judgeFinding(base: readonly StepResult[], head: readonly StepResult[]): Exclude<ReconReproOutcome, 'refused'> {
  const failing = head.map((h, i) => ({ h, b: base[i] })).filter(({ h }) => h.status === 'fail')
  if (failing.length === 0) return 'not-reproduced'
  return failing.some(({ b }) => b?.status === 'pass') ? 'regressed' : 'pre-existing'
}

function countByCode(findings: readonly ReconFinding[]): string {
  const counts = new Map<string, number>()
  for (const f of findings) counts.set(f.code, (counts.get(f.code) ?? 0) + 1)
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, n]) => `${n} ${code}`)
    .join(', ')
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

/**
 * `recon-agent`: the agent's own call, filed as an advisory condition (recon-findings.md section 2).
 * It fails when the pass reported a finding and passes when it reported none. Never required.
 */
export function reconAgentProvider(options: Pick<ReconReproOptions, 'pass'> = {}): GateConditionProvider {
  return {
    name: 'recon-agent',
    required: false,
    section: 'sandbox',
    applies: () => options.pass !== undefined,
    async run() {
      const parsed = ReconReplaySetSchema.safeParse(options.pass)
      if (!parsed.success) {
        return { name: 'recon-agent', status: 'unknown', detail: 'the agent pass does not match the expected shape' }
      }
      const { findings } = parsed.data
      if (findings.length === 0) {
        // The agent explored and found nothing: it judged the app (recon-agents.md).
        return { name: 'recon-agent', status: 'pass', judged: true, detail: 'the QA agent reported no findings' }
      }
      return {
        name: 'recon-agent',
        status: 'fail',
        detail: `the QA agent reported ${plural(findings.length, 'finding')} (${countByCode(findings)}); advisory, replayed under recon-repro`,
      }
    },
  }
}

/**
 * `recon-repro`: every finding's steps replayed on base and head in the sandbox, with no model
 * (recon-findings.md section 3). Fails when a finding regressed. Otherwise unknown when a finding was
 * refused or a side couldn't run, and passes when neither happened.
 */
export function reconReproProvider(options: ReconReproOptions = {}): GateConditionProvider {
  const exec = options.exec ?? spawnExec
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...options.limits }
  const result = (
    status: ProviderStatus,
    detail: string,
    evidence: ReconReproEvidence,
    reason?: GateUnknownReason,
  ): GateProviderResult => ({
    name: 'recon-repro',
    ...providerStatus(status),
    detail,
    // Only an unknown carries a reason, from the one list (no-regression-gate.md section 5).
    ...(status === 'unknown' && reason ? { reason } : {}),
    evidence,
  })

  return {
    name: 'recon-repro',
    required: true,
    section: 'sandbox',
    applies: () => options.pass !== undefined,
    async run(ctx) {
      const notes = new Set<string>()
      const out = await (async (): Promise<GateProviderResult> => {
        const parsed = ReconReplaySetSchema.safeParse(options.pass)
        if (!parsed.success) {
          return result('unknown', 'the agent pass does not match the expected shape', { outcome: 'bad-findings', findings: [] }, 'finding-refused')
        }
        const findings = parsed.data.findings
        if (findings.length === 0) {
          return emptyPass('recon-repro', 'the QA agent reported no findings, so there was nothing to replay', { note: 'no findings to replay', covered: 0, total: 0, empty: 'nothing-to-check' }, {
            evidence: { outcome: 'no-findings', findings: [] },
          })
        }

        // A finding with a destructive GET under base's deny list is refused whole: none of its steps
        // are sent, and it makes the condition unknown, never a skip.
        const refused = new Set<number>()
        findings.forEach((f, i) => {
          if (f.steps.some((s) => isDeniedStep(s, options.denyWords))) refused.add(i)
        })
        const replayed = findings.map((f, i) => ({ f, i })).filter(({ i }) => !refused.has(i))
        const requests: AppRequest[] = replayed.flatMap(({ f }) => f.steps.map(toRequest))
        const refusedFindings = (): ReproFinding[] =>
          [...refused].map((i) => ({ id: reconFindingId(findings[i]!), code: findings[i]!.code, outcome: 'refused', failing: [] }))

        // The replay stops sending before the deadline: base gets the first half of the time left, head the rest,
        // and head is asked only what base answered in full (recon-findings.md section 3).
        const now = options.now ?? Date.now
        const stopAt = options.deadline === undefined ? Infinity : options.deadline - REPRO_STOP_MARGIN_MS
        const baseStopAt = Number.isFinite(stopAt) ? now() + (stopAt - now()) / 2 : Infinity
        // How many of `replayed`, from the start, have every step answered in `answers`.
        const finishedCount = (answers: number): number => {
          let used = 0
          let n = 0
          for (const { f } of replayed) {
            if (used + f.steps.length > answers) break
            used += f.steps.length
            n++
          }
          return n
        }
        // Each batch reports progress, so the worker's stall guard sees a long replay is still moving.
        const reporting = (app: BootedApp): BootedApp => ({ ...app, send: (batch) => (reportStep('run'), app.send(batch)) })
        let baseAnswers: AppResponse[] = []
        let headAnswers: AppResponse[] = []
        let finished = replayed.length
        if (requests.length > 0) {
          const appOptions = { exec, limits, installScripts: options.installScripts }
          const base = await withSandboxedApp(ctx.baseDir, appOptions, (app) => sendUntil(reporting(app), requests, baseStopAt, now))
          for (const n of base.notes) notes.add(n)
          if (!base.ok) {
            return withWhy(result('unknown', base.failure === 'out-of-memory' ? `base: ${base.detail}` : `base could not be booted in the sandbox to compare against: ${base.detail}`, {
              outcome: 'base-not-bootable',
              findings: [],
              baseFailure: base.failure,
            }, bootFailureReason(base.failure)), base.mayBeWhy)
          }
          const baseDone = base.value === null ? 0 : finishedCount(base.value.length)
          const headRequests = replayed.slice(0, baseDone).flatMap(({ f }) => f.steps.map(toRequest))
          const head = await withSandboxedApp(ctx.headDir, appOptions, (app) => sendUntil(reporting(app), headRequests, stopAt, now))
          for (const n of head.notes) notes.add(n)
          if (!head.ok) {
            return withWhy(result('unknown', bootFailureText(head), { outcome: head.failure, findings: [] }, bootFailureReason(head.failure)), head.failure === 'out-of-memory' ? onlyHeadRanOut(head.mayBeWhy!) : head.mayBeWhy)
          }
          if (base.value === null || head.value === null) {
            return result('unknown', 'the apps booted, but the findings could not be replayed', { outcome: 'calls-failed', findings: [] })
          }
          baseAnswers = base.value
          headAnswers = head.value
          finished = Math.min(baseDone, finishedCount(headAnswers.length))
        }

        const judged: ReproFinding[] = []
        // A finding whose head failure base gave no answer to can't be compared: no outcome, never pre-existing.
        const uncompared: string[] = []
        let offset = 0
        for (const { f } of replayed.slice(0, finished)) {
          const missing: AppResponse = { status: null, contains: null }
          const grade = (answers: AppResponse[]): StepResult[] =>
            f.steps.map((step, k) => gradeStep(step, answers[offset + k] ?? missing))
          const onBase = grade(baseAnswers)
          const onHead = grade(headAnswers)
          offset += f.steps.length
          const failing: ReplayedStep[] = onHead
            .map((h, index) => ({ index, h, b: onBase[index]! }))
            .filter(({ h }) => h.status === 'fail')
            .map(({ index, h, b }) => ({
              index,
              base: { status: b.status, httpStatus: b.httpStatus },
              head: { status: h.status, httpStatus: h.httpStatus },
            }))
          const outcome = judgeFinding(onBase, onHead)
          if (outcome !== 'regressed' && onHead.some((h, k) => h.status === 'fail' && onBase[k]!.httpStatus === null)) {
            uncompared.push(reconFindingId(f))
            continue
          }
          judged.push({ id: reconFindingId(f), code: f.code, outcome, failing })
        }
        const all = [...judged, ...refusedFindings()]
        const regressed = all.filter((f) => f.outcome === 'regressed')
        const preExisting = all.filter((f) => f.outcome === 'pre-existing')
        const tail = [
          preExisting.length > 0 ? `${plural(preExisting.length, 'pre-existing finding')}, failing on base too, listed only` : null,
          refused.size > 0 ? `${plural(refused.size, 'finding')} refused: a step is a destructive GET under the deny list` : null,
        ].filter((s): s is string => s !== null)
        const suffix = tail.length > 0 ? `; ${tail.join('; ')}` : ''
        const notReplayed = replayed.slice(finished).map(({ f }) => reconFindingId(f))
        const evidence: ReconReproEvidence = {
          outcome: 'judged',
          findings: all,
          ...(notReplayed.length > 0 ? { notReplayed } : {}),
          ...(uncompared.length > 0 ? { uncompared } : {}),
        }
        const unreached = notReplayed.length > 0 ? `; ${plural(notReplayed.length, 'finding')} not replayed before the deadline` : ''
        if (regressed.length > 0) {
          const first = regressed[0]!
          return result(
            'fail',
            `${plural(regressed.length, 'finding')} of ${findings.length} regressed on replay: ${first.id} (${first.code})${suffix}${unreached}`,
            evidence,
          )
        }
        if (uncompared.length > 0 && notReplayed.length === 0) {
          return result('unknown', `${plural(uncompared.length, 'finding')} could not be compared: base gave no answer where head failed${suffix}`, evidence, 'repo-timeout')
        }
        // A finding it didn't replay is never passed over (recon-findings.md section 3).
        if (notReplayed.length > 0) {
          return result('unknown', `no finding that finished regressed on replay${suffix}${unreached}`, evidence, 'budget')
        }
        if (refused.size > 0) {
          return result('unknown', `no finding regressed on replay${suffix}`, evidence, 'finding-refused')
        }
        return result('judged', `replayed ${plural(findings.length, 'finding')} in the sandbox, none regressed${suffix}`, evidence)
      })()
      return notes.size === 0 ? out : { ...out, detail: `${out.detail}; ${[...notes].join('; ')}` }
    },
  }
}
