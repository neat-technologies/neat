// The daemon's local Recon run (rest-api.md, the Recon run routes; neat#1991). POST /recon/runs
// starts `neat gate --sandbox --json` in the project's checkout, in the user's Docker. The daemon
// spawns its own Node on its own CLI with fixed arguments and no shell: nothing from a request
// reaches the arguments, the environment or the working directory. The only variable it adds is
// the run id it generated, NEAT_RECON_RUN_ID, which the CLI writes into the record it posts.
//
// One run at a time per project, under the suite's minutes, capped at 30. A run whose process ends
// without a record carrying its id is `unknown` (`budget` past the deadline, else `worker-lost`),
// never a pass. A daemon restart forgets the run in flight; its record still lands when it ends.

import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import {
  ReconRunViewSchema,
  type GateRunRecord,
  type GateUnknownReason,
  type ReconRunView,
  type ReconScope,
  type ReconSubject,
  type ReconSubjectKey,
  type ReconVerdictAnswer,
  type ReconVerdictQuery,
} from '@neat.is/types'
import { readGateRuns } from './gate-runs.js'
import { reconFindingsPath } from './recon-explore.js'
import { viewOfGateRun } from './recon-run.js'
import { readSubject as readSubjectDefault } from './recon-subject.js'
import { readReconSuite } from './sandbox/recon-suite.js'

/** The most a local run may take, in minutes: a pull request run's budget (neat#1932). */
export const LOCAL_RUN_MAX_MINUTES = 30
const LOST_KEPT = 50
/** How long a process group gets after SIGTERM before SIGKILL, and after SIGKILL before the slot is freed. */
export const KILL_GRACE_MS = 10_000

export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => Pick<ChildProcess, 'pid' | 'on' | 'unref'>

export interface LocalReconDeps {
  spawn?: SpawnFn
  /** The CLI entry the run executes. Defaults to the `cli.cjs` beside the running daemon's entry. */
  cliEntry?: string
  readSubject?: (dir: string) => Promise<ReconSubject>
  readRuns?: (ledgerPath: string) => Promise<GateRunRecord[]>
  kill?: (pid: number, signal: NodeJS.Signals) => void
  now?: () => Date
  newId?: () => string
}

interface InFlight {
  runId: string
  startedAt: string
  subject: ReconSubjectKey
  timer: NodeJS.Timeout
  timedOut: boolean
}

interface Lost {
  runId: string
  subject: ReconSubjectKey
  reason: Extract<GateUnknownReason, 'budget' | 'worker-lost'>
  startedAt: string
  completedAt: string
}

export class ReconRunnerUnavailableError extends Error {}

const keyOf = (s: ReconSubject): ReconSubjectKey => ({
  owner: s.owner,
  name: s.name,
  commit: s.commit,
  subjectDigest: s.subjectDigest,
  // gate --sandbox checks the whole suite until D4's selection reaches it, so a local run is `full`.
  scope: 'full',
})

/** Whether a run on `run`'s subject answers `query`: exact on repository, commit and digest; `full` answers both scopes. */
export function answersSubject(run: ReconSubjectKey | undefined, query: ReconVerdictQuery): boolean {
  if (!run) return false
  return (
    run.owner === (query.owner ?? null) &&
    run.name === (query.name ?? null) &&
    run.commit === query.commit &&
    run.subjectDigest === query.subjectDigest &&
    (run.scope === query.scope || run.scope === 'full')
  )
}

function defaultCliEntry(): string | undefined {
  const entry = process.argv[1]
  if (!entry) return undefined
  const candidate = path.join(path.dirname(entry), 'cli.cjs')
  return existsSync(candidate) ? candidate : undefined
}

export class LocalReconRunner {
  private readonly inFlight = new Map<string, InFlight>()
  private readonly lost = new Map<string, Lost[]>()
  private readonly deps: Required<Omit<LocalReconDeps, 'cliEntry'>> & { cliEntry?: string }

  constructor(deps: LocalReconDeps = {}) {
    this.deps = {
      spawn: deps.spawn ?? (nodeSpawn as unknown as SpawnFn),
      readSubject: deps.readSubject ?? readSubjectDefault,
      readRuns: deps.readRuns ?? readGateRuns,
      kill: deps.kill ?? ((pid, sig) => process.kill(-pid, sig)),
      now: deps.now ?? (() => new Date()),
      newId: deps.newId ?? (() => randomBytes(8).toString('hex')),
      ...(deps.cliEntry ? { cliEntry: deps.cliEntry } : {}),
    }
  }

  private runningView(r: InFlight): ReconRunView {
    return ReconRunViewSchema.parse({
      where: 'local',
      runId: r.runId,
      status: 'running',
      verdict: 'in-flight',
      blocks: true,
      subject: { owner: r.subject.owner, name: r.subject.name, commit: r.subject.commit, subjectDigest: r.subject.subjectDigest, scope: r.subject.scope },
      conditions: [],
      directives: [],
      startedAt: r.startedAt,
    })
  }

  private lostView(l: Lost): ReconRunView {
    return ReconRunViewSchema.parse({
      where: 'local',
      runId: l.runId,
      status: 'completed',
      verdict: 'unknown',
      blocks: true,
      reason: l.reason,
      subject: { owner: l.subject.owner, name: l.subject.name, commit: l.subject.commit, subjectDigest: l.subject.subjectDigest, scope: l.subject.scope },
      conditions: [],
      directives: [],
      startedAt: l.startedAt,
      completedAt: l.completedAt,
    })
  }

  /**
   * Start a run for `project` in `scanPath`, or answer the one in flight (`started: false`).
   * Throws NotAGitCheckoutError outside a checkout, ReconRunnerUnavailableError without a CLI.
   */
  async start(project: string, scanPath: string, ledgerPath: string | undefined): Promise<{ started: boolean; view: ReconRunView }> {
    const running = this.inFlight.get(project)
    if (running) return { started: false, view: this.runningView(running) }
    const cliEntry = this.deps.cliEntry ?? defaultCliEntry()
    if (!cliEntry) throw new ReconRunnerUnavailableError("this daemon can't find its own CLI to run `neat gate --sandbox`")
    const subject = keyOf(await this.deps.readSubject(scanPath))
    const suite = await readReconSuite(scanPath)
    const asked = suite.ok ? suite.suite.budgets?.minutes : undefined
    const minutes = Math.min(LOCAL_RUN_MAX_MINUTES, asked && asked > 0 ? asked : LOCAL_RUN_MAX_MINUTES)

    // Another start may have won while the reads above awaited. From this check to the slot being
    // taken below there is no await, so two concurrent starts spawn one process.
    const raced = this.inFlight.get(project)
    if (raced) return { started: false, view: this.runningView(raced) }

    const runId = this.deps.newId()
    const startedAt = this.deps.now().toISOString()
    // Fixed arguments, no shell; the request contributes nothing here. The one optional argument is
    // the daemon's own findings file for this project, when an explore session has kept one
    // (recon-explore.md section 4), so every later run replays those findings with no model.
    const findings = ledgerPath ? reconFindingsPath(ledgerPath, project) : null
    const args = [cliEntry, 'gate', '--sandbox', '--json', ...(findings && existsSync(findings) ? ['--findings', findings] : [])]
    const child = this.deps.spawn(process.execPath, args, {
      cwd: scanPath,
      env: { ...process.env, NEAT_RECON_RUN_ID: runId },
      detached: true,
      stdio: 'ignore',
      shell: false,
    })
    // Set once the process has exited (or the slot was freed without an exit). After that no signal
    // is sent: its process group id may already belong to an unrelated group.
    let ended = false
    const escalation: NodeJS.Timeout[] = []
    const signal = (sig: NodeJS.Signals) => {
      if (ended || !child.pid) return
      try {
        this.deps.kill(child.pid, sig)
      } catch {
        // already gone
      }
    }
    const run: InFlight = {
      runId,
      startedAt,
      subject,
      timedOut: false,
      timer: setTimeout(() => {
        run.timedOut = true
        signal('SIGTERM')
        // A process group that ignores SIGTERM is killed, and a run whose exit never comes is
        // settled anyway, so a wedged child can't hold the project's slot forever.
        const kill = setTimeout(() => {
          signal('SIGKILL')
          const release = setTimeout(end, KILL_GRACE_MS)
          release.unref?.()
          escalation.push(release)
        }, KILL_GRACE_MS)
        kill.unref?.()
        escalation.push(kill)
      }, minutes * 60_000),
    }
    run.timer.unref?.()
    this.inFlight.set(project, run)
    const end = () => {
      if (ended) return
      ended = true
      clearTimeout(run.timer)
      for (const t of escalation) clearTimeout(t)
      if (this.inFlight.get(project) === run) this.inFlight.delete(project)
      void this.settle(project, run, ledgerPath)
    }
    child.on('exit', end)
    child.on('error', end)
    child.unref()
    return { started: true, view: this.runningView(run) }
  }

  /** After the process ends: a run with no record carrying its id is `unknown`, never a pass. */
  private async settle(project: string, run: InFlight, ledgerPath: string | undefined): Promise<void> {
    const runs = ledgerPath ? await this.deps.readRuns(ledgerPath).catch(() => []) : []
    if (runs.some((r) => r.reconRunId === run.runId)) return
    const list = this.lost.get(project) ?? []
    list.push({ runId: run.runId, subject: run.subject, reason: run.timedOut ? 'budget' : 'worker-lost', startedAt: run.startedAt, completedAt: this.deps.now().toISOString() })
    this.lost.set(project, list.slice(-LOST_KEPT))
  }

  /** The run in flight, else the newest finished run (stored, or ended without a record). Null when none. */
  async current(project: string, ledgerPath: string | undefined): Promise<ReconRunView | null> {
    const running = this.inFlight.get(project)
    if (running) return this.runningView(running)
    const runs = ledgerPath ? await this.deps.readRuns(ledgerPath) : []
    const stored = runs[runs.length - 1]
    const lost = (this.lost.get(project) ?? []).at(-1)
    if (stored && (!lost || (stored.computedAt ?? '') >= lost.completedAt)) return viewOfGateRun(stored)
    return lost ? this.lostView(lost) : null
  }

  /**
   * One subject's verdict (GET /recon/verdict): exact on repository, commit, digest and scope, a
   * `full` run answering both scopes. The newest finished run on the subject decides; with none,
   * a run in flight on it is `in-flight`; else `none`. A run on another subject is never the answer.
   */
  async verdict(project: string, ledgerPath: string | undefined, query: ReconVerdictQuery): Promise<ReconVerdictAnswer> {
    const runs = ledgerPath ? await this.deps.readRuns(ledgerPath) : []
    type Finished = { at: string; view: ReconRunView }
    const finished: Finished[] = [
      ...runs.filter((r) => answersSubject(r.subject, query)).map((r) => ({ at: r.computedAt ?? '', view: viewOfGateRun(r) })),
      ...(this.lost.get(project) ?? []).filter((l) => answersSubject(l.subject, query)).map((l) => ({ at: l.completedAt, view: this.lostView(l) })),
    ].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    const newest = finished.at(-1)
    if (newest) {
      const v = newest.view
      return {
        verdict: v.verdict,
        blocks: v.verdict !== 'passed',
        ...(v.runId ? { runId: v.runId } : {}),
        scope: v.subject.scope,
        ...(v.completedAt ? { completedAt: v.completedAt } : {}),
      }
    }
    const running = this.inFlight.get(project)
    if (running && answersSubject(running.subject, query)) {
      return { verdict: 'in-flight', blocks: true, runId: running.runId, scope: running.subject.scope }
    }
    return { verdict: 'none', blocks: true }
  }

  /** The scope a local run records, whatever was asked (rest-api.md: `full` until D4 reaches gate --sandbox). */
  static recordedScope(_asked: ReconScope | undefined): ReconScope {
    return 'full'
  }
}
