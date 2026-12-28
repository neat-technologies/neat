import type { GateTestRunner } from '@neat.is/types'
import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../gate-providers.js'
import { MAX_CHANGED_FILES } from '../pr-verdict.js'
import { holdResources, type SandboxResources } from './cleanup.js'
import { BuildContextError, copyBuildContext, envNote } from './context.js'
import {
  DEFAULT_LIMITS,
  buildImage,
  dockerAvailable,
  failedPlannedStep,
  labelStagesIfSafe,
  removeBuild,
  removeContainer,
  runInSandbox,
  STAGES_NOT_LABELLED,
  testRunSize,
  testWorkers,
  workerEnv,
  type Exec,
  type SandboxLimits,
  type SandboxRunResult,
} from './docker.js'
import type { FailedTests } from './failed-tests.js'
import { commandsNotFound } from './missing-command.js'
import { browserDockerfile, fromImage, PLAYWRIGHT_NODE_IMAGE, planTests, toolsLayerFailed, type SandboxPlan, type SandboxRuntime } from './runtime.js'
import { accountedFor } from './test-commands.js'
import { packageManagerOf, readWorkspaces, scopedTestCommand, scopeWorkspaces, type GateScope, type TestScope } from './test-scope.js'
import { databaseFailures, databaseUnreachable } from './tests-database.js'
import type { SandboxTestsEvidence } from './tests-evidence.js'
import { testsRan, type TestsRan } from './tests-ran.js'
import type { KeptRun } from './tests-rerun.js'

// The first step of `tests`: one checkout's image is built and its tests run in it. What came of it is
// facts only; tests-decide.ts says what they make of the check, and tests-explain.ts puts it into words.

// pytest and unittest (Python 3.12 on) both exit 5 when they collected nothing.
const PYTHON_NO_TESTS_EXIT = 5
/** Django's runner, and unittest before Python 3.12, exit 0 having run nothing: their closing line says so. */
export function ranNoTests(output: string): boolean {
  return /^Ran 0 tests in /m.test(output) && !/^Ran [1-9]\d* tests? in /m.test(output)
}
// `docker run`'s own exit code for a container it couldn't start.
const DOCKER_REFUSED = 125
/** How many left-out workspaces and names the evidence keeps. */
export const SKIPPED_KEPT = 100
/** How many of the workspaces that ran by themselves the report names. */
const WORKSPACES_NAMED = 10

/** Why a checkout's tests never ran. */
export type TestsStop =
  | { why: 'no-docker' }
  | { why: 'no-test-command' | 'no-plan'; reason: string }
  // The repo's Playwright version, NEAT's browser base, the image it is built from, and the browsers themselves.
  | { why: 'browser-version'; reason: string | null }
  | { why: 'browser-base' }
  | { why: 'browser-node-image' }
  | { why: 'browser-install'; what: string; afterMs: number | null }
  | { why: 'context-failed'; reason: string }
  | { why: 'build-timed-out'; afterMs: number }
  | { why: 'tools-failed' }
  | { why: 'build-failed'; step: string | null }
  | { why: 'not-on-base' }

export interface TestsStopped {
  kind: 'stopped'
  stop: TestsStop
  runtime: SandboxRuntime | null
  buildMs: number | null
}

/** Head's image after its tests failed: run them again, or ask which commands it lacks. */
export interface KeptTests extends KeptRun {
  lacks(names: string[], timeoutMs: number): Promise<ReadonlySet<string>>
  stopAsking(): Promise<void>
}

export interface TestsFinished {
  kind: 'finished'
  runtime: SandboxRuntime
  testRunner: GateTestRunner | null
  /** Folders with tests that the test command doesn't reach. */
  testsNotRun?: string[]
  buildMs: number
  scope: SandboxTestsEvidence['scope']
  limits: SandboxLimits
  run: Pick<SandboxRunResult, 'code' | 'timedOut' | 'outOfMemory' | 'durationMs'>
  /** What the output shows the tests couldn't reach. */
  needs: Pick<SandboxTestsEvidence, 'needs' | 'failures'>
  count: TestsRan
  /** Python's runner collected nothing. */
  collectedNone: boolean
  /** The commands the output says weren't found. */
  notFound: string[]
  /** Only when the tests failed. */
  failedTests?: FailedTests
  /** Only for head, when its tests failed. The caller removes it. */
  kept?: KeptTests
}

export type TestsRun = TestsStopped | TestsFinished

/** Whether the tests ran to their end and failed. */
export const testsFailed = ({ run, collectedNone }: Pick<TestsFinished, 'run' | 'collectedNone'>): boolean =>
  !run.timedOut && !run.outOfMemory && run.code !== null && run.code !== 0 && !collectedNone

export interface TestsRunOptions {
  exec: Exec
  limits?: Partial<SandboxLimits>
  installScripts?: boolean
  scope?: GateScope
  namesOf(output: string): FailedTests | undefined
  /** Something the report says whatever the outcome. */
  note(line: string): void
}

/** Under blast-radius on a workspace monorepo, the workspaces to test; otherwise full, with why. */
async function planScope(ctx: { headDir: string; changedPaths: string[] }, scope: GateScope): Promise<TestScope> {
  if (scope !== 'blast-radius') return { kind: 'full', why: 'the run is full' }
  const workspaces = await readWorkspaces(ctx.headDir)
  if (!workspaces) return { kind: 'full', why: 'not a workspace monorepo' }
  return scopeWorkspaces(workspaces, ctx.changedPaths, { truncated: ctx.changedPaths.length >= MAX_CHANGED_FILES })
}

/** One checkout's image, by its tag, with what this run has to remove. */
interface Building {
  exec: Exec
  dir: string
  plan: SandboxPlan
  id: string
  tag: string
  scratch: string
  resources: SandboxResources
  limits: SandboxLimits
  note(line: string): void
}

/**
 * The browsers the tests drive go into a base image of their own, built FROM the plain runtime image
 * before any of the repo enters (sandbox-qa.md sections 1 and 3), and the tests image is built FROM it.
 * One that can't be built is unknown, never a failed build.
 */
async function buildBrowsers({ exec, plan, id, tag, scratch, resources, limits }: Building, browsers: NonNullable<SandboxPlan['browsers']>): Promise<{ dockerfile: string; ms: number } | { stop: TestsStop; ms: number | null }> {
  if (browsers.version === null) return { stop: { why: 'browser-version', reason: browsers.why }, ms: null }
  const browserTag = `${tag}-browsers`
  const swapped = fromImage(plan.dockerfile, browserTag)
  if (!swapped) return { stop: { why: 'browser-base' }, ms: null }
  const here = await exec('docker', ['image', 'inspect', '--format', '{{.Id}}', PLAYWRIGHT_NODE_IMAGE], { timeoutMs: 30_000 })
  if (here.code !== 0 && (await exec('docker', ['pull', '--quiet', PLAYWRIGHT_NODE_IMAGE], { timeoutMs: limits.buildTimeoutMs })).code !== 0) return { stop: { why: 'browser-node-image' }, ms: null }
  const layer = path.join(scratch, 'browsers')
  await fs.mkdir(layer, { recursive: true })
  await fs.writeFile(path.join(layer, 'Dockerfile'), browserDockerfile(swapped.base, browsers))
  // Registered before its build starts, so a stop mid-build removes it.
  resources.images.push(browserTag)
  const installed = await buildImage(exec, { contextDir: layer, dockerfile: path.join(layer, 'Dockerfile'), tag: browserTag, id, timeoutMs: limits.buildTimeoutMs })
  if (installed.timedOut || installed.code !== 0) {
    return { stop: { why: 'browser-install', what: `${browsers.browsers.join(', ')} for Playwright ${browsers.version}`, afterMs: installed.timedOut ? limits.buildTimeoutMs : null }, ms: installed.durationMs }
  }
  return { dockerfile: swapped.dockerfile, ms: installed.durationMs }
}

/** The tests image: the browsers' base when they need one, then the checkout's filtered copy in it. */
async function buildTestsImage(b: Building): Promise<{ stop: TestsStop; buildMs: number | null } | { buildMs: number }> {
  const { exec, dir, plan, id, tag, scratch, limits, note } = b
  const base = plan.browsers ? await buildBrowsers(b, plan.browsers) : { dockerfile: plan.dockerfile, ms: 0 }
  if ('stop' in base) return { stop: base.stop, buildMs: base.ms }
  const dockerfile = path.join(scratch, 'Dockerfile')
  const labelled = labelStagesIfSafe(base.dockerfile, id)
  if (!labelled.labelled) note(STAGES_NOT_LABELLED)
  await fs.writeFile(dockerfile, labelled.dockerfile)
  const contextDir = path.join(scratch, 'context')
  try {
    const left = envNote(await copyBuildContext(dir, contextDir))
    if (left) note(left)
  } catch (err) {
    if (!(err instanceof BuildContextError)) throw err
    return { stop: { why: 'context-failed', reason: err.message }, buildMs: null }
  }
  const build = await buildImage(exec, { contextDir, dockerfile, tag, id, timeoutMs: limits.buildTimeoutMs })
  const buildMs = build.durationMs + base.ms
  if (build.timedOut) return { stop: { why: 'build-timed-out', afterMs: limits.buildTimeoutMs }, buildMs }
  if (build.code !== 0 && toolsLayerFailed(build)) return { stop: { why: 'tools-failed' }, buildMs }
  if (build.code !== 0) return { stop: { why: 'build-failed', step: failedPlannedStep(build, plan.dockerfile) ?? null }, buildMs }
  return { buildMs }
}

/** The command for the run's scope, and that scope as the evidence has it. Null when base has none of its workspaces. */
async function scopedCommand(dir: string, plan: SandboxPlan, scope: TestScope, onBase: boolean, asked: GateScope | undefined): Promise<{ command: string[]; scope: SandboxTestsEvidence['scope'] } | null> {
  if (scope.kind === 'full') return { command: plan.testCommand, scope: { kind: 'full', ...(asked === 'blast-radius' ? { why: scope.why } : {}) } }
  if (plan.runtime !== 'node') return { command: plan.testCommand, scope: undefined }
  // Base runs the same set, less any workspace it doesn't have.
  const present = onBase ? new Set((await readWorkspaces(dir))?.map((w) => w.name) ?? []) : null
  const set = present ? { ...scope, test: scope.test.filter((n) => present.has(n)), build: scope.build.filter((n) => present.has(n)) } : scope
  if (set.test.length === 0) return null
  const over = set.skipped.length - SKIPPED_KEPT
  return {
    command: scopedTestCommand(await packageManagerOf(dir), set),
    scope: { kind: 'workspaces', workspaces: set.test, of: set.total, skipped: set.skipped.slice(0, SKIPPED_KEPT), ...(over > 0 ? { skippedLeftOut: over } : {}) },
  }
}

/** The run itself, once more on half the workers when the kernel killed it at its cap. `again` runs it as it ended. */
async function runCommand({ exec, tag, limits, note }: Building, command: string[]): Promise<{ run: SandboxRunResult; again: KeptRun['again'] }> {
  // The tail too: the runner's closing summary is what says which failures are the database's.
  const attempt = async (workers: number, runTimeoutMs = limits.runTimeoutMs): Promise<SandboxRunResult> => {
    const opts = { image: tag, name: tag, command, limits: { ...limits, runTimeoutMs }, env: workerEnv(workers), keepTail: true }
    const pinned = await runInSandbox(exec, { ...opts, pinCpus: workers })
    // Docker wouldn't pin those CPUs: the run goes ahead on all of them.
    return pinned.code === DOCKER_REFUSED ? runInSandbox(exec, opts) : pinned
  }
  let workers = testWorkers(limits)
  let run = await attempt(workers)
  const fewer = Math.floor(workers / 2)
  if (run.outOfMemory && fewer >= 1) {
    note(`the tests ran out of memory on ${workers} CPUs, so they ran again on ${fewer}`)
    workers = fewer
    run = await attempt(workers)
  }
  // The second run gets the CPUs and worker counts the first ended on.
  return { run, again: (runTimeoutMs) => attempt(workers, runTimeoutMs) }
}

/** Ask the image which of these commands it lacks, in a fresh container: Node says ENOENT for a missing working directory too. */
async function lacking({ exec, tag, limits }: Building, names: string[], runTimeoutMs: number): Promise<ReadonlySet<string>> {
  const command = ['sh', '-c', 'for n; do command -v -- "$n" >/dev/null 2>&1 || echo "$n"; done', 'sh', ...names]
  const asked = await runInSandbox(exec, { image: tag, name: tag, command, limits: { ...limits, runTimeoutMs } })
  return new Set(asked.code === 0 && !asked.timedOut ? asked.stdout.split('\n') : [])
}

async function buildAndRun(b: Building, scope: TestScope, onBase: boolean, remove: () => Promise<void>, options: TestsRunOptions): Promise<TestsRun> {
  const { dir, plan, limits, note } = b
  const { runtime } = plan
  const built = await buildTestsImage(b)
  if ('stop' in built) return { kind: 'stopped', stop: built.stop, runtime, buildMs: built.buildMs }
  if (plan.testWorkspaces && scope.kind === 'full') {
    const over = plan.testWorkspaces.length - WORKSPACES_NAMED
    note(`the root has no test script, so each workspace's own ran: ${plan.testWorkspaces.slice(0, WORKSPACES_NAMED).join(', ')}${over > 0 ? ` and ${over} more` : ''}`)
  }
  const scoped = await scopedCommand(dir, plan, scope, onBase, options.scope)
  if (!scoped) return { kind: 'stopped', stop: { why: 'not-on-base' }, runtime, buildMs: null }
  const { run, again } = await runCommand(b, scoped.command)
  const output = `${run.stdout}\n${run.stderr}`
  const seen = testsRan(run.stdout, run.stderr, run.code)
  const collectedNone = runtime === 'python' && (run.code === PYTHON_NO_TESTS_EXIT || (run.code === 0 && plan.testRunner === 'unittest' && ranNoTests(output)))
  const failed = testsFailed({ run, collectedNone })
  const failedTests = failed ? options.namesOf(output) : undefined
  return {
    kind: 'finished',
    runtime,
    testRunner: plan.testRunner,
    ...(plan.testsNotRun ? { testsNotRun: plan.testsNotRun } : {}),
    buildMs: built.buildMs,
    scope: scoped.scope,
    limits,
    run: { code: run.code, timedOut: run.timedOut, outOfMemory: run.outOfMemory, durationMs: run.durationMs },
    needs: run.code !== 0 && databaseUnreachable(output) ? { needs: 'database', failures: databaseFailures(output) } : {},
    count: runtime === 'node' ? await accountedFor(seen, dir, scoped.scope?.kind === 'workspaces' ? scoped.scope.workspaces : plan.testWorkspaces) : seen,
    collectedNone,
    notFound: commandsNotFound(output),
    ...(failedTests ? { failedTests } : {}),
    ...(failed && !onBase ? { kept: { again, remove, lacks: (names, timeoutMs) => lacking(b, names, timeoutMs), stopAsking: () => removeContainer(b.exec, b.tag) } } : {}),
  }
}

export interface TestsRunner {
  side(which: 'head' | 'base'): Promise<TestsRun>
  /** What a run gets of the machine, once Docker has said how big it is. */
  limits(): SandboxLimits
}

/** Runs either checkout's tests, both under one scope and one size. Under blast-radius the scope is read from head. */
export async function testsRunner(ctx: GateContext, options: TestsRunOptions): Promise<TestsRunner> {
  const { exec, note } = options
  let sized: SandboxLimits | undefined
  const scope = await planScope(ctx, options.scope ?? 'full')
  return {
    limits: () => sized ?? { ...DEFAULT_LIMITS, ...options.limits },
    async side(which) {
      const dir = which === 'head' ? ctx.headDir : ctx.baseDir
      if (!(await dockerAvailable(exec))) return { kind: 'stopped', stop: { why: 'no-docker' }, runtime: null, buildMs: null }
      const limits = (sized ??= { ...DEFAULT_LIMITS, ...(await testRunSize(exec)), ...options.limits })
      const planned = await planTests(dir, { installScripts: options.installScripts })
      if (!planned.ok) return { kind: 'stopped', stop: { why: planned.noTests ? 'no-test-command' : 'no-plan', reason: planned.reason }, runtime: null, buildMs: null }
      const { plan } = planned
      const id = randomBytes(6).toString('hex')
      const tag = `neat-sandbox-${id}`
      // The Dockerfile lives outside the checkout, so the gate still writes nothing to it, and
      // the build reads a filtered copy of the checkout, never the checkout (context.ts).
      const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sandbox-'))
      // The image and the test container share the tag as their name.
      const resources: SandboxResources = { containers: [tag], networks: [], images: [tag], labels: [id], dirs: [scratch] }
      const release = holdResources(resources)
      const remove = async (): Promise<void> => {
        // The tests image first: it is built FROM the browser base.
        await removeBuild(exec, tag, id)
        if (plan.browsers) await removeBuild(exec, `${tag}-browsers`, id)
        await fs.rm(scratch, { recursive: true, force: true })
        release()
      }
      let ran: TestsRun | undefined
      try {
        ran = await buildAndRun({ exec, dir, plan, id, tag, scratch, resources, limits, note }, scope, which === 'base', remove, options)
        return ran
      } finally {
        // Head's image outlives a failed run until base has answered and the re-run is done.
        if (ran?.kind !== 'finished' || !ran.kept) await remove()
      }
    },
  }
}
