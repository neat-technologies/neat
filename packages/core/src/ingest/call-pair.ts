import type { NeatGraph } from '../graph.js'
import type { IngestContext } from './context.js'
import { PARENT_SPAN_CACHE_SIZE, PARENT_SPAN_CACHE_TTL_MS, parentSpanKey } from './service.js'

// One count per cross-service call (otel-ingest.md, "One count per cross-service call, whichever
// span arrives first", neat#2408). The two sides of a call are exported by two processes on their
// own timers, so the callee's SERVER span may reach the daemon before the caller's span it hangs
// from. Two bounded stores, with the parent-span cache's bounds:
//   - held children: a SERVER (or kindless) span whose parent hasn't arrived, kept until it does;
//   - counted pairs, per graph: `(traceId, parent spanId, callee service)` already counted on the service
//     edge, by the caller's own address path or by the callee's fallback, so neither counts twice.

export const CALL_PAIR_LIMIT = PARENT_SPAN_CACHE_SIZE
export const CALL_PAIR_TTL_MS = PARENT_SPAN_CACHE_TTL_MS
// The cap and eviction lines are logged at most once a minute each, with how many since the last.
const LOG_EVERY_MS = 60_000

/** A callee span held until its parent arrives: what the parent-span fallback needs to mint its edge. */
export interface HeldChild {
  ctx: IngestContext
  traceId: string
  parentSpanId: string
  calleeService: string
  // The callee's node the edge goes to (its ServiceNode), and the observation's own facts.
  sourceId: string
  ts: string
  isError: boolean
  durationMs?: number
  errorDetail?: { exceptionType?: string; message?: string; httpStatusCode?: number }
  env?: string
  expiresAt: number
}

const held = new Map<string, HeldChild[]>()
let heldCount = 0
// Per graph: a pair counted in one project's graph says nothing about another's.
// Each counted pair keeps the edge it was counted on, and whether that count already carried a
// failure, so a later span of the pair that failed where the counted one didn't adds its error
// without adding a call (as a nested database pair does, otel-ingest.md, #2270).
export interface CountedPair {
  expiresAt: number
  edgeId?: string
  errored: boolean
}
let counted = new WeakMap<NeatGraph, Map<string, CountedPair>>()
const countedFor = (graph: NeatGraph): Map<string, CountedPair> => {
  let m = counted.get(graph)
  if (!m) {
    m = new Map()
    counted.set(graph, m)
  }
  return m
}

const dropped = { held: 0, counted: 0, heldLoggedAt: 0, countedLoggedAt: 0 }

function logDrop(which: 'held' | 'counted', now: number): void {
  dropped[which]++
  const at = which === 'held' ? 'heldLoggedAt' : 'countedLoggedAt'
  if (now - dropped[at] < LOG_EVERY_MS) return
  const n = dropped[which]
  dropped[which] = 0
  dropped[at] = now
  console.warn(
    which === 'held'
      ? `[neatd] cross-service pairing: the held-span store is full (${CALL_PAIR_LIMIT}); ${n} callee span(s) whose caller hadn't arrived were dropped without an edge`
      : `[neatd] cross-service pairing: the counted-pair set is full (${CALL_PAIR_LIMIT}); ${n} pair(s) forgotten, a late callee span for them may count again`,
  )
}

export function pairKey(traceId: string, parentSpanId: string, calleeService: string): string {
  return `${parentSpanKey(traceId, parentSpanId)}\u0000${calleeService}`
}

/** The pair's count, when it was already counted on the service edge within the window. */
export function countedPair(graph: NeatGraph, key: string, now: number): CountedPair | undefined {
  const counted = countedFor(graph)
  const entry = counted.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= now) {
    counted.delete(key)
    return undefined
  }
  return entry
}

/** Record that this pair has been counted on the service edge `edgeId`, failing or not. */
export function markPairCounted(graph: NeatGraph, key: string, now: number, edgeId: string | undefined, errored: boolean): void {
  const counted = countedFor(graph)
  counted.delete(key)
  counted.set(key, { expiresAt: now + CALL_PAIR_TTL_MS, ...(edgeId ? { edgeId } : {}), errored })
  while (counted.size > CALL_PAIR_LIMIT) {
    const oldest = counted.keys().next().value
    if (oldest === undefined) break
    counted.delete(oldest)
    logDrop('counted', now)
  }
}

/** Hold a callee span until its parent arrives. At the cap the oldest held span is dropped, and logged. */
export function holdChild(child: HeldChild, now: number): void {
  const key = parentSpanKey(child.traceId, child.parentSpanId)
  const list = held.get(key)
  if (list) {
    held.delete(key)
    held.set(key, [...list, child])
  } else held.set(key, [child])
  heldCount++
  while (heldCount > CALL_PAIR_LIMIT) {
    const oldest = held.keys().next().value
    if (oldest === undefined) break
    const gone = held.get(oldest)!
    const [first, ...rest] = gone
    if (rest.length > 0) held.set(oldest, rest)
    else held.delete(oldest)
    heldCount--
    if (first && first.expiresAt > now) logDrop('held', now)
  }
}

/** The held children of the span `(traceId, spanId)`, removed from the store; expired ones are dropped. */
export function takeHeldChildren(traceId: string, spanId: string, now: number): HeldChild[] {
  const key = parentSpanKey(traceId, spanId)
  const list = held.get(key)
  if (!list) return []
  held.delete(key)
  heldCount -= list.length
  return list.filter((c) => c.expiresAt > now)
}

/** How many callee spans are held now. For tests and the cost measurement. */
export function heldChildCount(): number {
  return heldCount
}

// Test seam: a clean slate.
export function resetCallPairs(): void {
  held.clear()
  heldCount = 0
  counted = new WeakMap()
  dropped.held = 0
  dropped.counted = 0
  dropped.heldLoggedAt = 0
  dropped.countedLoggedAt = 0
}
