import type { GateProviderResult } from '../../gate-providers.js'
import { planTests } from '../runtime.js'
import { readWorkspaces } from '../test-scope.js'
import type { Exec } from '../docker.js'
import { planFromCi } from './image.js'
import { CI_UNREAD_TEXT, type CiJobPlan, type CiRead, type CiService, type CiTestsEvidence, type CiUnread } from './plan.js'
import { chooseCiJob, readCi, type CiChoice } from './read.js'

// The tests condition's first source (sandbox-qa.md sections 3 and 5, ADR-326): the job the
// repo's own CI tests with, read from base. tests-provider.ts runs what this hands it, in the
// same image build and the same container as any other test command, and this decides whose
// answer counts. The rule is that base settles whether CI's commands work in the sandbox at all:
// if they don't pass there, today's rules run and give exactly today's answer.

/** How long the whole of CI's turn may take, base included, before today's rules get theirs. */
export const CI_TURN_MS = 10 * 60 * 1000
const MIN_SIDE_MS = 20_000
const UNREAD_KEPT = 20

export interface CiTurn {
  read: CiRead
  choice: CiChoice
  /** The job's steps for a runtime the image doesn't have. */
  leftOut: CiUnread[]
  changedOnHead: boolean
}

export type CiStart =
  | { kind: 'turn'; turn: CiTurn }
  /** Today's rules only, with what to say about CI, if anything. */
  | { kind: 'today'; job: CiJobPlan | null; note: string | null; changedOnHead: boolean; read: CiRead }

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const known = (j: CiJobPlan): unknown => ({ ...j, unread: [] })

/** What CI has to offer this run, read from base. */
export async function startCi(ctx: { baseDir: string; headDir: string; changedPaths: string[] }): Promise<CiStart> {
  const read = await readCi(ctx.baseDir)
  const onHead = await readCi(ctx.headDir)
  const packages = new Map((await readWorkspaces(ctx.baseDir).catch(() => null))?.map((w) => [w.name, w.dir]) ?? [])
  const choice = chooseCiJob(read, ctx.changedPaths, packages)
  const job = choice?.job ?? read.jobs[0] ?? null
  const changedOnHead = job
    ? !onHead.jobs.some((j) => j.file === job.file && j.job === job.job && same(known(j), known(job)))
    : !same(read.jobs, onHead.jobs)
  const today = (note: string | null): CiStart => ({ kind: 'today', job, note, changedOnHead, read })
  if (!read.found) return today(onHead.jobs.length > 0 ? 'this change adds CI that NEAT reads once it is on the base branch' : null)
  if (!choice) return today(whyNone(read))
  const [onBase, forHead] = [await planTests(ctx.baseDir), await planTests(ctx.headDir)]
  if (!choice.first && (onBase.ok || forHead.ok)) return today(null)
  const planned = await planFromCi(ctx.baseDir, choice.job)
  if (!planned.ok) return today(`NEAT read CI's test job (${where(choice.job)}), but ${planned.reason}`)
  // The same image and the same command: today's rules already say what CI says.
  if (onBase.ok && planned.plan.dockerfile === onBase.plan.dockerfile && same(planned.plan.testCommand, onBase.plan.testCommand)) return today(null)
  const { job: from } = choice
  const left: CiUnread[] = Array.from({ length: planned.leftOut }, () => ({ file: from.file, job: from.job, why: 'other-runtime' as const }))
  return { kind: 'turn', turn: { read, choice, leftOut: left, changedOnHead } }
}

export interface CiRuns {
  /** One side's tests by CI's commands, each build and run cut to the time CI's turn has left. */
  ci(side: 'head' | 'base', job: CiJobPlan, within: (exec: Exec) => Exec): Promise<GateProviderResult>
  /** Today's rules, whole: head, and base when head fails. */
  today(): Promise<GateProviderResult>
  /** Head's result held against base's (neat#2214). */
  compare(head: GateProviderResult, base: () => Promise<GateProviderResult>): Promise<GateProviderResult>
  now?: () => number
}

export async function runTestsWithCi(start: CiStart, runs: CiRuns): Promise<GateProviderResult> {
  if (start.kind === 'today') return tellToday(await runs.today(), start)
  const { turn } = start
  const now = runs.now ?? Date.now
  const end = now() + CI_TURN_MS
  const within = (exec: Exec): Exec => (cmd, args, opts) =>
    exec(cmd, args, args[0] === 'build' || args[0] === 'run' ? { ...opts, timeoutMs: Math.max(1000, Math.min(opts.timeoutMs, end - now())) } : opts)
  const outcome = (r: GateProviderResult): string | undefined => (r.evidence as { outcome?: string } | undefined)?.outcome
  const head = await runs.ci('head', turn.choice.job, within)
  // NEAT couldn't run anything, so today's rules couldn't either.
  if (head.status === 'pass' || outcome(head) === 'no-docker' || outcome(head) === 'context-failed') return tellCi(head, turn)
  let base: GateProviderResult | null = null
  if (head.status === 'fail' && end - now() >= MIN_SIDE_MS) {
    base = await runs.ci('base', turn.choice.job, within)
    // CI's commands work here, so the failure is this change's.
    if (base.status === 'pass') return tellCi(await runs.compare(head, async () => base!), turn)
  }
  const today = await runs.today()
  // Today's rules had nothing to run: what CI's commands did says more than that.
  if (outcome(today) === 'no-test-command' || outcome(today) === 'no-plan') {
    return tellCi(base ? await runs.compare(head, async () => base!) : head.status === 'fail' ? { ...head, status: 'unknown', reason: 'base-unrun', detail: `${head.detail}; NEAT ran out of time to try them on the base branch, so it can't say this change broke them` } : head, turn)
  }
  const why = head.status !== 'fail' ? "couldn't be run on this change" : base ? "don't pass on the base branch in the sandbox" : "didn't leave time to try the base branch"
  return withEvidence({ ...today, detail: `${today.detail}; ${where(turn.choice.job)} was tried first, and its commands ${why}${today.status === 'pass' ? '' : servicesNote(turn.choice.job)}` }, turn.choice.job, turn.read, false, turn.changedOnHead)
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
  const detail = `${r.detail}; commands from ${where(job)}${picked}${changed}${servicesNote(job)}`
  const left: string[] = []
  const others = read.jobs.filter((j) => !(j.file === job.file && j.job === job.job) && !j.beside).length
  if (!choice.touched) left.push('the tests that ran are for a part of the repo this change leaves alone')
  if (others > 0) left.push(`${others} other test ${others === 1 ? 'job' : 'jobs'} in CI not run`)
  if (job.matrix && !job.matrix.same) left.push(`1 of ${job.matrix.of} parts of CI's test matrix run`)
  if (job.services.length > 0) left.push(`run without ${listed(job.services.slice(0, 6).map(serviceLabel))}, which CI starts`)
  if (job.unread.length > 0) left.push(`${job.unread.length} ${job.unread.length === 1 ? 'step' : 'steps'} of the CI job not run`)
  // A pass keeps its own word that it judged something; the note beside it never says it was empty.
  const out = { ...r, detail, ...(left.length > 0 && !r.coverage ? { coverage: { note: left.join('; ') } } : {}) } as GateProviderResult
  return withEvidence(out, job, read, true, changedOnHead)
}

/** Today's answer, unchanged but for what CI would have added. */
function tellToday(r: GateProviderResult, start: Extract<CiStart, { kind: 'today' }>): GateProviderResult {
  const { job, note, read, changedOnHead } = start
  const verdict = r.status !== 'unknown'
  const said = [
    ...(note && !verdict ? [note] : []),
    ...(job && changedOnHead ? ['this change also changes what CI runs'] : []),
  ]
  const detail = `${r.detail}${said.map((s) => `; ${s}`).join('')}${job && r.status !== 'pass' ? servicesNote(job) : ''}`
  return withEvidence({ ...r, detail }, job, read, false, changedOnHead)
}
