import type { GraphEdge } from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { changesSince, dropFromView, holdView, mutationCount, trackChanges, type GraphChanges, type Kept, type ViewLease } from './ref-registry.js'
import { edgeEnv, isRuntimeEdge } from './runtime-env.js'

// `?env=` on the graph reads (env-dimension.md §7, neat-infra#529). A read narrowed
// to one environment answers from a graph that keeps only that environment's runtime
// edges (OBSERVED, INFERRED, STALE). Every static, EXTRACTED and FRONTIER edge and
// every node stay. It is a view: the graph it is built from is never written.

export interface EnvView {
  graph: NeatGraph
  /** Runtime edges of other environments the view left out. Narrowing is never silent. */
  otherEnvEdges: number
}

/** Runtime edges of an environment other than `env`, optionally only those touching `scope`. */
export function countOtherEnvEdges(graph: NeatGraph, env: string, scope?: ReadonlySet<string>): number {
  let n = 0
  graph.forEachEdge((_id, attrs) => {
    const e = attrs as GraphEdge
    if (!isRuntimeEdge(e) || edgeEnv(e) === env) return
    if (scope && !scope.has(e.source) && !scope.has(e.target)) return
    n++
  })
  return n
}

/** The graph narrowed to `env`. Pure: `graph` is read, never written. */
export function narrowToEnv(graph: NeatGraph, env: string): EnvView {
  const otherEnvEdges = countOtherEnvEdges(graph, env)
  if (otherEnvEdges === 0) return { graph, otherEnvEdges }
  // Only this environment's edges are ever added, so another environment's traffic
  // leaves no trace, a node's edge order included.
  const view = graph.emptyCopy() as NeatGraph
  graph.forEachEdge((key, attrs, source, target) => {
    const e = attrs as GraphEdge
    if (isRuntimeEdge(e) && edgeEnv(e) !== env) return
    view.addEdgeWithKey(key, source, target, { ...e })
  })
  return { graph: view, otherEnvEdges }
}

// Apply what changed in `graph` to `view`, its earlier copy narrowed to `env`, so it
// equals a fresh `narrowToEnv`, order included. False when it can't, with `view` part written.
function catchUp(view: NeatGraph, graph: NeatGraph, env: string, changes: GraphChanges): boolean {
  for (const id of changes.nodes) view.replaceNodeAttributes(id, { ...graph.getNodeAttributes(id) })
  for (const { key, readded } of changes.edges) {
    const e = graph.hasEdge(key) ? (graph.getEdgeAttributes(key) as GraphEdge) : undefined
    const kept = e && !(isRuntimeEdge(e) && edgeEnv(e) !== env) ? e : undefined
    const held = view.hasEdge(key)
    if (held && kept && !readded) {
      view.replaceEdgeAttributes(key, { ...kept })
      continue
    }
    if (held && !dropFromView(view, key)) return false
    if (!kept) continue
    // It came into this environment without being added, so its place is unknown.
    if (!readded) return false
    view.addEdgeWithKey(key, graph.source(key), graph.target(key), { ...kept })
  }
  return true
}

interface KeptEnvView extends Kept {
  mutation: number
  view: EnvView
}

// The view kept per source graph and environment. Ingest moves the mutation count on
// nearly every span, so a kept view is brought up to date from what changed rather than
// copied again (#2079, ref-views.md §5.2). The environment comes from a query string, so
// at most two (production and one other) are kept per graph.
const MAX_CACHED_ENVS = 2
const cache = new WeakMap<NeatGraph, Map<string, KeptEnvView>>()

/**
 * `graph` narrowed to `env`, as it stands now. The caller reads one state for as long as
 * it holds `lease`; without one, for good.
 */
export function envView(graph: NeatGraph, env: string, lease?: ViewLease): EnvView {
  let byEnv = cache.get(graph)
  if (!byEnv) {
    byEnv = new Map()
    cache.set(graph, byEnv)
  }
  const kept = currentView(graph, env, byEnv.get(env))
  byEnv.delete(env)
  if (byEnv.size >= MAX_CACHED_ENVS) byEnv.delete(byEnv.keys().next().value as string)
  byEnv.set(env, kept)
  holdView(kept, lease)
  return kept.view
}

function currentView(graph: NeatGraph, env: string, kept: KeptEnvView | undefined): KeptEnvView {
  const mutation = mutationCount(graph)
  if (kept?.mutation === mutation) return kept
  // A view that is the graph itself (one environment) has no copy to bring up to date.
  if (kept && kept.holders === 0 && kept.view.graph !== graph) {
    const changes = changesSince(graph, kept.mutation)
    if (changes && catchUp(kept.view.graph, graph, env, changes)) {
      // The view is the graph less the other environments' runtime edges.
      kept.view = { graph: kept.view.graph, otherEnvEdges: graph.size - kept.view.graph.size }
      kept.mutation = mutation
      return kept
    }
  }
  const view = narrowToEnv(graph, env)
  if (view.graph !== graph) trackChanges(graph)
  return { mutation, view, holders: 0 }
}
