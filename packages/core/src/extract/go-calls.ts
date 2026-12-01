import path from 'node:path'
import type Parser from 'tree-sitter'
import type { GraphEdge, SymbolKind } from '@neat.is/types'
import { EdgeType, Provenance, calleeEdgeId, confidenceForExtracted, extractedEdgeId } from '@neat.is/types'
import { collectGoSymbolDefs, disambiguate } from './symbols.js'
import { snippet } from './calls/shared.js'

// Go call resolution at symbol grain (ADR-290 decision 4, static-extraction.md), shared
// by first-party code (go-symbol-edges.ts), a Go module's own code (package-internal
// edges) and first-party calls into a module (calls-into). The never-guess bar holds
// throughout: a call becomes a CALLS edge only when its callee resolves to exactly one
// symbol from what the code itself declares.
//
// - `f()`: a function of the same package, in this file or another, unless `f` is
//   declared as a local of the enclosing function (a local shadows it).
// - `pkg.F()`: `pkg` is an import binding of this file, not shadowed by a local, and
//   `F` is an exported function of that package: one in the same module, or one the
//   caller can resolve outside it (a located dependency).
// - `x.M()`: only when `x`'s struct type is declared in the same package and `M` is
//   declared on it. `x` is the method's own receiver, or a local bound once, to a
//   composite literal of that struct (`x := T{}`, `x := &T{}`). Anything else (an
//   interface, a promoted method of an embedded field, a function value, a value of
//   any other type) stays unresolved.

export interface GoSymbolRef {
  sid: string
  qualname: string
  kind: SymbolKind
  startLine: number
  endLine: number
}

interface GoPackage {
  // The `package` clause name the directory's files declare.
  name: string | null
  // Function name -> ids. More than one (build-tagged twins) never resolves.
  funcs: Map<string, string[]>
  // `Type.method` -> ids.
  methods: Map<string, string[]>
  structs: Set<string>
}

export interface GoFileInput {
  relPath: string
  content: string
  root: Parser.SyntaxNode
}

export interface GoModuleIndex {
  modulePath: string | null
  packages: Map<string, GoPackage>
  symbols: Map<string, GoSymbolRef[]>
}

// Resolves `pkg.F` for an import outside this module: to a symbol id, to a node that
// holds no symbols plus the callee it names (the Go stdlib, ADR-290 decision 6), or null.
export type ExternalTarget = string | { target: string; callee: string }
export type ExternalResolver = (importPath: string, name: string) => ExternalTarget | null

export function goPackageDir(relPath: string): string {
  const dir = path.posix.dirname(relPath)
  return dir === '.' ? '' : dir
}

/** Index a module's (or a service's) Go files: per-package functions, methods and struct types. */
export function buildGoModuleIndex(
  modulePath: string | null,
  files: readonly GoFileInput[],
  idFor: (relPath: string, qualname: string, disambiguator?: number) => string,
): GoModuleIndex {
  const packages = new Map<string, GoPackage>()
  const symbols = new Map<string, GoSymbolRef[]>()
  for (const f of files) {
    const dir = goPackageDir(f.relPath)
    let pkg = packages.get(dir)
    if (!pkg) {
      pkg = { name: null, funcs: new Map(), methods: new Map(), structs: new Set() }
      packages.set(dir, pkg)
    }
    const clause = f.root.namedChildren.find((n) => n.type === 'package_clause')
    const name = clause?.namedChildren.find((n) => n.type === 'package_identifier')?.text ?? null
    if (name && !name.endsWith('_test')) pkg.name ??= name
    const refs: GoSymbolRef[] = []
    for (const { def, disambiguator } of disambiguate(collectGoSymbolDefs(f.root))) {
      const sid = idFor(f.relPath, def.qualname, disambiguator)
      refs.push({ sid, qualname: def.qualname, kind: def.kind, startLine: def.startLine, endLine: def.endLine })
      const table = def.kind === 'method' ? pkg.methods : pkg.funcs
      if (def.kind === 'method' && !def.qualname.includes('.')) continue
      table.set(def.qualname, [...(table.get(def.qualname) ?? []), sid])
    }
    symbols.set(f.relPath, refs)
    for (const spec of f.root.descendantsOfType('type_spec')) {
      const n = spec.childForFieldName('name')
      // Package-level struct types only: a type declared inside a function is local to it.
      if (n && spec.childForFieldName('type')?.type === 'struct_type' && spec.parent?.type === 'type_declaration' && spec.parent.parent?.type === 'source_file') {
        pkg.structs.add(n.text)
      }
    }
  }
  return { modulePath, packages, symbols }
}

function only(ids: string[] | undefined): string | null {
  return ids && ids.length === 1 ? ids[0]! : null
}

function isExported(name: string): boolean {
  return /^\p{Lu}/u.test(name)
}

// The directory of an import path inside this module, or null when it is outside.
function internalDir(index: GoModuleIndex, importPath: string): string | null {
  const mod = index.modulePath
  if (!mod) return null
  if (importPath === mod) return ''
  return importPath.startsWith(`${mod}/`) ? importPath.slice(mod.length + 1) : null
}

interface Binding {
  importPath: string
}

// A file's import bindings: local name -> import path. The default name is the target
// package's own `package` clause when it is in this module, else the path's last
// element without a `.vN` suffix. A name bound twice resolves nothing.
function importBindings(root: Parser.SyntaxNode, index: GoModuleIndex): Map<string, Binding> {
  const seen = new Map<string, Binding | null>()
  for (const decl of root.namedChildren.filter((n) => n.type === 'import_declaration')) {
    for (const spec of decl.descendantsOfType('import_spec')) {
      const p = spec.childForFieldName('path')
      if (!p) continue
      const importPath = p.text.slice(1, -1)
      const alias = spec.childForFieldName('name')?.text
      if (alias === '_' || alias === '.') continue
      const dir = internalDir(index, importPath)
      const name = alias ?? (dir !== null ? index.packages.get(dir)?.name : null) ?? defaultPackageName(importPath)
      seen.set(name, seen.has(name) ? null : { importPath })
    }
  }
  const out = new Map<string, Binding>()
  for (const [k, v] of seen) if (v) out.set(k, v)
  return out
}

// The name an import path binds by default: its last element, without a `.vN` suffix,
// and the element before a `/vN` major-version suffix (`math/rand/v2` binds `rand`).
// A name that isn't a Go identifier (`go-redis`) never matches a call, so it binds nothing.
function defaultPackageName(importPath: string): string {
  const parts = importPath.split('/')
  const last = parts.at(-1)!
  const base = /^v\d+$/.test(last) && parts.length > 1 ? parts.at(-2)! : last
  return base.replace(/\.v\d+$/, '')
}

const DECL_PARENTS = new Set(['parameter_declaration', 'variadic_parameter_declaration', 'var_spec', 'const_spec', 'range_clause', 'short_var_declaration', 'type_switch_statement'])

// Every name the function declares locally, with how many times, and the names bound
// once to a same-package struct literal (`x := T{}`, `x := &T{}`).
function localsOf(fn: Parser.SyntaxNode, structs: ReadonlySet<string>): { declared: Map<string, number>; literalType: Map<string, string> } {
  const declared = new Map<string, number>()
  const literalType = new Map<string, string>()
  const add = (name: string) => declared.set(name, (declared.get(name) ?? 0) + 1)
  const visit = (n: Parser.SyntaxNode): void => {
    if (DECL_PARENTS.has(n.type)) {
      const left = n.type === 'short_var_declaration' || n.type === 'range_clause' ? n.childForFieldName('left') : n.type === 'type_switch_statement' ? n.childForFieldName('alias') : n
      const names =
        n.type === 'short_var_declaration' || n.type === 'range_clause' || n.type === 'type_switch_statement'
          ? (left?.type === 'expression_list' ? left.namedChildren : left ? [left] : []).filter((x) => x.type === 'identifier')
          : n.childrenForFieldName('name').filter((x) => x.type === 'identifier')
      for (const id of names) add(id.text)
      if (n.type === 'short_var_declaration') {
        const lhs = left?.type === 'expression_list' ? left.namedChildren : left ? [left] : []
        const right = n.childForFieldName('right')
        const rhs = right?.type === 'expression_list' ? right.namedChildren : right ? [right] : []
        if (lhs.length === 1 && rhs.length === 1 && lhs[0]!.type === 'identifier') {
          let v = rhs[0]!
          if (v.type === 'unary_expression' && v.childForFieldName('operator')?.text === '&') v = v.childForFieldName('operand') ?? v
          const t = v.type === 'composite_literal' ? v.childForFieldName('type') : null
          if (t?.type === 'type_identifier' && structs.has(t.text)) literalType.set(lhs[0]!.text, t.text)
        }
      }
    }
    for (const c of n.namedChildren) visit(c)
  }
  visit(fn)
  return { declared, literalType }
}

function receiverOf(fn: Parser.SyntaxNode): { name: string; type: string } | null {
  if (fn.type !== 'method_declaration') return null
  const param = fn.childForFieldName('receiver')?.namedChildren.find((n) => n.type === 'parameter_declaration')
  const name = param?.childForFieldName('name')?.text
  let t = param?.childForFieldName('type')
  if (t?.type === 'pointer_type') t = t.namedChild(0)
  return name && t?.type === 'type_identifier' ? { name, type: t.text } : null
}

/** Resolve one call's callee to a symbol id, or null. */
function resolveCall(
  fnNode: Parser.SyntaxNode,
  enclosing: Parser.SyntaxNode,
  locals: ReturnType<typeof localsOf>,
  pkg: GoPackage,
  bindings: Map<string, Binding>,
  index: GoModuleIndex,
  external: ExternalResolver | undefined,
): ExternalTarget | null {
  if (fnNode.type === 'identifier') {
    if (locals.declared.has(fnNode.text)) return null
    return only(pkg.funcs.get(fnNode.text))
  }
  if (fnNode.type !== 'selector_expression') return null
  const operand = fnNode.childForFieldName('operand')
  const field = fnNode.childForFieldName('field')?.text
  if (operand?.type !== 'identifier' || !field) return null
  const x = operand.text
  const recv = receiverOf(enclosing)
  if (recv && recv.name === x) {
    // The method's own receiver; shadowed if redeclared inside.
    if ((locals.declared.get(x) ?? 0) > 1) return null
    return pkg.structs.has(recv.type) ? only(pkg.methods.get(`${recv.type}.${field}`)) : null
  }
  if (locals.declared.has(x)) {
    const t = locals.literalType.get(x)
    if (!t || locals.declared.get(x) !== 1) return null
    return only(pkg.methods.get(`${t}.${field}`))
  }
  const b = bindings.get(x)
  if (!b || !isExported(field)) return null
  const dir = internalDir(index, b.importPath)
  if (dir !== null) return only(index.packages.get(dir)?.funcs.get(field))
  return external ? external(b.importPath, field) : null
}

/**
 * The CALLS edges one Go file's calls resolve to. `external` resolves calls into packages
 * outside the index's module (first-party code calling a located dependency); without
 * it, only calls within the module resolve.
 */
export function goCallEdgesOfFile(file: GoFileInput, index: GoModuleIndex, external?: ExternalResolver): GraphEdge[] {
  const pkg = index.packages.get(goPackageDir(file.relPath))
  const locals = index.symbols.get(file.relPath) ?? []
  if (!pkg || locals.length === 0) return []
  const bindings = importBindings(file.root, index)
  const out = new Map<string, GraphEdge>()
  const decls = file.root.namedChildren.filter((n) => n.type === 'function_declaration' || n.type === 'method_declaration')
  for (const decl of decls) {
    const scope = localsOf(decl, pkg.structs)
    for (const call of decl.descendantsOfType('call_expression')) {
      const fnNode = call.childForFieldName('function')
      if (!fnNode) continue
      const resolved = resolveCall(fnNode, decl, scope, pkg, bindings, index, external)
      if (!resolved) continue
      const target = typeof resolved === 'string' ? resolved : resolved.target
      const callee = typeof resolved === 'string' ? undefined : resolved.callee
      const line = call.startPosition.row + 1
      // The innermost symbol whose span holds the call is the caller.
      let caller: GoSymbolRef | null = null
      for (const s of locals) {
        if (line < s.startLine || line > s.endLine) continue
        if (!caller || s.endLine - s.startLine < caller.endLine - caller.startLine) caller = s
      }
      if (!caller || caller.sid === target) continue
      const id = callee ? calleeEdgeId(caller.sid, target, callee) : extractedEdgeId(caller.sid, target, EdgeType.CALLS)
      if (out.has(id)) continue
      out.set(id, {
        ...(callee ? { callee } : {}),
        id,
        source: caller.sid,
        target,
        type: EdgeType.CALLS,
        provenance: Provenance.EXTRACTED,
        confidence: confidenceForExtracted('structural'),
        evidence: { file: file.relPath, line, snippet: snippet(file.content, line) },
      })
    }
  }
  return [...out.values()]
}
