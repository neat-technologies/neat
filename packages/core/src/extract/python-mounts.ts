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

export interface MountedPrefix {
  // The full prefix a router's routes serve under.
  prefix: string
  // `<SettingsClass>.<field>` for each pydantic settings default the prefix
  // read. An environment variable can override any of them at runtime, so a
  // non-empty list marks the prefix as assumed rather than certain.
  settings?: string[]
}

export interface PythonMountPrefixes {
  // relFile → router variable → the prefix its routes serve under.
  prefixes: Map<string, Map<string, MountedPrefix>>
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

type RouterKind = 'fastapi-app' | 'starlette-app' | 'fastapi-router' | 'flask-app' | 'blueprint'

const ROUTER_CTORS: Record<string, { kind: RouterKind; prefixKey: string | null }> = {
  FastAPI: { kind: 'fastapi-app', prefixKey: null },
  Starlette: { kind: 'starlette-app', prefixKey: null },
  APIRouter: { kind: 'fastapi-router', prefixKey: 'prefix' },
  Flask: { kind: 'flask-app', prefixKey: null },
  Blueprint: { kind: 'blueprint', prefixKey: 'url_prefix' },
}

const isAsgiApp = (k: RouterKind): boolean => k === 'fastapi-app' || k === 'starlette-app'
const isRootKind = (k: RouterKind): boolean => isAsgiApp(k) || k === 'flask-app'

interface RouterDecl {
  kind: RouterKind
  prefixNode: Parser.SyntaxNode | null
  // The `routes=` argument of a FastAPI(...) / Starlette(...) call, where a
  // `Mount(path, app=...)` can mount a sub-app.
  routesNode: Parser.SyntaxNode | null
  line: number
}

interface MountDecl {
  target: Parser.SyntaxNode
  prefixNode: Parser.SyntaxNode | null
  line: number
}

// A sub-application an ASGI app mounts: `app.mount(path, sub)` or
// `Mount(path, app=sub)` in its `routes=` list.
interface SubAppMount {
  pathNode: Parser.SyntaxNode | null
  target: Parser.SyntaxNode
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
  appMounts: Map<string, SubAppMount[]>
  // Module-level function names, so a call can be told apart as the service's
  // own (a factory) or a third party's (StaticFiles, a WSGI wrapper).
  funcs: Set<string>
  // Every non-class-body assignment's right-hand side, by bound name.
  assigns: Map<string, Parser.SyntaxNode[]>
  classes: Map<string, ClassDecl>
  imports: Map<string, ImportBinding>
}

type Val =
  // `assumed` lists the settings defaults (`Settings.API_V1_STR`) the string read.
  | { k: 'str'; v: string; assumed?: string[] }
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

function positional(args: Parser.SyntaxNode | null, index: number): Parser.SyntaxNode | null {
  if (!args) return null
  let seen = 0
  for (let i = 0; i < args.namedChildCount; i++) {
    const a = args.namedChild(i)
    if (a && a.type !== 'keyword_argument' && a.type !== 'comment') {
      if (seen === index) return a
      seen++
    }
  }
  return null
}

function firstPositional(args: Parser.SyntaxNode | null): Parser.SyntaxNode | null {
  return positional(args, 0)
}

function mergeAssumed(a: string[] | undefined, b: string[] | undefined): string[] | undefined {
  if (!a?.length) return b?.length ? b : undefined
  if (!b?.length) return a
  return [...new Set([...a, ...b])]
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
    appMounts: new Map(),
    funcs: new Set(),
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

    if (node.type === 'function_definition' && node.parent?.type === 'module') {
      const name = node.childForFieldName('name')?.text
      if (name) info.funcs.add(name)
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
              routesNode: isAsgiApp(spec.kind) ? keywordArg(args, 'routes') : null,
              line: node.startPosition.row + 1,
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
        // `app.mount(path, app, name=...)`: Starlette's (and FastAPI's) sub-app
        // mount. Read only for a receiver the walk knows is an app, so a
        // `requests.Session().mount(...)` never counts.
        if (method === 'mount' && obj?.type === 'identifier') {
          const args = node.childForFieldName('arguments')
          const target = keywordArg(args, 'app') ?? positional(args, 1)
          if (target) {
            const list = info.appMounts.get(obj.text) ?? []
            list.push({
              pathNode: keywordArg(args, 'path') ?? firstPositional(args),
              target,
              line: node.startPosition.row + 1,
            })
            info.appMounts.set(obj.text, list)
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
        let assumed: string[] | undefined
        for (let i = 0; i < node.namedChildCount; i++) {
          const part = resolveExpr(file, node.namedChild(i)!, depth + 1)
          if (part.k !== 'str') return part.k === 'none' ? part : { k: 'none', reason: 'not a string' }
          out += part.v
          assumed = mergeAssumed(assumed, part.assumed)
        }
        return { k: 'str', v: out, ...(assumed ? { assumed } : {}) }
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
        const assumed = mergeAssumed(lv.assumed, rv.assumed)
        return { k: 'str', v: lv.v + rv.v, ...(assumed ? { assumed } : {}) }
      }
      case 'identifier':
        return resolveName(file, node.text, depth + 1)
      case 'attribute': {
        const objNode = node.childForFieldName('object')
        const attr = node.childForFieldName('attribute')?.text
        if (!objNode || !attr) return { k: 'none', reason: 'malformed attribute' }
        const obj = resolveExpr(file, objNode, depth + 1)
        if (obj.k === 'module') return resolveName(obj.file, attr, depth + 1)
        if (obj.k === 'settings') {
          // A settings field's default is what the code declares; the
          // environment can override it, so the string is marked assumed.
          const v = settingsField(obj.file, obj.name, attr, depth + 1)
          return v.k === 'str' ? { ...v, assumed: mergeAssumed(v.assumed, [`${obj.name}.${attr}`]) } : v
        }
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

  type Prefix = { v: string; assumed?: string[] }
  const join2 = (a: Prefix, b: Prefix): Prefix => {
    const assumed = mergeAssumed(a.assumed, b.assumed)
    return { v: a.v + b.v, ...(assumed ? { assumed } : {}) }
  }

  const prefixStr = (file: string, node: Parser.SyntaxNode | null): Prefix | null => {
    if (!node) return { v: '' }
    const v = resolveExpr(file, node, 0)
    if (v.k === 'str') return { v: v.v, ...(v.assumed ? { assumed: v.assumed } : {}) }
    note(file, node, v.k === 'none' ? v.reason : 'not a string')
    return null
  }

  // Whether a call's callee is defined in the service (a factory function or
  // class it declares) rather than imported from outside it.
  const calleeInService = (file: string, fn: Parser.SyntaxNode, depth: number): boolean => {
    if (depth > MAX_DEPTH) return false
    if (fn.type === 'identifier') return nameInService(file, fn.text, depth + 1)
    if (fn.type === 'attribute') {
      const objNode = fn.childForFieldName('object')
      const attr = fn.childForFieldName('attribute')?.text
      if (!objNode || !attr) return false
      const obj = resolveExpr(file, objNode, depth + 1)
      return obj.k === 'module' ? nameInService(obj.file, attr, depth + 1) : false
    }
    return false
  }
  const nameInService = (file: string, name: string, depth: number): boolean => {
    if (depth > MAX_DEPTH) return false
    const info = mods.get(file)
    if (!info) return false
    if (info.funcs.has(name) || info.classes.has(name) || info.assigns.has(name)) return true
    const imp = info.imports.get(name)
    if (imp?.kind === 'module') return true
    if (imp?.kind === 'symbol') return nameInService(imp.file, imp.name, depth + 1)
    return false
  }

  type SubApp = { k: 'app'; file: string; name: string } | { k: 'skip' } | { k: 'none'; reason: string }

  // Resolve what an app mounts. A FastAPI / Starlette app (or an APIRouter, which
  // is an ASGI app too) the service declares is composed. A value built by a
  // call to something outside the service (StaticFiles, a WSGI wrapper, a
  // third-party admin or metrics app) has no routes this pass reads: skipped.
  const subAppName = (file: string, name: string, depth: number): SubApp => {
    if (depth > MAX_DEPTH) return { k: 'none', reason: 'resolution chain too deep' }
    const info = mods.get(file)
    if (!info) return { k: 'skip' }
    const rhs = info.assigns.get(name)
    if (rhs && rhs.length > 0) {
      if (new Set(rhs.map((r) => r.text)).size > 1) {
        return { k: 'none', reason: `'${name}' is assigned more than once in ${file}` }
      }
      const decl = info.routers.get(name)
      if (decl) {
        return isAsgiApp(decl.kind) || decl.kind === 'fastapi-router'
          ? { k: 'app', file, name }
          : { k: 'skip' }
      }
      return subAppExpr(file, rhs[0]!, depth + 1)
    }
    if (info.funcs.has(name) || info.classes.has(name)) {
      return { k: 'none', reason: `'${name}' is a function or class, not an app instance` }
    }
    const imp = info.imports.get(name)
    if (imp?.kind === 'symbol') return subAppName(imp.file, imp.name, depth + 1)
    if (imp?.kind === 'module') return { k: 'none', reason: `'${name}' is a module, not an app` }
    // Imported from outside the service: no routes the service declares.
    return { k: 'skip' }
  }
  const subAppExpr = (file: string, node: Parser.SyntaxNode, depth: number): SubApp => {
    if (depth > MAX_DEPTH) return { k: 'none', reason: 'resolution chain too deep' }
    if (node.type === 'identifier') return subAppName(file, node.text, depth + 1)
    if (node.type === 'attribute') {
      const objNode = node.childForFieldName('object')
      const attr = node.childForFieldName('attribute')?.text
      if (!objNode || !attr) return { k: 'none', reason: 'malformed attribute' }
      const obj = resolveExpr(file, objNode, depth + 1)
      if (obj.k === 'module') return subAppName(obj.file, attr, depth + 1)
      return { k: 'none', reason: `'${objNode.text}' is not a module` }
    }
    if (node.type === 'call') {
      const fn = node.childForFieldName('function')
      if (fn && calleeInService(file, fn, depth + 1)) {
        return { k: 'none', reason: `a sub-app built by a call (${fn.text}) is computed at runtime` }
      }
      return { k: 'skip' }
    }
    return { k: 'none', reason: `a ${node.type.replace(/_/g, ' ')} is not an app` }
  }

  // `Mount(path, app=...)` entries in an app's `routes=` list, given inline or as
  // a same-file name bound once to a list. A Mount with `routes=` and no app
  // mounts Starlette Route objects, not a sub-app, and is skipped.
  const routesListMounts = (file: string, routesNode: Parser.SyntaxNode | null): SubAppMount[] => {
    let list = routesNode
    if (list?.type === 'identifier') {
      const rhs = mods.get(file)?.assigns.get(list.text)
      list = rhs && new Set(rhs.map((r) => r.text)).size === 1 ? rhs[0]! : null
    }
    if (list?.type !== 'list') return []
    const out: SubAppMount[] = []
    for (let i = 0; i < list.namedChildCount; i++) {
      const el = list.namedChild(i)
      if (el?.type !== 'call') continue
      const fn = el.childForFieldName('function')
      if (!fn || trailingName(fn) !== 'Mount') continue
      const args = el.childForFieldName('arguments')
      const target = keywordArg(args, 'app') ?? positional(args, 1)
      if (!target) continue
      out.push({
        pathNode: keywordArg(args, 'path') ?? firstPositional(args),
        target,
        line: el.startPosition.row + 1,
      })
    }
    return out
  }
  const subAppMounts = (file: string, name: string): SubAppMount[] => {
    const info = mods.get(file)
    const decl = info?.routers.get(name)
    if (!info || !decl || !isAsgiApp(decl.kind)) return []
    return [...(info.appMounts.get(name) ?? []), ...routesListMounts(file, decl.routesNode)]
  }

  const full = new Map<string, Prefix>() // `${file}|${var}` → prefix
  const firstSite = new Map<string, string>() // `${file}|${var}` → where that prefix came from
  const conflicted = new Set<string>()
  const visited = new Set<string>()
  const walkedAt = new Map<string, string | null>() // the one prefix walked from so far, null after a second

  const record = (key: string, prefix: Prefix, site: string): void => {
    if (conflicted.has(key)) return
    const existing = full.get(key)
    if (existing === undefined) {
      full.set(key, prefix)
      firstSite.set(key, site)
    } else if (existing.v === prefix.v) {
      const assumed = mergeAssumed(existing.assumed, prefix.assumed)
      full.set(key, { v: existing.v, ...(assumed ? { assumed } : {}) })
    } else {
      // One router reached at two prefixes: no single right answer, so it keeps
      // the per-file prefix rather than one of the two, and the fallback is
      // recorded with both mount points.
      full.delete(key)
      conflicted.add(key)
      const sep = key.lastIndexOf('|')
      const file = key.slice(0, sep)
      const name = key.slice(sep + 1)
      const decl = mods.get(file)?.routers.get(name)
      const line = decl?.line ?? 1
      const k = `${file}|${line}|${name}`
      if (!noted.has(k)) {
        noted.add(k)
        unresolved.push({
          file,
          line,
          expression: name,
          reason:
            `'${name}' is mounted at two prefixes, '${existing.v}' (${firstSite.get(key)}) and ` +
            `'${prefix.v}' (${site}); its routes keep the per-file prefix`,
        })
      }
    }
  }

  // `above` is the routers this walk came through: one that includes itself, or two that
  // include each other, are followed for one lap.
  const walkRouter = (file: string, name: string, prefix: Prefix, site: string, above: ReadonlySet<string>): void => {
    const key = `${file}|${name}`
    if (above.size > MAX_DEPTH || above.has(key) || visited.has(`${key}|${prefix.v}`)) return
    visited.add(`${key}|${prefix.v}`)
    // Two different prefixes already settle this router and every one below it: they are all in
    // conflict, so a third adds nothing. A trailing slash alone may not reach below (Flask drops it).
    const plain = prefix.v.replace(/\/+$/, '')
    const first = walkedAt.get(key)
    if (first === null) return
    walkedAt.set(key, first === undefined || first === plain ? plain : null)
    record(key, prefix, site)
    const through = new Set(above).add(key)
    const info = mods.get(file)
    const parent = info?.routers.get(name)
    if (!info || !parent) return
    const fastapiParent = parent.kind === 'fastapi-app' || parent.kind === 'fastapi-router'
    const flaskParent = parent.kind === 'flask-app' || parent.kind === 'blueprint'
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
      let childPrefix: Prefix
      if (fastapiParent && child.kind === 'fastapi-router') {
        // FastAPI: parent.prefix + include prefix + the router's own prefix.
        const own = prefixStr(target.file, child.prefixNode)
        if (own === null) continue
        childPrefix = join2(join2(prefix, mountPrefix), own)
      } else if (flaskParent && child.kind === 'blueprint') {
        // Flask: a register_blueprint url_prefix replaces the blueprint's own; a
        // nested blueprint's prefix is appended to its parent's.
        const own = m.prefixNode ? mountPrefix : prefixStr(target.file, child.prefixNode)
        if (own === null) continue
        const v = prefix.v && own.v ? `${prefix.v.replace(/\/+$/, '')}/${own.v.replace(/^\/+/, '')}` : prefix.v || own.v
        const assumed = mergeAssumed(prefix.assumed, own.assumed)
        childPrefix = { v, ...(assumed ? { assumed } : {}) }
      } else {
        continue
      }
      walkRouter(target.file, target.name, childPrefix, `${file}:${m.line}`, through)
    }
    // Sub-applications: Starlette serves a mounted app's routes under the mount
    // path with its trailing slash stripped (`Mount.__init__`: path.rstrip("/")).
    for (const m of subAppMounts(file, name)) {
      const sub = subAppExpr(file, m.target, 0)
      if (sub.k === 'skip') continue
      if (sub.k === 'none') {
        note(file, m.target, `mounted sub-app not resolved: ${sub.reason}`)
        continue
      }
      const mountPath = prefixStr(file, m.pathNode)
      if (mountPath === null) continue
      const child = mods.get(sub.file)?.routers.get(sub.name)
      if (!child) continue
      let childPrefix = join2(prefix, { ...mountPath, v: mountPath.v.replace(/\/+$/, '') })
      if (child.kind === 'fastapi-router') {
        // An APIRouter is an ASGI app too; its own prefix is on every route it adds.
        const own = prefixStr(sub.file, child.prefixNode)
        if (own === null) continue
        childPrefix = join2(childPrefix, own)
      }
      walkRouter(sub.file, sub.name, childPrefix, `${file}:${m.line}`, through)
    }
  }

  // An app another app mounts is served under that mount, so it is reached from
  // its parent rather than walked as a root of its own.
  const sortedMods = [...mods].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const mountedApps = new Set<string>()
  for (const [rel, info] of sortedMods) {
    for (const [name, decl] of info.routers) {
      if (!isAsgiApp(decl.kind)) continue
      for (const m of subAppMounts(rel, name)) {
        const sub = subAppExpr(rel, m.target, 0)
        if (sub.k === 'app') mountedApps.add(`${sub.file}|${sub.name}`)
      }
    }
  }
  for (const [rel, info] of sortedMods) {
    for (const [name, decl] of info.routers) {
      if (isRootKind(decl.kind) && !mountedApps.has(`${rel}|${name}`)) {
        walkRouter(rel, name, { v: '' }, `${rel}:${decl.line}`, new Set())
      }
    }
  }

  const prefixes = new Map<string, Map<string, MountedPrefix>>()
  for (const [key, prefix] of full) {
    const sep = key.lastIndexOf('|')
    const file = key.slice(0, sep)
    const name = key.slice(sep + 1)
    const forFile = prefixes.get(file) ?? new Map<string, MountedPrefix>()
    // A router's own prefix is part of `prefix` already (see walkRouter), so the
    // per-file reader uses this in place of its own composition.
    const own = mods.get(file)?.routers.get(name)
    if (own) forFile.set(name, { prefix: prefix.v, ...(prefix.assumed ? { settings: prefix.assumed } : {}) })
    prefixes.set(file, forFile)
  }
  return { prefixes, unresolved }
}
