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
 */
export function mineFlows(rows: readonly SessionStep[]): MinedFlow[] {
  const bySession = new Map<string, SessionStep[]>()
  for (const r of rows) {
    const list = bySession.get(r.session) ?? []
    list.push(r)
    bySession.set(r.session, list)
  }
  // Per run of steps: the sessions that walked it, and the status classes seen at each step.
  const runs = new Map<string, { steps: Array<{ method: string; route: string }>; sessions: Set<string>; classes: Array<Map<string, number>> }>()
  for (const [session, list] of bySession) {
    const seq: SessionStep[] = []
    for (const r of [...list].sort((a, b) => a.time.localeCompare(b.time))) {
      if (seq.length > 0 && stepKey(seq[seq.length - 1]!) === stepKey(r)) continue
      seq.push(r)
    }
    for (let len = MIN_FLOW_LENGTH; len <= MAX_FLOW_LENGTH; len++) {
      for (let i = 0; i + len <= seq.length; i++) {
        const slice = seq.slice(i, i + len)
        const key = slice.map(stepKey).join('\n')
        let run = runs.get(key)
        if (!run) {
          run = { steps: slice.map((s) => ({ method: s.method, route: s.route })), sessions: new Set(), classes: slice.map(() => new Map()) }
          runs.set(key, run)
        }
        if (run.sessions.has(session)) continue
        run.sessions.add(session)
        slice.forEach((s, j) => run!.classes[j]!.set(s.statusClass, (run!.classes[j]!.get(s.statusClass) ?? 0) + 1))
      }
    }
  }
  const threshold = Math.max(MIN_FLOW_SESSIONS, Math.ceil(MIN_FLOW_SHARE * bySession.size))
  const commonest = (m: Map<string, number>) =>
    [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0] as MinedFlow['steps'][number]['statusClass']
  return [...runs.entries()]
    .filter(([, r]) => r.sessions.size >= threshold)
    .sort(([ka, a], [kb, b]) => b.sessions.size - a.sessions.size || b.steps.length - a.steps.length || ka.localeCompare(kb))
    .slice(0, MAX_FLOWS)
    .map(([, r]) => ({
      id: flowId(r.steps),
      steps: r.steps.map((s, j) => ({ ...s, statusClass: commonest(r.classes[j]!) })),
      sessions: r.sessions.size,
    }))
}
