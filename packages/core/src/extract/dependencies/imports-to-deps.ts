import { existsSync, promises as fs } from 'node:fs'
import { keepEdgesOfUnreadFile } from '../keep-unread.js'
import { isBuiltin } from 'node:module'
import path from 'node:path'
import type Parser from 'tree-sitter'
import type { DependencyNode, GraphEdge } from '@neat.is/types'
import {
  EdgeType,
  NodeType,
  Provenance,
  confidenceForExtracted,
  extractedEdgeId,
  fileId,
  isDependencyNodeId,
} from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import { isTestPath, type DiscoveredService } from '../shared.js'
import { recordExtractionError } from '../errors.js'
import { ensureFileNode, loadSourceFiles, toPosix } from '../calls/shared.js'
import {
  collectGoImports,
  collectJsImports,
  collectPyBareImports,
  collectPyImports,
  loadTsPathConfig,
  makeGoParser,
  makeJsParser,
  makePyParser,
  parseSource,
  resolveAcrossPackages,
  resolveJsImport,
  type RawImport,
  type RawPyImport,
} from '../imports.js'
import { buildWorkspaceIndex, type WorkspaceIndex } from '../workspace-imports.js'
import { normalizePypiName } from './resolved.js'
import { GO_STDLIB } from './go-mod.js'
import { n8nCodeImports } from '../n8n/code-imports.js'
import { findPythonDistribution, pythonTopLevelModules } from '../dependency-symbols/locate.js'

// First-party imports of a package become EXTRACTED `file ──IMPORTS──▶ dep:`
// edges (ADR-274, dependency-inventory.md §4). This is the `imported`
// reachability level: the finding's package is pulled into code the service
// runs, not just sitting in the lockfile. Runs after addDependencies, since it
// matches imports against the DependencyNodes that phase minted.
//
// Matching only ever lands on a package the service declares, so first-party
// imports filter themselves out. The producer owns its edges: every pass drops a
// service's file→dep IMPORTS edges and rebuilds them.

interface Hit {
  depId: string
  line: number
  // Absent for an n8n code step, whose code is never stored.
  snippet?: string
  specifier: string
  bindings: string[]
}

// One service's dependency versions by ecosystem and name. A name with several
// versions (a transitive duplicate) resolves to the direct one; with no direct
// one there's no telling which copy an import gets, so that name is left out
// rather than guessed.
function depsOf(graph: NeatGraph, serviceId: string): Map<string, Map<string, string>> {
  const byName = new Map<string, Map<string, { id: string; direct: boolean }[]>>()
  graph.forEachOutEdge(serviceId, (_e, attrs, _src, target) => {
    const edge = attrs as GraphEdge
    if (edge.type !== EdgeType.DEPENDS_ON || !isDependencyNodeId(target)) return
    const dep = graph.getNodeAttributes(target) as DependencyNode
    if (dep.type !== NodeType.DependencyNode) return
    const eco = byName.get(dep.ecosystem) ?? new Map()
    byName.set(dep.ecosystem, eco)
    const name = dep.ecosystem === 'PyPI' ? normalizePypiName(dep.name) : dep.name
    const list = eco.get(name) ?? []
    list.push({ id: target, direct: edge.dependency?.scope === 'direct' })
    eco.set(name, list)
  })
  const out = new Map<string, Map<string, string>>()
  for (const [eco, names] of byName) {
    const picked = new Map<string, string>()
    for (const [name, list] of names) {
      const direct = list.filter((d) => d.direct)
      if (direct.length === 1) picked.set(name, direct[0]!.id)
      else if (list.length === 1) picked.set(name, list[0]!.id)
    }
    out.set(eco, picked)
  }
  return out
}

// The npm names a service has several versions of and no single direct one: `depsOf` leaves them out, since there's
// no telling which copy an import gets (neat#2745).
function uncertainNpmNames(graph: NeatGraph, serviceId: string): Set<string> {
  const byName = new Map<string, { direct: number; all: number }>()
  graph.forEachOutEdge(serviceId, (_e, attrs, _src, target) => {
    const edge = attrs as GraphEdge
    if (edge.type !== EdgeType.DEPENDS_ON || !isDependencyNodeId(target)) return
    const dep = graph.getNodeAttributes(target) as DependencyNode
    if (dep.type !== NodeType.DependencyNode || dep.ecosystem !== 'npm') return
    const n = byName.get(dep.name) ?? { direct: 0, all: 0 }
    n.all++
    if (edge.dependency?.scope === 'direct') n.direct++
    byName.set(dep.name, n)
  })
  return new Set([...byName].filter(([, n]) => n.all > 1 && n.direct !== 1).map(([name]) => name))
}

// The file that resolved a service's dependency, from its DEPENDS_ON edge.
function manifestOf(graph: NeatGraph, serviceId: string, depId: string): string | undefined {
  const id = extractedEdgeId(serviceId, depId, EdgeType.DEPENDS_ON)
  return graph.hasEdge(id) ? (graph.getEdgeAttributes(id) as GraphEdge).evidence?.file : undefined
}

// `lodash/template` → `lodash`, `@scope/pkg/sub` → `@scope/pkg`. Null for a
// relative, absolute or `node:` specifier, none of which is a package.
function npmPackageName(specifier: string): string | null {
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) return null
  const parts = specifier.split('/')
  if (specifier.startsWith('@')) return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null
  return parts[0] || null
}

// `import type` carries no runtime code, so it doesn't make a package reachable.
const TYPE_ONLY = /^import\s+type[\s{]/

async function jsHits(
  imports: RawImport[],
  deps: Map<string, string>,
  importerDir: string,
  service: DiscoveredService,
  tsPaths: Awaited<ReturnType<typeof loadTsPathConfig>>,
  workspace: () => Promise<WorkspaceIndex | null>,
): Promise<Hit[]> {
  const hits: Hit[] = []
  for (const imp of imports) {
    if (TYPE_ONLY.test(imp.snippet)) continue
    const name = npmPackageName(imp.specifier)
    if (!name) continue
    const depId = deps.get(name)
    if (!depId) continue
    // A tsconfig path alias that resolves inside the service is first-party,
    // even when its prefix looks like a package name.
    if ((await resolveJsImport(imp.specifier, importerDir, service.dir, tsPaths)) !== null) continue
    // Another package of the workspace is first-party too: its edge is a file import, never a dependency's (neat#2482).
    const ws = await workspace()
    if (ws && (await resolveAcrossPackages(imp.specifier, service, tsPaths, ws)) !== null) continue
    hits.push({ depId, line: imp.line, snippet: imp.snippet, specifier: imp.specifier, bindings: imp.bindings ?? [] })
  }
  return hits
}

function pyHits(imports: RawPyImport[], deps: Map<string, string>): Hit[] {
  const hits: Hit[] = []
  for (const imp of imports) {
    if (imp.level > 0 || !imp.modulePath) continue
    // The top-level module name, matched to the distribution name or, when the
    // distribution is installed, to the import names it provides. A module that
    // matches neither gets no edge.
    const top = normalizePypiName(imp.modulePath.split('.')[0]!)
    const depId = deps.get(top)
    if (!depId) continue
    hits.push({ depId, line: imp.line, snippet: imp.snippet, specifier: imp.modulePath, bindings: imp.bindings ?? [] })
  }
  return hits
}

// The longest declared module path that is the import path or a prefix of it at
// a `/` boundary: `github.com/a/b/sub` belongs to module `github.com/a/b`.
// A standard-library import path has no dot in its first element (`net/http`,
// `crypto/x509`); every module path outside the standard library does, apart from a
// module with a dotless path, whose own packages are excluded by `ownModule`.
function goHits(imports: RawImport[], deps: Map<string, string>, ownModule: string | null = null): Hit[] {
  const names = [...deps.keys()].filter((n) => n !== GO_STDLIB).sort((a, b) => b.length - a.length)
  const stdlib = deps.get(GO_STDLIB)
  const hits: Hit[] = []
  for (const imp of imports) {
    const own = ownModule !== null && (imp.specifier === ownModule || imp.specifier.startsWith(`${ownModule}/`))
    const isStd = !own && stdlib !== undefined && !imp.specifier.split('/')[0]!.includes('.')
    const mod = isStd ? GO_STDLIB : names.find((n) => imp.specifier === n || imp.specifier.startsWith(n + '/'))
    if (!mod) continue
    hits.push({ depId: deps.get(mod)!, line: imp.line, snippet: imp.snippet, specifier: imp.specifier, bindings: imp.bindings ?? [] })
  }
  return hits
}

function parseWith<T>(parser: Parser, source: string, collect: (root: Parser.SyntaxNode, out: T[]) => void, out: T[]): void {
  collect(parseSource(parser, source).rootNode, out)
}

// PyPI distributions whose import name isn't their own (`yaml` from PyYAML, `PIL`
// from Pillow), read from the installed copy's `top_level.txt` or RECORD. A
// module two installed distributions both claim (a namespace package) is left
// unmatched rather than given to either.
async function addPypiModuleNames(
  pypi: Map<string, string>,
  graph: NeatGraph,
  serviceDir: string,
  scanPath: string,
): Promise<Map<string, string>> {
  const claims = new Map<string, Set<string>>()
  for (const depId of [...new Set(pypi.values())].sort()) {
    const dep = graph.getNodeAttributes(depId) as DependencyNode
    const dist = await findPythonDistribution(dep, [serviceDir], scanPath)
    if (!dist) continue
    for (const mod of await pythonTopLevelModules(dist)) {
      const key = normalizePypiName(mod)
      const set = claims.get(key) ?? new Set<string>()
      set.add(depId)
      claims.set(key, set)
    }
  }
  const out = new Map(pypi)
  for (const [key, ids] of claims) {
    if (!out.has(key) && ids.size === 1) out.set(key, [...ids][0]!)
  }
  return out
}

export async function addDependencyImports(
  graph: NeatGraph,
  services: DiscoveredService[],
  scanPath?: string,
): Promise<{ edgesAdded: number; edgesRemoved: number }> {
  const jsParser = makeJsParser()
  const pyParser = makePyParser()
  const goParser = makeGoParser()
  let edgesAdded = 0
  let edgesRemoved = 0

  let index: WorkspaceIndex | null = null
  // Without a scan root nothing is linked between packages, so nothing is first-party by that route either.
  const workspace = async (): Promise<WorkspaceIndex | null> => (scanPath ? (index ??= await buildWorkspaceIndex(services, scanPath)) : null)
  for (const service of services) {
    const svcName = service.pkg.name
    if (!svcName || !graph.hasNode(service.node.id)) continue

    // This service's file→dep IMPORTS edges from earlier passes. The ones this pass
    // mints again are updated in place; whatever is left at the end is dropped.
    const filePrefix = fileId(svcName, '')
    const stale = new Set<string>()
    graph.forEachEdge((id, attrs, source, target) => {
      const e = attrs as GraphEdge
      if (e.type === EdgeType.IMPORTS && e.provenance === Provenance.EXTRACTED && isDependencyNodeId(target) && source.startsWith(filePrefix)) {
        stale.add(id)
      }
    })
    // Files this pass read, and the npm packages each still names in an import, resolved or not (neat#2745).
    const read = new Set<string>()
    const namesImported = new Map<string, Set<string>>()
    // A stale edge goes only when the pass can say it's gone: its file was read and no longer gives it, or the file
    // is gone from disk. A file the pass couldn't read (unreadable, left out after a crashed parser, a spent scan
    // budget) counts as unchanged. So does an import of a package whose version this service can't tell apart any
    // more (two copies, neither direct): the file still names it, so the edge it had stays.
    const dropStale = (all = false) => {
      const uncertain = all ? new Set<string>() : uncertainNpmNames(graph, service.node.id)
      let dropped = 0
      for (const id of stale) {
        if (!all) {
          const source = graph.source(id)
          const rel = source.slice(filePrefix.length)
          if (!read.has(source)) {
            if (existsSync(path.join(service.dir, rel))) continue
          } else {
            const name = (graph.getNodeAttributes(graph.target(id)) as DependencyNode).name
            if (uncertain.has(name) && namesImported.get(source)?.has(name)) continue
          }
        }
        graph.dropEdge(id)
        dropped++
      }
      edgesRemoved += dropped
    }

    const deps = depsOf(graph, service.node.id)
    if (deps.size === 0) {
      // No dependency is known for the service any more: every edge into one goes.
      dropStale(true)
      continue
    }
    const npm = deps.get('npm') ?? new Map<string, string>()
    const pypiByDist = deps.get('PyPI') ?? new Map<string, string>()
    const pypi = pypiByDist.size
      ? await addPypiModuleNames(pypiByDist, graph, service.dir, scanPath ?? service.dir)
      : pypiByDist
    const golang = deps.get('Go') ?? new Map<string, string>()
    const goModule = golang.size
      ? ((await fs.readFile(path.join(service.dir, 'go.mod'), 'utf8').catch(() => '')).match(/^[^\S\r\n\u2028\u2029]*module\s+"?([^\s"]+)"?/m)?.[1] ?? null)
      : null
    const tsPaths = npm.size ? await loadTsPathConfig(service.dir, scanPath) : null
    const files = await loadSourceFiles(service.dir, service.excludeDirs)
    const found: { importer: string; relFile: string; hits: Hit[] }[] = []

    for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
      // Test files don't make a package reachable from what runs (ADR-065 §1).
      if (isTestPath(file.path)) continue
      const relFile = toPosix(path.relative(service.dir, file.path))
      const importer = fileId(svcName, relFile)
      if (!graph.hasNode(importer)) continue
      read.add(importer)
      const ext = path.extname(file.path)

      let hits: Hit[]
      try {
        if (ext === '.py') {
          if (!pypi.size) continue
          const imports: RawPyImport[] = []
          parseWith(pyParser, file.content, collectPyImports, imports)
          parseWith(pyParser, file.content, collectPyBareImports, imports)
          hits = pyHits(imports, pypi)
        } else if (ext === '.go') {
          if (!golang.size) continue
          const imports: RawImport[] = []
          parseWith(goParser, file.content, collectGoImports, imports)
          hits = goHits(imports, golang, goModule)
        } else if (['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx'].includes(ext)) {
          if (!npm.size) continue
          const imports: RawImport[] = []
          parseWith(jsParser, file.content, collectJsImports, imports)
          namesImported.set(importer, new Set(imports.flatMap((i) => npmPackageName(i.specifier) ?? [])))
          hits = await jsHits(imports, npm, path.dirname(file.path), service, tsPaths, workspace)
        } else continue
      } catch (err) {
        recordExtractionError('dependency imports', file.path, err)
        // Unread, not empty: the edges it gave the last time it was read stay (neat#2745).
        keepEdgesOfUnreadFile(stale, graph, svcName, relFile)
        continue
      }
      found.push({ importer, relFile, hits })
    }

    // The code steps of the service's n8n exports. They run in the n8n install, so a
    // version speaks for them only when the lockfile that resolved it resolved n8n too
    // (static-extraction.md, "Code nodes").
    const n8nId = npm.get('n8n')
    const n8nLock = n8nId ? manifestOf(graph, service.node.id, n8nId) : undefined
    // The exports are read either way, so one whose steps no longer import a package it's tied to loses the edge.
    for (const { relPath, imports } of await n8nCodeImports(service)) {
      read.add(fileId(svcName, relPath))
      if (!n8nLock) continue
      {
        const hits: Hit[] = []
        for (const { specifier, line, bindings } of imports) {
          const name = isBuiltin(specifier) ? null : npmPackageName(specifier)
          const depId = name ? npm.get(name) : undefined
          if (depId && manifestOf(graph, service.node.id, depId) === n8nLock) hits.push({ depId, line, specifier, bindings: bindings ?? [] })
        }
        if (hits.length === 0) continue
        // A security pass skips the n8n phase, so the export may have no file node yet.
        const file = ensureFileNode(graph, svcName, service.node.id, relPath)
        edgesAdded += file.edgesAdded
        found.push({ importer: file.fileNodeId, relFile: relPath, hits })
      }
    }

    for (const { importer, relFile, hits } of found) {
      // One edge per (file, dependency): the earliest line, every binding, and each
      // import's own specifier, line and bindings.
      const perDep = new Map<string, Hit>()
      const sitesOf = new Map<string, Hit[]>()
      for (const h of hits) {
        sitesOf.set(h.depId, [...(sitesOf.get(h.depId) ?? []), h])
        const prev = perDep.get(h.depId)
        if (!prev) {
          perDep.set(h.depId, { ...h, bindings: [...h.bindings] })
          continue
        }
        const merged = [...prev.bindings, ...h.bindings]
        const first = h.line < prev.line ? h : prev
        perDep.set(h.depId, { ...first, bindings: merged })
      }

      for (const depId of [...perDep.keys()].sort()) {
        const h = perDep.get(depId)!
        // Each specifier once, at its earliest line, with all its bindings.
        const bySpec = new Map<string, { specifier: string; line: number; bindings: string[] }>()
        for (const s of sitesOf.get(depId)!) {
          const prev = bySpec.get(s.specifier)
          if (!prev) bySpec.set(s.specifier, { specifier: s.specifier, line: s.line, bindings: [...s.bindings] })
          else bySpec.set(s.specifier, { specifier: s.specifier, line: Math.min(prev.line, s.line), bindings: [...prev.bindings, ...s.bindings] })
        }
        const importSites = [...bySpec.values()]
          .map((s) => ({ ...s, bindings: [...new Set(s.bindings)].sort() }))
          .sort((a, b) => (a.specifier < b.specifier ? -1 : a.specifier > b.specifier ? 1 : 0))
        const edgeId = extractedEdgeId(importer, depId, EdgeType.IMPORTS)
        const edge: GraphEdge = {
          id: edgeId,
          source: importer,
          target: depId,
          type: EdgeType.IMPORTS,
          provenance: Provenance.EXTRACTED,
          confidence: confidenceForExtracted('structural'),
          evidence: {
            file: relFile,
            line: h.line,
            ...(h.snippet !== undefined ? { snippet: h.snippet } : {}),
            specifier: h.specifier,
            ...(importSites.length > 1 ? { importSites } : {}),
            bindings: [...new Set(h.bindings)].sort(),
          },
        }
        if (graph.hasEdge(edgeId)) {
          graph.replaceEdgeAttributes(edgeId, edge)
          stale.delete(edgeId)
          continue
        }
        graph.addEdgeWithKey(edgeId, importer, depId, edge)
        edgesAdded++
      }
    }
    dropStale()
  }
  return { edgesAdded, edgesRemoved }
}
