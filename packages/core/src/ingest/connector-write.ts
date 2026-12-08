import type { NeatWriteMark } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'

// The graph mark for NEAT's own connector writes (ADR-295 decision 8, ADR-299
// decision 9). The write seam (connectors/write.ts) never touches the graph; once a
// write's outcome is `written`, its record comes here and each node it names gets a
// `neatWrite` attribute, so a later divergence or incident on that node can say NEAT
// made the change. The shape is structural, so ingest takes no import from the
// connectors plane.

export interface NeatWriteRecordLike {
  id: string
  at: string
  provider: string
  operation: string
  outcome: string
  nodes: readonly string[]
}

/** Mark every node a written write names. Returns how many nodes were marked. */
export function markNeatWrite(graph: NeatGraph, record: NeatWriteRecordLike): number {
  if (record.outcome !== 'written') return 0
  const mark: NeatWriteMark = {
    writeId: record.id,
    at: record.at,
    provider: record.provider,
    operation: record.operation,
  }
  let marked = 0
  for (const nodeId of new Set(record.nodes)) {
    if (!graph.hasNode(nodeId)) continue
    graph.mergeNodeAttributes(nodeId, { neatWrite: { ...mark } } as never)
    marked++
  }
  return marked
}
