// Whole-program FastAPI / Flask mount-prefix composition (static-extraction.md,
// "Python mount prefixes", #2270).
//
// A FastAPI service assembles its URL space across modules: `router =
// APIRouter(prefix="/items")` in a route module, `api_router.include_router(
// items.router)` in an aggregator, `app.include_router(api_router,
// prefix=settings.API_V1_STR)` at the app, with `API_V1_STR: str = "/api/v1"` on
// a pydantic BaseSettings class in a config module. The per-file reader in
// routes.ts stops at the module boundary, so it declares `/items` while the
// span carries `/api/v1/items`. This pass walks the mount chain from each app
// down, across imports, and returns the full prefix each router's routes serve
// under. A prefix it can't resolve statically is never guessed: the routes keep
// the per-file prefix and the gap is returned with its reason.

import path from 'node:path'
import type Parser from 'tree-sitter'
import { isTestOrFixturePath } from './shared.js'
import { toPosix, type SourceFile } from './calls/shared.js'
import { makePyParser, parseSource } from './imports.js'

export interface UnresolvedRoutePrefix {
  // Service-relative posix path of the file holding the unresolved expression.
  file: string
  line: number
  // The source text of the prefix (or mounted router) expression.
  expression: string
  reason: string
}

export interface PythonMountPrefixes {
  // relFile → router variable → the full prefix its routes serve under.
  prefixes: Map<string, Map<string, string>>
  unresolved: UnresolvedRoutePrefix[]
}

// The interior text of a Python string literal, stripped of quotes. Returns
// null for an f-string carrying interpolation (a route path is a static
// literal); returns '' for an empty string (no `string_content` child).
export function pyStaticStringText(node: Parser.SyntaxNode): string | null {
  if (node.type !== 'string') return null
  let text: string | null = null
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i)
    // An interpolation anywhere makes it an f-string, not a static path, even
    // after a leading literal chunk (`f"/v{VERSION}"`).
    if (child?.type === 'interpolation') return null
    if (child?.type === 'string_content' && text === null) text = child.text
  }
  return text ?? ''
}

type RouterKind = 'fastapi-app' | 'fastapi-router' | 'flask-app' | 'blueprint'

const ROUTER_CTORS: Record<string, { kind: RouterKind; prefixKey: string | null }> = {
  FastAPI: { kind: 'fastapi-app', prefixKey: null },
  APIRouter: { kind: 'fastapi-router', prefixKey: 'prefix' },
  Flask: { kind: 'flask-app', prefixKey: null },
  Blueprint: { kind: 'blueprint', prefixKey: 'url_prefix' },
}

interface RouterDecl {
  kind: RouterKind
  prefixNode: Parser.SyntaxNode | null
}

interface MountDecl {
  target: Parser.SyntaxNode
  prefixNode: Parser.SyntaxNode | null
  line: number
}

interface ClassDecl {
  bases: Parser.SyntaxNode[]
  // field name → its default value node (null for an annotation with no value)
  fields: Map<string, Array<Parser.SyntaxNode | null>>
}

type ImportBinding = { kind: 'module'; file: string } | { kind: 'symbol'; file: string; name: string }

interface ModuleInfo {
  rel: string
  routers: Map<string, RouterDecl>
  mounts: Map<string, MountDecl[]>
  // Every non-class-body assignment's right-hand side, by bound name.
  assigns: Map<string, Parser.SyntaxNode[]>
  classes: Map<string, ClassDecl>
  imports: Map<string, ImportBinding>
}

type Val =
  | { k: 'str'; v: string }
  | { k: 'module'; file: string }
  | { k: 'router'; file: string; name: string }
  | { k: 'class'; file: string; name: string }
  | { k: 'settings'; file: string; name: string }
  | { k: 'none'; reason: string }

const MAX_DEPTH = 24

function trailingName(node: Parser.SyntaxNode): string | undefined {
  if (node.type === 'identifier') return node.text
  if (node.type === 'attribute') return node.childForFieldName('attribute')?.text
  return undefined
}

function keywordArg(args: Parser.SyntaxNode | null, key: string): Parser.SyntaxNode | null {
  if (!args) return null
  for (let i = 0; i < args.namedChildCount; i++) {
    const a = args.namedChild(i)
    if (a?.type !== 'keyword_argument') continue
    if (a.childForFieldName('name')?.text === key) return a.childForFieldName('value')
  }
  return null
}

function firstPositional(args: Parser.SyntaxNode | null): Parser.SyntaxNode | null {
  if (!args) return null
  for (let i = 0; i < args.namedChildCount; i++) {
    const a = args.namedChild(i)
    if (a && a.type !== 'keyword_argument' && a.type !== 'comment') return a
  }
  return null
}

// The leading-dot count and dotted module of a `from`-import's module spec.
function fromModuleSpec(node: Parser.SyntaxNode): { level: number; modulePath: string } {
  const spec = node.childForFieldName('module_name')
  if (!spec) return { level: 0, modulePath: '' }
  if (spec.type === 'dotted_name') return { level: 0, modulePath: spec.text }
  let level = 0
  let modulePath = ''
  for (let i = 0; i < spec.childCount; i++) {
    const c = spec.child(i)
    if (c?.type === 'import_prefix') {
      for (let k = 0; k < c.childCount; k++) if (c.child(k)?.type === '.') level++
    } else if (c?.type === 'dotted_name') modulePath = c.text
  }
  return { level, modulePath }
}

function analyzeModule(
  rel: string,
  root: Parser.SyntaxNode,
  resolveModule: (fromRel: string, level: number, dotted: string) => string | null,
): ModuleInfo {
  const info: ModuleInfo = {
    rel,
    routers: new Map(),
    mounts: new Map(),
    assigns: new Map(),
    classes: new Map(),
    imports: new Map(),
  }

  const visit = (node: Parser.SyntaxNode): void => {
    if (node.type === 'class_definition') {
      const name = node.childForFieldName('name')?.text
      const superclasses = node.childForFieldName('superclasses')
      const bases: Parser.SyntaxNode[] = []
      for (let i = 0; i < (superclasses?.namedChildCount ?? 0); i++) {
        const b = superclasses!.namedChild(i)
        if (b && b.type !== 'keyword_argument') bases.push(b)
      }
      const fields = new Map<string, Array<Parser.SyntaxNode | null>>()
      const body = node.childForFieldName('body')
      for (let i = 0; i < (body?.namedChildCount ?? 0); i++) {
        const stmt = body!.namedChild(i)
        const asg = stmt?.type === 'expression_statement' ? stmt.namedChild(0) : null
        if (asg?.type !== 'assignment') continue
        const left = asg.childForFieldName('left')
        if (left?.type !== 'identifier') continue
        const list = fields.get(left.text) ?? []
        list.push(asg.childForFieldName('right'))
        fields.set(left.text, list)
      }
      if (name) info.classes.set(name, { bases, fields })
      // A class body is the class's own namespace; its methods are not module
      // bindings. Nothing inside it mounts a router at import time.
      return
    }

    if (node.type === 'import_from_statement') {
      const { level, modulePath } = fromModuleSpec(node)
      const moduleFile = resolveModule(rel, level, modulePath)
      const specStart = node.childForFieldName('module_name')?.startIndex
      for (let i = 0; i < node.namedChildCount; i++) {
        const c = node.namedChild(i)
        if (!c || c.startIndex === specStart) continue
        let nameNode: Parser.SyntaxNode | null = null
        let local: string | undefined
        if (c.type === 'aliased_import') {
          nameNode = c.childForFieldName('name')
          local = c.childForFieldName('alias')?.text
        } else if (c.type === 'dotted_name') {
          nameNode = c
          local = c.text
        }
        if (!nameNode || !local) continue
        const name = nameNode.text
        // `from pkg import mod` names a submodule first, a symbol on pkg second,
        // the way the interpreter (and imports.ts) resolves it.
        const sub = resolveModule(rel, level, modulePath ? `${modulePath}.${name}` : name)
        if (sub) info.imports.set(local, { kind: 'module', file: sub })
        else if (moduleFile) info.imports.set(local, { kind: 'symbol', file: moduleFile, name })
      }
      return
    }

    if (node.type === 'import_statement') {
      // `import app.api.routes.items as items` binds the module; a bare
      // `import a.b` binds only `a`, a package we don't need here.
      for (let i = 0; i < node.namedChildCount; i++) {
        const c = node.namedChild(i)
        if (c?.type !== 'aliased_import') continue
        const dotted = c.childForFieldName('name')?.text
        const alias = c.childForFieldName('alias')?.text
        if (!dotted || !alias) continue
        const file = resolveModule(rel, 0, dotted)
        if (file) info.imports.set(alias, { kind: 'module', file })
      }
      return
    }

    if (node.type === 'assignment') {
      const left = node.childForFieldName('left')
      const right = node.childForFieldName('right')
      if (left?.type === 'identifier' && right) {
        const list = info.assigns.get(left.text) ?? []
        list.push(right)
        info.assigns.set(left.text, list)
        if (right.type === 'call') {
          const fn = right.childForFieldName('function')
          const ctor = fn ? trailingName(fn) : undefined
          const spec = ctor ? ROUTER_CTORS[ctor] : undefined
          if (spec) {
            const args = right.childForFieldName('arguments')
            info.routers.set(left.text, {
              kind: spec.kind,
              prefixNode: spec.prefixKey ? keywordArg(args, spec.prefixKey) : null,
            })
          }
        }
      }
    }

    if (node.type === 'call') {
      const fn = node.childForFieldName('function')
      if (fn?.type === 'attribute') {
        const method = fn.childForFieldName('attribute')?.text
        const obj = fn.childForFieldName('object')
        const key = method === 'include_router' ? 'prefix' : method === 'register_blueprint' ? 'url_prefix' : null
        if (key && obj?.type === 'identifier') {
          const args = node.childForFieldName('arguments')
          const target = firstPositional(args)
          if (target) {
            const list = info.mounts.get(obj.text) ?? []
            list.push({ target, prefixNode: keywordArg(args, key), line: node.startPosition.row + 1 })
            info.mounts.set(obj.text, list)
          }
        }
      }
    }

    for (let i = 0; i < node.namedChildCount; i++) {
      const c = node.namedChild(i)
      if (c) visit(c)
    }
  }
  visit(root)
  return info
}

/**
 * Compose the full mount prefix for every FastAPI APIRouter / Flask Blueprint an
 * app reaches, across modules. `files` are the service's source files; only
 * `.py` files outside test and fixture paths are read.
 */
export function pythonMountPrefixes(files: SourceFile[], serviceDir: string): PythonMountPrefixes {
  const pyFiles = files.filter(
    (f) => path.extname(f.path) === '.py' && !isTestOrFixturePath(path.relative(serviceDir, f.path)),
  )
  const empty: PythonMountPrefixes = { prefixes: new Map(), unresolved: [] }
  if (pyFiles.length === 0) return empty

  const relSet = new Set(pyFiles.map((f) => toPosix(path.relative(serviceDir, f.path))))

  // A dotted module resolves to `<path>.py` or `<path>/__init__.py`. An absolute
  // import resolves against the service directory, then a `src/` layout; a
  // relative one walks up from the importer's package.
  const bases = (fromRel: string, level: number): string[] => {
    if (level === 0) return ['', 'src']
    let dir = path.posix.dirname(fromRel)
    for (let i = 1; i < level; i++) dir = path.posix.dirname(dir)
    return [dir === '.' ? '' : dir]
  }
  const join = (base: string, dotted: string): string => {
    const p = dotted ? dotted.split('.').join('/') : ''
    return [base, p].filter((s) => s.length > 0).join('/')
  }
  const resolveModule = (fromRel: string, level: number, dotted: string): string | null => {
    for (const base of bases(fromRel, level)) {
      const stem = join(base, dotted)
      const candidates = dotted ? [`${stem}.py`, `${stem}/__init__.py`] : [stem ? `${stem}/__init__.py` : '__init__.py']
      for (const c of candidates) if (relSet.has(c)) return c
    }
    return null
  }
  const parser = makePyParser()
  const mods = new Map<string, ModuleInfo>()
  for (const f of pyFiles) {
    const rel = toPosix(path.relative(serviceDir, f.path))
    try {
      const tree = parseSource(parser, f.content)
      mods.set(rel, analyzeModule(rel, tree.rootNode, resolveModule))
    } catch {
      // A file that won't parse contributes no mounts; the per-file reader
      // records the parse failure itself.
    }
  }

  const resolveName = (file: string, name: string, depth: number): Val => {
    if (depth > MAX_DEPTH) return { k: 'none', reason: 'resolution chain too deep' }
    const info = mods.get(file)
    if (!info) return { k: 'none', reason: `'${name}' resolves to no file in the service` }
    const rhs = info.assigns.get(name)
    if (rhs && rhs.length > 0) {
      if (new Set(rhs.map((r) => r.text)).size > 1) {
        return { k: 'none', reason: `'${name}' is assigned more than once in ${file}` }
      }
      if (info.routers.has(name)) return { k: 'router', file, name }
      return resolveExpr(file, rhs[0]!, depth + 1)
    }
    if (info.classes.has(name)) return { k: 'class', file, name }
    const imp = info.imports.get(name)
    if (imp?.kind === 'module') return { k: 'module', file: imp.file }
    if (imp?.kind === 'symbol') return resolveName(imp.file, imp.name, depth + 1)
    return { k: 'none', reason: `'${name}' is not defined in the service (imported from outside it, or unbound)` }
  }

  const isSettingsClass = (file: string, name: string, depth: number): boolean => {
    if (depth > MAX_DEPTH) return false
    const cls = mods.get(file)?.classes.get(name)
    if (!cls) return false
    for (const b of cls.bases) {
      const resolved = resolveExpr(file, b, depth + 1)
      if (resolved.k === 'class') {
        if (isSettingsClass(resolved.file, resolved.name, depth + 1)) return true
      } else if (trailingName(b) === 'BaseSettings') {
        // pydantic_settings.BaseSettings (v2) or pydantic.BaseSettings (v1),
        // imported from outside the service.
        return true
      }
    }
    return false
  }

  const settingsField = (file: string, name: string, field: string, depth: number): Val => {
    if (depth > MAX_DEPTH) return { k: 'none', reason: 'resolution chain too deep' }
    const cls = mods.get(file)?.classes.get(name)
    if (!cls) return { k: 'none', reason: `settings class '${name}' not found` }
    const defs = cls.fields.get(field)
    if (defs && defs.length > 0) {
      const last = defs[defs.length - 1]!
      if (!last) {
        return { k: 'none', reason: `settings field '${name}.${field}' has no default; its value comes from the environment` }
      }
      // `Field("/x")` / `Field(default="/x")` declares the default too.
      if (last.type === 'call' && trailingName(last.childForFieldName('function')!) === 'Field') {
        const args = last.childForFieldName('arguments')
        const d = keywordArg(args, 'default') ?? firstPositional(args)
        if (!d) return { k: 'none', reason: `settings field '${name}.${field}' has no default` }
        return resolveExpr(file, d, depth + 1)
      }
      return resolveExpr(file, last, depth + 1)
    }
    for (const b of cls.bases) {
      const resolved = resolveExpr(file, b, depth + 1)
      if (resolved.k === 'class') {
        const v = settingsField(resolved.file, resolved.name, field, depth + 1)
        if (v.k !== 'none' || !v.reason.startsWith('settings field')) return v
      }
    }
    return { k: 'none', reason: `settings field '${name}.${field}' is not declared` }
  }

  const resolveExpr = (file: string, node: Parser.SyntaxNode, depth: number): Val => {
    if (depth > MAX_DEPTH) return { k: 'none', reason: 'resolution chain too deep' }
    switch (node.type) {
      case 'string': {
        const s = pyStaticStringText(node)
        return s === null ? { k: 'none', reason: 'an f-string or escaped string is computed' } : { k: 'str', v: s }
      }
      case 'concatenated_string': {
        let out = ''
        for (let i = 0; i < node.namedChildCount; i++) {
          const part = resolveExpr(file, node.namedChild(i)!, depth + 1)
          if (part.k !== 'str') return part.k === 'none' ? part : { k: 'none', reason: 'not a string' }
          out += part.v
        }
        return { k: 'str', v: out }
      }
      case 'parenthesized_expression': {
        const inner = node.namedChild(0)
        return inner ? resolveExpr(file, inner, depth + 1) : { k: 'none', reason: 'empty expression' }
      }
      case 'binary_operator': {
        const op = node.childForFieldName('operator')?.text
        const l = node.childForFieldName('left')
        const r = node.childForFieldName('right')
        if (op !== '+' || !l || !r) return { k: 'none', reason: `a '${op ?? '?'}' expression is computed` }
        const lv = resolveExpr(file, l, depth + 1)
        if (lv.k !== 'str') return lv.k === 'none' ? lv : { k: 'none', reason: 'not a string' }
        const rv = resolveExpr(file, r, depth + 1)
        if (rv.k !== 'str') return rv.k === 'none' ? rv : { k: 'none', reason: 'not a string' }
        return { k: 'str', v: lv.v + rv.v }
      }
      case 'identifier':
        return resolveName(file, node.text, depth + 1)
      case 'attribute': {
        const objNode = node.childForFieldName('object')
        const attr = node.childForFieldName('attribute')?.text
        if (!objNode || !attr) return { k: 'none', reason: 'malformed attribute' }
        const obj = resolveExpr(file, objNode, depth + 1)
        if (obj.k === 'module') return resolveName(obj.file, attr, depth + 1)
        if (obj.k === 'settings') return settingsField(obj.file, obj.name, attr, depth + 1)
        if (obj.k === 'none') return obj
        return { k: 'none', reason: `'${objNode.text}' is not a module or a settings instance` }
      }
      case 'call': {
        const fn = node.childForFieldName('function')
        const callee = fn ? resolveExpr(file, fn, depth + 1) : null
        if (callee?.k === 'class' && isSettingsClass(callee.file, callee.name, depth + 1)) {
          return { k: 'settings', file: callee.file, name: callee.name }
        }
        return { k: 'none', reason: `a call (${fn?.text ?? '?'}) is computed at runtime` }
      }
      default:
        return { k: 'none', reason: `a ${node.type.replace(/_/g, ' ')} is not a static string` }
    }
  }

  const unresolved: UnresolvedRoutePrefix[] = []
  const noted = new Set<string>()
  const note = (file: string, node: Parser.SyntaxNode, reason: string): void => {
    const line = node.startPosition.row + 1
    const key = `${file}|${line}|${node.text}`
    if (noted.has(key)) return
    noted.add(key)
    unresolved.push({ file, line, expression: node.text, reason })
  }

  const prefixStr = (file: string, node: Parser.SyntaxNode | null): string | null => {
    if (!node) return ''
    const v = resolveExpr(file, node, 0)
    if (v.k === 'str') return v.v
    note(file, node, v.k === 'none' ? v.reason : 'not a string')
    return null
  }

  const full = new Map<string, string>() // `${file}|${var}` → prefix
  const conflicted = new Set<string>()
  const visited = new Set<string>()

  const record = (key: string, prefix: string): void => {
    if (conflicted.has(key)) return
    const existing = full.get(key)
    if (existing === undefined) full.set(key, prefix)
    else if (existing !== prefix) {
      // One router reached at two prefixes: no single right answer, so it keeps
      // the per-file prefix rather than one of the two.
      full.delete(key)
      conflicted.add(key)
    }
  }

  const walkRouter = (file: string, name: string, prefix: string, depth: number): void => {
    const key = `${file}|${name}`
    if (depth > MAX_DEPTH || visited.has(`${key}|${prefix}`)) return
    visited.add(`${key}|${prefix}`)
    record(key, prefix)
    const info = mods.get(file)
    const parent = info?.routers.get(name)
    if (!info || !parent) return
    for (const m of info.mounts.get(name) ?? []) {
      const target = resolveExpr(file, m.target, 0)
      if (target.k !== 'router') {
        note(file, m.target, target.k === 'none' ? `mounted router not resolved: ${target.reason}` : 'mounted value is not a router')
        continue
      }
      const child = mods.get(target.file)?.routers.get(target.name)
      if (!child) continue
      const mountPrefix = prefixStr(file, m.prefixNode)
      if (mountPrefix === null) continue
      let childPrefix: string
      if (parent.kind.startsWith('fastapi') && child.kind === 'fastapi-router') {
        // FastAPI: parent.prefix + include prefix + the router's own prefix.
        const own = prefixStr(target.file, child.prefixNode)
        if (own === null) continue
        childPrefix = prefix + mountPrefix + own
      } else if (!parent.kind.startsWith('fastapi') && child.kind === 'blueprint') {
        // Flask: a register_blueprint url_prefix replaces the blueprint's own; a
        // nested blueprint's prefix is appended to its parent's.
        const own = m.prefixNode ? mountPrefix : prefixStr(target.file, child.prefixNode)
        if (own === null) continue
        childPrefix = prefix && own ? `${prefix.replace(/\/+$/, '')}/${own.replace(/^\/+/, '')}` : prefix || own
      } else {
        continue
      }
      walkRouter(target.file, target.name, childPrefix, depth + 1)
    }
  }

  for (const [rel, info] of [...mods].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    for (const [name, decl] of info.routers) {
      if (decl.kind === 'fastapi-app' || decl.kind === 'flask-app') walkRouter(rel, name, '', 0)
    }
  }

  const prefixes = new Map<string, Map<string, string>>()
  for (const [key, prefix] of full) {
    const sep = key.lastIndexOf('|')
    const file = key.slice(0, sep)
    const name = key.slice(sep + 1)
    const forFile = prefixes.get(file) ?? new Map<string, string>()
    // A router's own prefix is part of `prefix` already (see walkRouter), so the
    // per-file reader uses this in place of its own composition.
    const own = mods.get(file)?.routers.get(name)
    if (own) forFile.set(name, prefix)
    prefixes.set(file, forFile)
  }
  return { prefixes, unresolved }
}
