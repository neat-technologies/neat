import type { FailedTests } from './failed-tests.js'
import type { SandboxRuntime } from './runtime.js'
import type { SkippedWorkspace } from './test-scope.js'
import type { TestsRan } from './tests-ran.js'
import type { TestsRerun } from './tests-rerun.js'

export type SandboxTestsOutcome =
  | 'passed'
  | 'failed'
  | 'no-docker'
  | 'no-plan'
  | 'no-test-command'
  | 'build-failed'
  // NEAT's own tools layer didn't build (runtime.ts).
  | 'tools-failed'
  | 'context-failed'
  | 'build-timed-out'
  | 'timed-out'
  | 'out-of-memory'
  | 'no-tests-ran'
  // Head's tests failed and so did base's: already failing, not this change (neat#2214).
  | 'failing-on-base'
  // Head's tests failed and base's couldn't be run to a result to compare.
  | 'base-unrun'
  // Head's tests failed only for want of a database the sandbox doesn't provide, and base's passed.
  | 'needs-database'
  // The browsers the tests drive could not be installed with the repo's own Playwright: NEAT's
  // image, so NEAT's side (sandbox-qa.md section 3).
  | 'browser-unavailable'
  // Head's tests failed and base's passed, then head's passed when run again (tests-rerun.ts).
  | 'quarantined'
  // Head's tests failed and base's passed, with no time left to run head's again.
  | 'no-time-to-rerun'
  // Head's tests failed and base's passed, and Docker couldn't start head's again.
  | 'rerun-unstarted'

// What is stored with the gate run. Identifiers and numbers only, never test output beyond the
// failed tests' names: a verdict is posted on public pull requests, and output can quote source
// or a secret.
export interface SandboxTestsEvidence {
  outcome: SandboxTestsOutcome
  // What the run's own output showed the tests couldn't reach: read inside the run, never kept.
  needs?: 'database'
  // With `needs`: whether every failure the output lists is the database's ('only'), some aren't
  // ('mixed'), or the output lists none NEAT could read ('unclear').
  failures?: 'only' | 'mixed' | 'unclear'
  runtime: SandboxRuntime | null
  exitCode: number | null
  buildMs: number | null
  runMs: number | null
  // Whether any test ran, as far as the runner's own summary says (tests-ran.ts), once there was a run to read.
  testsRan?: TestsRan['ran']
  // The workspaces in which none ran, when some did elsewhere.
  withoutTests?: string[]
  // The tests head's output names as failed, when it names any (failed-tests.ts).
  failedTests?: FailedTests
  // Head's second run, only when the check was about to be a fail.
  rerun?: TestsRerun
  // Base's run, only when head's tests failed or none ran, and base was run to compare (neat#2214, neat#2461).
  base?: { outcome: SandboxTestsOutcome; exitCode: number | null; testsRan?: TestsRan['ran'] }
  // What ran under the run's scope (neat#2217): the workspaces a blast-radius run tested and the ones it left out, or why it ran full.
  scope?: { kind: 'full'; why?: string } | { kind: 'workspaces'; workspaces: string[]; of: number; skipped: SkippedWorkspace[]; skippedLeftOut?: number }
}
