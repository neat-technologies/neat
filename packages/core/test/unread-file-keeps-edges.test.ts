import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EdgeType, isDependencyNodeId, type GraphEdge } from '@neat.is/types'
import { getGraph, resetGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'

// A file a step couldn't read this pass counts as unchanged, never as empty (neat#2745). The import reader is made to
// throw on one marked file, as a real parser failure does; its IMPORTS edge from the pass before must stay.

vi.mock('../src/extract/imports.js', async (orig) => {
  const real = await orig<typeof import('../src/extract/imports.js')>()
  return {
    ...real,
    collectJsImports: (root: { text: string }, out: unknown[]) => {
      if (root.text.includes('neat-test: fail this read')) throw new Error('the parser gave up on this file')
      return (real.collectJsImports as (r: unknown, o: unknown[]) => void)(root, out)
    },
  }
})

let dir: string
const write = async (rel: string, body: string) => {
  await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
  await fs.writeFile(path.join(dir, rel), body)
}
const deps = { lodash: '^4.17.0' }
beforeEach(async () => {
  resetGraph()
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-unread-'))
  await write('package.json', JSON.stringify({ name: 'shop', dependencies: deps }))
  await write('package-lock.json', JSON.stringify({ name: 'shop', lockfileVersion: 3, packages: { '': { name: 'shop', dependencies: deps }, 'node_modules/lodash': { version: '4.17.21' } } }))
  await write('src/a.ts', "import _ from 'lodash'\nexport const a = _.pick({}, [])\n")
  await write('src/b.ts', "import _ from 'lodash'\nexport const b = _.omit({}, [])\n")
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})
const importsFrom = () =>
  getGraph().edges().map((id) => getGraph().getEdgeAttributes(id) as GraphEdge)
    .filter((e) => e.type === EdgeType.IMPORTS && isDependencyNodeId(e.target))
    .map((e) => e.source.replace(/^file:shop:/, ''))
    .sort()
const pass = () => extractFromDirectory(getGraph(), dir, { source: 'shop' })

describe('a file that was read before and fails to be read now (neat#2745)', () => {
  it('keeps the edges it gave the last time it was read', async () => {
    await pass()
    expect(importsFrom()).toEqual(['src/a.ts', 'src/b.ts'])
    await write('src/a.ts', "import _ from 'lodash'\nexport const a = _.pick({}, []) // neat-test: fail this read\n")
    const second = await pass()
    expect(second.extractionErrors).toBeGreaterThan(0)
    expect(importsFrom()).toEqual(['src/a.ts', 'src/b.ts'])
  })

  it('still drops the edge of a file read cleanly without the import', async () => {
    await pass()
    await write('src/a.ts', 'export const a = 1\n')
    await pass()
    expect(importsFrom()).toEqual(['src/b.ts'])
  })

  it('still drops the edges of a file that was deleted', async () => {
    await pass()
    await fs.rm(path.join(dir, 'src/a.ts'))
    await pass()
    expect(importsFrom()).toEqual(['src/b.ts'])
  })

  it('keeps the edges of a file it could not open at all, and counts nothing as read', async () => {
    await pass()
    // Unreadable to the pass: no permission to read it. It's still there.
    await fs.chmod(path.join(dir, 'src/a.ts'), 0o000)
    try {
      const r = await pass()
      expect(importsFrom()).toEqual(['src/a.ts', 'src/b.ts'])
      // Counted as an error, once, though several producers try to read it.
      expect(r.extractionErrors).toBe(1)
    } finally {
      await fs.chmod(path.join(dir, 'src/a.ts'), 0o644)
    }
  })

  it('keeps an import whose package this service now has two versions of, while the file still names it', async () => {
    await pass()
    // A second copy of the package arrives in the lockfile, and neither is declared directly by name... both under
    // another package, so the import can no longer be tied to one copy.
    const lock = { name: 'shop', lockfileVersion: 3, packages: {
      '': { name: 'shop', dependencies: { left: '^1.0.0', right: '^1.0.0' } },
      'node_modules/left': { version: '1.0.0', dependencies: { lodash: '^4.0.0' } },
      'node_modules/right': { version: '1.0.0', dependencies: { lodash: '^3.0.0' } },
      'node_modules/left/node_modules/lodash': { version: '4.17.21' },
      'node_modules/right/node_modules/lodash': { version: '3.10.1' },
    } }
    await write('package.json', JSON.stringify({ name: 'shop', dependencies: { left: '^1.0.0', right: '^1.0.0' } }))
    await write('package-lock.json', JSON.stringify(lock))
    await pass()
    expect(importsFrom()).toEqual(['src/a.ts', 'src/b.ts'])
    // And once the file stops naming it, the edge goes.
    await write('src/a.ts', 'export const a = 1\n')
    await pass()
    expect(importsFrom()).toEqual(['src/b.ts'])
  })
})
