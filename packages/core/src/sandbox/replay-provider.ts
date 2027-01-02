import { type AppAnswer, providerStatus, type GateConditionProvider, type GateProviderResult, type ProviderStatus } from '../gate-providers.js'
import type { GateUnknownReason } from '@neat.is/types'
import { bootFailureReason, type AppRequest, type BootFailure } from './app.js'
import { sendToSide, withWhy } from './compose-run.js'
import { DEFAULT_LIMITS, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { readTraffic, type RecordedRequest } from './traffic.js'

// The gate's `replay` condition (#1777): send the repo's recorded traffic to the base checkout's
// app and to the head checkout's app, both in the sandbox, and fail on a request that head
// answers differently. Both sides start from the same empty state and get the same requests in
// the same order, so a difference comes from the change and not from the data.
//
// The traffic is base's recorded requests, then any head added. Base's always run, so a change
// cannot drop a request it breaks. Only statuses are compared. Response bodies stay in the
// sandbox.

export interface SandboxReplayOptions {
  exec?: Exec
  limits?: Partial<SandboxLimits>
  installScripts?: boolean
}

export interface ReplayDifference {
  method: string
  path: string
  baseStatus: number | null
  headStatus: number | null
}

export interface SandboxReplayEvidence {
  outcome: 'passed' | 'failed' | 'no-traffic' | 'bad-traffic' | 'calls-failed' | 'base-not-bootable' | BootFailure
  replayed: number
  // The requests head answered differently from base. Capped.
  changed: ReplayDifference[]
  // Why base could not be booted, when that is the outcome.
  baseFailure?: BootFailure
}

const CHANGED_CAP = 50
const PATH_CAP = 200

function toRequest(recorded: RecordedRequest): AppRequest {
  const request: AppRequest = { method: (recorded.method ?? 'GET').toUpperCase(), path: recorded.path }
  if (recorded.headers) request.headers = recorded.headers
  if (recorded.body !== undefined) request.body = recorded.body
  return request
}

export function sandboxReplayProvider(options: SandboxReplayOptions = {}): GateConditionProvider {
  const exec = options.exec ?? spawnExec
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...options.limits }
  // Every unknown carries a reason (no-regression-gate.md section 5, ADR-315): its outcome's, unless a
  // more precise one is spread over it.
  const result = (
    status: ProviderStatus,
    detail: string,
    evidence: SandboxReplayEvidence,
  ): GateProviderResult => ({
    name: 'replay',
    ...providerStatus(status),
    detail,
    evidence,
    ...(status === 'unknown' ? { reason: replayUnknownReason(evidence) } : {}),
  })

  return {
    name: 'replay',
    required: true,
    section: 'sandbox',
    async run(ctx) {
      const notes = new Set<string>()
      const out = await (async (): Promise<GateProviderResult> => {
        const none = { replayed: 0, changed: [] }
        const requests: AppRequest[] = []
        const seen = new Set<string>()
        for (const side of ['base', 'head'] as const) {
          const traffic = await readTraffic(side === 'base' ? ctx.baseDir : ctx.headDir)
          if (!traffic.ok) return result('unknown', `${traffic.reason} (${side})`, { ...none, outcome: 'bad-traffic' })
          for (const recorded of traffic.requests) {
            const request = toRequest(recorded)
            // A request head kept exactly as base had it is sent once.
            const key = JSON.stringify(request)
            if (seen.has(key)) continue
            seen.add(key)
            requests.push(request)
          }
        }
        if (requests.length === 0) {
          return result('unknown', 'no recorded traffic, so there was nothing to replay', { ...none, outcome: 'no-traffic' })
        }

        // One app, or the compose topology's root service (sandbox-qa.md section 5).
        const appOptions = { exec, limits, installScripts: options.installScripts, configDir: ctx.baseDir }
        const base = await sendToSide(exec, ctx.baseDir, requests, appOptions)
        for (const n of base.notes) notes.add(n)
        if (!base.ok) {
          return withWhy({
            ...result('unknown', `base could not be booted in the sandbox to compare against: ${base.detail}`, {
              ...none,
              outcome: 'base-not-bootable',
              ...(base.failure ? { baseFailure: base.failure } : {}),
            }),
            ...(base.reason ? { reason: base.reason } : {}),
          }, base.mayBeWhy)
        }
        const head = await sendToSide(exec, ctx.headDir, requests, appOptions)
        for (const n of head.notes) notes.add(n)
        if (!head.ok) {
          return withWhy({
            ...result('unknown', `the app could not be booted in the sandbox: ${head.detail}`, { ...none, outcome: head.failure ?? 'not-ready' }),
            ...(head.reason ? { reason: head.reason } : {}),
          }, head.mayBeWhy)
        }
        if (base.value === null || head.value === null) {
          return result('unknown', 'the apps booted, but the recorded requests could not be sent', { ...none, outcome: 'calls-failed' })
        }

        const baseAnswers = base.value
        const headAnswers = head.value
        const changed = requests
          .map((request, i) => ({
            method: request.method,
            path: request.path.slice(0, PATH_CAP),
            baseStatus: baseAnswers[i]?.status ?? null,
            headStatus: headAnswers[i]?.status ?? null,
          }))
          .filter((r) => r.baseStatus !== r.headStatus)
        const noun = requests.length === 1 ? 'request' : 'requests'
        if (changed.length === 0) {
          const answers = requests.flatMap((r, i): AppAnswer[] => {
            const status = headAnswers[i]?.status ?? null
            return status === null || status >= 500 || status === 404 ? [] : [{ ran: status < 300, method: r.method, path: r.path.split(/[?#]/)[0]! }]
          })
          return { ...result('judged', `replayed ${requests.length} recorded ${noun} in the sandbox, head answered each as base did`, {
            replayed: requests.length,
            changed: [],
            outcome: 'passed',
          }), answers }
        }
        return result('fail', `head answered ${changed.length} of ${requests.length} recorded ${noun} with a different status than base`, {
          replayed: requests.length,
          changed: changed.slice(0, CHANGED_CAP),
          outcome: 'failed',
        })
      })()
      // Whatever the outcome, the report says what it couldn't do (a Dockerfile built
      // without stage labels).
      return notes.size === 0 ? out : { ...out, detail: `${out.detail}; ${[...notes].join('; ')}` }
    },
  }
}

/** The reason a replay outcome carries when it leaves the check unknown (neat#2238). */
export function replayUnknownReason(evidence: Pick<SandboxReplayEvidence, 'outcome'> & { baseFailure?: BootFailure }): GateUnknownReason {
  switch (evidence.outcome) {
    case 'calls-failed':
      return 'sandbox-unavailable'
    // The repo's recorded traffic file, missing or malformed.
    case 'no-traffic':
    case 'bad-traffic':
    case 'passed':
    case 'failed':
      return 'no-runtime-plan'
    case 'base-not-bootable':
      return evidence.baseFailure ? bootFailureReason(evidence.baseFailure) : 'sandbox-unavailable'
    default:
      return bootFailureReason(evidence.outcome)
  }
}
