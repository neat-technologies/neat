import type { GateUnknownReason } from '@neat.is/types'
import type { ProviderStatus } from '../gate-providers.js'
import { bootFailureReason } from './app.js'
import type { RoutesComparison } from './routes-compare.js'
import type { RoutesPlan, SandboxRoutesEvidence } from './routes-plan.js'

// The third step of `routes`: the status, its reason and the evidence's outcome, from the comparison
// alone. `why` is which case it was, for routes-explain.ts to put into words.

export type RoutesWhy =
  | 'none-callable' | 'no-routes' | 'starts-on-neither' | 'not-booted' | 'calls-failed'
  | 'none-answered' | 'none-judgeable' | 'all-not-found' | 'only-new' | 'none-errored'
  | 'base-not-booted' | 'base-calls-failed' | 'not-compared' | 'alike'
  | 'no-time' | 'restart-failed' | 'second-calls-failed' | 'quarantined' | 'failed'

export interface RoutesDecision {
  why: RoutesWhy
  /** `empty`: a pass that checked nothing (`emptyPass`). */
  status: ProviderStatus | 'empty'
  outcome: SandboxRoutesEvidence['outcome']
  reason?: GateUnknownReason
}

export function decideRoutes(plan: RoutesPlan, c: RoutesComparison): RoutesDecision {
  const unknown = (why: RoutesWhy, outcome: RoutesDecision['outcome'], reason: GateUnknownReason): RoutesDecision => ({ why, status: 'unknown', outcome, reason })
  if (c.kind === 'nothing-called') {
    // Routes it could have read and never called are no evidence, so never a pass.
    if (plan.skipped.length + plan.leftOut.length > 0) return unknown('none-callable', 'none-callable', 'nothing-judged')
    // Nothing to call is not a failure: a library has no server. The contract has no
    // "not applicable" status yet, so this is a pass that says so in its detail.
    return { why: 'no-routes', status: 'empty', outcome: 'no-routes' }
  }
  if (c.kind === 'not-booted' && c.base?.alike) return { why: 'starts-on-neither', status: 'empty', outcome: 'starts-on-neither' }
  if (c.kind === 'not-booted') return unknown('not-booted', c.failure, bootFailureReason(c.failure))
  // The driver is NEAT's: calls that couldn't be made are its side (neat#2238).
  if (c.kind === 'calls-failed') return unknown('calls-failed', 'calls-failed', 'sandbox-unavailable')
  // Leaving the mute ones out must not make a pass in which no route was checked. An error left over is judged below.
  if (c.mute.length > 0 && !c.declared.some((r) => r.status !== 404)) return unknown('none-answered', 'none-answered', 'nothing-judged')
  if (c.asked.length === 0) return { why: 'none-judgeable', status: 'empty', outcome: 'passed' }
  if (c.allNotFound && c.declared.some((r) => !r.call.standIn)) return unknown('all-not-found', 'all-not-found', 'nothing-judged')
  if (c.uncounted.length === c.asked.length) return { why: 'only-new', status: 'empty', outcome: 'passed' }
  if (c.base === null) return { why: 'none-errored', status: 'judged', outcome: 'passed' }
  if (c.base.kind === 'not-booted') return unknown('base-not-booted', 'base-not-bootable', bootFailureReason(c.base.failure))
  if (c.base.kind === 'calls-failed') return unknown('base-calls-failed', 'base-calls-failed', 'sandbox-unavailable')
  const { first, errored, notCompared, again } = c.base
  if (first.length === 0) return notCompared.length > 0 ? unknown('not-compared', 'not-compared', 'nothing-judged') : { why: 'alike', status: 'judged', outcome: 'passed' }
  if (again && 'late' in again) return unknown('no-time', 'no-time-to-rerun', 'budget')
  if (again && 'refused' in again) return unknown('restart-failed', again.refused.failure, bootFailureReason(again.refused.failure))
  if (!again?.statuses) return unknown('second-calls-failed', 'rerun-calls-failed', 'sandbox-unavailable')
  if (errored.length === 0) return unknown('quarantined', 'quarantined', 'quarantined')
  return { why: 'failed', status: 'fail', outcome: 'failed' }
}
