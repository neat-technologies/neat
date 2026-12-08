import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, calleeEdgeId, dependencyId, fileId, serviceId, symbolId, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import type { Advisory, AdvisorySnapshot } from '../src/advisories/index.js'
import { extractFromDirectory } from '../src/extract.js'
import { goStdlibVersion, resolveGoMod } from '../src/extract/dependencies/go-mod.js'
import { buildSecurityCard } from '../src/security-card.js'
import { discoverServices } from '../src/extract/services.js'
import { extractDependencyCode } from '../src/extract/dependency-symbols/index.js'
import { getBlastRadius, getRootCause, getTransitiveDependencies } from '../src/traverse.js'
import { buildFixDiffOutcome } from '../src/advisories/release-fetch.js'
import { goStdlibPackageName } from '../src/extract/dependency-symbols/go-calls-into.js'
import { normalizeOsv } from '../src/advisories/normalize.js'
import { vulnerabilityCandidates } from '../src/findings-ledger.js'
import { resolveHangHop } from '../src/traverse.js'

// ADR-290 decision 6: the Go standard library is inventoried as OSV's `stdlib`, at the
// version go.mod implies, and a first-party file importing a stdlib package imports it.

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

describe('the stdlib version go.mod implies', () => {
  it('reads the toolchain line first, else the go line as a floor', () => {
    expect(goStdlibVersion('module x\n\ngo 1.22\n\ntoolchain go1.22.5\n')).toBe('1.22.5')
    expect(goStdlibVersion('module x\n\ngo 1.21.3\n')).toBe('1.21.3')
    expect(goStdlibVersion('module x\n\ngo 1.22\n')).toBe('1.22.0')
    expect(goStdlibVersion('module x\n')).toBeNull()
    expect(goStdlibVersion('module x\n\ntoolchain default\ngo 1.23\n')).toBe('1.23.0')
  })

  it('allows a trailing comment, and reads a prerelease as the vulnerability database writes it', () => {
    expect(goStdlibVersion('module x\n\ngo 1.22.0 // minimum\n')).toBe('1.22.0')
    expect(goStdlibVersion('module x\n\ngo 1.22.0//c\n')).toBe('1.22.0')
    expect(goStdlibVersion('module x\n\ngo 1.22\n\ntoolchain go1.23rc1 // pinned\n')).toBe('1.23.0-rc.1')
    expect(goStdlibVersion('module x\n\ngo 1.21beta2\n')).toBe('1.21.0-beta.2')
    expect(goStdlibVersion('module x\n\ngo 1.22 1.23\n')).toBeNull()
  })

  it('adds stdlib to the inventory', () => {
    const inv = resolveGoMod('module example.com/shop\n\ngo 1.23\n\ntoolchain go1.23.4\n', 'go.mod')!
    expect(inv.dependencies).toContainEqual({ ecosystem: 'Go', name: 'stdlib', version: '1.23.4', scope: 'direct', dev: false, introducedBy: [] })
  })
})

async function project(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-gostd-'))
  dirs.push(root)
  for (const [rel, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fs.writeFile(path.join(root, rel), body)
  }
  return root
}

describe('stdlib imports', () => {
  it('links a file that imports a stdlib package, and not one that imports only its own module', async () => {
    const root = await project({
      'go.mod': 'module shop\n\ngo 1.22\n',
      'main.go': 'package main\n\nimport (\n\t"crypto/x509"\n\t"shop/internal/db"\n)\n\nfunc main() { _ = x509.ParseCertificate; db.Open() }\n',
      'internal/db/db.go': 'package db\n\nfunc Open() {}\n',
    })
    const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
    await extractFromDirectory(g, root, { announce: false })
    const std = dependencyId('Go', 'stdlib', '1.22.0')
    expect(g.hasNode(std)).toBe(true)
    const importers: string[] = []
    g.forEachInEdge(std, (_e, a, source) => {
      if ((a as GraphEdge).type === EdgeType.IMPORTS) importers.push(source)
    })
    // `shop/internal/db` has no dot in its first element but is the module's own package.
    expect(importers).toEqual([fileId('shop', 'main.go')])
  })

  it('says on the card that the version was inferred from go.mod', async () => {
    const root = await project({
      'go.mod': 'module example.com/shop\n\ngo 1.22\n',
      'main.go': 'package main\n\nimport "crypto/x509"\n\nfunc main() { _ = x509.ParseCertificate }\n',
    })
    const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
    await extractFromDirectory(g, root, { announce: false })
    const std = dependencyId('Go', 'stdlib', '1.22.0')
    expect((g.getNodeAttributes(std) as { type: string }).type).toBe(NodeType.DependencyNode)
    const snapshot: AdvisorySnapshot = {
      asOf: '2099-01-02T00:00:00Z',
      advisories: [
        {
          id: 'GO-2099-0002', aliases: [], summary: 'x509 issue', details: '', severity: { label: 'moderate' }, cwe: [],
          modified: '2099-01-01T00:00:00Z',
          affected: [{ ecosystem: 'Go', name: 'stdlib', ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.22.5' }] }] }],
          fixRefs: [],
        } as unknown as Advisory,
      ],
    }
    const card = buildSecurityCard(g, { advisoryId: 'GO-2099-0002', dependencyId: std, fixedIn: ['1.22.5'], asOf: snapshot.asOf }, snapshot, serviceId('shop'))!
    expect(card.reachability.level).toBe('imported')
    expect(card.reachability.limits.join(' ')).toContain('inferred from go.mod')
  })
})

describe('stdlib fix diffs', () => {
  it('fetches nothing for the stdlib, and the outcome is final', async () => {
    let fetched = 0
    const fetchImpl = (async () => {
      fetched++
      return new Response('', { status: 404 })
    }) as unknown as typeof fetch
    const outcome = await buildFixDiffOutcome({ id: 'GO-1', affected: [] } as unknown as Advisory, { ecosystem: 'Go', name: 'stdlib' }, { fetchImpl })
    expect(outcome).toEqual({ transient: false })
    expect(fetched).toBe(0)
  })
})

// Option A (ruled 2026-12-01): a call into a stdlib function an advisory names is an
// EXTRACTED CALLS edge to the stdlib node, carrying its callee.
const APP = [
  'package main',
  '',
  'import (',
  '\t"crypto/x509"',
  '\t"fmt"',
  '\trnd "math/rand/v2"',
  ')',
  '',
  'func handle(b []byte) {',
  '\tcert, _ := x509.ParseCertificate(b)',
  '\t_, _ = cert.Verify(x509.VerifyOptions{}) // a method on a stdlib type: unresolved',
  '\tfmt.Println(rnd.N(3))',
  '}',
  '',
  'func shadow() {',
  '\tx509 := struct{ ParseCertificate func([]byte) }{}',
  '\t_ = x509.ParseCertificate // not a call',
  '\tx509.ParseCertificate(nil) // the local shadows the import: no edge',
  '}',
  '',
  'func main() { handle(nil); shadow() }',
  '',
].join('\n')

function stdlibSnapshot(symbols: string[], importPaths?: string[], goos?: string[]): AdvisorySnapshot {
  return {
    asOf: '2099-01-02T00:00:00Z',
    advisories: [
      {
        id: 'GO-2099-0003', aliases: [], summary: 'x509', details: '', severity: { label: 'high' }, cwe: [],
        modified: '2099-01-01T00:00:00Z',
        affected: [{ ecosystem: 'Go', name: 'stdlib', ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.22.5' }] }], symbols, ...(importPaths ? { importPaths } : {}), ...(goos ? { goos } : {}) }],
        fixRefs: [],
      } as unknown as Advisory,
    ],
  }
}

describe('calls into the stdlib (ADR-290 decision 6, option A)', () => {
  const std = dependencyId('Go', 'stdlib', '1.22.0')
  const named = ['crypto/x509.ParseCertificate', 'crypto/x509.Certificate.Verify', 'math/rand/v2.N']

  async function graphWithCalls(): Promise<{ g: NeatGraph; root: string }> {
    const root = await project({ 'go.mod': 'module example.com/shop\n\ngo 1.22\n', 'main.go': APP })
    const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
    await extractFromDirectory(g, root, { announce: false })
    await extractDependencyCode(g, await discoverServices(root), root, [std], process.env, new Set(named))
    return { g, root }
  }

  it('mints one edge per named function the code calls, pinned to the call site', async () => {
    const { g } = await graphWithCalls()
    const calls: Array<[string, string | undefined, number | undefined]> = []
    g.forEachInEdge(std, (_id, a, source) => {
      const e = a as GraphEdge
      if (e.type === EdgeType.CALLS) calls.push([source, e.callee, e.evidence?.line])
    })
    expect(calls.sort()).toEqual([
      [symbolId('shop', 'main.go', 'handle'), 'crypto/x509.ParseCertificate', 10],
      [symbolId('shop', 'main.go', 'handle'), 'math/rand/v2.N', 12],
    ])
    const id = calleeEdgeId(symbolId('shop', 'main.go', 'handle'), std, 'crypto/x509.ParseCertificate')
    expect(g.hasEdge(id)).toBe(true)
  })

  it('mints nothing for functions no advisory names', async () => {
    const root = await project({ 'go.mod': 'module example.com/shop\n\ngo 1.22\n', 'main.go': APP })
    const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
    await extractFromDirectory(g, root, { announce: false })
    await extractDependencyCode(g, await discoverServices(root), root, [std], process.env, new Set())
    expect(g.filterInEdges(std, (_id, a) => (a as GraphEdge).type === EdgeType.CALLS)).toEqual([])
  })

  it('grades reachable-static on a call to a named function, and imported on a method only', async () => {
    const { g } = await graphWithCalls()
    const match = { advisoryId: 'GO-2099-0003', dependencyId: std, fixedIn: ['1.22.5'], asOf: '2099-01-02T00:00:00Z' }
    const reached = buildSecurityCard(g, match, stdlibSnapshot(['crypto/x509.ParseCertificate']), serviceId('shop'))!
    expect(reached.reachability.level).toBe('reachable-static')
    expect(reached.reachability.grainSource).toBe('curated')
    expect(reached.reachability.path).toEqual([{ from: symbolId('shop', 'main.go', 'handle'), to: std, provenance: 'EXTRACTED', callee: 'crypto/x509.ParseCertificate' }])
    expect(reached.reachability.limits.join(' ')).toContain('inferred from go.mod')
    expect(reached.reachability.limits.join(' ')).toContain('preconditions')

    const methodOnly = buildSecurityCard(g, match, stdlibSnapshot(['crypto/x509.Certificate.Verify']), serviceId('shop'))!
    expect(methodOnly.reachability.level).toBe('imported')
    expect(methodOnly.reachability.limits.join(' ')).toContain('methods of standard-library types')
  })

  it('leaves blast radius, dependencies and root cause exactly as they were', async () => {
    const root = await project({ 'go.mod': 'module example.com/shop\n\ngo 1.22\n', 'main.go': APP })
    const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
    await extractFromDirectory(g, root, { announce: false })
    const handle = symbolId('shop', 'main.go', 'handle')
    const answers = () => [getBlastRadius(g, handle), getBlastRadius(g, serviceId('shop')), getTransitiveDependencies(g, handle), getTransitiveDependencies(g, serviceId('shop')), getRootCause(g, handle, undefined, [], { now: 0 }), getRootCause(g, serviceId('shop'), undefined, [], { now: 0 })]
    const before = answers()
    await extractDependencyCode(g, await discoverServices(root), root, [std], process.env, new Set(named))
    expect(g.filterInEdges(std, (_id, a) => (a as GraphEdge).type === EdgeType.CALLS).length).toBe(2)
    const after = answers()
    expect(JSON.stringify(after)).toBe(JSON.stringify(before))
  })
})

describe('a stdlib finding concerns the packages its advisory names', () => {
  const std = dependencyId('Go', 'stdlib', '1.22.0')
  const match = { advisoryId: 'GO-2099-0003', dependencyId: std, fixedIn: ['1.22.5'], asOf: '2099-01-02T00:00:00Z' }

  async function extracted(): Promise<NeatGraph> {
    const root = await project({ 'go.mod': 'module example.com/shop\n\ngo 1.22\n', 'main.go': APP })
    const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
    await extractFromDirectory(g, root, { announce: false })
    return g
  }

  it('keeps every stdlib import path of a file on its one IMPORTS edge', async () => {
    const g = await extracted()
    const edges = g.filterInEdges(std, (_id, a) => (a as GraphEdge).type === EdgeType.IMPORTS).map((id) => g.getEdgeAttributes(id) as GraphEdge)
    expect(edges.map((e) => e.evidence?.importSites?.map((s) => [s.specifier, s.line]))).toEqual([[['crypto/x509', 4], ['fmt', 5], ['math/rand/v2', 6]]])
  })

  it('reads the import paths an OSV entry names, with or without symbols', () => {
    const adv = normalizeOsv({
      id: 'GO-2099-0004',
      modified: '2099-01-01T00:00:00Z',
      affected: [{ package: { ecosystem: 'Go', name: 'stdlib' }, ecosystem_specific: { imports: [{ path: 'net/http' }, { path: 'crypto/x509', symbols: ['ParseCertificate'] }] } }],
    } as never)
    expect(adv.affected[0]!.importPaths).toEqual(['crypto/x509', 'net/http'])
    expect(adv.affected[0]!.symbols).toEqual(['crypto/x509.ParseCertificate'])
  })

  it('is present, not imported, when the service imports other stdlib packages only', async () => {
    const g = await extracted()
    const other = buildSecurityCard(g, match, stdlibSnapshot([], ['net/http']), serviceId('shop'))!
    expect(other.reachability.level).toBe('present')
    const named = buildSecurityCard(g, match, stdlibSnapshot([], ['crypto/x509']), serviceId('shop'))!
    expect(named.reachability.level).toBe('imported')
    expect(named.reachability.importers.map((i) => i.file)).toEqual(['main.go'])
    // An advisory that names no package falls back to any stdlib import.
    expect(buildSecurityCard(g, match, stdlibSnapshot([]), serviceId('shop'))!.reachability.level).toBe('imported')
  })

  it("gives an importer the line and bindings of the named package's own import", async () => {
    const g = await extracted()
    const card = buildSecurityCard(g, match, stdlibSnapshot([], ['math/rand/v2']), serviceId('shop'))!
    expect(card.reachability.importers.map((i) => [i.file, i.line, i.bindings])).toEqual([['main.go', 6, ['rnd']]])
  })

  it('keeps a call into the stdlib off the hang path', async () => {
    const root = await project({ 'go.mod': 'module example.com/shop\n\ngo 1.22\n', 'main.go': APP })
    const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
    await extractFromDirectory(g, root, { announce: false })
    const before = resolveHangHop(g, serviceId('shop'), [])
    await extractDependencyCode(g, await discoverServices(root), root, [std], process.env, new Set(['crypto/x509.ParseCertificate']))
    expect(g.filterInEdges(std, (_id, a) => (a as GraphEdge).type === EdgeType.CALLS).length).toBe(1)
    expect(resolveHangHop(g, serviceId('shop'), [])).toEqual(before)
    expect(resolveHangHop(g, symbolId('shop', 'main.go', 'handle'), [])).toBeNull()
  })
})

describe('an advisory limited to some operating systems (security-card.md §2e)', () => {
  const std = dependencyId('Go', 'stdlib', '1.22.0')
  const match = { advisoryId: 'GO-2099-0003', dependencyId: std, fixedIn: ['1.22.5'], asOf: '2099-01-02T00:00:00Z' }
  const named = ['crypto/x509.ParseCertificate']

  async function shop(files: Record<string, string> = {}): Promise<NeatGraph> {
    const root = await project({ 'go.mod': 'module example.com/shop\n\ngo 1.22\n', 'main.go': APP, ...files })
    const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
    await extractFromDirectory(g, root, { announce: false, scope: 'security' })
    await extractDependencyCode(g, await discoverServices(root), root, [std], process.env, new Set(named))
    return g
  }

  it('reads goos only when every import an entry names is limited', () => {
    const rec = (imports: unknown[]) =>
      normalizeOsv({ id: 'GO-2099-0005', modified: '2099-01-01T00:00:00Z', affected: [{ package: { ecosystem: 'Go', name: 'stdlib' }, ecosystem_specific: { imports } }] } as never)
    expect(rec([{ path: 'path/filepath', goos: ['windows'] }, { path: 'os', goos: ['windows', 'plan9'] }]).affected[0]!.goos).toEqual(['plan9', 'windows'])
    expect(rec([{ path: 'path/filepath', goos: ['windows'] }, { path: 'os' }]).affected[0]!.goos).toBeUndefined()
  })

  it('is shown and not counted when the Dockerfile builds for another OS', async () => {
    const g = await shop({ Dockerfile: 'FROM golang:1.22 AS build\nRUN go build -o /app\nFROM gcr.io/distroless/base\nCOPY --from=build /app /app\n' })
    const card = buildSecurityCard(g, match, stdlibSnapshot(named, undefined, ['windows']), serviceId('shop'))!
    expect(card.reachability.level).toBe('reachable-static')
    expect(card.reachability.platform).toEqual({ goos: ['windows'], target: { os: 'linux', image: 'gcr.io/distroless/base' }, applies: false })
    expect(card.headline).toContain('applies only on windows and shop builds for linux, so it is not counted')
    expect(card.reachability.limits.join(' ')).toContain('Shown, not counted.')
  })

  it('counts, and says which OS, when the Dockerfile builds for that OS', async () => {
    const g = await shop({ Dockerfile: 'FROM mcr.microsoft.com/windows/nanoserver:ltsc2022\n' })
    const card = buildSecurityCard(g, match, stdlibSnapshot(named, undefined, ['windows']), serviceId('shop'))!
    expect(card.reachability.platform).toMatchObject({ applies: true, target: { os: 'windows' } })
    expect(card.headline).toContain('the advisory applies only on windows')
  })

  it("counts, and still says which OS, when NEAT can't tell the service's OS", async () => {
    const card = buildSecurityCard(await shop(), match, stdlibSnapshot(named, undefined, ['windows']), serviceId('shop'))!
    expect(card.reachability.platform).toEqual({ goos: ['windows'] })
    expect(card.headline).toContain('the advisory applies only on windows')
    expect(card.reachability.limits.join(' ')).toContain('could not tell which OS shop builds for')
  })

  it('reads a final stage that names an earlier one as that stage\'s image', async () => {
    // The Visual Studio template's shape: the final stage starts from the `base` alias.
    const g = await shop({
      Dockerfile:
        'FROM mcr.microsoft.com/windows/nanoserver:ltsc2022 AS base\nFROM golang:1.22-windowsservercore-ltsc2022 AS build\nRUN go build -o /app\nFROM base AS final\nCOPY --from=build /app /app\n',
    })
    const card = buildSecurityCard(g, match, stdlibSnapshot(named, undefined, ['windows']), serviceId('shop'))!
    expect(card.reachability.platform).toEqual({
      goos: ['windows'],
      target: { os: 'windows', image: 'mcr.microsoft.com/windows/nanoserver:ltsc2022' },
      applies: true,
    })
    expect(vulnerabilityCandidates({ findings: [card] })).toHaveLength(1)
  })

  it("counts when the Dockerfile's image is a build arg NEAT can't read", async () => {
    const g = await shop({ Dockerfile: 'ARG BASE=mcr.microsoft.com/windows/nanoserver:ltsc2022\nFROM ${BASE}\n' })
    const card = buildSecurityCard(g, match, stdlibSnapshot(named, undefined, ['windows']), serviceId('shop'))!
    expect(card.reachability.platform).toEqual({ goos: ['windows'] })
    expect(card.reachability.limits.join(' ')).toContain('could not tell which OS shop builds for')
    const flag = await shop({ Dockerfile: 'FROM --platform=$BUILDPLATFORM golang:1.22\n' })
    expect(buildSecurityCard(flag, match, stdlibSnapshot(named, undefined, ['windows']), serviceId('shop'))!.reachability.platform).toEqual({ goos: ['windows'] })
  })

  it('is never a finding when the advisory does not apply to the OS the service builds for', async () => {
    const g = await shop({ Dockerfile: 'FROM gcr.io/distroless/base\n' })
    const off = buildSecurityCard(g, match, stdlibSnapshot(named, undefined, ['windows']), serviceId('shop'))!
    const on = buildSecurityCard(g, match, stdlibSnapshot(named, undefined, ['linux']), serviceId('shop'))!
    expect(off.reachability.platform?.applies).toBe(false)
    expect(on.reachability.platform?.applies).toBe(true)
    expect(vulnerabilityCandidates({ findings: [off] })).toEqual([])
    expect(vulnerabilityCandidates({ findings: [on] })).toHaveLength(1)
  })

  it('names the stdlib function a call reaches in the headline', async () => {
    const card = buildSecurityCard(await shop(), match, stdlibSnapshot(named), serviceId('shop'))!
    expect(card.reachability.path?.[0]?.callee).toBe('crypto/x509.ParseCertificate')
    expect(card.headline).toContain('calls crypto/x509.ParseCertificate')
    expect(card.headline).not.toContain('dep:Go:stdlib')
  })
})

describe('the name a standard-library import binds', () => {
  it('is the last element, or the one before a /vN suffix', () => {
    expect(goStdlibPackageName('crypto/x509')).toBe('x509')
    expect(goStdlibPackageName('net/http')).toBe('http')
    expect(goStdlibPackageName('math/rand/v2')).toBe('rand')
    expect(goStdlibPackageName('fmt')).toBe('fmt')
  })
})
