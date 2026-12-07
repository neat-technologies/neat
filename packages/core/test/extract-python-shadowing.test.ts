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

// #1798 review: a bare call whose name an enclosing function rebinds (a parameter,
// a local, a nested def) must not resolve to a module-level or imported symbol, or
// the false CALLS edge grades a card reachable-static wrongly. A nested def of a
// shared name must not block the module-level function either. One level of
// __init__ re-export is followed, the requests / jinja2 shape.

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

const SITE = '.venv/lib/python3.11/site-packages'

function pkgFixture(name: string, version: string, pkgFiles: Record<string, string>, app: string): Record<string, string> {
  const dist = `${SITE}/${name}-${version}.dist-info`
  const record = Object.keys(pkgFiles).map((f) => `${f},,`).join('\n') + '\n'
  const files: Record<string, string> = {
    'pyproject.toml': `[project]\nname = "shop"\nversion = "0.1.0"\n`,
    'requirements.txt': `${name}==${version}\n`,
    'app.py': app,
    [`${dist}/RECORD`]: record,
    [`${dist}/top_level.txt`]: `${name}\n`,
    [`${dist}/METADATA`]: `Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`,
  }
  for (const [rel, body] of Object.entries(pkgFiles)) files[`${SITE}/${rel}`] = body
  return files
}

async function project(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-pyshadow-'))
  dirs.push(root)
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(root, rel)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, body)
  }
  return root
}

async function run(root: string, name: string, version: string) {
  const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
  await extractFromDirectory(g, root, { announce: false })
  const r = await extractDependencyCode(g, await discoverServices(root), root, [dependencyId('PyPI', name, version)], {})
  return { g, r }
}

const internal = (g: NeatGraph) =>
  g
    .edges()
    .map((e) => g.getEdgeAttributes(e) as GraphEdge)
    .filter((e) => e.type === EdgeType.CALLS && e.source.startsWith('symbol:dep:') && e.target.startsWith('symbol:dep:'))
    .map((e) => [e.source, e.target] as [string, string])

// Base-name edges, stripping the ~N disambiguator a same-name sibling adds.
const baseEdges = (g: NeatGraph) =>
  internal(g).map(([s, t]) => [s.split('#')[1]!.replace(/~\d+$/, ''), t.split('#')[1]!.replace(/~\d+$/, '')] as [string, string])

describe('package-internal Python calls: shadowing and re-exports (#1798 review)', () => {
  it('does not resolve a bare call whose name a parameter shadows', async () => {
    const N = 'vlib'
    const V = '1.0.0'
    const pkg = {
      'vlib/__init__.py': '',
      'vlib/mod.py': [
        'def danger(x):',
        '    return x',
        '',
        'def ok(x):',
        '    return danger(x)',
        '',
        'def shad(danger):',
        '    return danger(1)',
        '',
      ].join('\n'),
    }
    const { g, r } = await run(await project(pkgFixture(N, V, pkg, 'import vlib\n')), N, V)
    expect(r.notLocated).toEqual([])
    const sym = (q: string) => dependencySymbolId('PyPI', N, V, 'vlib/mod.py', q)
    // Only ok -> danger. shad's danger(1) is a call on its own parameter.
    expect(internal(g)).toEqual([[sym('ok'), sym('danger')]])
  })

  it('a nested def does not block the module-level function of the same name', async () => {
    const N = 'nlib'
    const V = '1.0.0'
    const pkg = {
      'nlib/__init__.py': '',
      'nlib/mod.py': [
        'def helper(x):',
        '    return x',
        '',
        'def entry(x):',
        '    return helper(x)',
        '',
        'def host():',
        '    def helper(y):',
        '        return y',
        '    return helper(1)',
        '',
      ].join('\n'),
    }
    const { g } = await run(await project(pkgFixture(N, V, pkg, 'import nlib\n')), N, V)
    // entry resolves to the module-level helper; host's call is its own nested def.
    expect(baseEdges(g)).toEqual([['entry', 'helper']])
  })

  it('follows one level of __init__ re-export so pkg.entry reaches its submodule helper', async () => {
    const N = 'rex'
    const V = '1.0.0'
    const pkg = {
      'rex/__init__.py': 'from .core import entry\n',
      'rex/core.py': ['def _impl(x):', '    return x', '', 'def entry(x):', '    return _impl(x)', ''].join('\n'),
    }
    const app = 'import rex\n\n\ndef go(x):\n    return rex.entry(x)\n'
    const { g, r } = await run(await project(pkgFixture(N, V, pkg, app)), N, V)
    expect(r.notLocated).toEqual([])
    const impl = dependencySymbolId('PyPI', N, V, 'rex/core.py', '_impl')
    const hops = reachPath(g, 'shop', dependencyId('PyPI', N, V), new Set([impl]))
    expect(hops).not.toBeNull()
    expect(hops!.at(-1)!.target).toBe(impl)
    const chain = hops!.map((e) => `${e.source.split('#')[1] ?? e.source.split(':').at(-1)} -> ${e.target.split('#')[1]}`)
    expect(chain).toContain('go -> entry')
    expect(chain).toContain('entry -> _impl')
  })
})
