import { describe, it, expect, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, dependencyId, dependencySymbolId, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { discoverServices } from '../src/extract/services.js'
import { extractDependencyCode } from '../src/extract/dependency-symbols/index.js'
import { reachPath } from '../src/security/reachability.js'

// dependency-inventory.md §5: a package's own function-level CALLS, so reachPath
// can walk from the function an app calls on to the function a fix changed.
// Function-level only, method dispatch stays unresolved (ADR-158 §3).

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

async function project(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-pyint-'))
  dirs.push(root)
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(root, rel)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, body)
  }
  return root
}

const NAME = 'vulnlib'
const VERSION = '2.0.0'
const SITE = `.venv/lib/python3.11/site-packages`
const DIST = `${SITE}/${NAME}-${VERSION}.dist-info`
const P = `${SITE}/${NAME}`

const record = [
  `${NAME}/__init__.py,,`,
  `${NAME}/impl.py,,`,
  `${NAME}/helpers.py,,`,
  `${NAME}/oo.py,,`,
  '',
].join('\n')

const files: Record<string, string> = {
  'pyproject.toml': `[project]\nname = "shop"\nversion = "0.1.0"\n`,
  'requirements.txt': `${NAME}==${VERSION}\n`,
  'app.py': 'import vulnlib\n\n\ndef go(x):\n    return vulnlib.entry(x)\n',
  [`${DIST}/RECORD`]: record,
  [`${DIST}/top_level.txt`]: 'vulnlib\n',
  [`${DIST}/METADATA`]: `Metadata-Version: 2.1\nName: vulnlib\nVersion: 2.0.0\n`,
  // entry -> process (from .impl import), entry2 -> helpers.transform (module member)
  [`${P}/__init__.py`]: [
    'from .impl import process',
    'from . import helpers',
    '',
    'def entry(x):',
    '    return process(x)',
    '',
    'def entry2(x):',
    '    return helpers.transform(x)',
    '',
  ].join('\n'),
  // process -> sanitize (same-file bare call)
  [`${P}/impl.py`]: 'def process(x):\n    return sanitize(x)\n\n\ndef sanitize(x):\n    return x\n',
  [`${P}/helpers.py`]: 'def transform(x):\n    return x\n',
  // method dispatch on self must NOT resolve
  [`${P}/oo.py`]: 'class Thing:\n    def method(self):\n        return self.other()\n\n    def other(self):\n        return 1\n',
}

async function run(root: string) {
  const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
  await extractFromDirectory(g, root, { announce: false })
  const r = await extractDependencyCode(g, await discoverServices(root), root, [dependencyId('PyPI', NAME, VERSION)], {})
  return { g, r }
}

const dsym = (f: string, q: string) => dependencySymbolId('PyPI', NAME, VERSION, f, q)
const internal = (g: NeatGraph) =>
  g
    .edges()
    .map((e) => g.getEdgeAttributes(e) as GraphEdge)
    .filter((e) => e.type === EdgeType.CALLS && e.source.startsWith('symbol:dep:') && e.target.startsWith('symbol:dep:'))
    .map((e) => [e.source, e.target] as [string, string])
    .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]))

describe('package-internal Python calls', () => {
  it('resolves same-file, from-import and module-member calls, function-level only', async () => {
    const { g, r } = await run(await project(files))
    expect(r.notLocated).toEqual([])
    expect(internal(g)).toEqual(
      [
        [dsym(`${NAME}/__init__.py`, 'entry'), dsym(`${NAME}/impl.py`, 'process')],
        [dsym(`${NAME}/__init__.py`, 'entry2'), dsym(`${NAME}/helpers.py`, 'transform')],
        [dsym(`${NAME}/impl.py`, 'process'), dsym(`${NAME}/impl.py`, 'sanitize')],
      ].sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1])),
    )
  })

  it('does not resolve a method call on self (method dispatch is out)', async () => {
    const { g } = await run(await project(files))
    const sources = internal(g).map((e) => e[0])
    expect(sources.some((s) => s.includes('oo.py'))).toBe(false)
  })

  it('reachPath walks the multi-hop chain into a changed symbol the app reaches through the package', async () => {
    const { g } = await run(await project(files))
    const target = dsym(`${NAME}/impl.py`, 'sanitize')
    const path = reachPath(g, 'shop', dependencyId('PyPI', NAME, VERSION), new Set([target]))
    expect(path).not.toBeNull()
    const hops = path!.map((e) => `${e.source}->${e.target}`)
    // app go -> vulnlib.entry (first-party), entry -> process, process -> sanitize
    expect(hops).toContain(`${dsym(`${NAME}/__init__.py`, 'entry')}->${dsym(`${NAME}/impl.py`, 'process')}`)
    expect(hops).toContain(`${dsym(`${NAME}/impl.py`, 'process')}->${target}`)
    expect(path![path!.length - 1]!.target).toBe(target)
  })
})
