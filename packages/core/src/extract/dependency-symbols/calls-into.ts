import { existsSync } from 'node:fs'
import path from 'node:path'
import { keepEdgesOfUnreadFile } from '../keep-unread.js'
import { callOptionsOf } from './call-options.js'
import type Parser from 'tree-sitter'
import type { DependencyNode, GraphEdge, SymbolKind } from '@neat.is/types'
import {
  EdgeType,
  Provenance,
  confidenceForExtracted,
  dependencySymbolId,
  extractedEdgeId,
  fileId,
  isDependencySymbolId,
  parseFileId,
  parseSymbolId,
  symbolId,
} from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import { isTestPath, type DiscoveredService } from '../shared.js'
import { recordExtractionError } from '../errors.js'
import { loadSourceFiles, snippet, toPosix } from '../calls/shared.js'
import { collectSymbolDefs, disambiguate, parseSource } from '../symbols.js'
import { symbolEdgeParserFor } from '../symbol-edges.js'
import { DEFAULT_EXPORT, isEsmExports, type ExportTarget, type PackageExports } from './exports.js'
import { pythonCallsIntoPackagesFromSource, type PythonPackageScope } from './python-calls-into.js'
import { firstResolver, goModuleResolver, goParser, goStdlibResolver, serviceGoModulePath, type GoModuleScope } from './go-calls-into.js'
import { buildGoModuleIndex, goCallEdgesOfFile, type GoFileInput } from '../go-calls.js'

// First-party calls into a package's exported symbols (dependency-inventory.md
// §5): the edge that joins a first-party call graph to the package's own. A call
// resolves when its callee is a binding the file imported from the package and
// the package's export table names the symbol: `tpl()` after
// `const tpl = require('lodash/template')`, `qs.parse()` after `import qs from
// 'qs'`, `new Range()` after `import { Range } from 'semver'`. Everything else,
// including a method on a value a call returned, stays unresolved. JS/TS only.

// What a local name was bound to by an import of a package.
interface PackageBinding {
  pkg: string
  subpath: string
  style: 'require' | 'import'
  // `whole`: the module value (`const x = require()`, `import x from`, `import * as`).
  // Otherwise the named export it took.
  name: string | 'whole'
}

// `lodash/template` → { pkg: 'lodash', subpath: 'template' }; scoped names keep
// their scope. Null for relative, absolute and `node:` specifiers.
function splitSpecifier(specifier: string): { pkg: string; subpath: string } | null {
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) return null
  const parts = specifier.split('/')
  const n = specifier.startsWith('@') ? 2 : 1
  if (parts.length < n || !parts[n - 1]) return null
  return { pkg: parts.slice(0, n).join('/'), subpath: parts.slice(n).join('/') }
}

function stringText(node: Parser.SyntaxNode | null | undefined): string | null {
  if (!node || node.type !== 'string') return null
  return node.text.slice(1, -1)
}

// `require('x')` / `require('x').y`: the specifier and the export taken.
function requireOf(node: Parser.SyntaxNode | null): { specifier: string; name: string | 'whole' } | null {
  if (!node) return null
  let name: string | 'whole' = 'whole'
  let call = node
  if (node.type === 'member_expression') {
    const prop = node.childForFieldName('property')
    const obj = node.childForFieldName('object')
    if (!prop || !obj) return null
    name = prop.text
    call = obj
  }
  if (call.type !== 'call_expression' || call.childForFieldName('function')?.text !== 'require') return null
  const specifier = stringText(call.childForFieldName('arguments')?.namedChild(0))
  return specifier ? { specifier, name } : null
}

export function collectPackageBindings(root: Parser.SyntaxNode): Map<string, PackageBinding> {
  const out = new Map<string, PackageBinding>()
  const bind = (local: string, specifier: string, name: string | 'whole', style: 'require' | 'import') => {
    const split = splitSpecifier(specifier)
    if (split) out.set(local, { ...split, name, style })
  }
  const visit = (node: Parser.SyntaxNode): void => {
    if (node.type === 'import_statement') {
      if (/^import\s+type[\s{]/.test(node.text)) return
      const specifier = stringText(node.childForFieldName('source'))
      if (!specifier) return
      for (const clause of node.namedChildren) {
        if (clause.type !== 'import_clause') continue
        for (const part of clause.namedChildren) {
          if (part.type === 'identifier') bind(part.text, specifier, DEFAULT_EXPORT, 'import')
          else if (part.type === 'namespace_import') {
            const id = part.namedChildren.find((c) => c.type === 'identifier')
            if (id) bind(id.text, specifier, 'whole', 'import')
          } else if (part.type === 'named_imports') {
            for (const spec of part.namedChildren) {
              if (spec.type !== 'import_specifier') continue
              const name = spec.childForFieldName('name')
              const alias = spec.childForFieldName('alias')
              if (name) bind((alias ?? name).text, specifier, name.text, 'import')
            }
          }
        }
      }
      return
    }
    if (node.type === 'variable_declarator') {
      const req = requireOf(node.childForFieldName('value'))
      const target = node.childForFieldName('name')
      if (req && target?.type === 'identifier') bind(target.text, req.specifier, req.name, 'require')
      else if (req && req.name === 'whole' && target?.type === 'object_pattern') {
        for (const p of target.namedChildren) {
          if (p.type === 'shorthand_property_identifier_pattern') bind(p.text, req.specifier, p.text, 'require')
          else if (p.type === 'pair_pattern') {
            const key = p.childForFieldName('key')
            const value = p.childForFieldName('value')
            if (key && value?.type === 'identifier') bind(value.text, req.specifier, key.text, 'require')
          }
        }
      }
    }
    for (const c of node.namedChildren) visit(c)
  }
  visit(root)
  return out
}

// Call sites recorded per edge. Past this, a caller's further calls add nothing new
// a card needs, and the edge stays small.
const MAX_CALL_SITES = 20

export interface PackageScope {
  dep: DependencyNode
  exports: PackageExports
  kindOf: (sid: string) => SymbolKind | null
  // The position of a package symbol's options parameter (call-options.ts), or null.
  optionsParamOf?: (sid: string) => number | null
}

/**
 * The CALLS edges from one first-party file into the packages in `scopes`
 * (keyed by package name). Pure over its inputs. The caller is the innermost
 * first-party symbol around the call, or the file itself for a call at module
 * level, which runs on import.
 */
export function callsIntoPackages(
  root: Parser.SyntaxNode,
  service: string,
  relPath: string,
  content: string,
  scopes: Map<string, PackageScope>,
  // Receives this file's unresolved uses of a package it has no resolved call into,
  // for the caller to record on another edge into that package.
  orphanUses?: (pkg: string, line: number) => void,
): GraphEdge[] {
  const bindings = collectPackageBindings(root)
  for (const [local, b] of [...bindings]) if (!scopes.has(b.pkg)) bindings.delete(local)
  const unbound = unboundUses(root, scopes)
  if (bindings.size === 0) {
    for (const u of unbound) orphanUses?.(u.pkg, u.line)
    return []
  }

  const defs = disambiguate(collectSymbolDefs(root))
  const callerAt = (line: number): string => {
    let best: (typeof defs)[number] | null = null
    for (const d of defs) {
      if (line < d.def.startLine || line > d.def.endLine) continue
      if (!best || d.def.endLine - d.def.startLine < best.def.endLine - best.def.startLine) best = d
    }
    return best ? symbolId(service, relPath, best.def.qualname, best.disambiguator) : fileId(service, relPath)
  }

  const exportsMemo = new Map<string, Map<string, ExportTarget> | null>()
  const tableFor = (b: PackageBinding) => {
    const key = `${b.pkg}\u0000${b.subpath}\u0000${b.style}`
    if (!exportsMemo.has(key)) exportsMemo.set(key, scopes.get(b.pkg)!.exports.forImport(b.subpath, b.style))
    return exportsMemo.get(key)!
  }
  const resolve = (b: PackageBinding, member: string | null, want: SymbolKind[]): string | null => {
    const table = tableFor(b)
    if (!table) return null
    let exportName: string
    if (member === null) exportName = b.name === 'whole' ? DEFAULT_EXPORT : b.name
    else if (b.name === 'whole') exportName = member
    // A default import of a CommonJS module is its `module.exports`, so a member
    // of it is a named export. On an ESM module it's a property of the default
    // export's value, which isn't resolvable here.
    else if (b.name === DEFAULT_EXPORT && !isEsmExports(table)) exportName = member
    else return null // a member of a named export: a method on a value
    const target = table.get(exportName)
    if (!target) return null
    const dep = scopes.get(b.pkg)!.dep
    const sid = dependencySymbolId(dep.ecosystem, dep.name, dep.version, target.file, target.qualname, target.disambiguator)
    const kind = scopes.get(b.pkg)!.kindOf(sid)
    return kind && want.includes(kind) ? sid : null
  }

  const edges: GraphEdge[] = []
  const seen = new Map<string, GraphEdge>()
  const pkgOf = new Map<GraphEdge, string>()
  // Identifiers a resolved call consumed as its callee (or the callee's object).
  const consumed = new Set<number>()
  const emit = (source: string, target: string, line: number, specifier: string, call: Parser.SyntaxNode, pkg: string) => {
    const id = extractedEdgeId(source, target, EdgeType.CALLS)
    const options = callOptionsOf(call, scopes.get(pkg)?.optionsParamOf?.(target) ?? null)
    const prior = seen.get(id)
    if (prior) {
      // Another call site with the same caller and target: its options count too.
      // Past the cap the last entry turns unreadable, so a site that isn't recorded
      // can never let a card read "no call site sets the option".
      const sites = prior.callOptions
      if (!sites) return
      if (sites.length < MAX_CALL_SITES) sites.push({ ...options, line })
      else sites[MAX_CALL_SITES - 1] = { readable: false, line }
      return
    }
    const edge: GraphEdge = {
      id,
      source,
      target,
      type: EdgeType.CALLS,
      provenance: Provenance.EXTRACTED,
      confidence: confidenceForExtracted('structural'),
      evidence: { file: relPath, line, snippet: snippet(content, line), specifier },
      callOptions: [options],
    }
    seen.set(id, edge)
    pkgOf.set(edge, pkg)
    edges.push(edge)
  }

  const walk = (node: Parser.SyntaxNode): void => {
    const isCall = node.type === 'call_expression'
    const isNew = node.type === 'new_expression'
    if (isCall || isNew) {
      const callee = node.childForFieldName(isCall ? 'function' : 'constructor')
      let local: string | null = null
      let member: string | null = null
      let ident: Parser.SyntaxNode | null = null
      if (callee?.type === 'identifier') {
        local = callee.text
        ident = callee
      } else if (callee?.type === 'member_expression') {
        const obj = callee.childForFieldName('object')
        const prop = callee.childForFieldName('property')
        if (obj?.type === 'identifier' && prop?.type === 'property_identifier') {
          local = obj.text
          member = prop.text
          ident = obj
        }
      }
      const b = local ? bindings.get(local) : undefined
      if (b) {
        const want: SymbolKind[] = isNew ? ['class', 'constructor'] : ['function', 'method', 'class', 'constructor']
        const target = resolve(b, member, want)
        if (target) {
          const line = node.startPosition.row + 1
          emit(callerAt(line), target, line, b.subpath ? `${b.pkg}/${b.subpath}` : b.pkg, node, b.pkg)
          if (ident) consumed.add(ident.startIndex)
        }
      }
    }
    for (const c of node.namedChildren) walk(c)
  }
  walk(root)
  markUnresolvedUses(root, bindings, consumed, unbound, edges, pkgOf, orphanUses)
  return edges
}

// Whether an identifier is the name an import or `require` binds, not a use of it.
const IMPORT_PARTS = new Set(['import_specifier', 'named_imports', 'import_clause', 'namespace_import'])

function isBindingSite(id: Parser.SyntaxNode): boolean {
  for (let n: Parser.SyntaxNode | null = id.parent; n; n = n.parent) {
    if (n.type === 'import_statement') return true
    if (IMPORT_PARTS.has(n.type)) continue
    if (n.type === 'variable_declarator') {
      const name = n.childForFieldName('name')
      return !!name && id.startIndex >= name.startIndex && id.endIndex <= name.endIndex && requireOf(n.childForFieldName('value')) !== null
    }
    if (n.type !== 'object_pattern' && n.type !== 'pair_pattern') return false
  }
  return false
}

// Uses of a package with no binding to follow: a re-export (`export { parse } from
// 'qs'`, `export * from 'qs'`), a dynamic `import('qs')`, and a `require('qs')` that
// isn't a declaration's whole value (`require('qs').parse(s, ...)`).
function unboundUses(root: Parser.SyntaxNode, scopes: Map<string, PackageScope>): { pkg: string; line: number }[] {
  const out: { pkg: string; line: number }[] = []
  const add = (specifier: string | null, node: Parser.SyntaxNode) => {
    const split = specifier ? splitSpecifier(specifier) : null
    if (split && scopes.has(split.pkg)) out.push({ pkg: split.pkg, line: node.startPosition.row + 1 })
  }
  const bound = (call: Parser.SyntaxNode): boolean => {
    let v: Parser.SyntaxNode = call
    if (call.parent?.type === 'member_expression' && call.parent.childForFieldName('object')?.id === call.id) v = call.parent
    const d = v.parent
    if (d?.type !== 'variable_declarator' || d.childForFieldName('value')?.id !== v.id) return false
    const name = d.childForFieldName('name')
    return name?.type === 'identifier' || (name?.type === 'object_pattern' && v.id === call.id)
  }
  const visit = (n: Parser.SyntaxNode): void => {
    if (n.type === 'export_statement') add(stringText(n.childForFieldName('source')), n)
    else if (n.type === 'call_expression') {
      const fn = n.childForFieldName('function')
      const arg = n.childForFieldName('arguments')?.namedChild(0)
      if (fn?.type === 'import') add(stringText(arg), n)
      else if (fn?.text === 'require' && !bound(n)) add(stringText(arg), n)
    }
    for (const c of n.namedChildren) visit(c)
  }
  visit(root)
  return out
}

/**
 * Every other reference to a package binding in the file (`const p = qs.parse`,
 * `{ p: qs.parse }`, `qs.parse.call(...)`, `Reflect.apply(qs.parse, ...)`), and every
 * unbound use above, may call into the package with options no edge records. Each one
 * adds an unreadable `unresolvedUse` entry to every edge from this file into that
 * package, so the option precondition never reads `unmet` past it (ADR-292). A use in
 * a file with no such edge goes to `orphanUses`. A same-named local
 * that shadows the binding counts too: that only costs a precondition verdict.
 */
function markUnresolvedUses(
  root: Parser.SyntaxNode,
  bindings: Map<string, PackageBinding>,
  consumed: Set<number>,
  unbound: { pkg: string; line: number }[],
  edges: GraphEdge[],
  pkgOf: Map<GraphEdge, string>,
  orphanUses?: (pkg: string, line: number) => void,
): void {
  const uses = new Map<string, number[]>()
  for (const u of unbound) uses.set(u.pkg, [...(uses.get(u.pkg) ?? []), u.line])
  const visit = (node: Parser.SyntaxNode): void => {
    if (node.type === 'identifier' || node.type === 'shorthand_property_identifier') {
      const b = bindings.get(node.text)
      if (b && !consumed.has(node.startIndex) && !isBindingSite(node)) {
        const lines = uses.get(b.pkg) ?? []
        lines.push(node.startPosition.row + 1)
        uses.set(b.pkg, lines)
      }
    }
    for (const c of node.namedChildren) visit(c)
  }
  visit(root)
  if (uses.size === 0) return
  const withEdge = new Set(pkgOf.values())
  for (const [pkg, lines] of uses) if (!withEdge.has(pkg)) orphanUses?.(pkg, lines[0]!)
  for (const edge of edges) {
    const lines = uses.get(pkgOf.get(edge)!)
    const sites = edge.callOptions
    if (!lines || !sites) continue
    const entry = { readable: false, line: lines[0]!, unresolvedUse: true as const }
    if (sites.length < MAX_CALL_SITES) sites.push(entry)
    else sites[MAX_CALL_SITES - 1] = entry
  }
}

/**
 * Write first-party → package CALLS for the packages in `scopes`, replacing this
 * producer's edges from an earlier pass. Files that import none of them are
 * skipped; test files never count (ADR-065 §1).
 */
export async function writeCallsIntoPackages(
  graph: NeatGraph,
  services: DiscoveredService[],
  scopes: Map<string, PackageScope>,
  pyScopes: Map<string, PythonPackageScope> = new Map(),
  goScopes: Map<string, GoModuleScope> = new Map(),
  // The Go stdlib node and the callees matched advisories name (ADR-290 decision 6).
  goStdlib: { depId: string; callees: ReadonlySet<string> } | null = null,
): Promise<{ edgesAdded: number; edgesRemoved: number }> {
  let edgesAdded = 0
  const depIds = new Set([...scopes.values(), ...pyScopes.values(), ...goScopes.values()].map((s) => s.dep.id))
  if (goStdlib) depIds.add(goStdlib.depId)
  const goResolve =
    goScopes.size > 0 || goStdlib
      ? firstResolver(
          goScopes.size > 0 ? goModuleResolver(goScopes) : null,
          goStdlib ? goStdlibResolver(goStdlib.depId, goStdlib.callees) : null,
        )
      : null
  const isGoTarget = (target: string) => isDependencySymbolId(target) || target === goStdlib?.depId

  // This producer's edges: EXTRACTED CALLS from first-party code into these
  // packages' symbols. Kept when minted again, dropped otherwise.
  const stale = new Set<string>()
  graph.forEachEdge((id, attrs, source, target) => {
    const e = attrs as GraphEdge
    if (e.type !== EdgeType.CALLS || e.provenance !== Provenance.EXTRACTED) return
    if (isDependencySymbolId(source)) return
    // Calls into the stdlib land on its DependencyNode itself (GraphEdge.callee).
    if (goStdlib && target === goStdlib.depId) {
      stale.add(id)
      return
    }
    if (!isDependencySymbolId(target)) return
    const owner = graph.inNeighbors(target).find((n) => depIds.has(n))
    if (owner) stale.add(id)
  })

  // Which files this pass read, as `<service>:<relPath>`, and each service's directory.
  const loaded = new Set<string>()
  const serviceDirs = new Map<string, string>()
  for (const service of services) {
    const svcName = service.pkg.name
    if (!svcName) continue
    // Only files with an IMPORTS edge into one of these packages.
    const importing = new Set<string>()
    for (const depId of depIds) {
      graph.forEachInEdge(depId, (_e, attrs, source) => {
        if ((attrs as GraphEdge).type === EdgeType.IMPORTS && source.startsWith(fileId(svcName, ''))) importing.add(source)
      })
    }
    const sourceFiles = await loadSourceFiles(service.dir, service.excludeDirs)
    serviceDirs.set(svcName, service.dir)
    for (const f of sourceFiles) loaded.add(`${svcName}:${toPosix(path.relative(service.dir, f.path))}`)
    // Go resolves against the whole service: a call's caller and the file's bindings come
    // from the service's own index, the target from the located module (ADR-290).
    if (goResolve && importing.size > 0) {
      const inputs: GoFileInput[] = []
      for (const file of sourceFiles) {
        if (path.extname(file.path) !== '.go' || isTestPath(file.path)) continue
        const relPath = toPosix(path.relative(service.dir, file.path))
        try {
          inputs.push({ relPath, content: file.content, root: parseSource(goParser(), file.content).rootNode })
        } catch (err) {
          recordExtractionError('calls into dependencies', file.path, err)
          // Unread, not empty: its earlier calls stay (neat#2745).
          keepEdgesOfUnreadFile(stale, graph, svcName, relPath)
        }
      }
      if (inputs.length > 0) {
        const index = buildGoModuleIndex(await serviceGoModulePath(service.dir), inputs, (relPath, qualname, d) =>
          symbolId(svcName, relPath, qualname, d),
        )
        for (const input of inputs) {
          if (!importing.has(fileId(svcName, input.relPath))) continue
          for (const edge of goCallEdgesOfFile(input, index, goResolve)) {
            if (!isGoTarget(edge.target) || !graph.hasNode(edge.source) || !graph.hasNode(edge.target)) continue
            stale.delete(edge.id)
            if (graph.hasEdge(edge.id)) graph.replaceEdgeAttributes(edge.id, edge)
            else {
              graph.addEdgeWithKey(edge.id, edge.source, edge.target, edge)
              edgesAdded++
            }
          }
        }
      }
    }
    // Files that name a package in a string can use it with no IMPORTS edge (a
    // re-export, `import('qs')`), so they're read too.
    const pkgNames = [...scopes.keys()]
    const mentions = (content: string) => pkgNames.some((p) => content.includes(`'${p}`) || content.includes(`"${p}`) || content.includes(`\`${p}`))
    const orphans: { pkg: string; file: string; line: number }[] = []
    const svcEdges: GraphEdge[] = []
    for (const file of sourceFiles) {
      if (isTestPath(file.path)) continue
      const relPath = toPosix(path.relative(service.dir, file.path))
      const ext = path.extname(file.path)
      if (!importing.has(fileId(svcName, relPath)) && (ext === '.py' || !mentions(file.content))) continue
      let edges: GraphEdge[]
      try {
        if (ext === '.py') {
          if (pyScopes.size === 0) continue
          edges = pythonCallsIntoPackagesFromSource(svcName, relPath, file.content, pyScopes)
        } else {
          const parser = symbolEdgeParserFor(ext)
          if (!parser) continue
          edges = callsIntoPackages(parseSource(parser, file.content).rootNode, svcName, relPath, file.content, scopes, (pkg, line) =>
            orphans.push({ pkg, file: relPath, line }),
          )
        }
      } catch (err) {
        recordExtractionError('calls into dependencies', file.path, err)
        // Unread, not empty: its earlier calls stay (neat#2745).
        keepEdgesOfUnreadFile(stale, graph, svcName, relPath)
        continue
      }
      for (const edge of edges) if (graph.hasNode(edge.source)) svcEdges.push(edge)
    }
    // A use in a file with no resolved call into its package is recorded on every
    // edge into that package from this service, naming its file.
    for (const o of orphans) {
      const dep = scopes.get(o.pkg)?.dep
      if (!dep) continue
      for (const edge of svcEdges) {
        const sites = edge.callOptions
        if (!sites || graph.inNeighbors(edge.target).every((n) => n !== dep.id)) continue
        const entry = { readable: false, line: o.line, file: o.file, unresolvedUse: true as const }
        if (sites.length < MAX_CALL_SITES) sites.push(entry)
        else sites[MAX_CALL_SITES - 1] = entry
      }
    }
    for (const edge of svcEdges) {
      stale.delete(edge.id)
      if (graph.hasEdge(edge.id)) graph.replaceEdgeAttributes(edge.id, edge)
      else {
        graph.addEdgeWithKey(edge.id, edge.source, edge.target, edge)
        edgesAdded++
      }
    }
  }
  // A call goes only when the pass can say it's gone: its file was read and no longer makes it, or the file is gone
  // from disk. A file it couldn't read (unreadable, left out after a crashed parser, a spent scan budget) counts as
  // unchanged (neat#2745).
  let removed = 0
  for (const id of stale) {
    const at = fileOfSource(graph.source(id))
    if (at && !loaded.has(`${at.service}:${at.rel}`)) {
      const dir = serviceDirs.get(at.service)
      if (dir === undefined || existsSync(path.join(dir, at.rel))) continue
    }
    graph.dropEdge(id)
    removed++
  }
  return { edgesAdded, edgesRemoved: removed }
}

/** The service and file a first-party file or symbol id sits in, or undefined for anything else. */
function fileOfSource(id: string): { service: string; rel: string } | undefined {
  const at = parseFileId(id) ?? parseSymbolId(id)
  return at ? { service: at.service, rel: at.relPath } : undefined
}
