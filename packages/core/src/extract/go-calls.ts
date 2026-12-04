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
//   declared anywhere in the enclosing function: a variable, a parameter, a type, a
//   type parameter, or a name a select case receives (a local shadows it).
// - `pkg.F()`: `pkg` is an import binding of this file, not shadowed by a local, and
//   `F` is an exported function of that package: one in the same module, or one the
//   caller can resolve outside it (a located dependency).
// - `x.M()`: only when `x`'s struct type is declared in the same package and `M` is
//   declared on it. `x` is the method's own receiver, or a local bound once, to a
//   composite literal of that struct (`x := T{}`, `x := &T{}`), and only after the
//   declaration inside the block that holds it. Anything else (an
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

// Imports outside this module: the `package` clause name an import path's package
// declares, when it can be known (null otherwise), and `pkg.F` to a symbol id, to a node
// that holds no symbols plus the callee it names (the Go stdlib, ADR-290 decision 6), or
// null.
export type ExternalTarget = string | { target: string; callee: string }
export interface ExternalResolver {
  packageName(importPath: string): string | null
  resolve(importPath: string, name: string): ExternalTarget | null
}

export function goPackageDir(relPath: string): string {
  const dir = path.posix.dirname(relPath)
  return dir === '.' ? '' : dir
}

type BuildExpr = { tag: string } | { not: BuildExpr } | { and: [BuildExpr, BuildExpr] } | { or: [BuildExpr, BuildExpr] }

// A `//go:build` expression: tags, `!`, `&&`, `||` and parentheses. Null when it
// doesn't parse, which counts as a file that may be built.
function parseGoBuild(src: string): BuildExpr | null {
  const toks = src.match(/&&|\|\||[!()]|[A-Za-z0-9_.]+|\S/g) ?? []
  let i = 0
  const or = (): BuildExpr | null => {
    let l = and()
    while (l && toks[i] === '||') {
      i++
      const r = and()
      l = r ? { or: [l, r] } : null
    }
    return l
  }
  const and = (): BuildExpr | null => {
    let l = unary()
    while (l && toks[i] === '&&') {
      i++
      const r = unary()
      l = r ? { and: [l, r] } : null
    }
    return l
  }
  const unary = (): BuildExpr | null => {
    const t = toks[i++]
    if (t === '!') {
      const x = unary()
      return x ? { not: x } : null
    }
    if (t === '(') {
      const x = or()
      return toks[i++] === ')' ? x : null
    }
    return t && /^[A-Za-z0-9_.]+$/.test(t) ? { tag: t } : null
  }
  const e = or()
  return e && i === toks.length ? e : null
}

// The older `// +build` lines: a space is OR, a comma AND, `!` negates, and the lines
// are ANDed together.
function parsePlusBuild(lines: readonly string[]): BuildExpr | null {
  const fold = (xs: BuildExpr[], op: 'and' | 'or'): BuildExpr | null =>
    xs.length === 0 ? null : xs.reduce((l, r) => (op === 'and' ? { and: [l, r] } : { or: [l, r] }))
  const perLine: BuildExpr[] = []
  for (const line of lines) {
    const options: BuildExpr[] = []
    for (const opt of line.split(/\s+/).filter(Boolean)) {
      const terms: BuildExpr[] = []
      for (const term of opt.split(',')) {
        const m = term.match(/^(!?)([A-Za-z0-9_.]+)$/)
        if (!m) return null
        terms.push(m[1] ? { not: { tag: m[2]! } } : { tag: m[2]! })
      }
      options.push(fold(terms, 'and')!)
    }
    const e = fold(options, 'or')
    if (!e) return null
    perLine.push(e)
  }
  return fold(perLine, 'and')
}

function tagsOf(e: BuildExpr, out: Set<string>): Set<string> {
  if ('tag' in e) out.add(e.tag)
  else if ('not' in e) tagsOf(e.not, out)
  else for (const x of 'and' in e ? e.and : e.or) tagsOf(x, out)
  return out
}

function evalBuild(e: BuildExpr, on: ReadonlySet<string>): boolean {
  if ('tag' in e) return on.has(e.tag)
  if ('not' in e) return !evalBuild(e.not, on)
  if ('and' in e) return evalBuild(e.and[0], on) && evalBuild(e.and[1], on)
  return evalBuild(e.or[0], on) || evalBuild(e.or[1], on)
}

/**
 * Whether a file's build constraint excludes it from every build: true only when the
 * constraint is false for every setting of its other tags with `ignore` unset, as in
 * `//go:build ignore` (the convention for generators kept beside a package) or
 * `ignore && linux`. `ignore || linux` builds on linux, so it counts. Such a file is
 * not part of the package: its `package` clause, its functions and its types say
 * nothing about what the package's importers call. Anything NEAT can't read counts as
 * built, which only ever drops an edge (a twin, or a package name in dispute).
 */
export function goBuildIgnored(content: string): boolean {
  let goBuild: string | null = null
  const plus: string[] = []
  for (const raw of content.split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    if (!line.startsWith('//')) break
    const gb = line.match(/^\/\/go:build\s+(.*)$/)
    if (gb) goBuild ??= gb[1]!
    const pb = line.match(/^\/\/\s*\+build\s+(.*)$/)
    if (pb) plus.push(pb[1]!)
  }
  const expr = goBuild !== null ? parseGoBuild(goBuild) : plus.length > 0 ? parsePlusBuild(plus) : null
  if (!expr) return false
  const tags = [...tagsOf(expr, new Set())].filter((t) => t !== 'ignore')
  // Past 12 free tags the check is not worth its cost; the file counts as built.
  if (tags.length > 12) return false
  for (let mask = 0; mask < 1 << tags.length; mask++) {
    if (evalBuild(expr, new Set(tags.filter((_t, k) => mask & (1 << k))))) return false
  }
  return true
}

/** Index a module's (or a service's) Go files: per-package functions, methods and struct types. */
export function buildGoModuleIndex(
  modulePath: string | null,
  files: readonly GoFileInput[],
  idFor: (relPath: string, qualname: string, disambiguator?: number) => string,
): GoModuleIndex {
  const packages = new Map<string, GoPackage>()
  const symbols = new Map<string, GoSymbolRef[]>()
  // Every package clause name a package's built files declare: one name binds, two
  // (a mismatch NEAT can't settle without the build) bind nothing.
  const names = new Map<GoPackage, Set<string>>()
  for (const f of files) {
    if (goBuildIgnored(f.content)) {
      symbols.set(f.relPath, [])
      continue
    }
    const dir = goPackageDir(f.relPath)
    let pkg = packages.get(dir)
    if (!pkg) {
      pkg = { name: null, funcs: new Map(), methods: new Map(), structs: new Set() }
      packages.set(dir, pkg)
    }
    const clause = f.root.namedChildren.find((n) => n.type === 'package_clause')
    const name = clause?.namedChildren.find((n) => n.type === 'package_identifier')?.text ?? null
    if (name && !name.endsWith('_test')) names.set(pkg, (names.get(pkg) ?? new Set()).add(name))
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
  for (const [pkg, set] of names) pkg.name = set.size === 1 ? [...set][0]! : null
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

// A file's import bindings: local name -> import path. The name is the alias, else the
// imported package's own `package` clause: from the index for a package in this module,
// from the external resolver for a located one. An import whose package can't be read
// binds nothing, since its name can differ from its path (`example.com/foo` may declare
// `package bar`). A name bound twice resolves nothing.
function importBindings(root: Parser.SyntaxNode, index: GoModuleIndex, external: ExternalResolver | undefined): Map<string, Binding> {
  const seen = new Map<string, Binding | null>()
  for (const decl of root.namedChildren.filter((n) => n.type === 'import_declaration')) {
    for (const spec of decl.descendantsOfType('import_spec')) {
      const p = spec.childForFieldName('path')
      if (!p) continue
      const importPath = p.text.slice(1, -1)
      const alias = spec.childForFieldName('name')?.text
      if (alias === '_' || alias === '.') continue
      const dir = internalDir(index, importPath)
      const name = alias ?? (dir !== null ? index.packages.get(dir)?.name : external?.packageName(importPath)) ?? null
      if (!name) continue
      seen.set(name, seen.has(name) ? null : { importPath })
    }
  }
  const out = new Map<string, Binding>()
  for (const [k, v] of seen) if (v) out.set(k, v)
  return out
}

// Every node kind that declares a local name: parameters (of the function, its
// type parameters, and any function literal inside), var/const/type declarations,
// `:=` in all its forms (statements, range clauses, select receive cases, type
// switches). Over-counting only ever drops an edge.
const DECL_PARENTS = new Set([
  'parameter_declaration',
  'variadic_parameter_declaration',
  'type_parameter_declaration',
  'var_spec',
  'const_spec',
  'type_spec',
  'type_alias',
  'range_clause',
  'short_var_declaration',
  'receive_statement',
  'type_switch_statement',
])

// The nodes that open a scope in Go: a name declared inside one is invisible outside it.
const SCOPES = new Set([
  'block',
  'if_statement',
  'for_statement',
  'expression_switch_statement',
  'type_switch_statement',
  'select_statement',
  'expression_case',
  'type_case',
  'default_case',
  'communication_case',
  'func_literal',
  'function_declaration',
  'method_declaration',
])

function scopeOf(n: Parser.SyntaxNode): Parser.SyntaxNode | null {
  for (let p = n.parent; p; p = p.parent) if (SCOPES.has(p.type)) return p
  return null
}

function listOf(n: Parser.SyntaxNode | null): Parser.SyntaxNode[] {
  return n?.type === 'expression_list' ? n.namedChildren : n ? [n] : []
}

interface LiteralBinding {
  type: string
  // The scope the binding is visible in, and where the declaration ends: a use outside
  // that scope, or before the declaration, is some other name.
  scope: Parser.SyntaxNode
  after: number
}

interface Locals {
  declared: Map<string, number>
  literalType: Map<string, LiteralBinding>
}

// Every name the function declares locally, with how many times, and the names bound
// once to a same-package struct literal (`x := T{}`, `x := &T{}`).
function localsOf(fn: Parser.SyntaxNode, structs: ReadonlySet<string>): Locals {
  const declared = new Map<string, number>()
  const literalType = new Map<string, LiteralBinding>()
  const add = (name: string) => declared.set(name, (declared.get(name) ?? 0) + 1)
  const visit = (n: Parser.SyntaxNode): void => {
    if (DECL_PARENTS.has(n.type)) {
      let names: Parser.SyntaxNode[]
      if (n.type === 'short_var_declaration' || n.type === 'range_clause' || n.type === 'receive_statement') {
        names = listOf(n.childForFieldName('left'))
      } else if (n.type === 'type_switch_statement') {
        names = listOf(n.childForFieldName('alias'))
      } else {
        names = n.childrenForFieldName('name')
      }
      for (const id of names) if (id.type === 'identifier' || id.type === 'type_identifier') add(id.text)
      if (n.type === 'short_var_declaration') {
        const lhs = listOf(n.childForFieldName('left'))
        const rhs = listOf(n.childForFieldName('right'))
        const scope = scopeOf(n)
        if (lhs.length === 1 && rhs.length === 1 && lhs[0]!.type === 'identifier' && scope) {
          let v = rhs[0]!
          if (v.type === 'unary_expression' && v.childForFieldName('operator')?.text === '&') v = v.childForFieldName('operand') ?? v
          const t = v.type === 'composite_literal' ? v.childForFieldName('type') : null
          if (t?.type === 'type_identifier' && structs.has(t.text)) literalType.set(lhs[0]!.text, { type: t.text, scope, after: n.endIndex })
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
  locals: Locals,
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
    const lit = locals.literalType.get(x)
    if (!lit || locals.declared.get(x) !== 1) return null
    // Only inside the block that declared it, after the declaration.
    if (fnNode.startIndex < lit.after || fnNode.startIndex < lit.scope.startIndex || fnNode.endIndex > lit.scope.endIndex) return null
    return only(pkg.methods.get(`${lit.type}.${field}`))
  }
  const b = bindings.get(x)
  if (!b || !isExported(field)) return null
  const dir = internalDir(index, b.importPath)
  if (dir !== null) return only(index.packages.get(dir)?.funcs.get(field))
  return external ? external.resolve(b.importPath, field) : null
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
  const bindings = importBindings(file.root, index, external)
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
