import { createHash } from 'node:crypto'
import type { MinedFlow, SessionStep } from '@neat.is/types'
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
