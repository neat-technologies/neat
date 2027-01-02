import path from 'node:path'
import Parser from 'tree-sitter'
import { EdgeType, NodeType, Provenance, fileId, parseFileId, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { recordExtractionError } from './errors.js'
import { loadTsPathConfig, resolveAcrossPackages, resolveJsImport, type TsPathConfig } from './imports.js'
import { moduleNames, type Declaration, type ModuleNames } from './module-names.js'
import { serviceEntries } from './service-entries.js'
import { isTestOrFixturePath, type DiscoveredService } from './shared.js'
import { loadSourceFiles, toPosix } from './calls/shared.js'
import { GRAMMAR_BY_EXT, parseSource } from './symbols.js'
import { buildWorkspaceIndex } from './workspace-imports.js'

// Which services' running code reaches the place that names a SQL table (static-extraction.md, "Which
// services reach a table", #2691). It starts at the files a service starts from and follows the names
// they use, through the modules that re-export them, to the declaration that names the table, then
// writes those services on the table's edge. It adds no edge, so no other query sees a new path.

interface ModuleFile {
  service: DiscoveredService
  rel: string
  tsPaths: TsPathConfig | null
  path: string
  content: string
  names?: ModuleNames
  targets: Map<string, string | null>
}

type Used = Map<string, Set<Declaration>>

// A cheap look at what a file could lead to, before anything is parsed.
const SOURCE_RE = /(?:\bfrom\s*|\brequire\(\s*|\bimport\s*\(?\s*)['"]([^'"\n]+)['"]/g

/** `sites` holds every line of a file that names a table, by edge; the edge itself keeps one. */
export async function markTableReach(
  graph: NeatGraph,
  services: DiscoveredService[],
  scanPath: string | undefined,
  sites: ReadonlyMap<string, ReadonlySet<number>>,
): Promise<void> {
  const tables: Array<{ key: string; file: string; lines: number[] }> = []
  graph.forEachEdge((key, attrs) => {
    const e = attrs as GraphEdge
    if (e.type !== EdgeType.CALLS || e.provenance !== Provenance.EXTRACTED || !parseFileId(e.source)) return
    const target = graph.getNodeAttributes(e.target) as GraphNode
    if (target.type !== NodeType.InfraNode || target.kind !== 'sql-table') return
    tables.push({ key, file: e.source, lines: [...(sites.get(key) ?? (e.evidence?.line !== undefined ? [e.evidence.line] : []))] })
  })
  if (tables.length === 0) return

  const files = new Map<string, ModuleFile>()
  for (const service of services) {
    const tsPaths = await loadTsPathConfig(service.dir, scanPath)
    for (const f of await loadSourceFiles(service.dir, service.excludeDirs)) {
      const rel = toPosix(path.relative(service.dir, f.path))
      if (!(path.extname(f.path) in GRAMMAR_BY_EXT) || isTestOrFixturePath(rel)) continue
      files.set(fileId(service.pkg.name, rel), { service, rel, tsPaths, path: f.path, content: f.content, targets: new Map() })
    }
  }

  const workspace = scanPath ? await buildWorkspaceIndex(services, scanPath) : null
  const resolve = async (file: ModuleFile, specifier: string): Promise<string | null> => {
    const known = file.targets.get(specifier)
    if (known !== undefined) return known
    const own = await resolveJsImport(specifier, path.dirname(file.path), file.service.dir, file.tsPaths)
    const across = own || !workspace ? null : await resolveAcrossPackages(specifier, file.service, file.tsPaths, workspace)
    const id = own ? fileId(file.service.pkg.name, own) : across ? fileId(across.service, across.rel) : null
    const target = id !== null && files.has(id) ? id : null
    file.targets.set(specifier, target)
    return target
  }

  // Backwards from the files that name a table: only what can lead to one is parsed.
  const importers = new Map<string, string[]>()
  for (const [id, file] of files) {
    for (const specifier of new Set([...file.content.matchAll(SOURCE_RE)].map((m) => m[1]!))) {
      const target = await resolve(file, specifier)
      if (target) importers.set(target, [...(importers.get(target) ?? []), id])
    }
  }
  const relevant = new Set(tables.map((t) => t.file).filter((f) => files.has(f)))
  for (const id of relevant) for (const importer of importers.get(id) ?? []) relevant.add(importer)

  const parser = new Parser()
  for (const id of relevant) {
    const file = files.get(id)!
    try {
      parser.setLanguage(GRAMMAR_BY_EXT[path.extname(file.path)]!)
      file.names = moduleNames(parseSource(parser, file.content).rootNode)
    } catch (err) {
      recordExtractionError('table reach', file.path, err)
    }
  }

  const routeFiles = new Map<string, Set<string>>()
  graph.forEachNode((_id, attrs) => {
    const n = attrs as GraphNode
    if (n.type === NodeType.RouteNode && n.path) routeFiles.set(n.service, (routeFiles.get(n.service) ?? new Set()).add(n.path))
  })

  const reached = new Map<string, string[]>()
  const perhaps = new Map<string, string[]>()
  for (const service of services) {
    const own = [...files].filter(([, f]) => f.service === service)
    if (!own.some(([id]) => relevant.has(id))) continue
    const entries = await serviceEntries(service, scanPath, own.map(([, f]) => f.rel), routeFiles.get(service.pkg.name) ?? new Set())
    const used = usedDeclarations(entries.files.map((rel) => fileId(service.pkg.name, rel)), entries.known, files)
    const into = entries.known ? reached : perhaps
    for (const t of tables) {
      const declarations = used.get(t.file)
      if (!declarations) continue
      const all = files.get(t.file)!.names!.declarations
      // One line can hold two declarations. Which of them names the table can't be told then, so all must be used.
      const uses = (line: number): boolean => {
        const at = all.filter((d) => d.startLine <= line && line <= d.endLine)
        return at.length > 0 && at.every((d) => declarations.has(d))
      }
      if (t.lines.some(uses)) into.set(t.key, [...(into.get(t.key) ?? []), service.node.id])
    }
  }
  for (const { key } of tables) {
    const { reachedFrom: _before, perhapsReachedFrom: _perhaps, ...evidence } = (graph.getEdgeAttributes(key) as GraphEdge).evidence!
    const ids = (from: string[] | undefined): string[] | undefined => from && [...new Set(from)].sort()
    const from = ids(reached.get(key))
    const maybe = ids(perhaps.get(key))
    graph.setEdgeAttribute(key, 'evidence', { ...evidence, ...(from ? { reachedFrom: from } : {}), ...(maybe ? { perhapsReachedFrom: maybe } : {}) })
  }
}

/**
 * The declarations that run or are used when the entry files are loaded, per file. When where a service
 * starts isn't known, every declaration of its files counts as used.
 */
function usedDeclarations(entries: readonly string[], known: boolean, files: ReadonlyMap<string, ModuleFile>): Used {
  const used: Used = new Map()
  const asked = new Set<string>()
  const pending: Array<() => void> = []

  const take = (id: string, file: ModuleFile, d: Declaration): void => {
    const seen = used.get(id) ?? new Set<Declaration>()
    if (seen.has(d)) return
    used.set(id, seen.add(d))
    for (const use of d.uses) pending.push(() => local(id, file, use))
  }
  const local = (id: string, file: ModuleFile, use: string): void => {
    const [name, member] = use.split('.') as [string, string?]
    const imported = file.names!.imports.get(name)
    if (imported) ask(file.targets.get(imported.from) ?? null, imported.name === '*' && member ? member : imported.name)
    for (const d of file.names!.declarations) if (d.names.includes(name)) take(id, file, d)
  }
  /** A name taken from a module, all of it (`*`), or none when it is only loaded. */
  const ask = (id: string | null, name: string): void => {
    const file = id !== null ? files.get(id) : undefined
    if (!id || !file?.names || asked.has(`${id} ${name}`)) return
    asked.add(`${id} ${name}`)
    // Loading a module runs the statements in no declaration, and loads what it imports.
    for (const d of file.names.declarations) if (d.names.length === 0) take(id, file, d)
    for (const from of file.names.loads) pending.push(() => ask(file.targets.get(from) ?? null, ''))
    if (name === '') return
    for (const [exported, to] of file.names.exports) {
      if (name !== '*' && name !== exported) continue
      if (typeof to === 'string') local(id, file, to)
      else pending.push(() => ask(file.targets.get(to.from) ?? null, to.name))
    }
    // `export *` passes a name on, but never the default export, nor one the module exports itself.
    if (name === 'default' || file.names.exports.has(name)) return
    for (const from of file.names.stars) pending.push(() => ask(file.targets.get(from) ?? null, name))
  }

  for (const id of entries) {
    ask(id, '*')
    const file = files.get(id)
    if (!known && file?.names) for (const d of file.names.declarations) take(id, file, d)
  }
  for (let next = pending.pop(); next; next = pending.pop()) next()
  return used
}
