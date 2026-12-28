import type { GateProviderResult } from '../../gate-providers.js'
import { planTests } from '../runtime.js'
import { readWorkspaces } from '../test-scope.js'
import type { Exec } from '../docker.js'
import { namedFailures, type FailedTests } from '../failed-tests.js'
import { planFromCi } from './image.js'
import { CI_UNREAD_TEXT, type CiJobPlan, type CiRead, type CiService, type CiTestsEvidence, type CiUnread } from './plan.js'
import { chooseCiJob, readCi, type CiChoice } from './read.js'
import { namesPaths } from './shell.js'

// The tests condition's second source (sandbox-qa.md sections 3 and 5, ADR-326): the job the
// repo's own CI tests with, read from base. NEAT's own rules run first, whole, and their pass or
// fail stands. CI's commands are base's and can cover less than the repo's own test script, so
// they are tried only when those rules had nothing to run. tests-provider.ts runs what this hands
// it, in the same image build and the same container as any other test command.

/** The most CI's turn may take, base included. */
export const CI_TURN_MS = 5 * 60 * 1000
/** Kept for the checks after this one before CI's turn gets any of a run's time. */
export const LATER_CHECKS_MS = 20 * 60 * 1000
const MIN_TURN_MS = 60_000
const MIN_SIDE_MS = 20_000
const UNREAD_KEPT = 20

/** CI's turn, from the run's deadline (epoch ms) when it has one. 0 is none. */
export function ciTurnMs(deadline: number | undefined, now: number): number {
  if (deadline === undefined) return CI_TURN_MS
  const over = deadline - now - LATER_CHECKS_MS
  return over < MIN_TURN_MS ? 0 : Math.min(CI_TURN_MS, over)
}

const outcome = (r: GateProviderResult): string | undefined => (r.evidence as { outcome?: string } | undefined)?.outcome
/** NEAT's own rules had nothing to run. Every other unknown had a plan, or lacks what CI's commands would lack too. */
const nothingToRun = (r: GateProviderResult): boolean => r.status === 'unknown' && (outcome(r) === 'no-test-command' || outcome(r) === 'no-plan')
/** A pass in which some test ran, never an empty one (no-regression-gate.md section 5). */
const judged = (r: GateProviderResult): boolean => r.status === 'pass' && r.judged === true

export interface CiTurn {
  read: CiRead
  choice: CiChoice
  /** The job's steps for a runtime the image doesn't have. */
  leftOut: CiUnread[]
  changedOnHead: boolean
}

export type CiStart =
  | { kind: 'turn'; turn: CiTurn }
  /** The first answer only, with what to say about CI, if anything. */
  | { kind: 'today'; job: CiJobPlan | null; note: string | null; changedOnHead: boolean; read: CiRead }

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const known = (j: CiJobPlan): unknown => ({ ...j, unread: [] })

interface Checkouts {
  baseDir: string
  headDir: string
  changedPaths: string[]
}

/** What CI has to offer after an unknown, read from base. `wanted` is false when CI's commands wouldn't help. */
export async function startCi(ctx: Checkouts, wanted: boolean): Promise<CiStart> {
  const read = await readCi(ctx.baseDir)
  const onHead = await readCi(ctx.headDir)
  const packages = new Map((await readWorkspaces(ctx.baseDir).catch(() => null))?.map((w) => [w.name, w.dir]) ?? [])
  const choice = chooseCiJob(read, ctx.changedPaths, packages)
  const job = choice?.job ?? read.jobs[0] ?? null
  const changedOnHead = job
    ? !onHead.jobs.some((j) => j.file === job.file && j.job === job.job && same(known(j), known(job)))
    : !same(read.jobs, onHead.jobs)
  const today = (note: string | null): CiStart => ({ kind: 'today', job, note, changedOnHead, read })
  if (!wanted) return today(null)
  if (!read.found) return today(onHead.jobs.length > 0 ? 'this change adds CI that NEAT reads once it is on the base branch' : null)
  // The change took the test command away. CI covering less must not make a pass of that.
  if ((await planTests(ctx.baseDir)).ok) return today('the base branch has a test command and this change has none')
  if (!choice) return today(whyNone(read))
  if (!choice.touched) return today(`CI's test job (${where(choice.job)}) is for a part of the repo this change leaves alone`)
  const planned = await planFromCi(ctx.baseDir, choice.job)
  if (!planned.ok) return today(`NEAT read CI's test job (${where(choice.job)}), but ${planned.reason}`)
  const { job: from } = choice
  const left: CiUnread[] = Array.from({ length: planned.leftOut }, () => ({ file: from.file, job: from.job, why: 'other-runtime' as const }))
  return { kind: 'turn', turn: { read, choice, leftOut: left, changedOnHead } }
}

export interface CiRuns {
  /** NEAT's own rules, whole: head, and base when head fails. */
  today(): Promise<GateProviderResult>
  /** One side's tests by CI's commands, each build and run cut to the time CI's turn has left. */
  ci(side: 'head' | 'base', job: CiJobPlan, within: (exec: Exec) => Exec): Promise<GateProviderResult>
  /** Head's result held against base's (neat#2214). */
  compare(head: GateProviderResult, base: () => Promise<GateProviderResult>): Promise<GateProviderResult>
  /** Head's one second run when the result is a fail (neat#2465), in at most the time left. */
  rerun(first: GateProviderResult, leftMs: number): Promise<GateProviderResult>
  /** The run's deadline, epoch ms. */
  deadline?: number
  now?: () => number
}

export async function runTestsWithCi(ctx: Checkouts, runs: CiRuns): Promise<GateProviderResult> {
  const today = await runs.today()
  if (today.status !== 'unknown') return today
  try {
    const start = await startCi(ctx, nothingToRun(today))
    return start.kind === 'today' ? tellToday(today, start) : await takeTurn(today, start.turn, runs)
  } catch {
    // CI is a second source: when reading it goes wrong, the first answer is still the answer.
    return today
  }
}

async function takeTurn(today: GateProviderResult, turn: CiTurn, runs: CiRuns): Promise<GateProviderResult> {
  const { job } = turn.choice
  const keep = (note: string): GateProviderResult => tellToday(today, { kind: 'today', job, note: `${where(job)} ${note}`, changedOnHead: false, read: turn.read })
  const now = runs.now ?? Date.now
  const ms = ciTurnMs(runs.deadline, now())
  if (ms === 0) return keep("wasn't tried, so the other checks keep their time")
  const end = now() + ms
  const limit = `${Math.round(ms / 1000)}s`
  const within = (exec: Exec): Exec => (cmd, args, opts) =>
    exec(cmd, args, args[0] === 'build' || args[0] === 'run' ? { ...opts, timeoutMs: Math.max(1000, Math.min(opts.timeoutMs, end - now())) } : opts)
  const head = await runs.ci('head', job, within)
  if (judged(head)) return tellCi(head, turn)
  if (head.status === 'pass') return keep('was tried next, and its commands ran no tests')
  if (head.status === 'unknown') return end - now() < 1000 ? keep(`was tried next, and didn't finish in the ${limit} it may take`) : tellCi(head, turn)
  if (end - now() < MIN_SIDE_MS) return keep("was tried next. Its commands fail on this change, and there was no time left to try them on the base branch, so NEAT can't say this change broke them")
  const base = await runs.ci('base', job, within)
  if (base.status === 'unknown' && end - now() < 1000) return keep(`was tried next. Its commands fail on this change, and the base branch's didn't finish in the ${limit} both sides may take, so NEAT can't say this change broke them`)
  if (base.status === 'pass' && !judged(base)) return keep('was tried next. Its commands fail on this change and run no tests on the base branch')
  // Base's commands, held against a change to those commands: a renamed script or a newer runtime
  // fails them without breaking anything.
  if (judged(base) && turn.changedOnHead) {
    return withEvidence(keep("was tried next. The base branch's commands pass there and fail on this change, which also changes what CI runs, so NEAT can't say it broke them"), job, turn.read, false, true)
  }
  // A fail is run once more like any other (section 5, Flakes), inside CI's own time.
  const out = await runs.rerun(await runs.compare(head, async () => base), end - now())
  if (outcome(out) !== 'no-time-to-rerun') return tellCi(out, turn)
  const names = namedFailures((head.evidence as { failedTests?: FailedTests } | undefined)?.failedTests)
  return keep(`was tried next. Its commands fail on this change and pass on the base branch, and a second run didn't fit in the ${limit} they may all take, so NEAT can't say they fail every time${names ? `. Failed the first time: ${names}` : ''}`)
}

/** Which job, in words fit for a public pull request. */
function where(job: CiJobPlan): string {
  const file = /^[\w./-]{1,120}$/.test(job.file) ? job.file : "the repo's CI file"
  const name = /^[A-Za-z_][\w-]{0,80}$/.test(job.job) ? `job ${job.job}` : 'its test job'
  return `${file}, ${name}`
}

const SAFE_VALUE = /^[\w .+@:/-]{1,60}$/

function entryOf(job: CiJobPlan): { entry: Record<string, string>; of: number } | undefined {
  if (!job.matrix) return undefined
  const safe = Object.entries(job.matrix.entry).filter(([k, v]) => /^[\w-]{1,40}$/.test(k) && SAFE_VALUE.test(v))
  return { entry: Object.fromEntries(safe.slice(0, 6)), of: job.matrix.of }
}

const SERVICE_NAMES: Readonly<Record<string, string>> = {
  postgres: 'Postgres', postgresql: 'Postgres', postgis: 'PostGIS', pgvector: 'Postgres with pgvector', redis: 'Redis', valkey: 'Valkey', mysql: 'MySQL', mariadb: 'MariaDB',
  mongo: 'MongoDB', mongodb: 'MongoDB', elasticsearch: 'Elasticsearch', opensearch: 'OpenSearch', rabbitmq: 'RabbitMQ', minio: 'MinIO', memcached: 'Memcached', clickhouse: 'ClickHouse',
}

/** `postgres:16-alpine` as "Postgres 16". */
export function serviceLabel(service: CiService): string {
  const [ref] = service.image.split('@')
  const leaf = ref!.split('/').pop()!
  const [name, tag = ''] = leaf.split(':')
  const version = tag.match(/^v?(\d+(?:\.\d+)?)/)?.[1]
  return `${SERVICE_NAMES[name!.toLowerCase()] ?? name!.slice(0, 40)}${version ? ` ${version}` : ''}`
}

const listed = (xs: readonly string[]): string => (xs.length < 2 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`)

function servicesNote(job: CiJobPlan): string {
  if (job.services.length === 0) return ''
  return `; your CI starts ${listed(job.services.slice(0, 6).map(serviceLabel))} for this job; NEAT doesn't yet`
}

function whyNone(read: CiRead): string | null {
  const lost = [...read.unread, ...read.jobs.flatMap((j) => j.unread)].find((u) => u.tests)
  if (lost) return `NEAT couldn't use the test job in ${/^[\w./-]{1,120}$/.test(lost.file) ? lost.file : "the repo's CI"}: ${CI_UNREAD_TEXT[lost.why]}`
  return null
}

function withEvidence(r: GateProviderResult, job: CiJobPlan | null, read: CiRead, used: boolean, changedOnHead: boolean): GateProviderResult {
  if (!job) return r
  const matrix = entryOf(job)
  const unread = [...job.unread, ...read.unread.filter((u) => u.tests)].slice(0, UNREAD_KEPT).map((u: CiUnread) => ({ ...(u.job && /^[\w-]{1,80}$/.test(u.job) ? { job: u.job } : {}), ...(u.step ? { step: u.step } : {}), why: u.why }))
  const others = read.jobs.filter((j) => !(j.file === job.file && j.job === job.job) && !j.beside).length
  const ci: CiTestsEvidence = {
    file: /^[\w./-]{1,120}$/.test(job.file) ? job.file : '(CI file)',
    job: /^[\w-]{1,80}$/.test(job.job) ? job.job : '(job)',
    used,
    ...(matrix ? { matrix } : {}),
    ...(changedOnHead ? { changedOnHead: true as const } : {}),
    ...(job.services.length > 0 ? { services: job.services.map(({ name, image }) => ({ name, image })) } : {}),
    ...(others > 0 ? { otherJobs: others } : {}),
    ...(unread.length > 0 ? { unread } : {}),
  }
  return { ...r, evidence: { ...(r.evidence as object | undefined), ci } }
}

/** A result by CI's commands: which job, what differs on head, and what it leaves out. */
function tellCi(r: GateProviderResult, turn: CiTurn): GateProviderResult {
  const { choice, read, changedOnHead } = turn
  const job = turn.leftOut.length > 0 ? { ...choice.job, unread: [...choice.job.unread, ...turn.leftOut] } : choice.job
  const entry = entryOf(job)
  const picked = entry && entry.of > 1 ? `, matrix entry ${Object.entries(entry.entry).map(([k, v]) => `${k} ${v}`).join(', ') || '1'} of ${entry.of}` : ''
  const changed = changedOnHead ? '; this change also changes what CI runs, and NEAT ran the base branch\'s commands' : ''
  const left = leftOutOf(job, choice, read)
  const part = left.length > 0 && (r.status === 'pass' || r.status === 'fail') ? `; only part of the repo's tests: ${left.join(', ')}` : ''
  const detail = `${r.detail}; commands from ${where(job)}${picked}${part}${changed}${servicesNote(job)}`
  // A pass keeps its own word that it judged something; the note beside it never says it was empty.
  const out = { ...r, detail, ...(left.length > 0 && !r.coverage ? { coverage: { note: left.join('; ') } } : {}) } as GateProviderResult
  return withEvidence(out, job, read, true, changedOnHead)
}

/** What CI's commands leave out of the repo's tests, in counts and NEAT's own words. */
function leftOutOf(job: CiJobPlan, choice: CiChoice, read: CiRead): string[] {
  const left: string[] = []
  const others = read.jobs.filter((j) => !(j.file === job.file && j.job === job.job) && !j.beside).length
  const lostJobs = read.unread.filter((u) => u.tests).length
  if (choice.folder !== '.') left.push('limited to one folder of the repo')
  else if (job.steps.filter((s) => s.kind === 'test').every((s) => namesPaths(s.script))) left.push('limited to the paths its command names')
  if (others > 0) left.push(`${others} other test ${others === 1 ? 'job' : 'jobs'} in CI not run`)
  if (lostJobs > 0) left.push(`${lostJobs} more NEAT couldn't read`)
  if (job.matrix && !job.matrix.same) left.push(`1 of ${job.matrix.of} parts of CI's test matrix run`)
  if (job.services.length > 0) left.push(`run without ${listed(job.services.slice(0, 6).map(serviceLabel))}, which CI starts`)
  if (job.unread.length > 0) left.push(`${job.unread.length} ${job.unread.length === 1 ? 'step' : 'steps'} of the CI job not run`)
  return left
}

/** The first answer, unchanged but for what CI would have added. */
function tellToday(r: GateProviderResult, start: Extract<CiStart, { kind: 'today' }>): GateProviderResult {
  const { job, note, read, changedOnHead } = start
  const said = [
    ...(note ? [note] : []),
    ...(job && changedOnHead ? ['this change also changes what CI runs'] : []),
  ]
  const detail = `${r.detail}${said.map((s) => `; ${s}`).join('')}${job ? servicesNote(job) : ''}`
  return withEvidence({ ...r, detail }, job, read, false, changedOnHead)
}
