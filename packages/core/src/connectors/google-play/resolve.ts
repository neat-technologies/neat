// Google Play target resolution (connectors.md §10). poll() chose the service (index.ts); this lands the incident on
// it when the graph holds it, and answers nothing otherwise.

import { EdgeType, NodeType } from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import { resolveFusedServiceId } from '../../ingest/service.js'
import type { ResolveConnectorTarget } from '../index.js'
import { PLAY_TARGET_KIND, parsePlayTarget } from './types.js'

/** The one service whose extracted Android package is this one (static-extraction.md). */
export function serviceForPackage(graph: NeatGraph, packageName: string): string | null {
  const hits: string[] = []
  graph.forEachNode((_id, attrs) => {
    const n = attrs as Record<string, unknown>
    if (n['type'] === NodeType.ServiceNode && n['androidPackage'] === packageName && typeof n['name'] === 'string') hits.push(n['name'])
  })
  return hits.length === 1 ? hits[0]! : null
}

export function createPlayResolveTarget(graph: NeatGraph): ResolveConnectorTarget {
  return (signal) => {
    if (signal.targetKind !== PLAY_TARGET_KIND) return null
    const service = parsePlayTarget(signal.targetName)
    if (!service) return null
    const targetNodeId = resolveFusedServiceId(graph, service, 'unknown')
    if (!graph.hasNode(targetNodeId)) return null
    return { targetNodeId, serviceName: service, edgeType: EdgeType.CALLS }
  }
}
