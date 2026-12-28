import type { GateTestRunner } from '@neat.is/types'
import { emptyPass, providerStatus, type GateProviderResult } from '../gate-providers.js'
import type { SkippedWorkspace } from './test-scope.js'
import { noTestRan, type TestsCompared } from './tests-compare.js'
import { decideCompared, type TestsDecision } from './tests-decide.js'
import type { SandboxTestsEvidence } from './tests-evidence.js'
import { ignoresTests } from './tests-ran.js'
import { SKIPPED_KEPT, type TestsFinished, type TestsRun, type TestsStop } from './tests-run.js'

// The last step of `tests`: the detail, the coverage note and the evidence of what was decided. It never
// changes the status or its reason.

// The longest coverage note the control plane takes (recon-worker.md rule 6).
const COVERAGE_NOTE_CHARS = 200

const seconds = (ms: number): string => `${Math.max(1, Math.round(ms / 1000))}s`

// The words a host shows for a test runner (neat-infra#736 renders the same).
const RUNNER_COMMAND: Record<GateTestRunner, string> = {
  'npm-test': 'npm test',
  'pnpm-test': 'pnpm test',
  'yarn-test': 'yarn test',
  pytest: 'python -m pytest',
  unittest: 'python -m unittest',
}
const NEEDS_DATABASE = "the tests need a database, and the sandbox's test run doesn't provide one"
const UNSEEN = "NEAT couldn't see how many tests ran"
export const BASE_UNCHECKED = "NEAT couldn't check whether base had tests"

/** A pass, or a run without tests, with what the repo's `.dockerignore` kept from running (neat#2542). */
export async function sayingIgnored(r: GateProviderResult, headDir: string): Promise<GateProviderResult> {
  return (r.status === 'pass' || r.reason === 'no-tests-ran') && (await ignoresTests(headDir)) ? alsoSaying(r, IGNORED_TESTS) : r
}

/** A fail with one more thing to say, in the detail and in the coverage note, which is all a hosted run keeps. */
export function withNote(fail: GateProviderResult, note: string): GateProviderResult {
  const { note: before, ...measure } = fail.coverage ?? { note: '' }
  const both = before === '' ? note : `${note}; ${before}`
  return { ...fail, detail: `${fail.detail}; ${note}`, coverage: { note: both.length <= COVERAGE_NOTE_CHARS ? both : note, ...measure } } as GateProviderResult
}

const IGNORED_TESTS = "test files the repo's .dockerignore names did not run"
const NAMED_WITHOUT = 3

/** Which workspaces ran no test. Their names are plain package names or folders (tests-ran.ts). */
function noneIn(without: readonly string[]): string {
  const more = without.length - NAMED_WITHOUT
  return `no test ran in ${without.slice(0, NAMED_WITHOUT).map((n) => `\`${n.slice(0, 40)}\``).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

/** An answer with one more thing to say, after what its coverage note says already and only when it fits. */
export function alsoSaying(r: GateProviderResult, more: string, short = more): GateProviderResult {
  const { note: before, ...measure } = r.coverage ?? { note: '' }
  const joined = (last: string): string => (before === '' ? last : `${before}; ${last}`)
  const both = joined(more).length <= COVERAGE_NOTE_CHARS ? joined(more) : joined(short)
  return { ...r, detail: `${r.detail}; ${more}`, coverage: { note: both.length <= COVERAGE_NOTE_CHARS ? both : before, ...measure } } as GateProviderResult
}

/** `alsoSaying`, taken back. */
export function withoutSaying(r: GateProviderResult, said: string): GateProviderResult {
  return { ...r, detail: r.detail.replace(`; ${said}`, ''), ...(r.coverage ? { coverage: { ...r.coverage, note: r.coverage.note.replace(`; ${said}`, '') } } : {}) } as GateProviderResult
}

/** How many left-out workspaces the detail names. */
const SKIPPED_NAMED = 10
const SKIPPED_WHY: Record<SkippedWorkspace['why'], string> = { 'not-reached': "the change doesn't reach it", 'no-test-script': 'no test script' }

/** The folders with tests a run didn't reach, in one line, and as a count when the names are too long. */
function notRunNote(folders: readonly string[]): { full: string; short: string } {
  const more = folders.length - 3
  const names = folders.slice(0, 3).map((f) => (f === '.' ? 'the root' : `\`${f}\``)).join(', ')
  return { full: `tests in ${names}${more > 0 ? ` and ${more} more` : ''} were not run`, short: `tests in ${folders.length} ${folders.length === 1 ? 'folder' : 'folders'} were not run` }
}

/** A narrowed run's coverage note, counts only: the one line a hosted run keeps of its scope. */
function scopeCoverage(scope: SandboxTestsEvidence['scope']): GateProviderResult['coverage'] {
  if (scope?.kind !== 'workspaces') return undefined
  const all = scope.skipped.length + (scope.skippedLeftOut ?? 0)
  return { note: `workspaces with tests run, those the change reaches; ${all} skipped as not reached or without tests`, covered: scope.workspaces.length, total: scope.of }
}

/** The detail's scope note: which workspaces ran and which didn't, or why a blast-radius run was full. */
function scopeNote(scope: SandboxTestsEvidence['scope']): string {
  if (!scope) return ''
  if (scope.kind === 'workspaces') {
    const ran = `; blast-radius: ${scope.workspaces.length} of ${scope.of} workspaces with tests: ${scope.workspaces.join(', ')}`
    const named = scope.skipped.slice(0, SKIPPED_NAMED).map((s) => `${s.name} (${SKIPPED_WHY[s.why]})`)
    const more = scope.skipped.length + (scope.skippedLeftOut ?? 0) - named.length
    return named.length === 0 ? ran : `${ran}; skipped ${named.join(', ')}${more > 0 ? ` and ${more} more` : ''}`
  }
  return scope.why ? `; full: ${scope.why}` : ''
}

function stopDetail(s: TestsStop): string {
  switch (s.why) {
    case 'no-docker':
      return 'Docker is not available, so the tests could not run'
    case 'no-plan':
    case 'no-test-command':
    case 'context-failed':
      return `the tests could not run: ${s.reason}`
    case 'browser-version':
      return `the tests drive a browser that could not be installed: ${s.reason}, so the tests could not run`
    case 'browser-base':
      return 'the tests image could not be planned on a browser base'
    case 'browser-node-image':
      return "NEAT could not fetch the Node image it installs the tests' browsers with, so the tests could not run"
    case 'browser-install':
      return `the browsers the tests drive (${s.what}) could not be installed${s.afterMs === null ? '' : ` within ${seconds(s.afterMs)}`}, so the tests could not run`
    case 'build-timed-out':
      return `the sandbox image did not build within ${seconds(s.afterMs)}`
    case 'tools-failed':
      return "NEAT's own build tools could not be installed in the sandbox image, so the tests could not run"
    case 'build-failed':
      return `the sandbox image did not build${s.step ? ` (${s.step})` : ''}, so the tests could not run`
    case 'not-on-base':
      return 'none of the workspaces this change reaches is on base'
  }
}

/** A run that gave no verdict on the tests. */
function unknownDetail({ run, limits, testRunner, needs }: TestsFinished, d: TestsDecision): string {
  if (d.outcome === 'out-of-memory') return `the tests were killed at the ${limits.memoryMb} MB NEAT's sandbox gives them`
  if (d.outcome === 'no-tests-ran') return `the test command ran${testRunner ? ` (${RUNNER_COMMAND[testRunner]})` : ''}, but it collected no tests${needs.needs ? `; ${NEEDS_DATABASE}` : ''}`
  return run.timedOut ? `the tests did not finish within ${seconds(limits.runTimeoutMs)}` : 'the test run did not report an exit code'
}

function explainPass(ran: TestsFinished, d: TestsDecision, evidence: SandboxTestsEvidence): GateProviderResult {
  const { count } = ran
  const how = `(${ran.runtime}, ${seconds(ran.run.durationMs)}${scopeNote(ran.scope)})`
  const missed = ran.testsNotRun ? notRunNote(ran.testsNotRun) : null
  if (d.status === 'empty') {
    const empty = emptyPass('tests', `the test command passed in the sandbox ${how}, but no test ran`, { note: 'no test ran', empty: 'nothing-to-check' }, { evidence })
    return missed ? alsoSaying(empty, missed.full, missed.short) : empty
  }
  const coverage = missed ? { note: missed.full.length <= COVERAGE_NOTE_CHARS ? missed.full : missed.short } : scopeCoverage(ran.scope)
  const passed = { name: 'tests', ...providerStatus('judged'), detail: `tests passed in the sandbox ${how}${missed ? `; ${missed.full}` : ''}`, evidence, ...(coverage ? { coverage } : {}) } as GateProviderResult
  if (count.ran === 'unknown') return alsoSaying(passed, UNSEEN)
  return count.without.length > 0 ? alsoSaying(passed, noneIn(count.without)) : passed
}

/** One checkout's run, as the check's answer. */
export function explainRun(ran: TestsRun, d: TestsDecision): GateProviderResult {
  const reason = d.reason ? { reason: d.reason } : {}
  if (ran.kind === 'stopped') {
    return { name: 'tests', status: 'unknown', detail: stopDetail(ran.stop), evidence: { runtime: ran.runtime, exitCode: null, buildMs: ran.buildMs, runMs: null, outcome: d.outcome }, ...reason }
  }
  const { run, count, needs, testRunner } = ran
  const measured = {
    runtime: ran.runtime,
    exitCode: run.timedOut ? null : run.code,
    buildMs: ran.buildMs,
    runMs: run.durationMs,
    ...needs,
    testsRan: count.ran,
    ...(count.without.length > 0 ? { withoutTests: count.without.slice(0, SKIPPED_KEPT) } : {}),
  }
  if (d.status === 'unknown') {
    const collectedNone = d.outcome === 'no-tests-ran'
    return {
      name: 'tests', status: 'unknown', detail: unknownDetail(ran, d), evidence: { ...measured, outcome: d.outcome }, ...reason,
      ...(collectedNone && testRunner ? { testRunner } : {}), ...(collectedNone && needs.needs ? { testNeeds: needs.needs } : {}),
    }
  }
  const scoped = ran.scope ? { scope: ran.scope } : {}
  if (d.status !== 'fail') return explainPass(ran, d, { ...scoped, ...measured, outcome: d.outcome })
  const coverage = scopeCoverage(ran.scope)
  const failing = {
    name: 'tests',
    status: 'fail',
    detail: `tests failed in the sandbox (${ran.runtime}, exit ${run.code}${scopeNote(ran.scope)})`,
    evidence: { ...scoped, ...measured, ...(ran.failedTests ? { failedTests: ran.failedTests } : {}), outcome: d.outcome },
    ...(coverage ? { coverage } : {}),
  } as GateProviderResult
  return count.without.length > 0 ? alsoSaying(failing, noneIn(count.without)) : failing
}

/** Head's answer once it was held against base's. `testRunner` is said only when no test ran. */
export function explainCompared(head: GateProviderResult, base: GateProviderResult, compared: TestsCompared, testRunner: GateTestRunner | null): GateProviderResult {
  const h = head.evidence as SandboxTestsEvidence
  const b = base.evidence as SandboxTestsEvidence | undefined
  const evidence: SandboxTestsEvidence = { ...h, base: { outcome: b?.outcome ?? 'no-plan', exitCode: b?.exitCode ?? null, ...(noTestRan(head) && b?.testsRan ? { testsRan: b.testsRan } : {}) } }
  const decided = decideCompared(compared, base)
  if (!decided) return compared === 'passes-on-base' ? { ...head, detail: `${head.detail}; they pass on base`, evidence } : { ...head, evidence }
  const onHead = h.exitCode ?? '?'
  const onBase = b?.exitCode ?? '?'
  const unknown = (detail: string, more: Partial<GateProviderResult>): GateProviderResult =>
    ({ name: head.name, status: 'unknown', ...(decided.reason ? { reason: decided.reason } : {}), detail, evidence: { ...evidence, outcome: decided.outcome }, ...more }) as GateProviderResult
  const covered = head.coverage ? { coverage: head.coverage } : {}
  const database = { testNeeds: 'database' as const }
  switch (compared) {
    case 'tests-removed':
      return unknown('this change leaves no test to run: tests ran on base, and none did with it', { coverage: { note: 'this change leaves no test to run' }, ...(testRunner ? { testRunner } : {}) })
    case 'no-tests-either':
      return unknown(`no tests were found, on this change or on base (exit ${onHead} and ${onBase})`, { coverage: { note: 'no tests were found' }, ...(testRunner ? { testRunner } : {}) })
    case 'needs-database':
      return unknown(`NEAT can't check these tests yet: this change's tests couldn't reach a database (exit ${onHead}), and the sandbox's test run doesn't provide one; they pass on base${h.failures === 'unclear' ? '. Other failures may be present' : ''}`, { ...database, ...covered })
    case 'fails-on-base': {
      // Both sides couldn't reach a database: the run says so rather than "already failing" alone.
      const db = h.needs === 'database' && b?.needs === 'database'
      return unknown(
        db
          ? `tests fail on head and on base (exit ${onHead} and ${onBase}), and on both ${NEEDS_DATABASE}`
          : `tests fail on base too (exit ${onBase} on base, ${onHead} on head), so the run can't tell whether this change broke any${h.withoutTests ? `; ${noneIn(h.withoutTests)}` : ''}`,
        { ...(db ? database : {}), ...covered },
      )
    }
    default: {
      const db = h.needs === 'database' && decided.reason === 'base-unrun'
      return unknown(`this change's tests fail (exit ${onHead}), and the base branch's tests couldn't be run to compare: ${base.detail}${db ? `; on head ${NEEDS_DATABASE}` : ''}`, { ...(db ? database : {}), ...covered })
    }
  }
}
