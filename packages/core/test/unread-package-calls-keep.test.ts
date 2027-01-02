import { afterEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, dependencyId, isDependencySymbolId, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { discoverServices } from '../src/extract/services.js'

// A package whose internal calls couldn't be read this pass keeps the calls it had (neat#2745).
const fail = vi.hoisted(() => ({ on: false }))
vi.mock('../src/extract/dependency-symbols/extract.js', async (orig) => {
  const real = await orig<typeof import('../src/extract/dependency-symbols/extract.js')>()
  return {
    ...real,
    dependencySymbolEdges: (...a: Parameters<typeof real.dependencySymbolEdges>) => {
      if (fail.on) throw new Error('the calls of this package could not be read')
      return real.dependencySymbolEdges(...a)
    },
  }
})
const { extractDependencyCode } = await import('../src/extract/dependency-symbols/index.js')

const dirs: string[] = []
afterEach(async () => {
  fail.on = false
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

describe("a package's calls that fail to be read this pass", () => {
  it('stay as the last pass that read them left them', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-unread-calls-'))
    dirs.push(root)
    const files: Record<string, unknown> = {
      'package.json': { name: 'shop', main: 'index.js', dependencies: { lodash: '4.17.20' } },
      'package-lock.json': { name: 'shop', lockfileVersion: 3, packages: { '': { name: 'shop', dependencies: { lodash: '4.17.20' } }, 'node_modules/lodash': { version: '4.17.20' } } },
      'index.js': "const template = require('lodash/template')\nmodule.exports = template\n",
      'node_modules/lodash/package.json': { name: 'lodash', version: '4.17.20' },
      'node_modules/lodash/template.js': 'function template(s) { return helper(s) }\nfunction helper(s) { return s }\n',
    }
    for (const [rel, body] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
      await fs.writeFile(path.join(root, rel), typeof body === 'string' ? body : JSON.stringify(body))
    }
    const owner = dependencyId('npm', 'lodash', '4.17.20')
    const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
    await extractFromDirectory(g, root, { announce: false })
    const calls = () => g.outNeighbors(owner).filter(isDependencySymbolId)
      .flatMap((s) => g.outEdges(s)).filter((e) => (g.getEdgeAttributes(e) as GraphEdge).type === EdgeType.CALLS).length
    await extractDependencyCode(g, await discoverServices(root), root, [owner])
    expect(calls()).toBe(1)
    fail.on = true
    const r = await extractDependencyCode(g, await discoverServices(root), root, [owner])
    expect(r.edgesRemoved).toBe(0)
    expect(calls()).toBe(1)
  })
})
