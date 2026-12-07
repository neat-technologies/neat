import { describe, it, expect, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'

// #1822: a 'security' scoped pass runs only what the security engine reads. It must
// produce the same files, symbols, imports, symbol calls and dependencies as a full
// pass, and skip the rest (routes here stand for every skipped phase).

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

async function fixture(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sec-scope-'))
  dirs.push(root)
  const write = async (rel: string, body: string) => {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fs.writeFile(path.join(root, rel), body)
  }
  await write('api/package.json', JSON.stringify({ name: 'api', version: '1.0.0', dependencies: { express: '4.17.1', lodash: '4.17.15' } }))
  await write('api/src/util.ts', "import _ from 'lodash'\nexport function shape(x: unknown) { return _.cloneDeep(x) }\n")
  await write(
    'api/src/index.ts',
    "import express from 'express'\nimport { shape } from './util'\nconst app = express()\nexport function handler(req: unknown) { return shape(req) }\napp.get('/users', handler)\napp.listen(3000)\n",
  )
  return root
}

const graphOf = async (root: string, scope: 'full' | 'security') => {
  const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
  await extractFromDirectory(g, root, { announce: false, scope })
  return g
}

const kept = (g: NeatGraph) => {
  const types = new Set<string>([EdgeType.IMPORTS, EdgeType.DEPENDS_ON, EdgeType.CONTAINS, EdgeType.CALLS])
  return g
    .edges()
    .map((e) => g.getEdgeAttributes(e) as GraphEdge)
    .filter((e) => types.has(e.type) && !g.getNodeAttributes(e.target as never).type.includes('Route'))
    .filter((e) => !(e.type === EdgeType.CALLS && !(e.source.startsWith('symbol:') && e.target.startsWith('symbol:'))))
    .map((e) => e.id)
    .sort()
}

describe("extractFromDirectory scope: 'security'", () => {
  it('keeps the files, symbols, imports, symbol calls and dependencies a full pass has, and skips routes', async () => {
    const root = await fixture()
    const full = await graphOf(root, 'full')
    const sec = await graphOf(root, 'security')
    const nodesOf = (g: NeatGraph, t: string) => g.nodes().filter((n) => (g.getNodeAttributes(n) as GraphNode).type === t).sort()
    for (const t of [NodeType.FileNode, NodeType.SymbolNode, NodeType.DependencyNode, NodeType.ServiceNode]) {
      expect(nodesOf(sec, t)).toEqual(nodesOf(full, t))
    }
    expect(kept(sec)).toEqual(kept(full))
    expect(nodesOf(full, NodeType.RouteNode).length).toBeGreaterThan(0)
    expect(nodesOf(sec, NodeType.RouteNode)).toEqual([])
  })
})
