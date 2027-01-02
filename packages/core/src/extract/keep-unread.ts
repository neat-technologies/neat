import { fileId, parseSymbolId, type GraphEdge } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'

// A file a step couldn't read this pass counts as unchanged, never as empty (neat#2745). A step that drops the edges
// it owned and didn't produce again takes the failed file's edges out of its stale set first, so they stay as the
// last pass that read the file left them. A file that was deleted, or read cleanly without the import, still loses
// them: only a failure keeps them.

/** Take out of `stale` every edge whose source is the file or a symbol in it. Returns how many were kept. */
export function keepEdgesOfUnreadFile(stale: Set<string>, graph: NeatGraph, service: string, relPath: string): number {
  const file = fileId(service, relPath)
  // A symbol in the file: its id names the file's service and path (`parseSymbolId`, the shared identity helper).
  const inFile = (id: string): boolean => {
    const s = parseSymbolId(id)
    return s !== null && s.service === service && s.relPath === relPath
  }
  let kept = 0
  for (const id of [...stale]) {
    if (!graph.hasEdge(id)) continue
    const source = (graph.getEdgeAttributes(id) as GraphEdge).source ?? graph.source(id)
    if (source === file || inFile(source)) {
      stale.delete(id)
      kept++
    }
  }
  return kept
}
