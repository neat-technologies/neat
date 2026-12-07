import type { NeatGraph } from '../graph.js'

// Counts the nodes and edges dropped from a graph while a pass runs, for the
// removal counts on `extraction-complete`. It listens to the graph's own drop
// events, so it counts every removal the pass makes (ghost-edge retirement, the
// sweep, a re-keyed node) whichever producer makes it. Ingest writing the live
// graph at the same time only adds, so it doesn't skew the count.
export interface DropCounter {
  stop(): { nodesRemoved: number; edgesRemoved: number }
}

export function countGraphDrops(graph: NeatGraph): DropCounter {
  let nodesRemoved = 0
  let edgesRemoved = 0
  const onNode = (): void => {
    nodesRemoved++
  }
  const onEdge = (): void => {
    edgesRemoved++
  }
  graph.on('nodeDropped', onNode)
  graph.on('edgeDropped', onEdge)
  let stopped = false
  return {
    stop() {
      if (!stopped) {
        graph.off('nodeDropped', onNode)
        graph.off('edgeDropped', onEdge)
        stopped = true
      }
      return { nodesRemoved, edgesRemoved }
    },
  }
}
