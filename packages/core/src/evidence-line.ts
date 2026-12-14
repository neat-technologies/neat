import { normalizeEnv, type EvidenceAbsent, type EvidenceBuilding, type EvidenceLine } from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { countOtherEnvEdges } from './env-view.js'
import { productionSet } from './production-edges.js'
import { DEFAULT_PRODUCTION_ENV, envField, resolveEnvironment } from './runtime-env.js'

// The evidence line (evidence-line.md, neat-infra#529, D2): the counts behind a
// project, branch, environment or PR view. One pure function; the dashboard and the
// PR comment print its fields and never count edges themselves.

export interface EvidenceLineInput {
  /** The graph the view answers from: the live graph, or a ref's composed view. Not narrowed to `env`. */
  graph: NeatGraph
  /** The environment counted, already resolved (env-dimension.md §7). */
  env: string
  /** The project's production environment (its `productionEnv` setting); `production` when unset. */
  productionEnv?: string
  /** A PR's touched set. Absent counts the whole graph. */
  scope?: ReadonlySet<string>
  /** The ref view's own counts (ref-views.md §4, §5), never recounted. Absent off a view. */
  view?: { hiddenRuntimeEdges: number; building: EvidenceBuilding | null }
}

/** Counts only: never an edge, a node id, a path or a value. Writes nothing. */
export function evidenceLine(input: EvidenceLineInput): EvidenceLine {
  const productionEdges = productionSet(input.graph, input.env, input.scope).length
  return {
    ...envField(input.env),
    production: input.env === normalizeEnv(input.productionEnv ?? DEFAULT_PRODUCTION_ENV),
    productionEdges,
    otherEnvEdges: countOtherEnvEdges(input.graph, input.env, input.scope),
    hiddenRuntimeEdges: input.view?.hiddenRuntimeEdges ?? 0,
    building: input.view?.building ?? null,
    staticOnly: productionEdges === 0,
  }
}

/**
 * A PR verdict's evidence (evidence-line.md §3, §4): the touched set counted on the
 * live graph in the project's production environment. A verdict can't answer 409, so
 * when no environment resolves it carries the reason instead, never a zero count.
 */
export function prEvidence(
  liveGraph: NeatGraph,
  touched: Iterable<string>,
  productionEnv?: string,
): { evidence: EvidenceLine } | { evidenceAbsent: EvidenceAbsent } {
  const resolved = resolveEnvironment(liveGraph, productionEnv !== undefined ? { productionEnv } : {})
  if ('refused' in resolved) return { evidenceAbsent: 'environment-required' }
  return {
    evidence: evidenceLine({
      graph: liveGraph,
      env: resolved.env,
      scope: new Set(touched),
      ...(productionEnv !== undefined ? { productionEnv } : {}),
    }),
  }
}
