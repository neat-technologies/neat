import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadGraph, diffGraphs, changedNodesForObservedScan, blastRadius, renderComment, MARKER, changedFileNodeIds, pathsUnderScan } from '../src/graph.mjs'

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
    divergences: ['missing-observed: `GET /customers`: declared, never observed in prod'],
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

// The graph is extracted at scan-path, so its repoPaths are relative to it, while
// `git diff --name-only` paths are relative to the checkout root. These repoPaths are
// what extraction records at each scan-path (core gate-changed-file-roots.test.ts).
test('changed paths are re-based onto scan-path before matching', () => {
  const changed = ['apps/web/src/index.js', 'apps/web-admin/src/index.js', 'README.md', 'apps/webx/a.js']
  const atApps = {
    nodes: new Map([
      ['service:web', { type: 'ServiceNode', name: 'web', repoPath: 'web' }],
      ['service:web-admin', { type: 'ServiceNode', name: 'web-admin', repoPath: 'web-admin' }],
      ['file:web:src/index.js', { type: 'FileNode', service: 'web', path: 'src/index.js' }],
      ['file:web-admin:src/index.js', { type: 'FileNode', service: 'web-admin', path: 'src/index.js' }],
    ]),
    edges: [],
  }
  assert.deepEqual(pathsUnderScan(changed, 'apps'), ['web/src/index.js', 'web-admin/src/index.js', 'webx/a.js'])
  assert.deepEqual(changedFileNodeIds(atApps, pathsUnderScan(changed, 'apps')), ['file:web:src/index.js', 'file:web-admin:src/index.js'])
  assert.deepEqual(changedFileNodeIds(atApps, pathsUnderScan(changed, './apps/')), ['file:web:src/index.js', 'file:web-admin:src/index.js'])
  // Without the re-basing nothing matches: the regression this guards.
  assert.deepEqual(changedFileNodeIds(atApps, changed), [])

  const atWeb = {
    nodes: new Map([
      ['service:web', { type: 'ServiceNode', name: 'web', repoPath: '' }],
      ['file:web:src/index.js', { type: 'FileNode', service: 'web', path: 'src/index.js' }],
    ]),
    edges: [],
  }
  assert.deepEqual(pathsUnderScan(changed, 'apps/web'), ['src/index.js'])
  assert.deepEqual(changedFileNodeIds(atWeb, pathsUnderScan(changed, 'apps/web')), ['file:web:src/index.js'])
  // No scan-path: the paths pass through.
  assert.deepEqual(pathsUnderScan(changed, ''), changed)
})

test('a page added, removed or changed is neither a route in the delta nor scanned for observed breaks', () => {
  const page = (name, extra = {}) => ({ type: 'RouteNode', name, page: true, ...extra })
  const graph = (entries) => ({ nodes: new Map(entries), edges: [] })
  const from = graph([['route:web:GET /old', page('GET /old')], ['route:web:GET /same', page('GET /same', { line: 1 })], ['route:web:GET /api/a', { type: 'RouteNode', name: 'GET /api/a' }]])
  const to = graph([['route:web:GET /new', page('GET /new')], ['route:web:GET /same', page('GET /same', { line: 9 })]])
  const delta = diffGraphs(from, to)
  assert.deepEqual([delta.routesAdded, delta.routesRemoved], [[], ['GET /api/a']])
  assert.deepEqual(changedNodesForObservedScan(from, to).map((n) => n.id), ['route:web:GET /api/a'])
})
