import type { GateProviderResult } from '../gate-providers.js'
import type { SandboxTestsEvidence } from './tests-evidence.js'

// The second step of `tests`: head's answer held against base's (sandbox-qa.md section 5, neat#2214).

export type TestsCompared =
  // No test ran on head, and some did on base.
  | 'tests-removed'
  // No test ran on head, which passed, and base has none to say otherwise.
  | 'none-to-remove'
  // No test ran on either side, and both exited non-zero.
  | 'no-tests-either'
  // Head's failures are only the database's, and base passes.
  | 'needs-database'
  | 'passes-on-base'
  | 'fails-on-base'
  // Base couldn't be run to a result.
  | 'base-unrun'

const evidenceOf = (r: GateProviderResult): SandboxTestsEvidence | undefined => r.evidence as SandboxTestsEvidence | undefined

export const passedNoTest = (r: GateProviderResult): boolean => r.status === 'pass' && evidenceOf(r)?.testsRan === 'none'
/** Whether no test ran in a run that ended by itself. */
export const noTestRan = (r: GateProviderResult): boolean => r.status !== 'unknown' && evidenceOf(r)?.testsRan === 'none'

/**
 * Whether base has anything to say: head's own pass and unknowns stand as they are and base never runs,
 * but for a pass in which no test ran. Base then says whether the change took them away (neat#2461).
 */
export const asksBase = (head: GateProviderResult): boolean => head.status === 'fail' || noTestRan(head)

export function compareTests(head: GateProviderResult, base: GateProviderResult): TestsCompared {
  const h = evidenceOf(head)
  const b = evidenceOf(base)
  if (noTestRan(head)) {
    if (b?.testsRan === 'some') return 'tests-removed'
    if (head.status === 'pass') return 'none-to-remove'
    if (base.status === 'fail' && b?.testsRan === 'none') return 'no-tests-either'
  }
  // Failures that aren't the database's, next to it, stay a fail.
  if (base.status === 'pass') return h?.needs === 'database' && h.failures !== 'mixed' ? 'needs-database' : 'passes-on-base'
  return base.status === 'fail' ? 'fails-on-base' : 'base-unrun'
}
