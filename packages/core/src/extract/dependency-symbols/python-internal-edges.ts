import path from 'node:path'
import type Parser from 'tree-sitter'
import type { GraphEdge, SymbolKind } from '@neat.is/types'
import { EdgeType, Provenance, confidenceForExtracted, extractedEdgeId } from '@neat.is/types'
import { collectSymbolDefsForExt, disambiguate } from '../symbols.js'
import { snippet } from '../calls/shared.js'
import type { SymbolEdgeContext } from '../symbol-edges.js'
import { functionScopeNames, moduleLevelDefLines } from './python-scope.js'

// A Python package's own CALLS edges among its symbols (dependency-inventory.md
// §5), the Python sibling of symbol-edges.ts symbolEdgesOfFile. It joins a
// package's call graph so reachPath can walk from the function an app calls on to
// the function a fix changed, when both are module-level functions.
//
// Function-level only, the same confident-or-nothing discipline as the JS path
// (ADR-158 §3): a bare call `fn()` resolves to a same-file module-level function
// or one imported `from .mod import fn`, and `mod.fn()` resolves when `mod` is an
// imported module. A method or selector call on a value or `self` stays
// unresolved, since its target needs the receiver's type (method and MRO
// resolution is out). A chain that dispatches through methods is therefore not
// connected, and the security card's limits line already says a path that ends in
// an unresolved method call is not proof the code is unreachable.

const callableKinds: SymbolKind[] = ['function', 'method', 'class', 'constructor']

// The absolute (package-rooted) module path of a possibly-relative import written
// in `fromRelPath`. `yaml/__init__.py` and `yaml/scanner.py` both sit in package
// `yaml`, so a `from .` in either resolves against `yaml`.
function absModulePath(level: number, dotted: string, fromRelPath: string): string | null {
  if (level === 0) return dotted || null
  const dir = path.posix.dirname(fromRelPath)
  let segs = dir === '.' ? [] : dir.split('/')
  const up = level - 1
  if (up > segs.length) return null
  if (up > 0) segs = segs.slice(0, segs.length - up)
  const tail = dotted ? dotted.split('.') : []
  const joined = [...segs, ...tail].join('.')
  return joined || null
}

// The package file a module path names: `yaml.scanner` → `yaml/scanner.py`, a
// package → its `__init__.py`. Null when the package ships no such module.
function moduleFile(paths: ReadonlySet<string>, absModule: string | null): string | null {
  if (!absModule) return null
  const base = absModule.split('.').join('/')
  if (paths.has(`${base}.py`)) return `${base}.py`
  if (paths.has(`${base}/__init__.py`)) return `${base}/__init__.py`
  return null
}

interface NameBinding {
  targetRelPath: string
  importedName: string
}

// The intra-package imports of one file: a name bound to a function imported from
// a sibling module, and a local bound to a sibling module itself. Bindings that
// leave the package (a third-party or stdlib import) resolve to no file and are
// dropped, so only the package's own call graph is built.
function collectIntraPackageBindings(
  root: Parser.SyntaxNode,
  relPath: string,
  paths: ReadonlySet<string>,
): { names: Map<string, NameBinding>; modules: Map<string, string> } {
  const names = new Map<string, NameBinding>()
  const modules = new Map<string, string>()

  const visit = (node: Parser.SyntaxNode): void => {
    if (node.type === 'import_statement') {
      for (const child of node.namedChildren) {
        // `import a.b as m` binds m to module a.b; a bare `import a.b` binds the
        // top name and needs a two-level attribute to use, left unresolved.
        if (child.type === 'aliased_import') {
          const name = child.childForFieldName('name')
          const alias = child.childForFieldName('alias')
          if (!name || !alias) continue
          const file = moduleFile(paths, name.text)
          if (file) modules.set(alias.text, file)
        }
      }
      return
    }
    if (node.type === 'import_from_statement') {
      let dotted = ''
      let level = 0
      let pastImport = false
      const items: { name: string; local: string }[] = []
      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i)
        if (!child) continue
        if (child.type === 'relative_import') {
          for (let j = 0; j < child.childCount; j++) {
            const rc = child.child(j)
            if (rc?.type === 'import_prefix') {
              for (let k = 0; k < rc.childCount; k++) if (rc.child(k)?.type === '.') level++
            } else if (rc?.type === 'dotted_name') dotted = rc.text
          }
          continue
        }
        if (!pastImport) {
          if (child.type === 'import') pastImport = true
          else if (child.type === 'dotted_name') dotted = child.text
          continue
        }
        if (child.type === 'dotted_name' || child.type === 'identifier') items.push({ name: child.text, local: child.text })
        else if (child.type === 'aliased_import') {
          const name = child.childForFieldName('name')
          const alias = child.childForFieldName('alias')
          if (name && alias) items.push({ name: name.text, local: alias.text })
        }
      }
      const abs = absModulePath(level, dotted, relPath)
      const fromFile = moduleFile(paths, abs)
      for (const { name, local } of items) {
        // `from .mod import fn`: fn is a name in mod.
        if (fromFile) names.set(local, { targetRelPath: fromFile, importedName: name })
        // `from . import sub` / `from pkg import sub`: sub may be a submodule.
        const subFile = moduleFile(paths, abs ? `${abs}.${name}` : absModulePath(level, name, relPath))
        if (subFile) modules.set(local, subFile)
      }
      return
    }
    for (const c of node.namedChildren) visit(c)
  }
  visit(root)
  return { names, modules }
}

interface LocalSymbol {
  sid: string
  qualname: string
  kind: SymbolKind
  startLine: number
  endLine: number
}

/**
 * The confident package-internal CALLS edges of one Python file. Pure over `ctx`
 * (its ids and kinds) and the package's file set `paths`; nothing is read or
 * written. Edges come in walk order, deduplicated by id upstream.
 */
export function pythonSymbolEdgesOfFile(
  root: Parser.SyntaxNode,
  relPath: string,
  content: string,
  ctx: Pick<SymbolEdgeContext, 'idFor' | 'kindOf'>,
  paths: ReadonlySet<string>,
): GraphEdge[] {
  const disambiguated = disambiguate(collectSymbolDefsForExt('.py', root))
  const locals: LocalSymbol[] = disambiguated.map(({ def, disambiguator }) => ({
    sid: ctx.idFor(relPath, def.qualname, disambiguator),
    qualname: def.qualname,
    kind: def.kind,
    startLine: def.startLine,
    endLine: def.endLine,
  }))
  if (locals.length === 0) return []

  // A bare `fn()` resolves to a module-level function or class, and only when the
  // file has exactly one at module scope by that name. A def nested in a function
  // is scoped away: it neither resolves a bare call nor blocks a module-level name
  // that shares its spelling (#1798 review).
  const moduleLevel = moduleLevelDefLines(root)
  const byBareName = new Map<string, LocalSymbol[]>()
  for (const l of locals) {
    if (l.qualname.includes('.') || !moduleLevel.has(l.startLine)) continue
    const arr = byBareName.get(l.qualname) ?? []
    arr.push(l)
    byBareName.set(l.qualname, arr)
  }
  const uniqueByBareName = new Map<string, LocalSymbol>()
  for (const [name, arr] of byBareName) if (arr.length === 1) uniqueByBareName.set(name, arr[0]!)

  const { names, modules } = collectIntraPackageBindings(root, relPath, paths)

  const enclosingSymbol = (line: number): LocalSymbol | null => {
    let best: LocalSymbol | null = null
    for (const l of locals) {
      if (line < l.startLine || line > l.endLine) continue
      if (!best || l.endLine - l.startLine < best.endLine - best.startLine) best = l
    }
    return best
  }

  const callableSid = (sid: string): string | null => (callableKinds.includes(ctx.kindOf(sid) as SymbolKind) ? sid : null)

  // `fn()`: a same-file unique bare function, else a function imported by name.
  const resolveBare = (name: string): string | null => {
    const local = uniqueByBareName.get(name)
    if (local) return callableKinds.includes(local.kind) ? local.sid : null
    const imp = names.get(name)
    return imp ? callableSid(ctx.idFor(imp.targetRelPath, imp.importedName)) : null
  }
  // `mod.fn()`: a function in an imported module.
  const resolveModuleMember = (local: string, member: string): string | null => {
    const file = modules.get(local)
    return file ? callableSid(ctx.idFor(file, member)) : null
  }

  const edges: GraphEdge[] = []
  const seen = new Set<string>()
  const emit = (source: string, target: string, line: number) => {
    const id = extractedEdgeId(source, target, EdgeType.CALLS)
    if (seen.has(id) || source === target) return
    seen.add(id)
    edges.push({
      id,
      source,
      target,
      type: EdgeType.CALLS,
      provenance: Provenance.EXTRACTED,
      confidence: confidenceForExtracted('structural'),
      evidence: { file: relPath, line, snippet: snippet(content, line) },
    })
  }

  // A call resolves only when its name is not rebound by an enclosing function.
  // A parameter or local that shadows a module-level or imported name makes the
  // call name the local, so resolving it to a package symbol would be a guess
  // (#1798 review). `shadowed` is the union of every enclosing function's own
  // bound names.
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
      let target: string | null = null
      if (callee?.type === 'identifier') {
        if (!shadowed.has(callee.text)) target = resolveBare(callee.text)
      } else if (callee?.type === 'attribute') {
        const object = callee.childForFieldName('object')
        const attr = callee.childForFieldName('attribute')
        // Only `module.fn()`. `obj.fn()` / `self.fn()` are method dispatch on a
        // value and stay unresolved, and a shadowed module name is not resolved.
        if (object?.type === 'identifier' && attr?.type === 'identifier' && !shadowed.has(object.text)) {
          target = resolveModuleMember(object.text, attr.text)
        }
      }
      if (target) {
        const line = node.startPosition.row + 1
        const caller = enclosingSymbol(line)
        if (caller) emit(caller.sid, target, line)
      }
    }
    for (const c of node.namedChildren) walk(c, childScope)
  }
  walk(root, new Set())
  return edges
}
