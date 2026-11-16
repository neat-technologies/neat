import type { NeatGraph } from './graph.js'

// Ref views, slice one (docs/contracts/ref-views.md, #1698): the per-project store
// of static layers keyed by git state, and of the views composed from them. It
// holds graphs and never writes one; building a layer and composing a view are the
// producers' (extract/ref-view.ts), passed in by the caller. Memory only.

export type RefState = { kind: 'commit'; sha: string } | { kind: 'worktree'; sha: string; dirtyDigest: string }

const SHA = /^[0-9a-f]{40}$/
const DIGEST = /^[0-9a-f]{64}$/

/** `commit:<sha>` or `worktree:<sha>+<digest>`. A worktree with no digest is its commit. */
export function refKey(repository: string, state: RefState): string {
  if (!SHA.test(state.sha)) throw new Error('ref: sha must be 40 lowercase hex')
  if (state.kind === 'worktree' && !DIGEST.test(state.dirtyDigest)) throw new Error('ref: dirty digest must be sha256 hex')
  const s = state.kind === 'commit' ? `commit:${state.sha}` : `worktree:${state.sha}+${state.dirtyDigest}`
  return `${repository}@${s}`
}

export interface LayerLike {
  repository: string
  status: 'ready' | 'incomplete'
}

export interface RefEntry<L extends LayerLike> {
  key: string
  status: 'building' | 'ready' | 'incomplete' | 'failed'
  layer?: L
  builtAt?: number
  lastRead: number
  pins: number
  build?: Promise<RefEntry<L>>
  view?: { mutation: number; graph: NeatGraph; hiddenRuntimeEdges: number }
}

export interface RefRegistryOptions {
  maxLayers: number
  ttlMs: number
  now?: () => number
}

// Every write to a live graph moves its counter; a cached view is current only
// while the counter hasn't moved since it was composed (contract §5.2).
const counters = new WeakMap<NeatGraph, { n: number }>()
const MUTATIONS = [
  'nodeAdded', 'nodeDropped', 'edgeAdded', 'edgeDropped', 'nodeAttributesUpdated',
  'edgeAttributesUpdated', 'cleared', 'edgesCleared', 'attributesUpdated',
] as const

export function mutationCounter(graph: NeatGraph): number {
  let c = counters.get(graph)
  if (!c) {
    const counter = { n: 0 }
    c = counter
    counters.set(graph, counter)
    for (const event of MUTATIONS) (graph as unknown as { on(e: string, f: () => void): void }).on(event, () => { counter.n++ })
  }
  return c.n
}

export class RefRegistry<L extends LayerLike> {
  private readonly entries = new Map<string, RefEntry<L>>()
  private readonly now: () => number
  constructor(private readonly opts: RefRegistryOptions) {
    if (!Number.isSafeInteger(opts.maxLayers) || opts.maxLayers < 1) throw new Error('ref registry: maxLayers must be a positive integer')
    if (!Number.isFinite(opts.ttlMs) || opts.ttlMs <= 0) throw new Error('ref registry: ttlMs must be positive')
    this.now = opts.now ?? Date.now
  }

  /** Starts a build for `key` unless one exists; concurrent callers share it (contract §4). */
  ensure(key: string, build: () => Promise<L>): RefEntry<L> {
    this.sweep()
    const existing = this.entries.get(key)
    if (existing && existing.status !== 'failed') { existing.lastRead = this.now(); return existing }
    const entry: RefEntry<L> = { key, status: 'building', lastRead: this.now(), pins: 0 }
    entry.build = build().then(
      (layer) => { entry.layer = layer; entry.status = layer.status; entry.builtAt = this.now(); entry.build = undefined; this.evict(); return entry },
      () => { entry.status = 'failed'; entry.build = undefined; return entry },
    )
    this.entries.set(key, entry)
    return entry
  }

  get(key: string): RefEntry<L> | undefined {
    this.sweep()
    return this.entries.get(key)
  }

  list(): Array<Pick<RefEntry<L>, 'key' | 'status' | 'builtAt' | 'lastRead' | 'pins'>> {
    this.sweep()
    return [...this.entries.values()].map(({ key, status, builtAt, lastRead, pins }) => ({ key, status, builtAt, lastRead, pins }))
  }

  /**
   * The view a request reads (contract §5.2): the cached one while the live graph
   * hasn't changed since it was composed, otherwise a fresh compose. The request
   * holds the returned object for every step. Only a `ready` layer is served.
   */
  view(key: string, live: NeatGraph, compose: (live: NeatGraph, layer: L) => { view: NeatGraph; hiddenRuntimeEdges: number }):
    { graph: NeatGraph; hiddenRuntimeEdges: number } | { refused: 'unknown' | 'building' | 'incomplete' | 'failed' } {
    this.sweep()
    const entry = this.entries.get(key)
    if (!entry) return { refused: 'unknown' }
    if (entry.status !== 'ready' || !entry.layer) return { refused: entry.status === 'building' ? 'building' : entry.status === 'incomplete' ? 'incomplete' : 'failed' }
    entry.lastRead = this.now()
    const mutation = mutationCounter(live)
    if (!entry.view || entry.view.mutation !== mutation) {
      const composed = compose(live, entry.layer)
      entry.view = { mutation, graph: composed.view, hiddenRuntimeEdges: composed.hiddenRuntimeEdges }
    }
    return { graph: entry.view.graph, hiddenRuntimeEdges: entry.view.hiddenRuntimeEdges }
  }

  pin(key: string): () => void {
    const entry = this.entries.get(key)
    if (!entry) throw new Error('ref registry: unknown ref')
    entry.pins++
    let released = false
    return () => { if (!released) { released = true; entry.pins--; entry.lastRead = this.now() } }
  }

  /** Drops expired unpinned layers (TTL since last read). */
  private sweep(): void {
    const cutoff = this.now() - this.opts.ttlMs
    for (const [key, entry] of this.entries) {
      if (entry.pins === 0 && entry.status !== 'building' && entry.lastRead < cutoff) this.entries.delete(key)
    }
  }

  /** Keeps at most `maxLayers` built layers, least recently read first out; pinned and building ones stay. */
  private evict(): void {
    const built = [...this.entries.values()].filter((e) => e.status !== 'building').sort((a, b) => a.lastRead - b.lastRead)
    let excess = built.length - this.opts.maxLayers
    for (const entry of built) {
      if (excess <= 0) break
      if (entry.pins > 0) continue
      this.entries.delete(entry.key)
      excess--
    }
  }
}
