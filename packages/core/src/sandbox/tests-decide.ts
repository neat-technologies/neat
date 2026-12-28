import type { GateUnknownReason } from '@neat.is/types'
import type { GateProviderResult, ProviderStatus } from '../gate-providers.js'
import type { TestsCompared } from './tests-compare.js'
import type { SandboxTestsOutcome } from './tests-evidence.js'
import { testsFailed, type TestsRun, type TestsStop } from './tests-run.js'

// The third step of `tests`: the status, its reason and the evidence's outcome, for one checkout's run and
// for head held against base. tests-explain.ts puts them into words.

/** The reason each unknown outcome carries (no-regression-gate.md section 5). */
export const TESTS_UNKNOWN_REASON: Partial<Record<SandboxTestsOutcome, GateUnknownReason>> = {
  'no-docker': 'sandbox-unavailable',
  'no-plan': 'no-runtime-plan',
  'no-test-command': 'no-test-command',
  'no-tests-ran': 'no-tests-ran',
  'build-failed': 'build-failed',
  // Only NEAT's own git listing of its checkout throws here (context.ts): NEAT's side (neat-c7's review).
  'context-failed': 'sandbox-unavailable',
  'tools-failed': 'sandbox-unavailable',
  'build-timed-out': 'repo-timeout',
  'timed-out': 'repo-timeout',
  // The cap is NEAT's (neat#2457).
  'out-of-memory': 'sandbox-unavailable',
  'failing-on-base': 'failing-on-base',
  'needs-database': 'tests-need-database',
  'browser-unavailable': 'sandbox-unavailable',
  quarantined: 'quarantined',
  'no-time-to-rerun': 'budget',
  'rerun-unstarted': 'sandbox-unavailable',
}

const STOP_OUTCOME: Record<TestsStop['why'], SandboxTestsOutcome> = {
  'no-docker': 'no-docker',
  'no-plan': 'no-plan',
  'no-test-command': 'no-test-command',
  'browser-version': 'browser-unavailable',
  'browser-base': 'browser-unavailable',
  'browser-node-image': 'browser-unavailable',
  'browser-install': 'browser-unavailable',
  'context-failed': 'context-failed',
  'build-timed-out': 'build-timed-out',
  'tools-failed': 'tools-failed',
  'build-failed': 'build-failed',
  'not-on-base': 'no-test-command',
}

export interface TestsDecision {
  /** `empty`: a pass in which no test ran (`emptyPass`). */
  status: ProviderStatus | 'empty'
  outcome: SandboxTestsOutcome
  reason?: GateUnknownReason
}

/** One checkout's run by itself. Every unknown carries its reason from the closed list, so a host can show whose it is (neat#2214). */
export function decideRun(ran: TestsRun): TestsDecision {
  const unknown = (outcome: SandboxTestsOutcome): TestsDecision => ({ status: 'unknown', outcome, reason: TESTS_UNKNOWN_REASON[outcome] })
  if (ran.kind === 'stopped') return unknown(STOP_OUTCOME[ran.stop.why])
  const { run, collectedNone, count } = ran
  if (run.timedOut) return unknown('timed-out')
  if (run.outOfMemory) return unknown('out-of-memory')
  if (testsFailed(ran)) return { status: 'fail', outcome: 'failed' }
  if (collectedNone) return unknown('no-tests-ran')
  if (run.code === null) return unknown('timed-out')
  return { status: count.ran === 'none' ? 'empty' : 'judged', outcome: 'passed' }
}

// Base's own reasons that are the repo's: head's fail with one of these on base reads base-unrun.
const REPO_BASE_REASONS: ReadonlySet<GateUnknownReason> = new Set(['no-tests-ran', 'no-test-command', 'no-runtime-plan', 'build-failed', 'repo-timeout'])

/**
 * Head held against base. A suite that fails on base too, the same way or not, says nothing about this
 * change: that is `unknown`, already failing, never a fail on head. A base that can't be run to a result
 * leaves the failure unattributed, so it is `unknown` as well. Only a base that passes keeps head's fail.
 * Null when head's own answer stands.
 */
export function decideCompared(compared: TestsCompared, base: GateProviderResult): { outcome: SandboxTestsOutcome; reason?: GateUnknownReason } | null {
  switch (compared) {
    case 'none-to-remove':
    case 'passes-on-base':
      return null
    case 'tests-removed':
    case 'no-tests-either':
      return { outcome: 'no-tests-ran', reason: 'no-tests-ran' }
    // The sandbox's missing database, not the change (ruled by the orchestrator, 2026-12-24): NEAT's side.
    case 'needs-database':
      return { outcome: 'needs-database', reason: 'tests-need-database' }
    case 'fails-on-base':
      return { outcome: 'failing-on-base', reason: 'failing-on-base' }
    case 'base-unrun': {
      // Head did fail, so the reason is about the comparison when base's cause is the repo's, never base's
      // bare reason, which would read as if head had no tests. A NEAT-side cause on base (no Docker) stays NEAT's.
      const reason = base.reason !== undefined && REPO_BASE_REASONS.has(base.reason) ? 'base-unrun' : base.reason
      return { outcome: 'base-unrun', ...(reason ? { reason } : {}) }
    }
  }
}
