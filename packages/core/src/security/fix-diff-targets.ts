import type { DependencyNode } from '@neat.is/types'
import { NodeType, dependencySymbolId } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import type { FixDiff } from '../advisories/fixdiff.js'

// Resolving an advisory's fix-diff to the installed version's graph nodes
// (security-card.md §2b): the symbols a fix changed, as the SymbolNodes a reach
// path can aim at. Pure.

// A qualname's base name: no `~N` disambiguator and no `obj.` qualifier, so
// `template~0` (a rollup build's `function template`) and `_.template` (an older
// IIFE build's `_.template = function`) name the same thing.
export function baseSymbolName(qualname: string): string {
  return qualname.replace(/~\d+$/, '').split('.').pop() ?? qualname
}

// The symbols the fix changed, as this installed version's SymbolNodes. A symbol
// new in the fixed release isn't in an affected version and can't be a target.
// One with no exact node here (the package was restructured between the
// installed version and the fix pair) resolves by base name within its file,
// but only when the advisory names it.
export function changedTargets(graph: NeatGraph, dep: DependencyNode, fixDiff: FixDiff): Set<string> {
  return resolveChanged(graph, dep, fixDiff.changed)
}

/**
 * The fix-diff's targets split by how sure the card can be that they are the
 * advisory's own change (security-card.md §2c):
 * - `fixScope: 'fix-commit'`: `strong` is the symbols the fix commit touches, and
 *   the rest of the release is dropped (`weak` is empty);
 * - otherwise: `strong` is the symbols the advisory names, `weak` every other
 *   changed symbol, which may be one of the release's unrelated changes.
 * A path to `strong` grades `reachable-static`; a path only to `weak` grades
 * `reachable-release-change`.
 */
export function changedTargetSets(
  graph: NeatGraph,
  dep: DependencyNode,
  fixDiff: FixDiff,
): { strong: Set<string>; weak: Set<string> } {
  if (fixDiff.fixScope === 'fix-commit') {
    const inCommit = fixDiff.changed.filter((c) => c.inFixCommit)
    return { strong: resolveChanged(graph, dep, inCommit, () => true), weak: new Set() }
  }
  const strong = resolveChanged(graph, dep, fixDiff.changed.filter((c) => c.namedInAdvisory))
  const weak = resolveChanged(graph, dep, fixDiff.changed.filter((c) => !c.namedInAdvisory))
  for (const id of strong) weak.delete(id)
  return { strong, weak }
}

function resolveChanged(
  graph: NeatGraph,
  dep: DependencyNode,
  changed: FixDiff['changed'],
  byNameOk: (c: FixDiff['changed'][number]) => boolean = (c) => c.namedInAdvisory,
): Set<string> {
  const out = new Set<string>()
  const byName: { file: string; name: string }[] = []
  for (const c of changed) {
    if (c.status === 'new') continue
    const id = dependencySymbolId(dep.ecosystem, dep.name, dep.version, c.file, c.symbol)
    if (graph.hasNode(id)) out.add(id)
    else if (byNameOk(c)) byName.push({ file: c.file, name: baseSymbolName(c.symbol) })
  }
  if (byName.length === 0) return out
  // `<prefix><file>#<qualname>[~N]` for every symbol of this installed version.
  const prefix = dependencySymbolId(dep.ecosystem, dep.name, dep.version, '', '').slice(0, -1)
  const wanted = new Map<string, Set<string>>()
  for (const { file, name } of byName) {
    const names = wanted.get(file) ?? new Set<string>()
    names.add(name)
    wanted.set(file, names)
  }
  graph.forEachNode((id) => {
    if (!id.startsWith(prefix)) return
    const rest = id.slice(prefix.length)
    const hash = rest.indexOf('#')
    if (hash < 0) return
    const names = wanted.get(rest.slice(0, hash))
    if (names?.has(baseSymbolName(rest.slice(hash + 1)))) out.add(id)
  })
  return out
}

/**
 * One advisory-named function split into its package directory inside the module and
 * its qualname there, or null when it isn't in the module. The module path is matched
 * as a prefix, since it may itself hold dots after its last slash (`gopkg.in/yaml.v3`).
 */
export function splitAdvisorySymbol(modulePath: string, full: string): { dir: string; qualname: string } | null {
  if (full.startsWith(`${modulePath}.`)) {
    const qualname = full.slice(modulePath.length + 1)
    return qualname ? { dir: '', qualname } : null
  }
  if (!full.startsWith(`${modulePath}/`)) return null
  const rest = full.slice(modulePath.length + 1)
  const slash = rest.lastIndexOf('/')
  const dot = rest.indexOf('.', slash + 1)
  if (dot < 0 || dot === rest.length - 1) return null
  return { dir: rest.slice(0, dot), qualname: rest.slice(dot + 1) }
}

/**
 * The functions an advisory names for this package (OSV `ecosystem_specific.imports`,
 * published for Go by vuln.go.dev), as this installed version's SymbolNodes. Each name
 * is `<import path>.<symbol>`, the symbol a function (`Parse`) or a method
 * (`Reader.Read`). The import path picks the package directory inside the module and
 * the symbol its qualname there, so nothing is matched by base name alone. When an
 * advisory names functions, they are the targets (ADR-290 decision 5): they are the
 * advisory's own statement of the vulnerable code, so the fix diff is not consulted.
 */
export function advisorySymbolTargets(graph: NeatGraph, dep: DependencyNode, symbols: readonly string[]): Set<string> {
  const wanted = new Map<string, Set<string>>()
  for (const full of symbols) {
    const split = splitAdvisorySymbol(dep.name, full)
    if (!split) continue
    const names = wanted.get(split.dir) ?? new Set<string>()
    names.add(split.qualname)
    wanted.set(split.dir, names)
  }
  const out = new Set<string>()
  if (wanted.size === 0 || !graph.hasNode(dep.id)) return out
  graph.forEachOutNeighbor(dep.id, (id, attrs) => {
    const n = attrs as { type?: string; relPath?: string; qualname?: string }
    if (n.type !== NodeType.SymbolNode || !n.relPath || !n.qualname) return
    const slash = n.relPath.lastIndexOf('/')
    const dir = slash < 0 ? '' : n.relPath.slice(0, slash)
    if (wanted.get(dir)?.has(n.qualname)) out.add(id)
  })
  return out
}
