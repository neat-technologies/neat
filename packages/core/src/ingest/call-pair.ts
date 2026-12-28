import type { NeatGraph } from '../graph.js'
import { addErrorToObservedEdge } from './edges.js'
import { PARENT_SPAN_CACHE_SIZE, PARENT_SPAN_CACHE_TTL_MS, parentSpanKey } from './service.js'

// One count per cross-service call (otel-ingest.md, "One count per cross-service call, whichever
// span arrives first", neat#2408). The two sides of a call are exported by two processes on their
// own timers, so the callee's SERVER span may reach the daemon before the caller's span it hangs
// from. Two bounded stores per project graph, so a busy project can't push out another's:
//   - held children: a SERVER (or kindless) span whose parent hasn't arrived, kept until it does.
//     Only what the count needs is held: ids, service, time, the error flag, and a clipped error
//     type and status. Never an error message or anything else of the span.
//   - counted pairs: `(traceId, parent spanId, callee service)` already counted on the service edge.
//     One place, countOnce, decides; both the caller's address path and the callee's fallback use it.

export const CALL_PAIR_LIMIT = PARENT_SPAN_CACHE_SIZE
export const CALL_PAIR_TTL_MS = PARENT_SPAN_CACHE_TTL_MS
/** The most a project's held spans may take, by an estimate of their strings, whatever their count. */
export const CALL_PAIR_HELD_MAX_BYTES = 8 * 1024 * 1024
/** A held error type is clipped to this many characters; a message is never held. */
export const HELD_ERROR_TYPE_MAX = 128
// Expired held spans are swept on every hold and on this timer, so memory returns without new traffic.
const SWEEP_EVERY_MS = 60_000
// The cap and eviction lines are logged at most once a minute each, with how many since the last.
const LOG_EVERY_MS = 60_000

/** A callee span held until its parent arrives: only what the parent-span fallback needs to count it. */
export interface HeldChild {
  graph: NeatGraph
  traceId: string
  parentSpanId: string
  calleeService: string
  // The callee's node the edge goes to (its ServiceNode), and the observation's own facts.
  sourceId: string
  ts: string
  isError: boolean
  durationMs?: number
  errorType?: string
  httpStatusCode?: number
  env?: string
  expiresAt: number
}

/** Each counted pair keeps the edge it was counted on, and whether that count already carried a failure. */
export interface CountedPair {
  expiresAt: number
  edgeId?: string
  errored: boolean
}

interface Store {
  held: Map<string, HeldChild[]>
  heldCount: number
  heldBytes: number
  counted: Map<string, CountedPair>
}

let stores = new WeakMap<NeatGraph, Store>()
// Weak, so a dropped project's graph and store go with it; the sweep timer walks what's still alive.
let alive = new Set<WeakRef<Store>>()
let sweepTimer: ReturnType<typeof setInterval> | undefined

function storeFor(graph: NeatGraph): Store {
  let s = stores.get(graph)
  if (!s) {
    s = { held: new Map(), heldCount: 0, heldBytes: 0, counted: new Map() }
    stores.set(graph, s)
    alive.add(new WeakRef(s))
  }
  return s
}

// What a held span costs, from its strings (two bytes a character) plus a fixed overhead.
function bytesOf(c: HeldChild): number {
  return 2 * (c.traceId.length + c.parentSpanId.length + c.calleeService.length + c.sourceId.length + c.ts.length + (c.errorType?.length ?? 0) + (c.env?.length ?? 0)) + 160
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
      ? `[neatd] cross-service pairing: a project's held-span store is full (${CALL_PAIR_LIMIT} spans or ${CALL_PAIR_HELD_MAX_BYTES} bytes); ${n} callee span(s) whose caller hadn't arrived were dropped without an edge`
      : `[neatd] cross-service pairing: a project's counted-pair set is full (${CALL_PAIR_LIMIT}); ${n} pair(s) forgotten, a late span for them may count again`,
  )
}

export function pairKey(traceId: string, parentSpanId: string, calleeService: string): string {
  return `${parentSpanKey(traceId, parentSpanId)}\u0000${calleeService}`
}

function countedPair(store: Store, key: string, now: number): CountedPair | undefined {
  const entry = store.counted.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= now) {
    store.counted.delete(key)
    return undefined
  }
  return entry
}

/**
 * The one place that decides whether a cross-service pair is counted (otel-ingest.md, neat#2408).
 * Not counted yet: `mint` upserts the service edge and returns its id, and the pair is recorded.
 * Already counted, by either path or by a resent span: no call is added; a failure the counted
 * span didn't carry is added to that edge as an error only, once.
 */
export function countOnce(
  graph: NeatGraph,
  key: string,
  now: number,
  observation: { ts: string; isError: boolean; errorDetail?: { exceptionType?: string; message?: string; httpStatusCode?: number } },
  mint: () => string | undefined,
): void {
  const store = storeFor(graph)
  const already = countedPair(store, key, now)
  if (already) {
    if (observation.isError && !already.errored && already.edgeId) {
      addErrorToObservedEdge(graph, already.edgeId, observation.ts, observation.errorDetail)
      already.errored = true
    }
    return
  }
  const edgeId = mint()
  store.counted.set(key, { expiresAt: now + CALL_PAIR_TTL_MS, ...(edgeId ? { edgeId } : {}), errored: observation.isError })
  while (store.counted.size > CALL_PAIR_LIMIT) {
    const oldest = store.counted.keys().next().value
    if (oldest === undefined) break
    store.counted.delete(oldest)
    logDrop('counted', now)
  }
}

// Drop held spans whose window has closed, oldest first. Map order is the order a parent's list was
// last appended to, so the front is the stalest; a list goes once its newest child has expired.
function sweepHeld(store: Store, now: number): void {
  for (const [key, list] of store.held) {
    if (list[list.length - 1]!.expiresAt > now) break
    store.held.delete(key)
    store.heldCount -= list.length
    for (const c of list) store.heldBytes -= bytesOf(c)
  }
}

function sweepAll(now = Date.now()): void {
  for (const ref of alive) {
    const store = ref.deref()
    if (!store) alive.delete(ref)
    else sweepHeld(store, now)
  }
}

/** Reduce an error to what a held span keeps: its type, clipped, and its HTTP status. Never its message. */
export function heldError(errorDetail: { exceptionType?: string; httpStatusCode?: number } | undefined): Pick<HeldChild, 'errorType' | 'httpStatusCode'> {
  if (!errorDetail) return {}
  return {
    ...(errorDetail.exceptionType ? { errorType: errorDetail.exceptionType.slice(0, HELD_ERROR_TYPE_MAX) } : {}),
    ...(errorDetail.httpStatusCode !== undefined ? { httpStatusCode: errorDetail.httpStatusCode } : {}),
  }
}

/** Hold a callee span until its parent arrives. Over the cap by count or bytes the oldest go, and that is logged. */
export function holdChild(child: HeldChild, now: number): void {
  const store = storeFor(child.graph)
  sweepHeld(store, now)
  if (!sweepTimer) {
    sweepTimer = setInterval(() => sweepAll(), SWEEP_EVERY_MS)
    sweepTimer.unref?.()
  }
  const key = parentSpanKey(child.traceId, child.parentSpanId)
  const list = store.held.get(key)
  if (list) {
    store.held.delete(key)
    store.held.set(key, [...list, child])
  } else store.held.set(key, [child])
  store.heldCount++
  store.heldBytes += bytesOf(child)
  while (store.heldCount > CALL_PAIR_LIMIT || store.heldBytes > CALL_PAIR_HELD_MAX_BYTES) {
    const oldest = store.held.keys().next().value
    if (oldest === undefined) break
    const [first, ...rest] = store.held.get(oldest)!
    if (rest.length > 0) store.held.set(oldest, rest)
    else store.held.delete(oldest)
    store.heldCount--
    if (first) {
      store.heldBytes -= bytesOf(first)
      if (first.expiresAt > now) logDrop('held', now)
    }
  }
}

/** The held children of the span `(traceId, spanId)` in this graph, removed from the store; expired ones are dropped. */
export function takeHeldChildren(graph: NeatGraph, traceId: string, spanId: string, now: number): HeldChild[] {
  const store = stores.get(graph)
  if (!store) return []
  const key = parentSpanKey(traceId, spanId)
  const list = store.held.get(key)
  if (!list) return []
  store.held.delete(key)
  store.heldCount -= list.length
  for (const c of list) store.heldBytes -= bytesOf(c)
  return list.filter((c) => c.expiresAt > now)
}

/** How many callee spans a graph holds now, and their estimated bytes. For tests and the cost measurement. */
export function heldChildStats(graph: NeatGraph): { count: number; bytes: number } {
  const store = stores.get(graph)
  return { count: store?.heldCount ?? 0, bytes: store?.heldBytes ?? 0 }
}

/** Every span a graph holds now. A test seam, to check what a held span keeps. */
export function heldChildrenOf(graph: NeatGraph): HeldChild[] {
  return [...(stores.get(graph)?.held.values() ?? [])].flat()
}

/** Sweep every project's expired held spans now, as the timer does. A test seam. */
export function sweepHeldChildren(now?: number): void {
  sweepAll(now)
}

// Test seam: a clean slate.
export function resetCallPairs(): void {
  stores = new WeakMap()
  alive = new Set()
  if (sweepTimer) clearInterval(sweepTimer)
  sweepTimer = undefined
  dropped.held = 0
  dropped.counted = 0
  dropped.heldLoggedAt = 0
  dropped.countedLoggedAt = 0
}
