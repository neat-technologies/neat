import { promises as fs } from 'node:fs'
import path from 'node:path'
import Parser from 'tree-sitter'
import type { DependencyNode, GraphEdge } from '@neat.is/types'
import { dependencySymbolId } from '@neat.is/types'
import { isPackageSource } from '../../advisories/fixdiff.js'
import type { DependencyRef } from './ref.js'
import { SYMBOL_GRAMMAR_BY_EXT, parseSource } from '../symbols.js'
import { buildGoModuleIndex, goCallEdgesOfFile, goPackageDir, type ExternalResolver, type GoFileInput, type GoModuleIndex } from '../go-calls.js'

// Go dependency reachability (ADR-290 decision 5, dependency-inventory.md §5). A located
// Go module's code is indexed the same way first-party Go is (go-calls.ts), with the
// module path as its root, so a package-internal call resolves inside the module and a
// first-party `pkg.F` call whose import path falls in the module resolves to the
// module's own symbol. Nothing is guessed: an import path no located module owns, an
// unexported name, or a name two files of a package define resolves nothing.

export interface GoModuleScope {
  dep: DependencyNode
  index: GoModuleIndex
}

let parser: Parser | null = null
export function goParser(): Parser {
  if (!parser) {
    parser = new Parser()
    parser.setLanguage(SYMBOL_GRAMMAR_BY_EXT['.go']!)
  }
  return parser
}

/** A Go module's package sources, parsed. Tests, vendored and example code are skipped (isPackageSource). */
export function goModuleInputs(files: Map<string, string>): GoFileInput[] {
  const out: GoFileInput[] = []
  for (const [relPath, content] of [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (path.posix.extname(relPath) !== '.go' || !isPackageSource(relPath)) continue
    out.push({ relPath, content, root: parseSource(goParser(), content).rootNode })
  }
  return out
}

export function goModuleScope(dep: DependencyNode, files: Map<string, string>): GoModuleScope {
  const index = buildGoModuleIndex(dep.name, goModuleInputs(files), (relPath, qualname, d) =>
    dependencySymbolId(dep.ecosystem, dep.name, dep.version, relPath, qualname, d),
  )
  return { dep, index }
}

/** A module's own CALLS edges among its symbols. */
export function goModuleInternalEdges(dep: DependencyRef, files: Map<string, string>): GraphEdge[] {
  const inputs = goModuleInputs(files)
  const index = buildGoModuleIndex(dep.name, inputs, (relPath, qualname, d) =>
    dependencySymbolId(dep.ecosystem, dep.name, dep.version, relPath, qualname, d),
  )
  return inputs.flatMap((f) => goCallEdgesOfFile(f, index))
}

/**
 * Resolve `pkg.F` for an import path to the located module that owns it: the module whose
 * path is the longest prefix of the import path, then the exported function `F` of the
 * package at the rest of the path.
 */
export function goModuleResolver(scopes: ReadonlyMap<string, GoModuleScope>): ExternalResolver {
  const byLength = [...scopes.values()].sort((a, b) => b.dep.name.length - a.dep.name.length)
  return (importPath, name) => {
    const scope = byLength.find((s) => importPath === s.dep.name || importPath.startsWith(`${s.dep.name}/`))
    if (!scope) return null
    const dir = importPath === scope.dep.name ? '' : importPath.slice(scope.dep.name.length + 1)
    const ids = scope.index.packages.get(dir)?.funcs.get(name)
    return ids && ids.length === 1 ? ids[0]! : null
  }
}

/**
 * The Go standard library as a call target (ADR-290 decision 6, option A, ruled
 * 2026-12-01). Its source is never loaded, so a call into it resolves to the `stdlib`
 * DependencyNode with the callee named on the edge, and only for a callee a matched
 * advisory names: `crypto/x509.ParseCertificate`. A standard-library import path has no
 * dot in its first element. A call on a value of a stdlib type (a method) is not
 * resolved, the same bar as everywhere else.
 */
export function goStdlibResolver(stdlibDepId: string, callees: ReadonlySet<string>): ExternalResolver {
  return (importPath, name) => {
    if (importPath.split('/')[0]!.includes('.')) return null
    const callee = `${importPath}.${name}`
    return callees.has(callee) ? { target: stdlibDepId, callee } : null
  }
}

/** The first resolver that resolves the call wins. */
export function firstResolver(...resolvers: Array<ExternalResolver | null>): ExternalResolver {
  const live = resolvers.filter((r): r is ExternalResolver => r !== null)
  return (importPath, name) => {
    for (const r of live) {
      const hit = r(importPath, name)
      if (hit) return hit
    }
    return null
  }
}

/** The module path in a service's go.mod, or null. */
export async function serviceGoModulePath(dir: string): Promise<string | null> {
  const raw = await fs.readFile(path.join(dir, 'go.mod'), 'utf8').catch(() => null)
  return raw?.match(/^\s*module\s+"?([^\s"]+)"?/m)?.[1] ?? null
}

export { goPackageDir }
