import type { GateUnknownReason } from '@neat.is/types'
import type { GateContext, GateProviderResult } from '../gate-providers.js'
import { stoppedAlike, withSandboxedApp, type AppNotStarted, type AppOptions, type BootFailure } from './app.js'

// `routes` when head's app can't start: base's app is started too, so a start that only the change breaks is
// told from one that fails without it as well (sandbox-qa.md section 5, neat#2594, ADR-348).

/** What the check knows of one side's routes. */
interface Known {
  calls: ReadonlyArray<{ everyMethod?: true }>
  skipped: ReadonlyArray<{ everyMethod?: true }>
  others: ReadonlyArray<{ method: string }>
}

/** Whether every route NEAT knows of that answers GET or HEAD is a handler that serves every method. */
export function onlyEveryMethod(sides: readonly Known[]): boolean {
  return sides.every(({ calls, skipped, others }) => [...calls, ...skipped].every((r) => r.everyMethod) && !others.some((o) => o.method === 'GET' || o.method === 'HEAD'))
}

/** Whether base's app stopped as head's did, or why the comparison doesn't excuse the change. */
export type BaseStart = { alike: true; notes: string[]; tookMs: number } | { alike: false; why: string; notes: string[]; baseFailure?: BootFailure; started?: true }

/**
 * Start base's app after head's didn't start. Null when head's failure can't be compared. A build that failed as
 * head's did is made once more when it would excuse the change (`excuses`): a quiet build doesn't say that a step only lost the network.
 */
export async function startBase(ctx: GateContext, head: AppNotStarted, options: AppOptions, stopAt: number, tookMs: number, excuses = true): Promise<BaseStart | null> {
  if (head.vague) return null
  const first = await tryBase(ctx, head, options, stopAt, tookMs, "the run had no time left to see whether base's app starts")
  if (!first.alike || !excuses || head.failure !== 'build-failed') return first
  const again = await tryBase(ctx, head, options, stopAt, first.tookMs, "base's build failed too, but the run had no time left to build it again and rule out a passing fault")
  return { ...again, notes: [...first.notes, ...again.notes] }
}

async function tryBase(ctx: GateContext, head: AppNotStarted, options: AppOptions, stopAt: number, needMs: number, late: string): Promise<BaseStart> {
  const at = Date.now()
  if (stopAt - at < needMs * 1.1) return { alike: false, why: late, notes: [] }
  const base = await withSandboxedApp(ctx.baseDir, { ...options, stopAt }, async () => null)
  const { notes } = base
  if (base.ok) return { alike: false, why: "base's app starts, so this change may be what stops it", notes, started: true }
  // Stopped by the clock, base says nothing about the app.
  if (Date.now() >= stopAt) return { alike: false, why: late, notes }
  if (stoppedAlike(head, base)) return { alike: true, notes, tookMs: Date.now() - at }
  return { alike: false, why: `base's app can't be started either, but NEAT can't say it stops in the same way: ${base.detail}`, notes, baseFailure: base.failure }
}

/** The app starts on neither side, and stops in the same way: nothing of it was seen, so this is never a pass (ADR-348). */
export function startsOnNeither(calls: number, detail: string, reason: GateUnknownReason, evidence: object): GateProviderResult {
  const why = "NEAT called nothing: the app can't be started in the sandbox, with this change or without it"
  const routes = calls === 1 ? 'The one route it would call serves' : `All ${calls} routes it would call serve`
  return { name: 'routes', status: 'unknown', reason, detail: `${why}, and stops in the same way (${detail}). ${routes} every method, and nobody declared a GET`, coverage: { note: why }, evidence }
}
