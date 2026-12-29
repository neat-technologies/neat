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
 * Resolve imports against the located modules: the module whose path is the longest
 * prefix of the import path owns it, and the package at the rest of the path gives both
 * the name the import binds (its `package` clause) and `pkg.F`, its exported function F.
 */
export function goModuleResolver(scopes: ReadonlyMap<string, GoModuleScope>): ExternalResolver {
  const byLength = [...scopes.values()].sort((a, b) => b.dep.name.length - a.dep.name.length)
  const packageOf = (importPath: string) => {
    const scope = byLength.find((s) => importPath === s.dep.name || importPath.startsWith(`${s.dep.name}/`))
    if (!scope) return null
    const dir = importPath === scope.dep.name ? '' : importPath.slice(scope.dep.name.length + 1)
    return scope.index.packages.get(dir) ?? null
  }
  return {
    packageName: (importPath) => packageOf(importPath)?.name ?? null,
    resolve: (importPath, name) => {
      const ids = packageOf(importPath)?.funcs.get(name)
      return ids && ids.length === 1 ? ids[0]! : null
    },
  }
}

/**
 * The name a standard-library import binds: its last element, or the element before a
 * `/vN` major-version suffix (`math/rand/v2` binds `rand`). Every importable package in
 * the Go 1.26 standard library is named this way (`go list std`).
 */
export function goStdlibPackageName(importPath: string): string {
  const parts = importPath.split('/')
  const last = parts.at(-1)!
  return /^v\d+$/.test(last) && parts.length > 1 ? parts.at(-2)! : last
}

// A standard-library import path has no dot in its first element.
function isStdlibImport(importPath: string): boolean {
  return !importPath.split('/')[0]!.includes('.')
}

/**
 * The Go standard library as a call target (ADR-290 decision 6, option A, ruled
 * 2026-12-01). Its source is never loaded, so a call into it resolves to the `stdlib`
 * DependencyNode with the callee named on the edge, and only for a callee a matched
 * advisory names: `crypto/x509.ParseCertificate`. A call on a value of a stdlib type (a
 * method) is not resolved, the same bar as everywhere else.
 */
export function goStdlibResolver(stdlibDepId: string, callees: ReadonlySet<string>): ExternalResolver {
  return {
    packageName: (importPath) => (isStdlibImport(importPath) ? goStdlibPackageName(importPath) : null),
    resolve: (importPath, name) => {
      if (!isStdlibImport(importPath)) return null
      const callee = `${importPath}.${name}`
      return callees.has(callee) ? { target: stdlibDepId, callee } : null
    },
  }
}

/** The first resolver that knows the import wins, for its name and its calls. */
export function firstResolver(...resolvers: Array<ExternalResolver | null>): ExternalResolver {
  const live = resolvers.filter((r): r is ExternalResolver => r !== null)
  return {
    packageName: (importPath) => {
      for (const r of live) {
        const name = r.packageName(importPath)
        if (name) return name
      }
      return null
    },
    resolve: (importPath, name) => {
      for (const r of live) {
        const hit = r.resolve(importPath, name)
        if (hit) return hit
      }
      return null
    },
  }
}

/** The module path in a service's go.mod, or null. */
export async function serviceGoModulePath(dir: string): Promise<string | null> {
  const raw = await fs.readFile(path.join(dir, 'go.mod'), 'utf8').catch(() => null)
  return raw?.match(/^[^\S\r\n\u2028\u2029]*module\s+"?([^\s"]+)"?/m)?.[1] ?? null
}

export { goPackageDir }
