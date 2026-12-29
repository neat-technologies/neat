// PostHog target resolution (connectors.md §10). poll() already chose where each exception lands (land.ts); this
// lands it there when that node is in the graph, and answers nothing otherwise.

import { EdgeType } from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import { resolveFusedServiceId } from '../../ingest/service.js'
import type { ResolveConnectorTarget } from '../index.js'
import { POSTHOG_TARGET_KIND, parsePosthogTarget } from './types.js'

const NO_ENV = 'unknown'

export function createPosthogResolveTarget(graph: NeatGraph): ResolveConnectorTarget {
  return (signal) => {
    if (signal.targetKind !== POSTHOG_TARGET_KIND) return null
    const t = parsePosthogTarget(signal.targetName)
    if (!t) return null
    const targetNodeId = t.fileId ?? resolveFusedServiceId(graph, t.service, NO_ENV)
    // Only a node an extractor made: never a service the pipeline would create for this incident.
    if (!graph.hasNode(targetNodeId)) return null
    return { targetNodeId, serviceName: t.service, edgeType: EdgeType.CALLS }
  }
}
