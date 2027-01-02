import { NodeType, type FileNode, type GraphEdge, type ServiceNode, type ServiceCoverageEntry, type ServiceCoverageResult, ServiceCoverageResultSchema } from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { productionSet } from './production-edges.js'
import { countOtherEnvEdges } from './env-view.js'
import { envField } from './runtime-env.js'
import { resolveOwningService } from './traverse.js'

// Per-service coverage (service-coverage.md, neat#2085). How much of a project NEAT
// can vouch for, stated as facts: the files extraction read and skipped, and per
// service whether production traffic touched it. The hosted score's formula is the
// control plane's; nothing here weighs or rounds.

/** The slice of the extraction-health record (#883) this reads. */
export interface ExtractionHealthInput {
  skippedFiles: number
  updatedAt?: string
}

interface Tally {
  observed: boolean
  // A crediting edge started at the service or a node it owns.
  ownEvidence: boolean
  lastObserved?: string
}

// The service a node belongs to, by the CONTAINS chain (file-awareness.md §2, §3).
function ownerOf(graph: NeatGraph, nodeId: string, cache: Map<string, string | null>): string | null {
  let owner = cache.get(nodeId)
  if (owner === undefined) {
    owner = resolveOwningService(graph, nodeId)?.id ?? null
    cache.set(nodeId, owner)
  }
  return owner
}

/**
 * Coverage for `env` (already resolved by the caller, ADR-280). `health` is the
 * latest extraction pass's record, or undefined when none was written, which makes
 * `static` null: unknown, never a clean pass. Pure: the graph is only read.
 */
export function serviceCoverage(graph: NeatGraph, env: string, health: ExtractionHealthInput | undefined): ServiceCoverageResult {
  const services: Array<{ id: string; node: ServiceNode }> = []
  let filesRead = 0
  graph.forEachNode((id, attrs) => {
    const n = attrs as { type?: string; env?: string; discoveredVia?: string }
    if (n.type === NodeType.ServiceNode) {
      // A service only another environment's spans minted is not a dark service of this one.
      if (n.env !== undefined && n.env !== env) return
      services.push({ id, node: attrs as ServiceNode })
    } else if (n.type === NodeType.FileNode && (attrs as FileNode).discoveredVia !== 'otel') {
      filesRead++
    }
  })

  const owners = new Map<string, string | null>()
  const tallies = new Map<string, Tally>()
  const credit = (svc: string, e: GraphEdge, own: boolean) => {
    const t = tallies.get(svc) ?? { observed: false, ownEvidence: false }
    t.observed = true
    if (own) t.ownEvidence = true
    if (e.lastObserved && (!t.lastObserved || Date.parse(e.lastObserved) > Date.parse(t.lastObserved))) t.lastObserved = e.lastObserved
    tallies.set(svc, t)
  }
  for (const e of productionSet(graph, env)) {
    // A workspace package's file an app ran credits the app that ran it, not the package (#2647): the package
    // is no running service unless a process of its own reports.
    const from = e.ranBy ?? ownerOf(graph, e.source, owners)
    const to = ownerOf(graph, e.target, owners)
    if (from) credit(from, e, true)
    // An edge inside one service (a served route) is its own evidence, already credited.
    if (to && to !== from) credit(to, e, false)
  }

  const entries: ServiceCoverageEntry[] = services
    .map(({ id, node }) => {
      const t = tallies.get(id)
      const language = node.language && node.language !== 'unknown' ? node.language : undefined
      return {
        id,
        name: node.name,
        ...(language ? { language } : {}),
        ...(node.platform ? { platform: node.platform } : {}),
        observed: t?.observed ?? false,
        callerSideOnly: t ? !t.ownEvidence : false,
        ...(t?.lastObserved ? { lastObserved: t.lastObserved } : {}),
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))

  return ServiceCoverageResultSchema.parse({
    static: health
      ? { filesRead, filesSkipped: health.skippedFiles, ...(health.updatedAt ? { extractedAt: health.updatedAt } : {}) }
      : null,
    count: entries.length,
    total: entries.length,
    services: entries,
    ...envField(env),
    otherEnvEdges: countOtherEnvEdges(graph, env),
  })
}
