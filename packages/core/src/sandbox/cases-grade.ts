import type { CaseFault, GateUnknownReason, QaCase } from '@neat.is/types'
import type { AppResponse } from './app.js'
import { templateMatchesPath } from '../ingest/route.js'
import { gradeStep } from './steps-provider.js'
import type { StubLogRow } from './stub-server.js'
import { describePacks } from './packs/index.js'
import type { RowCount } from './case-rows.js'

// Grading one case (sandbox-qa.md section 9). Pure: the case, the app's answer, the stub log
// for that case's attempt, and the expected recipients' hashes. Nothing here reads a concrete
// path back out: the detail names faults and effects by host, method and template only.

export interface CaseResult {
  name: string
  status: 'pass' | 'fail' | 'unknown'
  reason?: GateUnknownReason
  /** One line, names and counts only (section 2). */
  detail: string
  /** The case's faults and whether the stub log shows each served, once the log was read (section 9). */
  faults?: Array<CaseFault & { served: boolean }>
  /** What the same case did on base, when it failed on head and base was run to compare. */
  base?: { status: 'pass' | 'fail' | 'unknown'; reason?: GateUnknownReason }
  /** Something NEAT left out that may be why its service stopped, for the check's coverage note. */
  mayBeWhy?: string
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** Whether a log row is the case's fault answering: its host, and its method and template when narrowed. */
function servedFault(row: StubLogRow, f: NonNullable<QaCase['faults']>[number]): boolean {
  if (row.fault !== f.fault || !same(row.host, f.host)) return false
  if (f.method && !same(row.method, f.method)) return false
  if (f.path && !templateMatchesPath(f.path, row.path)) return false
  return true
}

/** Each of the case's faults, and whether the stub log shows it answering a call. */
export function faultsServed(kase: QaCase, rows: readonly StubLogRow[]): Array<CaseFault & { served: boolean }> {
  return (kase.faults ?? []).map((f) => ({ ...f, served: rows.some((r) => servedFault(r, f)) }))
}

const label = (h: string, m?: string, p?: string): string => `${m ?? '*'} ${h}${p ? ` ${p}` : ''}`

/**
 * The case's outcome:
 * - a fault the log doesn't show served makes it `unknown` (`fault-unproven`), never a pass;
 * - otherwise a failed expectation or side-effect count fails it;
 * - an effect whose recipients couldn't be read is `unknown` (`stub-unread-body`), never `fail`;
 * - a `rows` entry whose table couldn't be counted is `unknown`, and a wrong count fails it;
 * - else it passes. A pass that got any answer from a NEAT pack says so and names the packs
 *   (section 10): it was covered by NEAT's stand-in answers, never tested against the vendor.
 */
export function gradeCase(input: {
  kase: QaCase
  response: AppResponse
  rows: readonly StubLogRow[]
  /** Hashes of each effect's expected `values`, by effect index, from the stub's key. */
  expected?: ReadonlyMap<number, readonly string[]>
  /** A workflow case's run, judged (sandbox-qa.md section 10): null when it completed, else its outcome. */
  workflowOutcome?: CaseResult | null
  /** What each `rows` entry counted, by its index. */
  written?: readonly RowCount[]
}): CaseResult {
  const { kase, rows } = input
  const name = kase.name
  for (const f of kase.faults ?? []) {
    if (!rows.some((r) => servedFault(r, f))) {
      return { name, status: 'unknown', reason: 'fault-unproven', detail: `fault ${f.fault} on ${label(f.host, f.method, f.path)} was never served` }
    }
  }

  if (kase.request) {
    const step = gradeStep({ name, request: kase.request, ...(kase.expect ? { expect: kase.expect } : {}) }, input.response)
    if (step.status === 'fail') return { name, status: 'fail', detail: step.reason ?? 'the expectation did not hold' }
  } else {
    // A workflow case: its run is the outcome; a missing run is never a pass.
    if (input.workflowOutcome === undefined) return { name, status: 'unknown', reason: 'sandbox-unavailable', detail: "the workflow's run wasn't read" }
    if (input.workflowOutcome !== null) return input.workflowOutcome
  }

  let unread: string | null = null
  for (const [i, e] of (kase.effects ?? []).entries()) {
    const matched = rows.filter((r) => r.effects?.some((m) => m.effect === i))
    const count = matched.length
    const where = label(e.host, e.method, e.path)
    if (e.exactly !== undefined && count !== e.exactly) return { name, status: 'fail', detail: `${where} was called ${count} times, expected exactly ${e.exactly}` }
    if (e.atMost !== undefined && count > e.atMost) return { name, status: 'fail', detail: `${where} was called ${count} times, expected at most ${e.atMost}` }
    if (!e.recipients) continue
    if (matched.some((r) => r.effects!.some((m) => m.effect === i && m.recipientsUnread))) {
      unread ??= `${where}: a request body couldn't be read for its recipients`
      continue
    }
    const seen = new Set(matched.flatMap((r) => r.effects!.filter((m) => m.effect === i).flatMap((m) => m.recipients ?? [])))
    if (e.recipients.distinct !== undefined && seen.size !== e.recipients.distinct) {
      return { name, status: 'fail', detail: `${where} reached ${seen.size} distinct recipients, expected ${e.recipients.distinct}` }
    }
    const want = input.expected?.get(i)
    if (e.recipients.values) {
      if (!want) return { name, status: 'unknown', reason: 'sandbox-unavailable', detail: `${where}: the expected recipients couldn't be hashed` }
      const wantSet = new Set(want)
      const missing = [...wantSet].filter((h) => !seen.has(h)).length
      const extra = [...seen].filter((h) => !wantSet.has(h)).length
      if (missing > 0 || extra > 0) return { name, status: 'fail', detail: `${where}: recipients differ from the expected ones (${missing} missing, ${extra} unexpected)` }
    }
  }
  let uncounted: CaseResult | null = null
  for (const [i, r] of (kase.rows ?? []).entries()) {
    const n = input.written?.[i] ?? 'unreadable'
    if (n === 'no-table') {
      uncounted ??= { name, status: 'unknown', reason: 'no-runtime-plan', detail: `the run's database has no table ${r.table}, so its rows can't be counted` }
      continue
    }
    if (n === 'unreadable') {
      uncounted ??= { name, status: 'unknown', reason: 'sandbox-unavailable', detail: `the rows written to ${r.table} couldn't be counted` }
      continue
    }
    if (r.exactly !== undefined && n !== r.exactly) return { name, status: 'fail', detail: `${n} rows were written to ${r.table}, expected exactly ${r.exactly}` }
    if (r.atMost !== undefined && n > r.atMost) return { name, status: 'fail', detail: `${n} rows were written to ${r.table}, expected at most ${r.atMost}` }
  }
  if (uncounted) return uncounted
  if (unread) return { name, status: 'unknown', reason: 'stub-unread-body', detail: unread }
  const under = (kase.faults ?? []).map((f) => `${f.fault} on ${label(f.host, f.method, f.path)}`)
  const held = under.length > 0 ? `held under ${under.join(', ')}` : 'held'
  const packs = rows.flatMap((r) => (r.pack !== undefined && r.fault === undefined ? [r.pack] : []))
  if (packs.length > 0) return { name, status: 'pass', detail: `${held}, covered by ${describePacks(packs)}: NEAT's stand-in answers, not the vendor's own` }
  return { name, status: 'pass', detail: held }
}
