import type { GateUnknownReason } from '@neat.is/types'
import type { GateProviderResult } from '../gate-providers.js'
import type { SandboxRunResult } from './docker.js'
import { failedInBoth, namedFailures, type FailedTests } from './failed-tests.js'

// A failing check's one re-run (sandbox-qa.md section 5, Flakes; D5, ADR-311; neat#2465), for the
// tests check. Failing again is a `fail`. Passing is `unknown`, `quarantined`. A re-run that doesn't
// fit what is left of the run is `unknown`, `budget`. Nothing but a `fail` gets here.

export interface TestsRerun {
  outcome: 'failed' | 'passed' | 'timed-out' | 'out-of-memory' | 'cut-short' | 'not-started' | 'docker-refused'
  exitCode: number | null
  runMs: number | null
  failedTests?: FailedTests
}

/** Head's image, kept after its tests failed: run its tests again, and remove it. */
export interface KeptRun {
  again(timeoutMs: number): Promise<SandboxRunResult>
  remove(): Promise<void>
}

/** Kept back from the re-run, so its container and image are gone and the verdict is out in time. */
export { RERUN_RESERVE_MS } from './docker.js'
import { RERUN_RESERVE_MS } from './docker.js'

// `docker run`'s own exit code for a container it couldn't start.
const DOCKER_REFUSED = 125

type UnknownOutcome = 'quarantined' | 'rerun-unstarted' | 'no-time-to-rerun' | 'timed-out' | 'out-of-memory'

export async function rerunFailed(
  first: GateProviderResult,
  kept: KeptRun | undefined,
  opts: { leftMs: number; runTimeoutMs: number; reasons: Partial<Record<UnknownOutcome, GateUnknownReason>>; namesOf: (output: string) => FailedTests | undefined },
): Promise<GateProviderResult> {
  if (first.status !== 'fail' || !kept) return first
  const before = first.evidence as { runMs: number | null; failedTests?: FailedTests }
  const names = namedFailures(before.failedTests)
  const unknown = (outcome: UnknownOutcome, why: string, rerun: TestsRerun): GateProviderResult => ({
    name: first.name,
    status: 'unknown',
    reason: opts.reasons[outcome],
    detail: `${first.detail}; ${why}${names ? `. Failed the first time: ${names}` : ''}`,
    evidence: { ...before, outcome, rerun },
    ...(first.coverage ? { coverage: first.coverage } : {}),
  })

  const room = opts.leftMs - RERUN_RESERVE_MS
  if (room < (before.runMs ?? 0) * 1.1) {
    return unknown('no-time-to-rerun', "the run had no time left to run them a second time, so it can't say whether they fail every time", { outcome: 'not-started', exitCode: null, runMs: null })
  }
  const timeoutMs = Math.min(opts.runTimeoutMs, room)
  const run = await kept.again(timeoutMs)
  const ran = { exitCode: run.timedOut ? null : run.code, runMs: run.durationMs }
  if (run.timedOut && timeoutMs < opts.runTimeoutMs) {
    return unknown('no-time-to-rerun', "a second run was stopped when the run's time ran out, so it can't say whether they fail every time", { ...ran, outcome: 'cut-short' })
  }
  if (run.outOfMemory) return unknown('out-of-memory', 'a second run was killed at the memory cap, so it neither failed again nor passed', { ...ran, outcome: 'out-of-memory' })
  if (run.timedOut || run.code === null) return unknown('timed-out', 'a second run did not finish, so it neither failed again nor passed', { ...ran, outcome: 'timed-out' })
  if (run.code === DOCKER_REFUSED) {
    return unknown('rerun-unstarted', "Docker couldn't start a second run, so NEAT can't say whether they fail every time", { ...ran, outcome: 'docker-refused' })
  }
  if (run.code === 0) {
    return unknown('quarantined', "run a second time on the same image, they passed, so this failure can't be put on the change", { ...ran, outcome: 'passed' })
  }
  const again = opts.namesOf(`${run.stdout}\n${run.stderr}`)
  const both = namedFailures(failedInBoth(before.failedTests, again))
  const which = both ? `. Failed both times: ${both}` : names ? `. Failed the first time: ${names}` : ''
  return {
    ...first,
    detail: `${first.detail}, and fail again on a second run (exit ${run.code})${which}`,
    evidence: { ...before, rerun: { ...ran, outcome: 'failed', ...(again ? { failedTests: again } : {}) } },
  }
}
