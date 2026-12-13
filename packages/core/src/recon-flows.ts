import { createHash } from 'node:crypto'
import { STEPS_LIMIT, parseRouteId, type FlowProposal, type MinedFlow, type ResolvedReconSuite, type SessionStep } from '@neat.is/types'
import type { RefusedSessions } from './ingest/session-sequence.js'
import { flowToSteps } from './sandbox/flow-steps.js'
import { boundSessionRows, readSessionLedger } from './ingest/session-sequence.js'

// The flow miner (recon-flows.md section 3, neat#1984). A pure read of the sequence ledger:
// frequent ordered runs of served requests within one session become flows with stable ids.
// Plain counting, no dependency. Turning a flow into runnable steps is the sandbox's
// (recon-flows.md section 4).

export const MIN_FLOW_SESSIONS = 3
export const MIN_FLOW_SHARE = 0.01
export const MIN_FLOW_LENGTH = 2
export const MAX_FLOW_LENGTH = 8
export const MAX_FLOWS = 20

/** The ledger's rows for one environment, with the ledger's caps applied (boundSessionRows). */
export async function readSessionSteps(ledger: string, env: string, now = Date.now()): Promise<SessionStep[]> {
  return boundSessionRows((await readSessionLedger(ledger)).filter((r) => r.env === env), now)
}

/** A flow's id: `flow:` and the first 12 hex of the sha256 of its ordered (method, route) steps. */
export function flowId(steps: ReadonlyArray<{ method: string; route: string }>): string {
  const text = steps.map((s) => `${s.method} ${s.route}`).join('\n')
  return `flow:${createHash('sha256').update(text).digest('hex').slice(0, 12)}`
}

const stepKey = (s: { method: string; route: string }) => `${s.method} ${s.route}`

/**
 * Frequent ordered sequences (recon-flows.md section 3). Each session's rows in time order,
 * consecutive repeats of the same (method, route) collapsed; a run of 2 to 8 steps is a flow
 * when at least 3 distinct sessions and at least 1% of the sessions walked it in order and
 * without gaps. Ranked by session count, then length (longer first), then the step list as
 * text; at most 20. The same rows always give the same flows in the same order.
 *
 * Counted level by level, as a prefix tree: every prefix of a frequent run is frequent, so a
 * run of length k+1 is counted only where its first k steps already met the threshold. Each
 * level keeps, per frequent run, the sessions and the positions it ends at, and extends only
 * those.
 */
export function mineFlows(rows: readonly SessionStep[]): MinedFlow[] {
  const bySession = new Map<string, SessionStep[]>()
  for (const r of rows) {
    const list = bySession.get(r.session) ?? []
    list.push(r)
    bySession.set(r.session, list)
  }
  const seqs: SessionStep[][] = []
  for (const list of [...bySession.values()]) {
    const seq: SessionStep[] = []
    for (const r of [...list].sort((a, b) => a.time.localeCompare(b.time))) {
      if (seq.length > 0 && stepKey(seq[seq.length - 1]!) === stepKey(r)) continue
      seq.push(r)
    }
    seqs.push(seq)
  }
  const threshold = Math.max(MIN_FLOW_SESSIONS, Math.ceil(MIN_FLOW_SHARE * bySession.size))

  // A run: where it occurs (session index, start), first occurrence per session counted for classes.
  interface Run { key: string; len: number; at: Array<[number, number]> }
  const frequent: Run[] = []
  const grow = (runs: Map<string, Run>): Run[] =>
    [...runs.values()].filter((r) => new Set(r.at.map(([s]) => s)).size >= threshold)

  let level = new Map<string, Run>()
  seqs.forEach((seq, si) => {
    for (let i = 0; i + MIN_FLOW_LENGTH <= seq.length; i++) {
      const key = seq.slice(i, i + MIN_FLOW_LENGTH).map(stepKey).join('\n')
      const run = level.get(key) ?? { key, len: MIN_FLOW_LENGTH, at: [] }
      run.at.push([si, i])
      level.set(key, run)
    }
  })
  let kept = grow(level)
  while (kept.length > 0) {
    frequent.push(...kept)
    const len = kept[0]!.len + 1
    if (len > MAX_FLOW_LENGTH) break
    level = new Map()
    for (const run of kept) {
      for (const [si, i] of run.at) {
        const seq = seqs[si]!
        if (i + len > seq.length) continue
        const key = `${run.key}\n${stepKey(seq[i + len - 1]!)}`
        const next = level.get(key) ?? { key, len, at: [] }
        next.at.push([si, i])
        level.set(key, next)
      }
    }
    kept = grow(level)
  }

  const commonest = (m: Map<string, number>) =>
    [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0] as MinedFlow['steps'][number]['statusClass']
  return frequent
    .map((r) => {
      // Classes: one occurrence per session, the first, so a session that loops counts once.
      const firstAt = new Map<number, number>()
      for (const [si, i] of r.at) if (!firstAt.has(si)) firstAt.set(si, i)
      const classes = Array.from({ length: r.len }, () => new Map<string, number>())
      for (const [si, i] of firstAt) for (let j = 0; j < r.len; j++) {
        const c = seqs[si]![i + j]!.statusClass
        classes[j]!.set(c, (classes[j]!.get(c) ?? 0) + 1)
      }
      const first = seqs[r.at[0]![0]]!.slice(r.at[0]![1], r.at[0]![1] + r.len)
      return { key: r.key, sessions: firstAt.size, steps: first.map((s, j) => ({ method: s.method, route: s.route, statusClass: commonest(classes[j]!) })) }
    })
    .sort((a, b) => b.sessions - a.sessions || b.steps.length - a.steps.length || a.key.localeCompare(b.key))
    .slice(0, MAX_FLOWS)
    .map((f) => ({ id: flowId(f.steps), steps: f.steps, sessions: f.sessions }))
}

export interface ProposeFlowsInput {
  env: string
  // mineFlows' output, in its rank order.
  flows: readonly MinedFlow[]
  // The resolved suite: flows already added or skipped, deny words, and testData.database.
  suite: ResolvedReconSuite
  refused: RefusedSessions
  // How many steps `.neat/qa.json` already holds; the proposal fits in what's left of STEPS_LIMIT.
  qaStepCount: number
}

/**
 * The proposal for `.neat/recon.yml` (recon-flows.md section 5). Pure: it reads its input and
 * writes nothing. Each mined flow becomes section 4's steps, cut at its first unsafe step (a
 * method other than GET or HEAD, or a destructive GET, core's words plus the suite's
 * `flows.deny`). A safe prefix of two or more steps is proposed under the id of those steps.
 * A flow the suite already adds or skips is listed, not proposed, so a declined flow never
 * comes back. Two mined flows whose safe prefixes are the same flow are proposed once.
 * The flows fill what's left of qa.json's STEPS_LIMIT in rank order, never split: one that
 * doesn't fit is deferred (`qa-steps-cap`), and a later, shorter one that fits still goes in.
 */
export function proposeFlows({ env, flows, suite, refused, qaStepCount }: ProposeFlowsInput): FlowProposal {
  let room = Math.max(0, STEPS_LIMIT - qaStepCount)
  const deferred: FlowProposal['deferred'] = []
  const listedAlready = new Set([...suite.flows.add, ...suite.flows.skip])
  const seeded = suite.testData.database === 'seeded'
  const add: FlowProposal['add'] = []
  const listed: string[] = []
  const cut: FlowProposal['cut'] = []
  const cutCounts: FlowProposal['cutCounts'] = { method: 0, 'destructive-get': 0 }
  const seen = new Set<string>()
  for (const flow of flows) {
    const parsed = flow.steps.map((s) => ({ s, route: parseRouteId(s.route) }))
    // A ledger row's route is always a route node id; a flow with one that isn't is not proposed.
    if (parsed.some((p) => p.route === null)) continue
    const input = parsed.map(({ s, route }) => ({ method: s.method, pathTemplate: route!.pathTemplate, statusClass: s.statusClass }))
    const r = flowToSteps(input, { seeded, denyWords: suite.flows.deny })
    if (r.cut) {
      cut.push({ ref: flow.id, at: r.cut.at, reason: r.cut.reason, kept: r.steps !== null })
      cutCounts[r.cut.reason]++
    }
    if (r.steps === null) continue
    const kept = flow.steps.slice(0, r.steps.length)
    const ref = flowId(kept)
    if (listedAlready.has(ref)) {
      if (!listed.includes(ref)) listed.push(ref)
      continue
    }
    if (seen.has(ref)) continue
    seen.add(ref)
    if (r.steps.length > room) {
      deferred.push({ ref, reason: 'qa-steps-cap' })
      continue
    }
    room -= r.steps.length
    add.push({
      ref,
      steps: kept.map((s, i) => ({ method: s.method.toUpperCase(), template: input[i]!.pathTemplate, statusClass: s.statusClass })),
      sessions: flow.sessions,
      qaSteps: r.steps.map((step, i) => ({ ...step, name: flowStepName(ref, i, r.steps!.length, step.name) })),
    })
  }
  return {
    env,
    add,
    patch: { qa: { steps: add.flatMap((a) => a.qaSteps) }, recon: { flows: { add: add.map((a) => a.ref) } } },
    listed,
    deferred,
    cut,
    cutCounts,
    refusedSessions: { rate: refused.rate, cap: refused.cap },
  }
}

/**
 * The committed name of step `i` (0-based) of a flow's `k` steps (recon-flows.md section 5):
 * `flow:<id> n/k METHOD template`, cut to a step name's 100 characters. A run finds a flow's
 * steps by the `flow:<id> ` prefix and orders them by `n/k`, so the cut only ever shortens the
 * route text, never the id or the position.
 */
export function flowStepName(ref: string, i: number, k: number, label: string): string {
  return `${ref} ${i + 1}/${k} ${label}`.slice(0, 100)
}
