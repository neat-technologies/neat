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

describe('the SQLAlchemy cross-file reader parses only Python files', () => {
  const model = 'from sqlalchemy.orm import declarative_base\nBase = declarative_base()\n\nclass Order(Base):\n    __tablename__ = "orders"\n'
  const query = 'from sqlalchemy import select\nfrom models import Order\n\ndef load(session):\n    return session.query(Order).all()\n'

  it('attributes a query only from a .py file, never from a .js file holding the same text', async () => {
    const { pythonOrmCrossFileEndpoints } = await import('../src/extract/calls/sqlalchemy.js')
    const files = [
      { path: '/svc/models.py', content: model },
      { path: '/svc/query.py', content: query },
      { path: '/svc/query.js', content: query },
    ]
    const out = pythonOrmCrossFileEndpoints(files as never, '/svc')
    expect(out.map((e) => e.evidence.file)).toEqual(['query.py'])
    expect(out[0]!.infraId).toBe('infra:sql-table:orders')
  })

  it('registers no model from a .js file, so nothing resolves against it', async () => {
    const { pythonOrmCrossFileEndpoints } = await import('../src/extract/calls/sqlalchemy.js')
    const files = [
      { path: '/svc/models.js', content: model },
      { path: '/svc/query.py', content: query },
    ]
    expect(pythonOrmCrossFileEndpoints(files as never, '/svc')).toEqual([])
  })
})
