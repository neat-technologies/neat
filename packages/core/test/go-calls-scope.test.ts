import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, serviceId, symbolId, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import type { Advisory, AdvisorySnapshot } from '../src/advisories/index.js'
import { foldAliases } from '../src/advisories/normalize.js'
import { extractFromDirectory } from '../src/extract.js'
import { discoverServices } from '../src/extract/services.js'
import { extractDependencyCode } from '../src/extract/dependency-symbols/index.js'
import { goBuildIgnored } from '../src/extract/go-calls.js'
import { splitAdvisorySymbol } from '../src/security/fix-diff-targets.js'
import { buildSecurityCard } from '../src/security-card.js'

// The never-guess bar on Go names that a local declaration hides: a block-scoped
// local, a select receive case, a local type, a type parameter. Each one is a shape
// that used to resolve to the package-level or imported function of the same name.

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

async function tree(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-goscope-'))
  dirs.push(root)
  for (const [rel, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fs.writeFile(path.join(root, rel), body)
  }
  return root
}

function newGraph(): NeatGraph {
  return new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
}

function callsFrom(g: NeatGraph, source: string): string[] {
  const out: string[] = []
  g.forEachOutEdge(source, (_id, a, _s, target) => {
    if ((a as GraphEdge).type === EdgeType.CALLS) out.push(target)
  })
  return out.sort()
}

const main = (q: string) => symbolId('shop', 'main.go', q)

describe('Go names a local declaration hides', () => {
  async function firstParty(body: string): Promise<NeatGraph> {
    const root = await tree({
      'go.mod': 'module example.com/shop\n\ngo 1.22\n',
      'main.go': body,
      'store/store.go': 'package store\n\nfunc Open() {}\n',
    })
    const g = newGraph()
    await extractFromDirectory(g, root, { announce: false })
    return g
  }

  const header = ['package main', '', 'import "example.com/shop/store"', '', 'type T struct{}', '', 'func (T) Run() {}', '', 'func Open() {}', '']

  it('a struct-literal local only inside the block that declares it', async () => {
    const g = await firstParty(
      [
        ...header,
        'var other interface{ Run() }',
        '',
        'func outside(ok bool) {',
        '\tif ok {',
        '\t\tother := T{}',
        '\t\t_ = other',
        '\t}',
        '\tother.Run() // the package var, not the block-scoped literal',
        '}',
        '',
        'func inside(ok bool) {',
        '\tif ok {',
        '\t\tx := &T{}',
        '\t\tx.Run()',
        '\t}',
        '}',
        '',
        'func main() { store.Open() }',
        '',
      ].join('\n'),
    )
    expect(callsFrom(g, main('outside'))).toEqual([])
    expect(callsFrom(g, main('inside'))).toEqual([main('T.Run')])
  })

  it('a name bound by a select receive case', async () => {
    const g = await firstParty(
      [
        ...header,
        'func recvFunc(ch chan func()) {',
        '\tselect {',
        '\tcase Open := <-ch:',
        '\t\tOpen()',
        '\t}',
        '}',
        '',
        'type opener interface{ Open() }',
        '',
        'func recvImport(ch chan opener) {',
        '\tselect {',
        '\tcase store := <-ch:',
        '\t\tstore.Open()',
        '\t}',
        '}',
        '',
        'func main() { store.Open() }',
        '',
      ].join('\n'),
    )
    expect(callsFrom(g, main('recvFunc'))).toEqual([])
    expect(callsFrom(g, main('recvImport'))).toEqual([])
    expect(callsFrom(g, main('main'))).toEqual([symbolId('shop', 'store/store.go', 'Open')])
  })

  it('a local type and a type parameter named like a function', async () => {
    const g = await firstParty(
      [
        ...header,
        'func localType() {',
        '\ttype Open int',
        '\t_ = Open(3)',
        '}',
        '',
        'func typeParam[Open ~int](x int) Open {',
        '\treturn Open(x)',
        '}',
        '',
        'func main() { Open() }',
        '',
      ].join('\n'),
    )
    expect(callsFrom(g, main('localType'))).toEqual([])
    expect(callsFrom(g, main('typeParam'))).toEqual([])
    expect(callsFrom(g, main('main'))).toEqual([main('Open')])
  })
})

// A first-party service calling into one located module, with an advisory that names
// functions in it.
async function withModules(
  app: string,
  modules: Array<{ mod: string; version: string; files: Record<string, string> }>,
): Promise<{ g: NeatGraph; deps: Map<string, string> }> {
  const root = await tree({
    'go.mod': `module example.com/shop\n\ngo 1.22\n\nrequire (\n${modules.map((m) => `\t${m.mod} ${m.version}\n`).join('')})\n`,
    'go.sum': modules.map((m) => `${m.mod} ${m.version} h1:x=\n${m.mod} ${m.version}/go.mod h1:y=\n`).join(''),
    'main.go': app,
  })
  const cacheRoot = await tree(
    Object.fromEntries(modules.flatMap((m) => Object.entries(m.files).map(([rel, body]) => [`${m.mod}@${m.version}/${rel}`, body]))),
  )
  const g = newGraph()
  await extractFromDirectory(g, root, { announce: false })
  const deps = new Map<string, string>()
  g.forEachNode((id, attrs) => {
    const n = attrs as { type?: string; name?: string }
    if (n.type === NodeType.DependencyNode && n.name && modules.some((m) => m.mod === n.name)) deps.set(n.name, id)
  })
  expect(deps.size).toBe(modules.length)
  await extractDependencyCode(g, await discoverServices(root), root, [...deps.values()], { ...process.env, GOMODCACHE: cacheRoot })
  return { g, deps }
}

async function withModule(mod: string, version: string, app: string, files: Record<string, string>): Promise<{ g: NeatGraph; dep: string }> {
  const { g, deps } = await withModules(app, [{ mod, version, files }])
  return { g, dep: deps.get(mod)! }
}

function goAdvisory(id: string, mod: string, fixed: string, extra: Partial<Advisory> & { symbols?: string[] }): Advisory {
  const { symbols, ...rest } = extra
  return {
    id,
    aliases: [],
    summary: 'crafted input',
    details: '',
    severity: { label: 'high' },
    cwe: [],
    modified: '2099-01-01T00:00:00Z',
    affected: [{ ecosystem: 'Go', name: mod, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed }] }], ...(symbols ? { symbols } : {}) }],
    fixRefs: [],
    ...rest,
  } as unknown as Advisory
}

function card(g: NeatGraph, dep: string, advisories: Advisory[], id: string, fixed: string) {
  const snapshot: AdvisorySnapshot = { asOf: '2099-01-02T00:00:00Z', advisories }
  return buildSecurityCard(g, { advisoryId: id, dependencyId: dep, fixedIn: [fixed], asOf: snapshot.asOf }, snapshot, serviceId('shop'))!
}

describe('Go reachability cards on shapes that used to guess', () => {
  it('a select-bound local named like the import gives no path (App C)', async () => {
    const NET = 'golang.org/x/net'
    const app = [
      'package main',
      '',
      'import "golang.org/x/net/html"',
      '',
      'type doc interface{ Parse(b []byte) }',
      '',
      'func read(ch chan doc) {',
      '\tselect {',
      '\tcase html := <-ch:',
      '\t\thtml.Parse(nil)',
      '\t}',
      '}',
      '',
      'func main() { _ = html.ErrBufferExceeded; read(nil) }',
      '',
    ].join('\n')
    const { g, dep } = await withModule(NET, 'v0.20.0', app, {
      'go.mod': `module ${NET}\n`,
      'html/parse.go': 'package html\n\nimport "errors"\n\nvar ErrBufferExceeded = errors.New("x")\n\nfunc Parse(b []byte) {}\n',
    })
    const c = card(g, dep, [goAdvisory('GO-2024-3333', NET, '0.33.0', { symbols: [`${NET}/html.Parse`] })], 'GO-2024-3333', '0.33.0')
    expect(c.reachability.level).toBe('imported')
    expect(c.reachability.path ?? []).toEqual([])
  })

  it('names in a module whose path ends in .vN (gopkg.in/yaml.v3)', async () => {
    const YAML = 'gopkg.in/yaml.v3'
    expect(splitAdvisorySymbol(YAML, `${YAML}.Unmarshal`)).toEqual({ dir: '', qualname: 'Unmarshal' })
    expect(splitAdvisorySymbol(YAML, `${YAML}.Decoder.Decode`)).toEqual({ dir: '', qualname: 'Decoder.Decode' })
    expect(splitAdvisorySymbol('github.com/a/b', 'github.com/a/b/c/d.F')).toEqual({ dir: 'c/d', qualname: 'F' })
    expect(splitAdvisorySymbol('github.com/a/b', 'github.com/a/bc.F')).toBeNull()
    const app = ['package main', '', 'import "gopkg.in/yaml.v3"', '', 'func main() { _ = yaml.Unmarshal(nil, nil) }', ''].join('\n')
    const { g, dep } = await withModule(YAML, 'v3.0.0', app, {
      'go.mod': `module ${YAML}\n`,
      'yaml.go': 'package yaml\n\nfunc Unmarshal(in []byte, out interface{}) error { return nil }\n',
    })
    const c = card(g, dep, [goAdvisory('GO-2022-0603', YAML, '3.0.1', { symbols: [`${YAML}.Unmarshal`] })], 'GO-2022-0603', '3.0.1')
    expect(c.reachability.level).toBe('reachable-static')
    expect(c.reachability.grain).toBe('symbol')
    expect(c.reachability.grainSource).toBe('curated')
  })

  it('uses the symbols a folded GO- record names when its GHSA alias names none', async () => {
    const YAML = 'gopkg.in/yaml.v3'
    const app = ['package main', '', 'import "gopkg.in/yaml.v3"', '', 'func main() { _ = yaml.Unmarshal(nil, nil) }', ''].join('\n')
    const { g, dep } = await withModule(YAML, 'v3.0.0', app, {
      'go.mod': `module ${YAML}\n`,
      'yaml.go': 'package yaml\n\nfunc Unmarshal(in []byte, out interface{}) error { return nil }\n',
    })
    const folded = foldAliases([
      goAdvisory('GO-2022-0603', YAML, '3.0.1', { aliases: ['GHSA-hp87-p4gw-j4gq'], symbols: [`${YAML}.Unmarshal`] }),
      goAdvisory('GHSA-hp87-p4gw-j4gq', YAML, '3.0.1', { aliases: ['GO-2022-0603'] }),
    ])
    expect(folded.map((a) => a.id)).toEqual(['GHSA-hp87-p4gw-j4gq'])
    const c = card(g, dep, folded, 'GHSA-hp87-p4gw-j4gq', '3.0.1')
    expect(c.reachability.level).toBe('reachable-static')
    expect(c.reachability.grainSource).toBe('curated')
  })

  it('binds a /vN import by its package clause, not its last element', async () => {
    const KIT = 'github.com/acme/kit/v5'
    const app = ['package main', '', `import "${KIT}"`, '', 'func main() { kit.Run() }', ''].join('\n')
    const { g, dep } = await withModule(KIT, 'v5.1.0', app, { 'go.mod': `module ${KIT}\n`, 'kit.go': 'package kit\n\nfunc Run() {}\n' })
    const c = card(g, dep, [goAdvisory('GO-2099-0005', KIT, '5.1.1', { symbols: [`${KIT}.Run`] })], 'GO-2099-0005', '5.1.1')
    expect(c.reachability.level).toBe('reachable-static')
  })

  it('binds an import by the package clause its code declares, not its path', async () => {
    // example.com/foo declares `package bar` and example.com/baz declares `package foo`,
    // so `foo.F()` calls baz's F (as `go run` does), never foo's.
    const app = ['package main', '', 'import (', '\t"example.com/baz"', '\t"example.com/foo"', ')', '', 'func main() { foo.F(); bar.G() }', ''].join('\n')
    const { g, deps } = await withModules(app, [
      { mod: 'example.com/foo', version: 'v1.0.0', files: { 'go.mod': 'module example.com/foo\n', 'f.go': 'package bar\n\nfunc F() {}\n\nfunc G() {}\n' } },
      { mod: 'example.com/baz', version: 'v1.0.0', files: { 'go.mod': 'module example.com/baz\n', 'f.go': 'package foo\n\nfunc F() {}\n' } },
    ])
    const dsym = (mod: string, q: string) => {
      let id = ''
      g.forEachOutNeighbor(deps.get(mod)!, (n, a) => {
        if ((a as { qualname?: string }).qualname === q) id = n
      })
      return id
    }
    expect(callsFrom(g, main('main'))).toEqual([dsym('example.com/baz', 'F'), dsym('example.com/foo', 'G')].sort())
    const c = card(g, deps.get('example.com/foo')!, [goAdvisory('GO-2099-0006', 'example.com/foo', '1.0.1', { symbols: ['example.com/foo.F'] })], 'GO-2099-0006', '1.0.1')
    expect(c.reachability.level).toBe('imported')
  })

  it('binds nothing for an import whose code is not located', async () => {
    const app = ['package main', '', 'import "example.com/gone"', '', 'func main() { gone.F() }', ''].join('\n')
    const { g } = await withModule('example.com/other', 'v1.0.0', app, { 'go.mod': 'module example.com/other\n', 'o.go': 'package other\n\nfunc F() {}\n' })
    expect(callsFrom(g, main('main'))).toEqual([])
  })

  const dsymOf = (g: NeatGraph, dep: string, file: string, q: string) => {
    let id = ''
    g.forEachOutNeighbor(dep, (n, a) => {
      const s = a as { relPath?: string; qualname?: string }
      if (s.relPath === file && s.qualname === q) id = n
    })
    expect(id).not.toBe('')
    return id
  }

  it('takes the package name from built files only, not a //go:build ignore generator', async () => {
    const MOD = 'example.com/genfirst'
    const app = [
      'package main',
      '',
      `import "${MOD}"`,
      '',
      'type T struct{}',
      '',
      'func (T) F() {}',
      '',
      'var main = T{}',
      '',
      'func run() {',
      '\tmain.F()',
      '\tlib.F()',
      '}',
      '',
    ].join('\n')
    const { g, dep } = await withModule(MOD, 'v1.0.0', app, {
      'go.mod': `module ${MOD}\n`,
      'a_gen.go': '//go:build ignore\n\npackage main\n\nfunc main() {}\n\nfunc F() {}\n',
      'lib.go': 'package lib\n\nfunc F() {}\n',
    })
    // `main.F()` is a method on a package var, which stays unresolved; only `lib.F()`
    // reaches the module, and nothing reaches the generator's F.
    expect(callsFrom(g, main('run'))).toEqual([dsymOf(g, dep, 'lib.go', 'F')])
  })

  it('binds nothing when the built files disagree on the package name', async () => {
    const MOD = 'example.com/split'
    const app = ['package main', '', `import "${MOD}"`, '', 'func run() { lib.F(); other.G() }', ''].join('\n')
    const { g } = await withModule(MOD, 'v1.0.0', app, {
      'go.mod': `module ${MOD}\n`,
      'a.go': 'package lib\n\nfunc F() {}\n',
      'b.go': 'package other\n\nfunc G() {}\n',
    })
    expect(callsFrom(g, main('run'))).toEqual([])
  })

  it('applies the same rule to packages inside the module', async () => {
    const root = await tree({
      'go.mod': 'module example.com/shop\n\ngo 1.22\n',
      'main.go': 'package main\n\nimport "example.com/shop/lib"\n\nfunc main() { lib.F() }\n',
      'lib/gen.go': '// +build ignore\n\npackage main\n\nfunc F() {}\n',
      'lib/lib.go': 'package lib\n\nfunc F() {}\n',
    })
    const g = newGraph()
    await extractFromDirectory(g, root, { announce: false })
    expect(callsFrom(g, main('main'))).toEqual([symbolId('shop', 'lib/lib.go', 'F')])
  })

  it('reads the build constraint before the package clause', () => {
    expect(goBuildIgnored('//go:build ignore\n\npackage main\n')).toBe(true)
    expect(goBuildIgnored('// Copyright\n\n// +build ignore\n\npackage main\n')).toBe(true)
    expect(goBuildIgnored('//go:build ignore && linux\n\npackage main\n')).toBe(true)
    expect(goBuildIgnored('//go:build !ignore\n\npackage main\n')).toBe(false)
    expect(goBuildIgnored('//go:build linux\n\npackage main\n')).toBe(false)
    expect(goBuildIgnored('package main\n\n//go:build ignore\n')).toBe(false)
    // OR with another tag builds when that tag is set.
    expect(goBuildIgnored('//go:build ignore || linux\n\npackage main\n')).toBe(false)
    expect(goBuildIgnored('// +build ignore linux\n\npackage main\n')).toBe(false)
    expect(goBuildIgnored('// +build ignore,linux\n\npackage main\n')).toBe(true)
    expect(goBuildIgnored('// +build linux\n// +build ignore\n\npackage main\n')).toBe(true)
    expect(goBuildIgnored('//go:build (ignore || linux) && ignore\n\npackage main\n')).toBe(true)
    expect(goBuildIgnored('//go:build linux && !linux\n\npackage main\n')).toBe(true)
    expect(goBuildIgnored('//go:build ignore ||\n\npackage main\n')).toBe(false)
  })

  it('keeps a file whose constraint ORs ignore with a tag, so its twin stays unresolved', async () => {
    for (const linux of ['//go:build ignore || linux', '// +build ignore linux']) {
      const MOD = 'example.com/ol'
      const app = ['package main', '', `import "${MOD}"`, '', 'func run() { ol.P() }', ''].join('\n')
      const { g } = await withModule(MOD, 'v1.0.0', app, {
        'go.mod': `module ${MOD}\n`,
        'p_linux.go': `${linux}\n\npackage ol\n\nfunc P() {}\n`,
        'p_windows.go': '//go:build windows\n\npackage ol\n\nfunc P() {}\n',
      })
      expect(callsFrom(g, main('run'))).toEqual([])
    }
  })
})
