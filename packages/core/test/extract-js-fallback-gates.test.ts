import { describe, it, expect, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EdgeType, type GraphEdge } from '@neat.is/types'
import { zodShapesFromFile } from '../src/extract/zod-shapes.js'
import { extractFromDirectory } from '../src/extract.js'
import { getGraph, resetGraph } from '../src/graph.js'

// #1821 follow-up: producers that fell back to the JavaScript grammar for any extension
// now parse only the languages they map. A C#, Java or Ruby file is not read as JavaScript.

const dirs: string[] = []
afterEach(async () => {
  resetGraph()
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

describe('JS-grammar fallbacks are gated', () => {
  it('zod shapes come only from a JS/TS file', () => {
    const src = "import { z } from 'zod'\nexport const User = z.object({ id: z.string() })\n"
    expect(zodShapesFromFile({ path: 'schema.py', content: src } as never, '.')).toEqual([])
    expect(zodShapesFromFile({ path: 'schema.ts', content: src } as never, '.').length).toBeGreaterThan(0)
  })

  it('a C# or Ruby file with JS-looking imports and URLs adds no IMPORTS or CALLS edge', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-js-gates-'))
    dirs.push(root)
    const write = async (rel: string, body: string) => {
      await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
      await fs.writeFile(path.join(root, rel), body)
    }
    await write('api/package.json', JSON.stringify({ name: 'api', version: '1.0.0' }))
    await write('api/src/util.ts', 'export const u = 1\n')
    await write('api/src/index.ts', "import { u } from './util'\nexport const x = u\n")
    // JS-shaped text in a C# and a Ruby file: neither may be read as JavaScript.
    await write('api/src/Weird.cs', "import { u } from './util'\nfetch('http://billing/charge')\n")
    await write('api/src/weird.rb', "import { u } from './util'\nfetch('http://billing/charge')\n")
    await write('billing/package.json', JSON.stringify({ name: 'billing', version: '1.0.0' }))
    await write('billing/src/index.ts', 'export const b = 1\n')
    const g = getGraph()
    await extractFromDirectory(g, root, { announce: false })
    const edges = g.edges().map((e) => g.getEdgeAttributes(e) as GraphEdge)
    const fromOdd = edges.filter((e) => /Weird\.cs|weird\.rb/.test(e.source) && (e.type === EdgeType.IMPORTS || e.type === EdgeType.CALLS))
    expect(fromOdd).toEqual([])
    // The real TS import still lands.
    expect(edges.some((e) => e.type === EdgeType.IMPORTS && e.source.endsWith('src/index.ts'))).toBe(true)
  })
})
