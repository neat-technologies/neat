import { ENV_UNKNOWN, type GraphEdge } from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { mutationCount } from './ref-registry.js'
import { edgeEnv, isObservedStructure, isRuntimeEdge, isRuntimeEdgeIn, outsideEnv } from './runtime-env.js'

// `?env=` on the graph reads (env-dimension.md §7, neat-infra#529). A read narrowed
// to one environment answers from a graph that keeps only that environment's runtime
// edges (OBSERVED, INFERRED, STALE). Every static, EXTRACTED and FRONTIER edge and
// every node stay. It is a view: the graph it is built from is never written.

export interface EnvView {
  graph: NeatGraph
  /** Runtime edges of other environments the view left out. Narrowing is never silent. */
  otherEnvEdges: number
  /** Whether any of those name no environment, so nothing says they aren't this one's. */
  unlabelled: boolean
}

/** Runtime edges of an environment other than `env`, optionally only those touching `scope`. */
export function countOtherEnvEdges(graph: NeatGraph, env: string, scope?: ReadonlySet<string>): number {
  let n = 0
  graph.forEachEdge((_id, attrs) => {
    const e = attrs as GraphEdge
    if (!isRuntimeEdge(e) || isObservedStructure(e) || edgeEnv(e) === env) return
    if (scope && !scope.has(e.source) && !scope.has(e.target)) return
    n++
  })
  return n
}

const isUnlabelled = (e: GraphEdge): boolean => isRuntimeEdgeIn(e, ENV_UNKNOWN) && !isObservedStructure(e)

/**
 * What `ask` finds in `view`, `graph` narrowed to one environment, with the links that name no environment in
 * it: what an answer may have left out. They go into the view for this one question and out again, so nothing
 * is copied or kept. `ask` has to answer before it returns.
 */
export function withUnlabelled<T>(graph: NeatGraph, view: NeatGraph, ask: (graph: NeatGraph) => T): T {
  const added: string[] = []
  try {
    graph.forEachEdge((key, attrs, source, target) => {
      if (!isUnlabelled(attrs as GraphEdge) || view.hasEdge(key)) return
      view.addEdgeWithKey(key, source, target, attrs)
      added.push(key)
    })
    return ask(view)
  } finally {
    for (const key of added) view.dropEdge(key)
  }
}

/** The graph narrowed to `env`. Pure: `graph` is read, never written. */
export function narrowToEnv(graph: NeatGraph, env: string): EnvView {
  const otherEnvEdges = countOtherEnvEdges(graph, env)
  if (otherEnvEdges === 0) return { graph, otherEnvEdges, unlabelled: false }
  const view = graph.copy() as NeatGraph
  const outside = outsideEnv(graph, env)
  graph.forEachEdge((key, attrs) => {
    if (outside(attrs as GraphEdge)) view.dropEdge(key)
  })
  return { graph: view, otherEnvEdges, unlabelled: env !== ENV_UNKNOWN && graph.someEdge((_id, e) => isUnlabelled(e as GraphEdge)) }
}

// The last view per source graph and environment, reused while the graph hasn't
// changed, the way a ref view is (ref-view.ts resolveView). A request holds the view
// it was given for its whole life, so a later mutation never reaches its answer.
// The environment comes from a query string, and ingest moves the mutation count on
// nearly every span, so at most two (production and one other) are held per graph.
const MAX_CACHED_ENVS = 2
const cache = new WeakMap<NeatGraph, Map<string, { mutation: number; view: EnvView }>>()

/** `narrowToEnv`, cached on the source graph's mutation count. */
export function envView(graph: NeatGraph, env: string): EnvView {
  const mutation = mutationCount(graph)
  let byEnv = cache.get(graph)
  if (!byEnv) {
    byEnv = new Map()
    cache.set(graph, byEnv)
  }
  const hit = byEnv.get(env)
  if (hit && hit.mutation === mutation) return hit.view
  const view = narrowToEnv(graph, env)
  byEnv.delete(env)
  if (byEnv.size >= MAX_CACHED_ENVS) byEnv.delete(byEnv.keys().next().value as string)
  byEnv.set(env, { mutation, view })
  return view
}
