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

const wider = new WeakMap<NeatGraph, { mutation: number; env: string; view: NeatGraph }>()

/** `env`'s graph with the links that name no environment kept in: what an answer may have left out. The last one is kept, as `envView`'s are. */
export function withUnlabelled(graph: NeatGraph, env: string): NeatGraph {
  const mutation = mutationCount(graph)
  const hit = wider.get(graph)
  if (hit && hit.mutation === mutation && hit.env === env) return hit.view
  const view = graph.copy() as NeatGraph
  const outside = outsideEnv(graph, env)
  graph.forEachEdge((key, attrs) => {
    if (outside(attrs as GraphEdge) && !isUnlabelled(attrs as GraphEdge)) view.dropEdge(key)
  })
  wider.set(graph, { mutation, env, view })
  return view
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
