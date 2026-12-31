import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { fileId, serviceId, type FileNode, type GraphNode, type ServiceNode } from '@neat.is/types'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import type { ParsedSpan } from '../src/otel.js'
import { buildErrorEventForReceiver } from '../src/ingest.js'
import { placeOnScreen } from '../src/ingest/screen.js'
import { extractFromDirectory } from '../src/extract/index.js'

// Placing an error on a screen runs for every failing span, backend ones included,
// so it must not cost a walk of the graph (neat#2337).

const service = (name: string, extra: Partial<ServiceNode> = {}) =>
  ({ id: serviceId(name), type: 'ServiceNode', name, language: 'typescript', discoveredVia: 'static', ...extra }) as ServiceNode
const file = (svc: string, p: string, screen?: string) =>
  ({
    id: fileId(svc, p),
    type: 'FileNode',
    service: svc,
    path: p,
    discoveredVia: 'static',
    ...(screen ? { screens: [{ name: screen, router: 'expo-router' }] } : {}),
  }) as FileNode
const add = (graph: NeatGraph, ...nodes: GraphNode[]): void => nodes.forEach((n) => void graph.addNode(n.id, n))

const failing = (svc: string, frame: string): ParsedSpan => ({
  service: svc,
  traceId: 't1',
  spanId: 's1',
  name: 'GET /orders',
  kind: 2,
  startTimeUnixNano: '1',
  endTimeUnixNano: '2',
  durationNanos: 1n,
  env: 'unknown',
  attributes: {},
  statusCode: 2,
  exception: { type: 'TypeError', message: 'boom', stacktrace: `TypeError: boom\n    at run (${frame}:3:1)` },
})

function countWalks(graph: NeatGraph): { count: number } {
  const walks = { count: 0 }
  const target = graph as unknown as Record<string, (...args: unknown[]) => unknown>
  for (const name of [
    'forEachNode', 'mapNodes', 'filterNodes', 'reduceNodes', 'findNode', 'someNode', 'everyNode', 'nodes', 'nodeEntries',
  ]) {
    const original = target[name]!.bind(graph)
    target[name] = (...args) => {
      walks.count++
      return original(...args)
    }
  }
  return walks
}

const ORDER = 'app/orders/[id].tsx'
const crash = failing('shop', ORDER)

describe('placing an error without walking the graph', () => {
  let graph: NeatGraph
  beforeEach(() => {
    graph = makeGraph()
    add(graph, service('shop', { iosBundleId: 'com.acme.shop' }), file('shop', ORDER, '/orders/[id]'))
    add(graph, service('api'), file('api', 'src/orders.ts'))
  })

  it('builds a backend incident with no walk, however many spans fail and whatever ingest writes between them', () => {
    placeOnScreen(crash, graph)
    const walks = countWalks(graph)
    for (let i = 0; i < 20; i++) {
      graph.mergeNodeAttributes(serviceId('api'), { lastObserved: `2026-12-23T00:00:${10 + i}.000Z` } as Partial<GraphNode>)
      add(graph, file('api', `src/f${i}.ts`))
      const ev = buildErrorEventForReceiver(failing('api', 'src/orders.ts'), graph)
      expect(ev).toMatchObject({ affectedNode: fileId('api', 'src/orders.ts') })
      expect(ev).not.toHaveProperty('screen')
    }
    expect(placeOnScreen(failing('never-seen', 'src/orders.ts'), graph)).toBeNull()
    expect(walks.count).toBe(0)
  })

  it('still places by stack for an app that sends neither os.name nor a screen, by name or store id', () => {
    placeOnScreen(crash, graph)
    const walks = countWalks(graph)
    const placed = { screen: { status: 'placed', node: fileId('shop', ORDER), by: 'stack-frame' }, service: 'shop' }
    expect(placeOnScreen(crash, graph)).toMatchObject(placed)
    expect(walks.count).toBe(0)
    expect(placeOnScreen(failing('com.acme.shop', ORDER), graph)).toMatchObject(placed)
    expect(placeOnScreen(failing('Shop', ORDER), graph)).toMatchObject(placed)
  })

  describe('after the graph changes', () => {
    // A copy starts with no index, so it is what a full read of the graph says now.
    const both = (span: ParsedSpan) => {
      const answer = placeOnScreen(span, graph)
      expect(answer).toEqual(placeOnScreen(span, graph.copy() as NeatGraph))
      return answer
    }

    it('follows a screen that is renamed, removed, added and dropped', () => {
      const id = fileId('shop', ORDER)
      expect(both(crash)).toMatchObject({ screen: { name: '/orders/[id]' } })
      graph.replaceNodeAttributes(id, file('shop', ORDER, '/renamed'))
      expect(both(crash)).toMatchObject({ screen: { name: '/renamed' } })
      graph.replaceNodeAttributes(id, file('shop', ORDER))
      expect(both(crash)).toBeNull()
      graph.mergeNodeAttributes(id, { screens: [{ name: '/back', router: 'expo-router' }] } as Partial<GraphNode>)
      expect(both(crash)).toMatchObject({ screen: { name: '/back' } })
      graph.dropNode(id)
      expect(both(crash)).toBeNull()
      add(graph, file('shop', ORDER, '/again'))
      expect(both(crash)).toMatchObject({ screen: { name: '/again' } })
    })

    it('follows a store id that moves to another service', () => {
      const byStoreId = failing('com.acme.shop', ORDER)
      expect(both(byStoreId)).toMatchObject({ service: 'shop' })
      graph.replaceNodeAttributes(serviceId('shop'), service('shop'))
      expect(both(byStoreId)).toBeNull()
      add(graph, service('shop-v2', { androidPackage: 'com.acme.shop' }), file('shop-v2', ORDER, '/orders/[id]'))
      expect(both(byStoreId)).toMatchObject({ service: 'shop-v2' })
    })

    it('follows an update over every node, a clear and an import', () => {
      both(crash)
      graph.updateEachNodeAttributes((id, attrs) => (id === fileId('shop', ORDER) ? file('shop', ORDER, '/bulk') : attrs))
      expect(both(crash)).toMatchObject({ screen: { name: '/bulk' } })
      const saved = graph.export()
      graph.clear()
      expect(both(crash)).toBeNull()
      graph.import(saved)
      expect(both(crash)).toMatchObject({ screen: { name: '/bulk' } })
    })

    it('answers each graph from itself', () => {
      both(crash)
      const other = makeGraph()
      add(other, service('shop'), file('shop', ORDER))
      expect(placeOnScreen(crash, other)).toBeNull()
      graph.dropNode(fileId('shop', ORDER))
      add(other, file('shop', 'app/index.tsx', '/'))
      expect(both(crash)).toBeNull()
      expect(placeOnScreen(failing('shop', 'app/index.tsx'), other)).toMatchObject({ screen: { status: 'placed' } })
    })
  })

  describe('after a re-extract', () => {
    let dir: string
    beforeEach(async () => {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-screen-index-'))
      await fs.cp(path.join(__dirname, 'fixtures', 'expo-screens'), dir, { recursive: true })
    })
    afterEach(() => fs.rm(dir, { recursive: true, force: true }))

    it('places on the screens the code has now, under the names it gives them now', async () => {
      const g = makeGraph()
      const app = path.join(dir, 'mobile')
      const moved = 'app/purchases/[id].tsx'
      await extractFromDirectory(g, dir)
      expect(placeOnScreen(failing('shop-mobile', ORDER), g)).toMatchObject({ screen: { name: '/orders/[id]' } })
      expect(placeOnScreen(failing('shop-mobile', moved), g)).toMatchObject({ screen: { status: 'unknown' } })

      await fs.mkdir(path.join(app, 'app/purchases'))
      await fs.rename(path.join(app, ORDER), path.join(app, moved))
      await extractFromDirectory(g, dir)
      const screen = { status: 'placed', node: fileId('shop-mobile', moved), name: '/purchases/[id]' }
      expect(placeOnScreen(failing('shop-mobile', moved), g)).toMatchObject({ screen })
      for (const frame of [ORDER, moved]) {
        const span = failing('shop-mobile', frame)
        expect(placeOnScreen(span, g)).toEqual(placeOnScreen(span, g.copy() as NeatGraph))
      }
    })
  })
})
