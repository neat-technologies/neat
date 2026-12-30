// App Store Connect target resolution (connectors.md §10). poll() chose the service (index.ts); this lands the
// incident on it when the graph holds it, and answers nothing otherwise.

import { EdgeType, NodeType } from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import { resolveFusedServiceId } from '../../ingest/service.js'
import type { ResolveConnectorTarget } from '../index.js'
import { ASC_TARGET_KIND, parseAscTarget } from './types.js'

/** The one service whose extracted iOS bundle id is this one (static-extraction.md, neat#2249). */
export function serviceForBundleId(graph: NeatGraph, bundleId: string | undefined, field: 'iosBundleId' | 'androidPackage' = 'iosBundleId'): string | null {
  if (!bundleId) return null
  const hits: string[] = []
  graph.forEachNode((_id, attrs) => {
    const n = attrs as Record<string, unknown>
    if (n['type'] === NodeType.ServiceNode && n[field] === bundleId && typeof n['name'] === 'string') hits.push(n['name'])
  })
  return hits.length === 1 ? hits[0]! : null
}

export function createAscResolveTarget(graph: NeatGraph): ResolveConnectorTarget {
  return (signal) => {
    if (signal.targetKind !== ASC_TARGET_KIND) return null
    const service = parseAscTarget(signal.targetName)
    if (!service) return null
    const targetNodeId = resolveFusedServiceId(graph, service, 'unknown')
    if (!graph.hasNode(targetNodeId)) return null
    return { targetNodeId, serviceName: service, edgeType: EdgeType.CALLS }
  }
}
