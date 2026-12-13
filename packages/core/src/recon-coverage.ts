import {
  EdgeType,
  NodeType,
  Provenance,
  UNCOVERED_LIST_CAP,
  parseEdgeId,
  type GateCoverageNote,
  type GraphEdge,
  type RunCoverage,
  type RunCoverageUnknownReason,
  type UncoveredEdge,
} from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { envField, isRuntimeEdgeIn, resolveEnvironment } from './runtime-env.js'
import { isTrafficEdge, nodeType } from './traffic-source.js'

// Recon coverage (recon-coverage.md, neat#1983): the share of production's live
// OBSERVED behaviour a Recon run exercised. A pure read of two graphs' worth of
// edges; nothing here writes a graph, and nothing here affects a verdict's `passed`.

/** The environment a Recon run's spans carry (recon-oracles.md section 1). */
export const RECON_ENV = 'recon'

// A request a service served is an OBSERVED CONTAINS edge from the service to one of
// these (ingest/route.ts, ingest/serving.ts). Section 1 counts it as behaviour.
function isServedOperationType(t: string | undefined): boolean {
  return (
    t === NodeType.RouteNode ||
    t === NodeType.GraphQLOperationNode ||
    t === NodeType.GrpcMethodNode ||
    t === NodeType.WebSocketChannelNode
  )
}

/** The env-free `(type, source, target)` key of an edge id (section 1), or null for a malformed id. */
export function coverageKey(id: string): string | null {
  const p = parseEdgeId(id)
  return p ? `${p.type}\u0000${p.source}\u0000${p.target}` : null
}

/**
 * Production behaviour (section 1): a live OBSERVED edge that is traffic, or a CONTAINS
 * edge to a served operation. Call-site CONTAINS edges to files and symbols attribute a
 * call already counted, and STALE, INFERRED, FRONTIER and EXTRACTED edges never count.
 */
export function isBehaviourEdge(graph: NeatGraph, e: GraphEdge): boolean {
  if (e.provenance !== Provenance.OBSERVED) return false
  if (isTrafficEdge(e)) return true
  return e.type === EdgeType.CONTAINS && isServedOperationType(nodeType(graph, e.target))
}

/**
 * The production set (section 1), the one definition recon-oracles.md's production-edge
 * oracle reads too: the behaviour edges of `env`, restricted to a PR's slice when given.
 */
export function productionSet(graph: NeatGraph, env: string, scope?: ReadonlySet<string>): GraphEdge[] {
  const out: GraphEdge[] = []
  graph.forEachEdge((_id, attrs) => {
    const e = attrs as GraphEdge
    if (!isRuntimeEdgeIn(e, env) || !isBehaviourEdge(graph, e)) return
    if (scope && !scope.has(e.source) && !scope.has(e.target)) return
    out.push(e)
  })
  return out
}

export interface RunCoverageInput {
  /** The project graph: production's runtime evidence lives here. */
  graph: NeatGraph
  /** The project's production environment (`productionEnv` in `.neat/environments.json`). */
  productionEnv?: string
  /**
   * The run set's edge ids (recon-oracles.md section 1). Only OBSERVED ones can cover an
   * edge: an INFERRED run edge is the stitcher's bridge, not something the run exercised.
   */
  runEdgeIds: Iterable<string>
  /** False when the run timed out, was cancelled or failed to boot. */
  runComplete: boolean
  /** A pull request's blast-radius slice (D4). Absent on merge, publish and deploy. */
  scope?: ReadonlySet<string>
  /** Production peers the sandbox's stub stood in for (D6). A run edge to one covers nothing. */
  stubbedPeers?: ReadonlySet<string>
}

function unknown(scope: RunCoverage['scope'], env: string | undefined, reason: RunCoverageUnknownReason): RunCoverage {
  return {
    scope,
    ...(env ? envField(env) : {}),
    value: null,
    covered: 0,
    total: 0,
    uncovered: [],
    uncoveredCount: 0,
    unknownBecause: reason,
  }
}

/** Coverage of production behaviour by one Recon run (sections 1 to 5). */
export function computeRunCoverage(input: RunCoverageInput): RunCoverage {
  const scope: RunCoverage['scope'] = input.scope ? 'pr' : 'full'
  if (!input.runComplete) return unknown(scope, undefined, 'run-incomplete')

  const resolved = resolveEnvironment(input.graph, input.productionEnv ? { productionEnv: input.productionEnv } : {})
  if ('refused' in resolved || resolved.env === RECON_ENV) return unknown(scope, undefined, 'no-production-evidence')
  const env = resolved.env

  const production = productionSet(input.graph, env, input.scope)
  if (production.length === 0) return unknown(scope, env, 'no-production-evidence')

  // The run set: any runtime edge says the run produced spans; only OBSERVED covers.
  const stubbed = input.stubbedPeers ?? new Set<string>()
  const runKeys = new Set<string>()
  let runtimeEdges = 0
  for (const id of input.runEdgeIds) {
    const p = parseEdgeId(id)
    if (!p || (p.provenance !== Provenance.OBSERVED && p.provenance !== Provenance.INFERRED)) continue
    runtimeEdges++
    if (p.provenance !== Provenance.OBSERVED || stubbed.has(p.target)) continue
    runKeys.add(`${p.type}\u0000${p.source}\u0000${p.target}`)
  }
  if (runtimeEdges === 0) return unknown(scope, env, 'no-run-spans')

  // Section 2: one edge, one count; the uncovered ranked by production callCount.
  let covered = 0
  const missed: UncoveredEdge[] = []
  for (const e of production) {
    const key = coverageKey(e.id)
    if (key && runKeys.has(key)) {
      covered++
      continue
    }
    missed.push({ id: e.id, type: e.type, callCount: e.callCount ?? 0, reason: stubbed.has(e.target) ? 'stubbed' : 'not-exercised' })
  }
  missed.sort((a, b) => b.callCount - a.callCount || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  return {
    scope,
    ...envField(env),
    value: Math.floor((covered * 100) / production.length),
    covered,
    total: production.length,
    uncovered: missed.slice(0, UNCOVERED_LIST_CAP),
    uncoveredCount: missed.length,
  }
}

/** The figure a gate condition shows in its `coverage` note (section 6). Never read by `passed`. */
export function runCoverageNote(c: RunCoverage): GateCoverageNote {
  if (c.value === null) return { note: `coverage unknown: ${c.unknownBecause}` }
  return { note: 'production edges exercised', covered: c.covered, total: c.total }
}
