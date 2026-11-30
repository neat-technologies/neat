import Parser from 'tree-sitter'
import type { DependencyNode, GraphEdge, SymbolKind, SymbolNode } from '@neat.is/types'
import {
  EdgeType,
  Provenance,
  confidenceForExtracted,
  extractedEdgeId,
  fileId,
  symbolId,
} from '@neat.is/types'
import { SYMBOL_GRAMMAR_BY_EXT, collectSymbolDefsForExt, disambiguate, parseSource } from '../symbols.js'
import { snippet } from '../calls/shared.js'
import { functionScopeNames } from './python-scope.js'

// First-party Python calls into a package's symbols (dependency-inventory.md §5),
// the Python sibling of calls-into.ts. A call resolves when its callee is a name
// the file imported from the package and the package has a symbol of that name in
// the module the import named: `load(...)` after `from yaml import load`,
// `yaml.safe_load(...)` after `import yaml`, `m.render(...)` after `import
// jinja2.sandbox as m`. A method on a value a call returned, a dynamic import, and
// `getattr` stay unresolved, the same floor the JS path keeps.
//
// Resolution is by import name, not package name: a distribution's import root
// (`yaml` for PyYAML, `PIL` for Pillow) is the scope key, so the specifier the
// code writes lines up with the symbols NEAT loaded.

const callableKinds: SymbolKind[] = ['function', 'method', 'class', 'constructor']

// A Python dependency's module table, for resolving a first-party call into it:
// full module path (`yaml`, `yaml.loader`) to the callable symbols that module
// defines, keyed by qualname. Built from the located package's minted SymbolNodes.
export interface PythonPackageScope {
  dep: DependencyNode
  modules: Map<string, Map<string, { sid: string; kind: SymbolKind }>>
}

// What a local name was bound to by an import of a package.
interface PyBinding {
  // The distribution's import root, e.g. `yaml` — the scope key.
  topLevel: string
  // The module the name points into. For `import yaml` it is `yaml`; for
  // `import yaml.loader as m` it is `yaml.loader`; for `from yaml import load`
  // it is `yaml` (and `name` is `load`).
  modulePath: string
  // `module`: the name is a module (import x, import x.y as m). A member access
  //   on it is `module.symbol`, or a deeper submodule then a symbol.
  // `name`: a specific imported name (from x import y). `name` is that symbol;
  //   a `y.attr()` is either a submodule symbol or an attribute of the name.
  kind: 'module' | 'name'
  name?: string
}

let pyParser: Parser | null = null
// The shared tree-sitter-python parser for the dependency calls-into walk. The
// symbol grammar map carries Python; symbolEdgeParserFor (symbol-edges.ts) is the
// JS/TS map and returns null for `.py`, so this parser is separate.
export function pythonParser(): Parser {
  if (!pyParser) {
    pyParser = new Parser()
    pyParser.setLanguage(SYMBOL_GRAMMAR_BY_EXT['.py'])
  }
  return pyParser
}

// `pkg/__init__.py` → `pkg`, `pkg/mod.py` → `pkg.mod`, `six.py` → `six`.
// A non-Python file (a bundled `.so`, data) has no module path.
function modulePathOf(relPath: string): string | null {
  if (!relPath.endsWith('.py')) return null
  const segs = relPath.slice(0, -3).split('/')
  if (segs[segs.length - 1] === '__init__') segs.pop()
  return segs.length ? segs.join('.') : null
}

// The absolute package module a `from <level><dotted> import …` in `initRelPath`
// names. `from .core import x` in `pkg/__init__.py` resolves against `pkg`.
function reExportModule(level: number, dotted: string, initRelPath: string): string | null {
  if (level === 0) return dotted || null
  const pkg = modulePathOf(initRelPath)
  let segs = pkg ? pkg.split('.') : []
  const up = level - 1
  if (up > segs.length) return null
  if (up > 0) segs = segs.slice(0, segs.length - up)
  const tail = dotted ? dotted.split('.') : []
  const joined = [...segs, ...tail].join('.')
  return joined || null
}

// The names a package `__init__` re-exports from its own submodules, one level:
// `from .core import entry [as e]` -> { local, targetModule: 'pkg.core', name }.
function packageReExports(root: Parser.SyntaxNode, initRelPath: string): Array<{ local: string; targetModule: string; name: string }> {
  const out: Array<{ local: string; targetModule: string; name: string }> = []
  const visit = (node: Parser.SyntaxNode): void => {
    if (node.type === 'import_from_statement') {
      let dotted = ''
      let level = 0
      let pastImport = false
      const items: { name: string; local: string }[] = []
      for (let i = 0; i < node.childCount; i++) {
        const c = node.child(i)
        if (!c) continue
        if (c.type === 'relative_import') {
          for (let j = 0; j < c.childCount; j++) {
            const rc = c.child(j)
            if (rc?.type === 'import_prefix') {
              for (let k = 0; k < rc.childCount; k++) if (rc.child(k)?.type === '.') level++
            } else if (rc?.type === 'dotted_name') dotted = rc.text
          }
          continue
        }
        if (!pastImport) {
          if (c.type === 'import') pastImport = true
          else if (c.type === 'dotted_name') dotted = c.text
          continue
        }
        if (c.type === 'dotted_name' || c.type === 'identifier') items.push({ name: c.text, local: c.text })
        else if (c.type === 'aliased_import') {
          const nm = c.childForFieldName('name')
          const al = c.childForFieldName('alias')
          if (nm && al) items.push({ name: nm.text, local: al.text })
        }
      }
      const target = reExportModule(level, dotted, initRelPath)
      if (target) for (const it of items) out.push({ local: it.local, targetModule: target, name: it.name })
      return
    }
    for (const c of node.namedChildren) visit(c)
  }
  visit(root)
  return out
}

/**
 * The module table and import roots for one PyPI dependency, from the SymbolNodes
 * extract.ts minted for its installed source. One scope covers every module the
 * distribution ships, and it is registered under each of its import roots. One
 * level of `__init__` re-export is followed, so `pkg.entry` resolves when
 * `pkg/__init__.py` does `from .core import entry` (the requests / jinja2 shape).
 */
export function pythonPackageScope(
  dep: DependencyNode,
  nodes: SymbolNode[],
  files: ReadonlyMap<string, string> = new Map(),
): { scope: PythonPackageScope; topLevels: string[] } {
  const modules = new Map<string, Map<string, { sid: string; kind: SymbolKind }>>()
  const topLevels = new Set<string>()
  for (const node of nodes) {
    const module = modulePathOf(node.relPath)
    if (module === null) continue
    topLevels.add(module.split('.')[0]!)
    if (!callableKinds.includes(node.kind)) continue
    let syms = modules.get(module)
    if (!syms) {
      syms = new Map()
      modules.set(module, syms)
    }
    // A same-named sibling can't be told apart at a call site, so the first
    // definition stands; it never invents a target the call didn't name.
    if (!syms.has(node.qualname)) syms.set(node.qualname, { sid: node.id, kind: node.kind })
  }

  // Follow one level of re-export from each package `__init__`.
  for (const [relPath, source] of files) {
    if (!relPath.endsWith('/__init__.py') && relPath !== '__init__.py') continue
    const pkgModule = modulePathOf(relPath)
    if (pkgModule === null) continue
    let root: Parser.SyntaxNode
    try {
      root = parseSource(pythonParser(), source).rootNode
    } catch {
      continue
    }
    for (const { local, targetModule, name } of packageReExports(root, relPath)) {
      const sym = modules.get(targetModule)?.get(name)
      if (!sym) continue
      let syms = modules.get(pkgModule)
      if (!syms) {
        syms = new Map()
        modules.set(pkgModule, syms)
      }
      if (!syms.has(local)) syms.set(local, sym)
    }
  }

  return { scope: { dep, modules }, topLevels: [...topLevels].sort() }
}

// The longest module prefix of `full` that the scope knows, and the rest as the
// qualname. The qualname is never empty: a bare module call resolves to a symbol
// in its parent, and a module is not itself callable.
function splitModuleQual(full: string, scope: PythonPackageScope): { module: string; qualname: string } | null {
  const parts = full.split('.')
  for (let i = parts.length - 1; i >= 1; i--) {
    const module = parts.slice(0, i).join('.')
    if (scope.modules.has(module)) return { module, qualname: parts.slice(i).join('.') }
  }
  return null
}

// The dependency symbol a bound name plus a member chain resolves to, or null.
// Both binding kinds reduce to one dotted path through the scope's modules: a
// `module` binding extends its module with the member chain, a `name` binding
// extends its module with the imported name and then the chain (so a submodule
// and a classmethod on an imported class are the same lookup).
function resolveCall(binding: PyBinding, members: string[], scope: PythonPackageScope): string | null {
  const base = binding.kind === 'name' ? [binding.modulePath, binding.name!] : [binding.modulePath]
  const split = splitModuleQual([...base, ...members].join('.'), scope)
  if (!split) return null
  const hit = scope.modules.get(split.module)?.get(split.qualname)
  return hit && callableKinds.includes(hit.kind) ? hit.sid : null
}

// The imports of `root` that bind a name into one of the packages in `scopes`.
export function collectPythonPackageBindings(root: Parser.SyntaxNode): Map<string, PyBinding> {
  const out = new Map<string, PyBinding>()

  const bindImport = (node: Parser.SyntaxNode): void => {
    for (const child of node.namedChildren) {
      if (child.type === 'dotted_name') {
        // `import a.b.c` binds the top name `a`; the submodule is reached by
        // attribute access on it.
        const top = child.text.split('.')[0]!
        out.set(top, { topLevel: top, modulePath: top, kind: 'module' })
      } else if (child.type === 'aliased_import') {
        const name = child.childForFieldName('name')
        const alias = child.childForFieldName('alias')
        if (!name) continue
        const modulePath = name.text
        const top = modulePath.split('.')[0]!
        // `import a.b as z` binds z to module a.b; `import a as z` binds z to a.
        out.set(alias?.text ?? top, { topLevel: top, modulePath, kind: 'module' })
      }
    }
  }

  const bindFrom = (node: Parser.SyntaxNode): void => {
    let modulePath = ''
    let relative = false
    let pastImport = false
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i)
      if (!child) continue
      if (child.type === 'relative_import') {
        relative = true
        continue
      }
      if (!pastImport) {
        if (child.type === 'import') pastImport = true
        else if (child.type === 'dotted_name') modulePath = child.text
        continue
      }
      // Past `import`: the imported names.
      const add = (nameNode: Parser.SyntaxNode | null, aliasNode: Parser.SyntaxNode | null) => {
        if (!nameNode) return
        const name = nameNode.text
        const top = modulePath.split('.')[0]!
        out.set(aliasNode?.text ?? name, { topLevel: top, modulePath, kind: 'name', name })
      }
      if (child.type === 'dotted_name' || child.type === 'identifier') add(child, null)
      else if (child.type === 'aliased_import') add(child.childForFieldName('name'), child.childForFieldName('alias'))
    }
    // Relative imports (`from . import x`) are intra-package, never first-party
    // into a dependency.
    if (relative || !modulePath) return
  }

  const visit = (node: Parser.SyntaxNode): void => {
    if (node.type === 'import_statement') {
      bindImport(node)
      return
    }
    if (node.type === 'import_from_statement') {
      bindFrom(node)
      return
    }
    for (const c of node.namedChildren) visit(c)
  }
  visit(root)
  return out
}

// The base identifier and attribute chain of a callee: `yaml.safe_load` →
// { local: 'yaml', members: ['safe_load'] }, `load` → { local: 'load', members: [] }.
// Null when the base isn't a bare name (a call result, a subscript, `self`).
function flattenCallee(callee: Parser.SyntaxNode): { local: string; members: string[] } | null {
  if (callee.type === 'identifier') return { local: callee.text, members: [] }
  const members: string[] = []
  let cur: Parser.SyntaxNode = callee
  while (cur.type === 'attribute') {
    const attr = cur.childForFieldName('attribute')
    const obj = cur.childForFieldName('object')
    if (!attr || !obj || attr.type !== 'identifier') return null
    members.unshift(attr.text)
    cur = obj
  }
  return cur.type === 'identifier' ? { local: cur.text, members } : null
}

/**
 * The CALLS edges from one first-party Python file into the packages in `scopes`
 * (keyed by import root). Pure over its inputs. The caller is the innermost
 * first-party symbol around the call, or the file itself for a module-level call,
 * which runs on import.
 */
export function pythonCallsIntoPackages(
  root: Parser.SyntaxNode,
  service: string,
  relPath: string,
  content: string,
  scopes: Map<string, PythonPackageScope>,
): GraphEdge[] {
  const bindings = collectPythonPackageBindings(root)
  for (const [local, b] of [...bindings]) if (!scopes.has(b.topLevel)) bindings.delete(local)
  if (bindings.size === 0) return []

  const defs = disambiguate(collectSymbolDefsForExt('.py', root))
  const callerAt = (line: number): string => {
    let best: (typeof defs)[number] | null = null
    for (const d of defs) {
      if (line < d.def.startLine || line > d.def.endLine) continue
      if (!best || d.def.endLine - d.def.startLine < best.def.endLine - best.def.startLine) best = d
    }
    return best ? symbolId(service, relPath, best.def.qualname, best.disambiguator) : fileId(service, relPath)
  }

  const edges: GraphEdge[] = []
  const seen = new Set<string>()
  const emit = (source: string, target: string, line: number, specifier: string) => {
    const id = extractedEdgeId(source, target, EdgeType.CALLS)
    if (seen.has(id)) return
    seen.add(id)
    edges.push({
      id,
      source,
      target,
      type: EdgeType.CALLS,
      provenance: Provenance.EXTRACTED,
      confidence: confidenceForExtracted('structural'),
      evidence: { file: relPath, line, snippet: snippet(content, line), specifier },
    })
  }

  // A call resolves only when its base name is not rebound by an enclosing
  // function. A parameter or local that shadows an imported name makes the call
  // name the local, not the package, so resolving it would be a guess (#1798
  // review). `shadowed` is the union of every enclosing function's bound names.
  const walk = (node: Parser.SyntaxNode, shadowed: ReadonlySet<string>): void => {
    let childScope = shadowed
    if (node.type === 'function_definition' || node.type === 'lambda') {
      const own = functionScopeNames(node)
      if (own.size > 0) {
        const merged = new Set(shadowed)
        for (const n of own) merged.add(n)
        childScope = merged
      }
    }
    if (node.type === 'call') {
      const callee = node.childForFieldName('function')
      const flat = callee ? flattenCallee(callee) : null
      const b = flat && !shadowed.has(flat.local) ? bindings.get(flat.local) : undefined
      if (flat && b) {
        const target = resolveCall(b, flat.members, scopes.get(b.topLevel)!)
        if (target) {
          const line = node.startPosition.row + 1
          emit(callerAt(line), target, line, b.modulePath)
        }
      }
    }
    for (const c of node.namedChildren) walk(c, childScope)
  }
  walk(root, new Set())
  return edges
}

/** Build a tree and run the Python calls-into walk. Convenience for the writer. */
export function pythonCallsIntoPackagesFromSource(
  service: string,
  relPath: string,
  content: string,
  scopes: Map<string, PythonPackageScope>,
): GraphEdge[] {
  return pythonCallsIntoPackages(parseSource(pythonParser(), content).rootNode, service, relPath, content, scopes)
}
