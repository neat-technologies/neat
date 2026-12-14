import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, dependencySymbolId, serviceId, symbolId, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import type { Advisory, AdvisorySnapshot } from '../src/advisories/index.js'
import { extractFromDirectory } from '../src/extract.js'
import { discoverServices } from '../src/extract/services.js'
import { extractDependencyCode } from '../src/extract/dependency-symbols/index.js'
import { PRECONDITIONS_UNCHECKED, buildSecurityCard } from '../src/security-card.js'

// ADR-290 decision 5: a first-party Go call into a located module resolves through the
// import binding to the module's symbol, the module's own calls resolve inside it, and
// an advisory that names functions (OSV imports[].symbols) makes them the targets.

const MOD = 'github.com/acme/yamlish'
const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

async function tree(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-goreach-'))
  dirs.push(root)
  for (const [rel, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fs.writeFile(path.join(root, rel), body)
  }
  return root
}

const APP = [
  'package main',
  '',
  'import (',
  '\t"fmt"',
  '',
  `\t"${MOD}/decode"`,
  ')',
  '',
  'func handle(s string) {',
  '\tdecode.Unsafe(s)',
  '}',
  '',
  'func shadow() {',
  '\tdecode := struct{}{}',
  '\t_ = decode',
  '\tdecode.Unsafe("x") // the local shadows the import: no edge',
  '}',
  '',
  'func main() { handle(""); fmt.Println() }',
  '',
].join('\n')

async function run(): Promise<{ g: NeatGraph; dep: string; version: string }> {
  const root = await tree({
    'go.mod': `module example.com/shop\n\ngo 1.23\n\nrequire ${MOD} v1.2.0\n`,
    'go.sum': `${MOD} v1.2.0 h1:x=\n${MOD} v1.2.0/go.mod h1:y=\n`,
    'main.go': APP,
  })
  const cache = await tree({
    [`${MOD}@v1.2.0/go.mod`]: `module ${MOD}\n`,
    [`${MOD}@v1.2.0/decode/decode.go`]: 'package decode\n\nfunc Unsafe(s string) { parse(s) }\n\nfunc Safe(s string) {}\n',
    [`${MOD}@v1.2.0/decode/parse.go`]: 'package decode\n\nfunc parse(s string) {}\n',
  })
  const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
  await extractFromDirectory(g, root, { announce: false })
  let dep = ''
  let version = ''
  g.forEachNode((id, attrs) => {
    const n = attrs as { type?: string; name?: string; version?: string }
    if (n.type === NodeType.DependencyNode && n.name === MOD) {
      dep = id
      version = n.version!
    }
  })
  expect(dep).not.toBe('')
  await extractDependencyCode(g, await discoverServices(root), root, [dep], { ...process.env, GOMODCACHE: cache })
  return { g, dep, version }
}

function snapshot(symbols: string[]): AdvisorySnapshot {
  const advisory = {
    id: 'GO-2099-0001',
    aliases: [],
    summary: 'parse panics on crafted input',
    details: '',
    severity: { label: 'high' },
    cwe: [],
    modified: '2099-01-01T00:00:00Z',
    affected: [{ ecosystem: 'Go', name: MOD, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.2.1' }] }], symbols }],
    fixRefs: [],
  } as unknown as Advisory
  return { asOf: '2099-01-02T00:00:00Z', advisories: [advisory] }
}

describe('Go dependency reachability (ADR-290)', () => {
  it('resolves a first-party call into the module, and the module call inside it', async () => {
    const { g, version } = await run()
    const dsym = (file: string, q: string) => dependencySymbolId('Go', MOD, version, file, q)
    const has = (s: string, t: string) => g.someEdge(s, t, (_id, a) => (a as GraphEdge).type === EdgeType.CALLS)
    expect(has(symbolId('shop', 'main.go', 'handle'), dsym('decode/decode.go', 'Unsafe'))).toBe(true)
    expect(has(dsym('decode/decode.go', 'Unsafe'), dsym('decode/parse.go', 'parse'))).toBe(true)
    // The shadowing local resolves to nothing.
    expect(has(symbolId('shop', 'main.go', 'shadow'), dsym('decode/decode.go', 'Unsafe'))).toBe(false)
  })

  it('grades reachable-static on a path to a function the advisory names', async () => {
    const { g, dep } = await run()
    const match = { advisoryId: 'GO-2099-0001', dependencyId: dep, fixedIn: ['1.2.1'], asOf: '2099-01-02T00:00:00Z' }
    const card = buildSecurityCard(g, match, snapshot([`${MOD}/decode.parse`]), serviceId('shop'))!
    expect(card.reachability.level).toBe('reachable-static')
    expect(card.reachability.grainSource).toBe('curated')
    expect(card.reachability.path?.map((h) => h.to).at(-1)).toContain('decode/parse.go#parse')
    expect(card.headline).toContain('a function the advisory names')
    expect(card.headline).not.toContain('fix release')
    // A curated card states the unchecked preconditions once (#1858 review).
    expect(card.reachability.limits.filter((l) => /preconditions/.test(l))).toEqual([PRECONDITIONS_UNCHECKED])
  })

  it('stays imported, and says so, when no path reaches a named function', async () => {
    const { g, dep } = await run()
    const match = { advisoryId: 'GO-2099-0001', dependencyId: dep, fixedIn: ['1.2.1'], asOf: '2099-01-02T00:00:00Z' }
    const card = buildSecurityCard(g, match, snapshot([`${MOD}/decode.Safe`]), serviceId('shop'))!
    expect(card.reachability.level).toBe('imported')
    expect(card.headline).toContain('no call path to a function the advisory names')
  })
})
