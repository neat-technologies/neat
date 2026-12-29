import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import { NodeType, type GraphEdge, type GraphNode, type RouteNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract/index.js'
import { isTestOrFixtureDir, isTestOrFixturePath } from '../src/extract/shared.js'

// Test material is never the repo's surface (static-extraction.md, neat#2220): routes, .proto methods and services
// that a test or fixture declares stay out of the graph, read relative to their owner, so a scan rooted inside a
// fixture still reads it.

const EXPRESS = (route: string) => `const express = require('express')\nconst app = express()\napp.get('${route}', (req, res) => res.send('ok'))\napp.listen(3000)\n`
const PKG = (name: string) => JSON.stringify({ name, version: '1.0.0', dependencies: { express: '^4.18.0' } })
const PROTO = 'syntax = "proto3";\npackage demo;\nservice CartService {\n  rpc AddItem (Item) returns (Item);\n}\nmessage Item { string id = 1; }\n'

async function write(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fs.writeFile(path.join(root, rel), text)
  }
}
const graph = (): NeatGraph => new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
const nodesOf = (g: NeatGraph, type: NodeType) => g.filterNodes((_id, a) => (a as GraphNode).type === type).map((id) => g.getNodeAttributes(id))

describe('isTestOrFixturePath', () => {
  it('is test material under a test or fixture directory, or a test path, relative to the owner', () => {
    for (const p of ['test/fixtures/shop/server.js', 'tests/app.js', 'fixtures/x.proto', 'src/__fixtures__/a.js', 'src/a.test.ts', 'src/__tests__/a.js']) {
      expect(isTestOrFixturePath(p)).toBe(true)
    }
    for (const p of ['src/server.js', 'testing/app.js', 'src/contest.js', 'server.js']) expect(isTestOrFixturePath(p)).toBe(false)
    expect(isTestOrFixtureDir('packages/core/test/fixtures/shop')).toBe(true)
    expect(isTestOrFixtureDir('')).toBe(false)
    expect(isTestOrFixtureDir('services/api')).toBe(false)
  })
})

describe('extraction leaves test fixtures out', () => {
  let dir: string
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-fixtures-'))
    await write(dir, {
      'api/package.json': PKG('api'),
      'api/src/app.js': EXPRESS('/live'),
      // A fixture app inside the api service's tests: its own manifest, routes and proto.
      'api/test/fixtures/shop/package.json': PKG('shop'),
      'api/test/fixtures/shop/server.js': EXPRESS('/orders'),
      'api/tests/fixtures/demo.proto': PROTO,
      // A fixture app no service owns, at the scan root.
      'fixtures/other/package.json': PKG('other'),
      'fixtures/other/server.js': EXPRESS('/other'),
    })
  })
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it("keeps the service's own route, and drops the fixture's routes, methods and services", async () => {
    const g = graph()
    await extractFromDirectory(g, dir)
    const services = nodesOf(g, NodeType.ServiceNode).map((n) => (n as { name: string }).name)
    expect(services).toContain('api')
    expect(services).not.toContain('shop')
    expect(services).not.toContain('other')
    const routes = nodesOf(g, NodeType.RouteNode).map((n) => (n as RouteNode).pathTemplate)
    expect(routes).toContain('/live')
    expect(routes).not.toContain('/orders')
    expect(routes).not.toContain('/other')
    expect(nodesOf(g, NodeType.GrpcMethodNode)).toEqual([])
  })

  it('leaves out a fixture app the workspace globs match, and its routes', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-fixtures-ws-'))
    try {
      await write(root, {
        'package.json': JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/**', 'test/fixtures/*'] }),
        'packages/api/package.json': PKG('api'),
        'packages/api/app.js': EXPRESS('/live'),
        'packages/api/test/fixtures/shop/package.json': PKG('shop'),
        'packages/api/test/fixtures/shop/server.js': EXPRESS('/orders'),
        'test/fixtures/other/package.json': PKG('other'),
        'test/fixtures/other/server.js': EXPRESS('/other'),
      })
      const g = graph()
      await extractFromDirectory(g, root)
      expect(nodesOf(g, NodeType.ServiceNode).map((n) => (n as { name: string }).name)).toEqual(['api'])
      expect(nodesOf(g, NodeType.RouteNode).map((n) => (n as RouteNode).pathTemplate)).toEqual(['/live'])
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('still reads a fixture when the scan is rooted inside it', async () => {
    const g = graph()
    await extractFromDirectory(g, path.join(dir, 'api/test/fixtures/shop'))
    expect(nodesOf(g, NodeType.ServiceNode).map((n) => (n as { name: string }).name)).toContain('shop')
    expect(nodesOf(g, NodeType.RouteNode).map((n) => (n as RouteNode).pathTemplate)).toContain('/orders')
  })
})
