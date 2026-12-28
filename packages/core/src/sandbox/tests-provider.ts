import type { GateTestRunner } from '@neat.is/types'
import path from 'node:path'
import type { GateConditionProvider, GateContext, GateProviderResult } from '../gate-providers.js'
import { spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { failedTests, NAME_FAILED_TESTS } from './failed-tests.js'
import { missingCommandNote } from './missing-command.js'
import { planTests } from './runtime.js'
import { readWorkspaces, type GateScope } from './test-scope.js'
import { asksBase, compareTests, passedNoTest } from './tests-compare.js'
import { decideRun, TESTS_UNKNOWN_REASON } from './tests-decide.js'
import type { SandboxTestsEvidence } from './tests-evidence.js'
import { alsoSaying, BASE_UNCHECKED, explainCompared, explainRun, sayingIgnored, withNote, withoutSaying } from './tests-explain.js'
import { rerunFailed, RERUN_RESERVE_MS } from './tests-rerun.js'
import { testsRunner, type KeptTests, type TestsRun } from './tests-run.js'

export { databaseFailures } from './tests-database.js'
export { TESTS_UNKNOWN_REASON }
export type { SandboxTestsEvidence, SandboxTestsOutcome } from './tests-evidence.js'

// The gate's `tests` condition, computed by running the head checkout's own tests (and base's, when head's fail) in a Docker
// container (#1777). Dependencies install while the image builds, which is the only step with
// network access; the tests then run with none. The container and the image are removed
// afterwards, and the only things that leave are the status, the exit code and the timings.
//
// Fail closed: when the tests could not be run to a result (no Docker, no runtime NEAT
// recognises, no tests, a build that fails, a cap that was hit), the condition is `unknown`,
// which the gate reads as not passed. `fail` means the tests ran and did not pass.

export interface SandboxTestsOptions {
  exec?: Exec
  limits?: Partial<SandboxLimits>
  installScripts?: boolean
  /** The run's scope (NEAT_GATE_SCOPE, sandbox-qa.md section 5): blast-radius narrows a workspace monorepo's tests. Full when absent. */
  scope?: GateScope
  /** When the run's time is up (epoch ms, NEAT_GATE_DEADLINE): a failing run is repeated only when it fits. */
  deadline?: number
  /** Whether the failed tests are named. NAME_FAILED_TESTS unless a test sets it. */
  nameFailedTests?: boolean
}

// The missing-command note's time, all of it: never out of what is kept back for cleaning up.
const NOTE_TIMEOUT_MS = 5_000
const NOTE_NEEDS_MS = 2_000
// Of that, what removing its container gets.
const NOTE_REMOVE_MS = 1_000
// A container that outlived the note is removed in the cleaning-up time, at most this much of it.
const NOTE_STOP_MS = 5_000
/** The note, or null when it fails or isn't there in time; `stop` then removes what it was asking. */
async function noteWithin(ms: number, stop: () => Promise<void>, note: () => Promise<string | null>): Promise<string | null> {
  const within = async <T>(work: Promise<T>, limitMs: number): Promise<T | 'late'> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), limitMs)
    })
    return Promise.race([work, late]).finally(() => clearTimeout(timer))
  }
  const said = await within(note().catch(() => null), ms)
  if (said !== 'late') return said
  await within(stop().catch(() => undefined), NOTE_STOP_MS)
  return null
}

const finished = (ran: TestsRun | undefined) => (ran?.kind === 'finished' ? ran : undefined)

/**
 * A failing check's note on the commands its image lacks, or null. The verdict is settled by then: the note
 * is only added to it, and only in time nothing else needs.
 */
async function missingNote(ctx: GateContext, kept: KeptTests, notFound: { head: string[]; base: string[] }, deadline = Infinity): Promise<string | null> {
  const noteMs = Math.min(NOTE_TIMEOUT_MS, deadline - Date.now() - RERUN_RESERVE_MS)
  const noteEnds = Date.now() + noteMs
  if (notFound.head.length === 0 || noteMs < NOTE_NEEDS_MS) return null
  return noteWithin(noteMs, kept.stopAsking, async () => {
    // Reading the repo took some of the time: with too little left, no container is started.
    const lacks = async (names: string[]): Promise<ReadonlySet<string>> => {
      const askMs = noteEnds - Date.now() - NOTE_REMOVE_MS
      return askMs < NOTE_NEEDS_MS - NOTE_REMOVE_MS ? new Set() : kept.lacks(names, askMs)
    }
    const packages = async (dir: string): Promise<string[]> => [dir, ...((await readWorkspaces(dir)) ?? []).map((w) => path.join(dir, w.dir))]
    const packageDirs = [...(await packages(ctx.headDir)), ...(await packages(ctx.baseDir))]
    return missingCommandNote({ notFound: notFound.head, onBase: notFound.base, headDir: ctx.headDir, baseDir: ctx.baseDir, packageDirs, lacks })
  })
}

/**
 * The check in four steps, each its own file: run a checkout's tests, compare head with base, decide the
 * status and its reason, and explain it in the detail, the note and the evidence.
 */
export function sandboxTestsProvider(options: SandboxTestsOptions = {}): GateConditionProvider {
  const exec = options.exec ?? spawnExec
  const namesOf = (options.nameFailedTests ?? NAME_FAILED_TESTS) ? failedTests : () => undefined
  const runnerFor = (ctx: GateContext, note: (line: string) => void) => testsRunner(ctx, { exec, limits: options.limits, installScripts: options.installScripts, scope: options.scope, namesOf, note })
  const answer = (ran: TestsRun): GateProviderResult => explainRun(ran, decideRun(ran))

  return {
    name: 'tests',
    required: true,
    section: 'sandbox',
    async run(ctx) {
      const notes = new Set<string>()
      const runner = await runnerFor(ctx, (line) => void notes.add(line))
      const ran = await runner.side('head')
      // Head's image, when its tests failed: removed once base has answered and the re-run is done.
      const kept = finished(ran)?.kept
      try {
        const head = answer(ran)
        let onBase: TestsRun | undefined
        let compared = head
        // Whether base had any is asked last (below), so it takes no time from the other checks.
        if (passedNoTest(head)) compared = alsoSaying(head, BASE_UNCHECKED)
        else if (asksBase(head)) {
          onBase = await runner.side('base')
          const base = answer(onBase)
          compared = explainCompared(head, base, compareTests(head, base), finished(ran)?.testRunner ?? finished(onBase)?.testRunner ?? null)
        }
        const leftMs = options.deadline === undefined ? Infinity : options.deadline - Date.now()
        const judged = await rerunFailed(compared, kept, { leftMs, runTimeoutMs: runner.limits().runTimeoutMs, reasons: TESTS_UNKNOWN_REASON, namesOf })
        const missing = judged.status === 'fail' && kept ? await missingNote(ctx, kept, { head: finished(ran)?.notFound ?? [], base: finished(onBase)?.notFound ?? [] }, options.deadline) : null
        const out = await sayingIgnored(missing ? withNote(judged, missing) : judged, ctx.headDir)
        // Whatever the outcome, the report says what it couldn't do (a Dockerfile built
        // without stage labels).
        return notes.size === 0 ? out : { ...out, detail: `${out.detail}; ${[...notes].join('; ')}` }
      } finally {
        await kept?.remove()
      }
    },
    // Head passed and no test ran: did the change take them away?
    async last(ctx, said, leftMs) {
      if (!passedNoTest(said)) return null
      const e = said.evidence as SandboxTestsEvidence
      // Base takes about what head took.
      if (leftMs < ((e.buildMs ?? 0) + (e.runMs ?? 0)) * 1.1) return null
      const base = answer(await (await runnerFor(ctx, () => undefined)).side('base'))
      const had = (base.evidence as SandboxTestsEvidence).testsRan
      if (had !== 'some' && had !== 'none') return null
      const planned = await planTests(ctx.headDir, { installScripts: options.installScripts })
      const head = withoutSaying(said, BASE_UNCHECKED)
      const testRunner: GateTestRunner | null = planned.ok ? planned.plan.testRunner : null
      const held = explainCompared(head, base, compareTests(head, base), testRunner)
      return held.status === 'pass' ? held : sayingIgnored(held, ctx.headDir)
    },
  }
}
