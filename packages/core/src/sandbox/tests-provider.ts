import type { GateUnknownReason } from '@neat.is/types'
import { holdResources } from './cleanup.js'
import { BuildContextError, copyBuildContext } from './context.js'
import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateConditionProvider, GateProviderResult } from '../gate-providers.js'
import {
  DEFAULT_LIMITS,
  buildImage,
  dockerAvailable,
  labelStagesIfSafe,
  STAGES_NOT_LABELLED,
  removeBuild,
  runInSandbox,
  spawnExec,
  type Exec,
  type SandboxLimits,
  type SandboxRunResult,
} from './docker.js'
import { browserDockerfile, fromImage, planTests, type SandboxRuntime } from './runtime.js'
import { packageManagerOf, readWorkspaces, scopedTestCommand, scopeWorkspaces, type GateScope, type SkippedWorkspace, type TestScope } from './test-scope.js'
import { isProblem, leftOutNote, planTestServices, withTestServices, type ServiceProblem, type TestServicesPlan, type TestServiceState } from './test-services.js'
import { MAX_CHANGED_FILES } from '../pr-verdict.js'

// The gate's `tests` condition, computed by running the head checkout's own tests (and base's, when head's fail) in a Docker
// container (#1777). Dependencies install while the image builds, which is the only step with
// network access; the tests then run with none, or beside the compose services the repo says they
// need, on a network with no route out (test-services.ts). The container and the image are removed
// afterwards, and the only things that leave are the status, the exit code and the timings.
//
// Fail closed: when the tests could not be run to a result (no Docker, no runtime NEAT
// recognises, no tests, a build that fails, a cap that was hit), the condition is `unknown`,
// which the gate reads as not passed. `fail` means the tests ran and did not pass.

export type SandboxTestsOutcome =
  | 'passed'
  | 'failed'
  | 'no-docker'
  | 'no-plan'
  | 'no-test-command'
  | 'build-failed'
  | 'context-failed'
  | 'build-timed-out'
  | 'timed-out'
  | 'out-of-memory'
  | 'no-tests-ran'
  // Head's tests failed and so did base's: already failing, not this change (neat#2214).
  | 'failing-on-base'
  // Head's tests failed and base's couldn't be run to a result to compare.
  | 'base-unrun'
  // A service the tests need couldn't be provided, or stopped while they ran (neat-infra#491).
  | 'services-unavailable'
  // The browsers the tests drive could not be installed with the repo's own Playwright: NEAT's
  // image, so NEAT's side (sandbox-qa.md section 3).
  | 'browser-unavailable'

// What is stored with the gate run. Identifiers and numbers only, never test output: a
// verdict is posted on public pull requests, and output can quote source or a secret.
export interface SandboxTestsEvidence {
  outcome: SandboxTestsOutcome
  runtime: SandboxRuntime | null
  exitCode: number | null
  buildMs: number | null
  runMs: number | null
  // Base's run, only when head's tests failed and base was run to compare (neat#2214).
  base?: { outcome: SandboxTestsOutcome; exitCode: number | null }
  // What ran under the run's scope (neat#2217): the workspaces a blast-radius run tested and the ones it left out, or why it ran full.
  scope?: { kind: 'full'; why?: string } | { kind: 'workspaces'; workspaces: string[]; of: number; skipped: SkippedWorkspace[]; skippedLeftOut?: number }
  // The compose services the tests ran beside, by name and state (neat-infra#491).
  services?: TestServiceState[]
}

export interface SandboxTestsOptions {
  exec?: Exec
  limits?: Partial<SandboxLimits>
  installScripts?: boolean
  /** The run's scope (NEAT_GATE_SCOPE, sandbox-qa.md section 5): blast-radius narrows a workspace monorepo's tests. Full when absent. */
  scope?: GateScope
}

// pytest and unittest (Python 3.12 on) both exit 5 when they collected nothing.
const PYTHON_NO_TESTS_EXIT = 5

/** The reason each unknown outcome carries (no-regression-gate.md section 5). */
export const TESTS_UNKNOWN_REASON: Partial<Record<SandboxTestsOutcome, GateUnknownReason>> = {
  'no-docker': 'sandbox-unavailable',
  'no-plan': 'no-runtime-plan',
  'no-test-command': 'no-test-command',
  'no-tests-ran': 'no-test-command',
  'build-failed': 'build-failed',
  // Only NEAT's own git listing of its checkout throws here (context.ts): NEAT's side (neat-c7's review).
  'context-failed': 'sandbox-unavailable',
  'build-timed-out': 'repo-timeout',
  'timed-out': 'repo-timeout',
  'out-of-memory': 'capacity',
  'failing-on-base': 'failing-on-base',
  'browser-unavailable': 'sandbox-unavailable',
}

const seconds = (ms: number): string => `${Math.max(1, Math.round(ms / 1000))}s`

export function sandboxTestsProvider(options: SandboxTestsOptions = {}): GateConditionProvider {
  const exec = options.exec ?? spawnExec
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...options.limits }

  // Every unknown carries its reason from the closed list (no-regression-gate.md section 5), so a
  // host can show whose it is (neat#2214).
  const result = (
    status: GateProviderResult['status'],
    detail: string,
    evidence: SandboxTestsEvidence,
    coverage?: GateProviderResult['coverage'],
    // Only for an outcome whose reason depends on what went wrong (`services-unavailable`).
    why?: GateUnknownReason,
  ): GateProviderResult => {
    const reason = status === 'unknown' ? (why ?? TESTS_UNKNOWN_REASON[evidence.outcome]) : undefined
    return { name: 'tests', status, detail, evidence, ...(reason ? { reason } : {}), ...(coverage ? { coverage } : {}) }
  }

  return {
    name: 'tests',
    required: true,
    section: 'sandbox',
    async run(ctx) {
      const notes = new Set<string>()
      // One checkout's tests, to a result. Head always; base only when head's fail (below).
      // Under blast-radius, the workspaces the change reaches, read from head and used on both sides.
      const scope = await planScope(ctx, options.scope ?? 'full')
      // One plan for both sides, so base is compared under the conditions head ran in.
      const services = await planTestServices(ctx, limits)
      if (services.kind === 'services') for (const n of services.notes) notes.add(n)
      const side = async (dir: string, onBase = false): Promise<GateProviderResult> => {
        const blank = { runtime: null, exitCode: null, buildMs: null, runMs: null }
        if (!(await dockerAvailable(exec))) {
          return result('unknown', 'Docker is not available, so the tests could not run', { ...blank, outcome: 'no-docker' })
        }
        const planned = await planTests(dir, { installScripts: options.installScripts })
        if (!planned.ok) {
          return result('unknown', `the tests could not run: ${planned.reason}`, { ...blank, outcome: planned.noTests ? 'no-test-command' : 'no-plan' })
        }
        const { plan } = planned
        // Decided before anything is built: a service that can't be planned can't be booted.
        const unavailable = (p: ServiceProblem, at: Partial<SandboxTestsEvidence> = {}): GateProviderResult =>
          result('unknown', p.detail, { ...blank, runtime: plan.runtime, ...at, outcome: 'services-unavailable', ...(p.services ? { services: p.services } : {}) }, undefined, p.reason)
        if (services.kind === 'unplannable') return unavailable(services.problem)
        const beside = services.kind === 'services' ? services.side(onBase ? 'base' : 'head') : null
        if (beside && isProblem(beside)) return unavailable(beside)
        const id = randomBytes(6).toString('hex')
        const tag = `neat-sandbox-${id}`
        // The Dockerfile lives outside the checkout, so the gate still writes nothing to it, and
        // the build reads a filtered copy of the checkout, never the checkout (context.ts).
        const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sandbox-'))
        // The image and the test container share the tag as their name.
        const resources = { containers: [tag], networks: [] as string[], images: [tag], labels: [id], dirs: [scratch] }
        const release = holdResources(resources)
        try {
          // The browsers the tests drive go into a base image of their own, built FROM the plain
          // runtime image before any of the repo enters (sandbox-qa.md sections 1 and 3), and the
          // tests image is built FROM it. One that can't be built is unknown, never a failed build.
          let source = plan.dockerfile
          let browserMs = 0
          if (plan.browsers) {
            const blankRun = { ...blank, runtime: plan.runtime }
            if (plan.browsers.version === null) {
              return result('unknown', `the tests drive a browser that could not be installed: ${plan.browsers.why}, so the tests could not run`, { ...blankRun, outcome: 'browser-unavailable' })
            }
            const browserTag = `${tag}-browsers`
            const swapped = fromImage(plan.dockerfile, browserTag)
            if (!swapped) return result('unknown', 'the tests image could not be planned on a browser base', { ...blankRun, outcome: 'browser-unavailable' })
            const layer = path.join(scratch, 'browsers')
            await fs.mkdir(layer, { recursive: true })
            await fs.writeFile(path.join(layer, 'Dockerfile'), browserDockerfile(swapped.base, plan.browsers))
            // Registered before its build starts, so a stop mid-build removes it.
            resources.images.push(browserTag)
            const installed = await buildImage(exec, { contextDir: layer, dockerfile: path.join(layer, 'Dockerfile'), tag: browserTag, id, timeoutMs: limits.buildTimeoutMs })
            browserMs = installed.durationMs
            if (installed.timedOut || installed.code !== 0) {
              const what = `${plan.browsers.browsers.join(', ')} for Playwright ${plan.browsers.version}`
              return result('unknown', `the browsers the tests drive (${what}) could not be installed${installed.timedOut ? ` within ${seconds(limits.buildTimeoutMs)}` : ''}, so the tests could not run`, {
                ...blankRun,
                buildMs: browserMs,
                outcome: 'browser-unavailable',
              })
            }
            source = swapped.dockerfile
          }
          const dockerfile = path.join(scratch, 'Dockerfile')
          const labelled = labelStagesIfSafe(source, id)
          if (!labelled.labelled) notes.add(STAGES_NOT_LABELLED)
          await fs.writeFile(dockerfile, labelled.dockerfile)
          const contextDir = path.join(scratch, 'context')
          try {
            await copyBuildContext(dir, contextDir)
          } catch (err) {
            if (!(err instanceof BuildContextError)) throw err
            return result('unknown', `the tests could not run: ${err.message}`, {
              runtime: plan.runtime,
              exitCode: null,
              buildMs: null,
              runMs: null,
              outcome: 'context-failed',
            })
          }

          const build = await buildImage(exec, { contextDir, dockerfile, tag, id, timeoutMs: limits.buildTimeoutMs })
          const built = { runtime: plan.runtime, exitCode: null, buildMs: build.durationMs + browserMs, runMs: null }
          if (build.timedOut) {
            return result('unknown', `the sandbox image did not build within ${seconds(limits.buildTimeoutMs)}`, {
              ...built,
              outcome: 'build-timed-out',
            })
          }
          if (build.code !== 0) {
            return result('unknown', 'the sandbox image did not build, so the tests could not run', {
              ...built,
              outcome: 'build-failed',
            })
          }

          let command = plan.testCommand
          let scoped: SandboxTestsEvidence['scope'] = scope.kind === 'full' ? { kind: 'full', ...(options.scope === 'blast-radius' ? { why: scope.why } : {}) } : undefined
          if (scope.kind === 'workspaces' && plan.runtime === 'node') {
            // Base runs the same set, less any workspace it doesn't have.
            const present = onBase ? new Set((await readWorkspaces(dir))?.map((w) => w.name) ?? []) : null
            const set = present ? { ...scope, test: scope.test.filter((n) => present.has(n)), build: scope.build.filter((n) => present.has(n)) } : scope
            if (set.test.length === 0) {
              return result('unknown', 'none of the workspaces this change reaches is on base', { ...blank, runtime: plan.runtime, outcome: 'no-test-command' })
            }
            command = scopedTestCommand(await packageManagerOf(dir), set)
            const over = set.skipped.length - SKIPPED_KEPT
            scoped = { kind: 'workspaces', workspaces: set.test, of: set.total, skipped: set.skipped.slice(0, SKIPPED_KEPT), ...(over > 0 ? { skippedLeftOut: over } : {}) }
          }
          let run: SandboxRunResult
          let besides: TestServiceState[] | undefined
          if (beside && services.kind === 'services') {
            const { env } = services
            const booted = await withTestServices({ exec, checkout: dir, side: beside, note: (n) => void notes.add(n) }, (network) => runInSandbox(exec, { image: tag, name: tag, command, limits, network, env }))
            if (!booted.ok) return unavailable(booted, built)
            run = booted.value
            besides = booted.states
          } else run = await runInSandbox(exec, { image: tag, name: tag, command, limits })
          const ran = { ...built, exitCode: run.code, runMs: run.durationMs, ...(besides ? { services: besides } : {}) }
          const note = `${scopeNote(scoped)}${besides && besides.length > 0 ? `; beside ${besides.map((s) => s.name).join(', ')}` : ''}`
          if (run.timedOut) {
            return result('unknown', `the tests did not finish within ${seconds(limits.runTimeoutMs)}`, {
              ...ran,
              exitCode: null,
              outcome: 'timed-out',
            })
          }
          if (run.outOfMemory) {
            return result('unknown', `the tests were killed at the ${limits.memoryMb} MB memory cap`, {
              ...ran,
              outcome: 'out-of-memory',
            })
          }
          if (run.code === 0) {
            return result('pass', `tests passed in the sandbox (${plan.runtime}, ${seconds(run.durationMs)}${note})`, {
              ...(scoped ? { scope: scoped } : {}),
              ...ran,
              outcome: 'passed',
            }, scopeCoverage(scoped))
          }
          if (run.code === null) {
            return result('unknown', 'the test run did not report an exit code', { ...ran, outcome: 'timed-out' })
          }
          if (plan.runtime === 'python' && run.code === PYTHON_NO_TESTS_EXIT) {
            return result('unknown', 'the test runner found no tests to run', { ...ran, outcome: 'no-tests-ran' })
          }
          return result('fail', `tests failed in the sandbox (${plan.runtime}, exit ${run.code}${note})${beside ? leftOutNote(beside) : ''}`, {
            ...(scoped ? { scope: scoped } : {}),
            ...ran,
            outcome: 'failed',
          }, scopeCoverage(scoped))
        } finally {
          // The tests image first: it is built FROM the browser base.
          await removeBuild(exec, tag, id)
          if (plan.browsers) await removeBuild(exec, `${tag}-browsers`, id)
          await fs.rm(scratch, { recursive: true, force: true })
          release()
        }
      }
      const out = withUndeclared(await compareWithBase(await side(ctx.headDir), () => side(ctx.baseDir, true)), services)
      // Whatever the outcome, the report says what it couldn't do (a Dockerfile built
      // without stage labels).
      return notes.size === 0 ? out : { ...out, detail: `${out.detail}; ${[...notes].join('; ')}` }
    },
  }
}

const COVERAGE_NOTE_MAX = 200

/**
 * The compose services the tests ran without because the repo named none (sandbox-qa.md section 5).
 * A pass keeps its status and says so, since a suite can skip what it can't reach; a failure says
 * so too, since the missing service may be all that is wrong.
 */
export function withUndeclared(r: GateProviderResult, services: TestServicesPlan): GateProviderResult {
  if (services.kind !== 'none' || services.undeclared.length === 0) return r
  const said = (which: string): string => `ran without ${which}; if they need one, name it under tests.services in .neat/qa.json`
  const named = said(`the compose services ${services.undeclared.join(', ')}`)
  const line = named.length <= COVERAGE_NOTE_MAX ? named : said(`the compose file's ${services.undeclared.length} image services`)
  if (r.status === 'pass') {
    // Beside what the run already says of its coverage, whose counts stay. This line leads, and stays when both don't fit.
    const both = r.coverage ? `${line}; ${r.coverage.note}` : line
    return { ...r, coverage: { ...r.coverage, note: both.length <= COVERAGE_NOTE_MAX ? both : line } }
  }
  const outcome = (r.evidence as SandboxTestsEvidence | undefined)?.outcome
  return outcome === 'failed' || outcome === 'failing-on-base' ? { ...r, detail: `${r.detail}; they ${line}` } : r
}

/** Under blast-radius on a workspace monorepo, the workspaces to test; otherwise full, with why. */
async function planScope(ctx: { headDir: string; changedPaths: string[] }, scope: GateScope): Promise<TestScope> {
  if (scope !== 'blast-radius') return { kind: 'full', why: 'the run is full' }
  const workspaces = await readWorkspaces(ctx.headDir)
  if (!workspaces) return { kind: 'full', why: 'not a workspace monorepo' }
  return scopeWorkspaces(workspaces, ctx.changedPaths, { truncated: ctx.changedPaths.length >= MAX_CHANGED_FILES })
}

/** How many left-out workspaces the evidence keeps, and how many the detail names. */
const SKIPPED_KEPT = 100
const SKIPPED_NAMED = 10
const SKIPPED_WHY: Record<SkippedWorkspace['why'], string> = { 'not-reached': "the change doesn't reach it", 'no-test-script': 'no test script' }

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

/**
 * Head's result, held against base's when head's tests fail (sandbox-qa.md section 5, neat#2214).
 * A suite that fails on base too, the same way or not, says nothing about this change: that is
 * `unknown`, already failing, never a fail on head. A base that can't be run to a result leaves
 * the failure unattributed, so it is `unknown` as well. Only a base that passes makes head's
 * failure a `fail`. Head's own pass and unknowns are returned as they are, and base never runs.
 */
export async function compareWithBase(head: GateProviderResult, runBase: () => Promise<GateProviderResult>): Promise<GateProviderResult> {
  if (head.status !== 'fail') return head
  const h = head.evidence as SandboxTestsEvidence
  const base = await runBase()
  const b = base.evidence as SandboxTestsEvidence | undefined
  const evidence: SandboxTestsEvidence = { ...h, base: { outcome: b?.outcome ?? 'no-plan', exitCode: b?.exitCode ?? null } }
  if (base.status === 'pass') return { ...head, detail: `${head.detail}; they pass on base`, evidence }
  if (base.status === 'fail') {
    return {
      name: head.name,
      status: 'unknown',
      reason: 'failing-on-base',
      detail: `tests fail on base too (exit ${b?.exitCode ?? '?'} on base, ${h.exitCode ?? '?'} on head), so the run can't tell whether this change broke any`,
      evidence: { ...evidence, outcome: 'failing-on-base' },
      ...(head.coverage ? { coverage: head.coverage } : {}),
    }
  }
  // Base's own reason: a NEAT-side cause there (no Docker) reads as NEAT's, a repo-side one as the repo's.
  return {
    name: head.name,
    status: 'unknown',
    ...(base.status === 'unknown' && base.reason ? { reason: base.reason } : {}),
    detail: `tests failed on head (exit ${h.exitCode ?? '?'}), and base's could not be run to compare: ${base.detail}`,
    evidence: { ...evidence, outcome: 'base-unrun' },
    ...(head.coverage ? { coverage: head.coverage } : {}),
  }
}
