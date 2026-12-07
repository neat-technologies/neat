import { describe, it, expect, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import {
  EdgeType,
  dependencyId,
  dependencySymbolId,
  fileId,
  symbolId,
  type GraphEdge,
  type GraphNode,
} from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { discoverServices } from '../src/extract/services.js'
import { extractDependencyCode } from '../src/extract/dependency-symbols/index.js'

// dependency-inventory.md §5, the Python side: a first-party Python call into an
// installed package resolves through the import bindings to the package's symbol,
// so the same CALLS edge the JS path mints lifts a Python finding to
// reachable-static.

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

async function project(files: Record<string, unknown>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-pycalls-'))
  dirs.push(root)
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(root, rel)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, typeof body === 'string' ? body : JSON.stringify(body, null, 2))
  }
  return root
}

const NAME = 'vulnlib'
const VERSION = '1.0.0'
const SITE = `.venv/lib/python3.11/site-packages`
const DIST = `${SITE}/${NAME}-${VERSION}.dist-info`

const caller = [
  'import vulnlib',
  'from vulnlib.loaders import danger',
  'from vulnlib import safe_load as sl',
  'import vulnlib.loaders as vl',
  '',
  'def handle(s):',
  '    return vulnlib.unsafe_load(s)',
  '',
  'def handle2(s):',
  '    return danger(s)',
  '',
  'def handle3(s):',
  '    return sl(s)',
  '',
  'def handle4(s):',
  '    return vl.danger(s)',
  '',
].join('\n')

// Imports the package but never calls into it: stays `imported`, mints no edge.
const dead = ['import vulnlib', '', 'VALUE = 1', ''].join('\n')

function files(appSource = caller): Record<string, unknown> {
  const record = [
    `${NAME}/__init__.py,,`,
    `${NAME}/loaders.py,,`,
    `${NAME}-${VERSION}.dist-info/RECORD,,`,
    `${NAME}-${VERSION}.dist-info/top_level.txt,,`,
    '',
  ].join('\n')
  return {
    'pyproject.toml': `[project]\nname = "shop"\nversion = "0.1.0"\ndependencies = ["vulnlib==1.0.0"]\n`,
    'requirements.txt': 'vulnlib==1.0.0\n',
    'caller.py': appSource,
    'dead.py': dead,
    [`${DIST}/RECORD`]: record,
    [`${DIST}/top_level.txt`]: 'vulnlib\n',
    [`${DIST}/METADATA`]: `Metadata-Version: 2.1\nName: vulnlib\nVersion: 1.0.0\n`,
    [`${SITE}/${NAME}/__init__.py`]: 'def unsafe_load(s):\n    return s\n\ndef safe_load(s):\n    return s\n',
    [`${SITE}/${NAME}/loaders.py`]: 'def danger(s):\n    return s\n\nclass Loader:\n    def read(self):\n        return 1\n',
  }
}

async function run(root: string, graph?: NeatGraph) {
  const g = graph ?? (new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph)
  await extractFromDirectory(g, root, { announce: false })
  const id = dependencyId('PyPI', NAME, VERSION)
  const r = await extractDependencyCode(g, await discoverServices(root), root, [id], {})
  return { g, r }
}

const intoDeps = (g: NeatGraph) =>
  g
    .edges()
    .map((eid) => g.getEdgeAttributes(eid) as GraphEdge)
    .filter((e) => e.type === EdgeType.CALLS && e.target.startsWith('symbol:dep:') && !e.source.startsWith('symbol:dep:'))
    .map((e) => [e.source, e.target, e.evidence!.line, e.evidence!.specifier])
    .sort((a, b) => String(a[1]).localeCompare(String(b[1])) || String(a[0]).localeCompare(String(b[0])))

const dsym = (f: string, q: string) => dependencySymbolId('PyPI', NAME, VERSION, f, q)
// Stable, readable order: the calls sit on unique lines (7, 10, 13, 16).
const byLine = (es: (string | number)[][]) => [...es].sort((a, b) => Number(a[2]) - Number(b[2]))

describe('first-party Python calls into package symbols', () => {
  it('resolves bare-module, from-import, aliased-name and aliased-module calls', async () => {
    const { g, r } = await run(await project(files()))
    expect(r.notLocated).toEqual([])
    expect(byLine(intoDeps(g))).toEqual([
      [symbolId('shop', 'caller.py', 'handle'), dsym(`${NAME}/__init__.py`, 'unsafe_load'), 7, 'vulnlib'],
      [symbolId('shop', 'caller.py', 'handle2'), dsym(`${NAME}/loaders.py`, 'danger'), 10, 'vulnlib.loaders'],
      [symbolId('shop', 'caller.py', 'handle3'), dsym(`${NAME}/__init__.py`, 'safe_load'), 13, 'vulnlib'],
      [symbolId('shop', 'caller.py', 'handle4'), dsym(`${NAME}/loaders.py`, 'danger'), 16, 'vulnlib.loaders'],
    ])
  })

  it('mints no edge for a file that imports the package but never calls it', async () => {
    const { g } = await run(await project(files()))
    const sources = intoDeps(g).map((e) => String(e[0]))
    expect(sources).not.toContain(fileId('shop', 'dead.py'))
    expect(sources.every((s) => s.includes('caller.py'))).toBe(true)
  })

  it('updates in place on a second run and drops a call that went away', async () => {
    const root = await project(files())
    const { g } = await run(root)
    const again = await extractDependencyCode(g, await discoverServices(root), root, [dependencyId('PyPI', NAME, VERSION)], {})
    expect(again.edgesAdded).toBe(0)
    await fs.writeFile(path.join(root, 'caller.py'), caller.replace('    return vulnlib.unsafe_load(s)', '    return s'))
    await run(root, g)
    const targets = intoDeps(g).map((e) => String(e[1]))
    expect(targets).not.toContain(dsym(`${NAME}/__init__.py`, 'unsafe_load'))
  })
})
