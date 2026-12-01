import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadGraph, diffGraphs, blastRadius, renderComment, MARKER, changedFileNodeIds } from '../src/graph.mjs'

// Fixtures are two real NEAT snapshots — a "shop-api" service and a PR that adds
// an items route + order_items table and removes the customers route + table.
const dir = path.dirname(fileURLToPath(import.meta.url))
const base = loadGraph(path.join(dir, 'fixtures/base.graph.json'))
const head = loadGraph(path.join(dir, 'fixtures/head.graph.json'))

test('diff surfaces added/removed routes and tables', () => {
  const d = diffGraphs(base, head)
  assert.deepEqual(d.routesAdded, ['GET /orders/{order_id}/items'])
  assert.deepEqual(d.routesRemoved, ['GET /customers'])
  assert.deepEqual(d.tablesAdded, ['order_items'])
  assert.deepEqual(d.tablesRemoved, ['customers'])
})

test('blast radius finds inbound dependents of a changed file', () => {
  const deps = blastRadius(head, 'file:shop-api:models.py').filter((d) => d.startsWith('file:'))
  assert.ok(deps.includes('file:shop-api:main.py'), 'main.py imports models.py')
})

test('renders a sticky comment with the delta + blast radius', () => {
  const delta = diffGraphs(base, head)
  const { marker, body } = renderComment({
    graph: head,
    delta,
    changedFiles: ['file:shop-api:models.py', 'file:shop-api:main.py'],
  })
  assert.equal(marker, MARKER)
  assert.ok(body.startsWith(MARKER), 'carries the sticky marker for update-in-place')
  assert.ok(body.includes('➕ routes: `GET /orders/{order_id}/items`'))
  assert.ok(body.includes('➖ tables: `customers`'))
  assert.ok(body.includes('⚠️ removed reference'))
  assert.ok(body.includes('`models.py` → depended on by `main.py`'))
  assert.ok(body.includes('Static graph (EXTRACTED)'))
})

test('fused tier renders the divergence section and the connected footer', () => {
  const delta = diffGraphs(base, head)
  const { body } = renderComment({
    graph: head,
    delta,
    changedFiles: [],
    divergences: ['missing-observed: `GET /customers` — declared, never observed in prod'],
    connected: true,
  })
  assert.ok(body.includes('Divergence (declared vs observed)'))
  assert.ok(body.includes('missing-observed: `GET /customers`'))
  assert.ok(body.includes('Weighted against production traffic'))
})

test('empty diff renders an honest "no changes" line, not a hollow comment', () => {
  const delta = diffGraphs(head, head)
  const { body } = renderComment({ graph: head, delta, changedFiles: [] })
  assert.ok(body.includes('no route/table/dependency changes detected'))
})

test('changedFileNodeIds counts a file only at its own service root (#1854)', () => {
  const nodes = new Map([
    ['service:shared', { type: 'ServiceNode', name: 'shared', repoPath: 'packages/shared' }],
    ['service:front-end', { type: 'ServiceNode', name: 'front-end', repoPath: 'packages/front-end' }],
    ['service:legacy', { type: 'ServiceNode', name: 'legacy' }],
    ['file:shared:test/experiments.test.ts', { type: 'FileNode', service: 'shared', path: 'test/experiments.test.ts' }],
    ['file:front-end:test/experiments.test.ts', { type: 'FileNode', service: 'front-end', path: 'test/experiments.test.ts' }],
    ['file:legacy:src/a.ts', { type: 'FileNode', service: 'legacy', path: 'src/a.ts' }],
  ])
  const graph = { nodes, edges: [] }
  assert.deepEqual(changedFileNodeIds(graph, ['packages/shared/test/experiments.test.ts']), ['file:shared:test/experiments.test.ts'])
  // A service with no repoPath (an older graph) still matches by suffix.
  assert.deepEqual(changedFileNodeIds(graph, ['old/legacy/src/a.ts']), ['file:legacy:src/a.ts'])
})
