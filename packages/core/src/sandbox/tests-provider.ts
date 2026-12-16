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
} from './docker.js'
import { planTests, type SandboxRuntime } from './runtime.js'

// The gate's `tests` condition, computed by running the head checkout's own tests (and base's, when head's fail) in a Docker
// container (#1777). Dependencies install while the image builds, which is the only step with
// network access; the tests then run with none. The container and the image are removed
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
}

export interface SandboxTestsOptions {
  exec?: Exec
  limits?: Partial<SandboxLimits>
  installScripts?: boolean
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
  'context-failed': 'build-failed',
  'build-timed-out': 'repo-timeout',
  'timed-out': 'repo-timeout',
  'out-of-memory': 'capacity',
  'failing-on-base': 'failing-on-base',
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
  ): GateProviderResult => {
    const reason = status === 'unknown' ? TESTS_UNKNOWN_REASON[evidence.outcome] : undefined
    return { name: 'tests', status, detail, evidence, ...(reason ? { reason } : {}) }
  }

  return {
    name: 'tests',
    required: true,
    section: 'sandbox',
    async run(ctx) {
      const notes = new Set<string>()
      // One checkout's tests, to a result. Head always; base only when head's fail (below).
      const side = async (dir: string): Promise<GateProviderResult> => {
        const blank = { runtime: null, exitCode: null, buildMs: null, runMs: null }
        if (!(await dockerAvailable(exec))) {
          return result('unknown', 'Docker is not available, so the tests could not run', { ...blank, outcome: 'no-docker' })
        }
        const planned = await planTests(dir, { installScripts: options.installScripts })
        if (!planned.ok) {
          return result('unknown', `the tests could not run: ${planned.reason}`, { ...blank, outcome: planned.noTests ? 'no-test-command' : 'no-plan' })
        }
        const { plan } = planned
        const id = randomBytes(6).toString('hex')
        const tag = `neat-sandbox-${id}`
        // The Dockerfile lives outside the checkout, so the gate still writes nothing to it, and
        // the build reads a filtered copy of the checkout, never the checkout (context.ts).
        const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sandbox-'))
        // The image and the test container share the tag as their name.
        const release = holdResources({ containers: [tag], networks: [], images: [tag], labels: [id], dirs: [scratch] })
        try {
          const dockerfile = path.join(scratch, 'Dockerfile')
          const labelled = labelStagesIfSafe(plan.dockerfile, id)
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
          const built = { runtime: plan.runtime, exitCode: null, buildMs: build.durationMs, runMs: null }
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

          const run = await runInSandbox(exec, { image: tag, name: tag, command: plan.testCommand, limits })
          const ran = { ...built, exitCode: run.code, runMs: run.durationMs }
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
            return result('pass', `tests passed in the sandbox (${plan.runtime}, ${seconds(run.durationMs)})`, {
              ...ran,
              outcome: 'passed',
            })
          }
          if (run.code === null) {
            return result('unknown', 'the test run did not report an exit code', { ...ran, outcome: 'timed-out' })
          }
          if (plan.runtime === 'python' && run.code === PYTHON_NO_TESTS_EXIT) {
            return result('unknown', 'the test runner found no tests to run', { ...ran, outcome: 'no-tests-ran' })
          }
          return result('fail', `tests failed in the sandbox (${plan.runtime}, exit ${run.code})`, {
            ...ran,
            outcome: 'failed',
          })
        } finally {
          await removeBuild(exec, tag, id)
          await fs.rm(scratch, { recursive: true, force: true })
          release()
        }
      }
      const out = await compareWithBase(await side(ctx.headDir), () => side(ctx.baseDir))
      // Whatever the outcome, the report says what it couldn't do (a Dockerfile built
      // without stage labels).
      return notes.size === 0 ? out : { ...out, detail: `${out.detail}; ${[...notes].join('; ')}` }
    },
  }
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
    }
  }
  // Base's own reason: a NEAT-side cause there (no Docker) reads as NEAT's, a repo-side one as the repo's.
  return {
    name: head.name,
    status: 'unknown',
    ...(base.status === 'unknown' && base.reason ? { reason: base.reason } : {}),
    detail: `tests failed on head (exit ${h.exitCode ?? '?'}), and base's could not be run to compare: ${base.detail}`,
    evidence: { ...evidence, outcome: 'base-unrun' },
  }
}
