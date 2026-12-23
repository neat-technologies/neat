import { NodeType } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'

// Which nodes placeOnScreen has to look at, so a failing backend span never walks
// the graph to learn it isn't a mobile one. Ingest writes to the graph on almost
// every span, so a cache keyed on `mutationCount` would be rebuilt each time. This
// follows the graph's own node events and re-files only the node that changed.
//
// It holds node ids, never attributes: what a screen is called is always read off
// the graph.

export interface ScreenIndex {
  /** Extracted files that hold a screen, by their service's name in lower case. */
  screenFiles: Map<string, Set<string>>
  /** Services by the store identifier they ship under. */
  storeIds: Map<string, Set<string>>
}

const indexes = new WeakMap<NeatGraph, ScreenIndex>()

/** The graph's index, built with one walk the first time a graph is asked about. */
export function screenIndex(graph: NeatGraph): ScreenIndex {
  const existing = indexes.get(graph)
  if (existing) return existing

  const index: ScreenIndex = { screenFiles: new Map(), storeIds: new Map() }
  const filedUnder = new Map<string, [Map<string, Set<string>>, string][]>()

  const remove = (id: string): void => {
    for (const [map, key] of filedUnder.get(id) ?? []) {
      const ids = map.get(key)
      ids?.delete(id)
      if (ids?.size === 0) map.delete(key)
    }
    filedUnder.delete(id)
  }
  const add = (id: string): void => {
    const attrs = graph.getNodeAttributes(id)
    const places: [Map<string, Set<string>>, string][] = []
    if (attrs.type === NodeType.FileNode && attrs.discoveredVia !== 'otel' && attrs.screens?.length) {
      places.push([index.screenFiles, attrs.service.toLowerCase()])
    } else if (attrs.type === NodeType.ServiceNode) {
      for (const storeId of new Set([attrs.iosBundleId, attrs.androidPackage])) {
        if (storeId) places.push([index.storeIds, storeId])
      }
    }
    if (places.length === 0) return
    for (const [map, key] of places) map.set(key, (map.get(key) ?? new Set()).add(id))
    filedUnder.set(id, places)
  }
  const clear = (): void => {
    index.screenFiles.clear()
    index.storeIds.clear()
    filedUnder.clear()
  }
  const build = (): void => {
    clear()
    graph.forEachNode(add)
  }

  build()
  graph.on('nodeAdded', ({ key }) => add(key))
  graph.on('nodeDropped', ({ key }) => remove(key))
  graph.on('nodeAttributesUpdated', ({ key }) => {
    remove(key)
    add(key)
  })
  graph.on('eachNodeAttributesUpdated', build)
  graph.on('cleared', clear)
  indexes.set(graph, index)
  return index
}
