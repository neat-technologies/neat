// The prefix each Django urls module is served under (static-extraction.md, "Django include()
// prefixes", neat#2527).
//
// `path("up/", include("up.urls"))` in the project puts every route of `up/urls.py` under `/up`.
// The per-file reader in routes.ts sees only `path("databases", view)`, so this pass walks the
// includes from ROOT_URLCONF down and says where each module is served. A prefix it can't read is
// never guessed: the module comes back with no prefix and the gap with its reason.

import path from 'node:path'
import type Parser from 'tree-sitter'
import { toPosix, type SourceFile } from './calls/shared.js'
import { makePyParser, parseSource } from './imports.js'
import { pyStaticStringText, type UnresolvedRoutePrefix } from './python-mounts.js'
import { isTestOrFixturePath } from './shared.js'

/** Where a urls module is served: every known prefix, as Django joins them, or none when it can't be read. */
export interface DjangoMount {
  prefixes: string[]
}

export interface DjangoMounts {
  // relFile of each urls module → where it is served.
  mounts: Map<string, DjangoMount>
  unresolved: UnresolvedRoutePrefix[]
}

interface Include {
  // The dotted module the include names.
  module: string
  // What its `path()` chain puts in front, or null with the reason it can't be read.
  prefix: string | null
  reason: string
  line: number
  expression: string
}

interface UrlsModule {
  // Where `urlpatterns` is first bound.
  line: number
  includes: Include[]
}

// Includes nest a few levels in practice; past this, or on a module that includes itself, the walk stops.
const MAX_DEPTH = 24

const calleeOf = (node: Parser.SyntaxNode): string | undefined => {
  const fn = node.type === 'call' ? node.childForFieldName('function') : null
  return fn?.type === 'attribute' ? fn.childForFieldName('attribute')?.text : fn?.text
}

const positionals = (call: Parser.SyntaxNode): Parser.SyntaxNode[] =>
  (call.childForFieldName('arguments')?.namedChildren ?? []).filter((n) => n.type !== 'keyword_argument' && n.type !== 'comment')

/** The dotted module `include("up.urls")` or `include(("up.urls", "up"))` names, else null. */
function includedModule(include: Parser.SyntaxNode): string | null {
  let target = positionals(include)[0]
  if (target?.type === 'tuple') target = target.namedChildren.find((n) => n.type !== 'comment')
  return target?.type === 'string' ? pyStaticStringText(target) : null
}

/** What the `path()` calls around an include put in front of it, out to `urlpatterns`. */
function prefixAround(include: Parser.SyntaxNode): { prefix: string } | { reason: string } {
  const call = include.parent?.parent
  const name = call ? calleeOf(call) : undefined
  if (!call || name !== 'path') return { reason: name ? `the include sits in ${name}(...)` : 'the include sits in no path(...)' }
  const first = positionals(call)[0]
  const own = first?.type === 'string' ? pyStaticStringText(first) : null
  if (own === null) return { reason: `the prefix ${first?.text ?? ''} is not a plain string` }
  let list = call.parent
  if (list?.type !== 'list') {
    const around = list?.parent ? calleeOf(list.parent) : undefined
    return { reason: around ? `the include sits in ${around}(...)` : 'the include sits in no urlpatterns list' }
  }
  while (list?.parent && ['binary_operator', 'parenthesized_expression'].includes(list.parent.type)) list = list.parent
  const holder = list?.parent
  if (holder?.type === 'assignment' || holder?.type === 'augmented_assignment') {
    const bound = holder.childForFieldName('left')?.text
    return bound === 'urlpatterns' ? { prefix: own } : { reason: `the include sits in the list ${bound}` }
  }
  // `path("v1/", include([path("up/", include("up.urls"))]))`: the outer path goes in front.
  const outer = holder?.type === 'argument_list' ? holder.parent : holder?.type === 'tuple' ? holder.parent?.parent : null
  if (!outer || calleeOf(outer) !== 'include') return { reason: 'the include sits in no urlpatterns list' }
  const around = prefixAround(outer)
  return 'prefix' in around ? { prefix: around.prefix + own } : around
}

function readModule(root: Parser.SyntaxNode): { urls: UrlsModule | null; rootUrlconfs: string[] } {
  let line: number | null = null
  const includes: Include[] = []
  const rootUrlconfs: string[] = []
  const visit = (node: Parser.SyntaxNode): void => {
    if (node.type === 'assignment') {
      const left = node.childForFieldName('left')?.text
      const right = node.childForFieldName('right')
      if (left === 'urlpatterns') line ??= node.startPosition.row + 1
      if (left === 'ROOT_URLCONF' && right?.type === 'string') {
        const named = pyStaticStringText(right)
        if (named) rootUrlconfs.push(named)
      }
    }
    if (calleeOf(node) === 'include') {
      const module = includedModule(node)
      if (module) {
        const around = prefixAround(node)
        includes.push({
          module,
          prefix: 'prefix' in around ? around.prefix : null,
          reason: 'reason' in around ? around.reason : '',
          line: node.startPosition.row + 1,
          expression: node.text,
        })
      }
    }
    for (const child of node.namedChildren) visit(child)
  }
  visit(root)
  return { urls: line === null ? null : { line, includes }, rootUrlconfs }
}

/** Where each urls module of a Django service is served. `files` are the service's source files. */
export function djangoMounts(files: SourceFile[], serviceDir: string): DjangoMounts {
  const out: DjangoMounts = { mounts: new Map(), unresolved: [] }
  const parser = makePyParser()
  const all = new Set<string>()
  const urls = new Map<string, UrlsModule>()
  const roots: Array<{ from: string; module: string }> = []
  for (const f of files) {
    const rel = toPosix(path.relative(serviceDir, f.path))
    if (path.extname(rel) !== '.py' || isTestOrFixturePath(rel)) continue
    all.add(rel)
    if (!f.content.includes('urlpatterns') && !f.content.includes('ROOT_URLCONF')) continue
    try {
      const read = readModule(parseSource(parser, f.content).rootNode)
      if (read.urls) urls.set(rel, read.urls)
      for (const module of read.rootUrlconfs) roots.push({ from: rel, module })
    } catch {
      // A file that won't parse mounts nothing; the per-file reader records the failure itself.
    }
  }
  if (urls.size === 0) return out

  // Django imports from the directory manage.py runs in, which is above the file naming the module.
  const resolve = (from: string, dotted: string): string | null => {
    const stem = dotted.split('.').join('/')
    const bases: string[] = []
    for (let dir = path.posix.dirname(from); ; dir = path.posix.dirname(dir)) {
      bases.push(dir === '.' ? '' : `${dir}/`)
      if (dir === '.') break
    }
    for (const base of [...bases, 'src/']) {
      for (const file of [`${base}${stem}.py`, `${base}${stem}/__init__.py`]) if (all.has(file)) return file
    }
    return null
  }

  const known = new Map<string, Set<string>>()
  const lost = new Set<string>()
  const noted = new Set<string>()
  const note = (file: string, line: number, expression: string, reason: string): void => {
    if (noted.has(`${file}|${line}|${expression}`)) return
    noted.add(`${file}|${line}|${expression}`)
    out.unresolved.push({ file, line, expression, reason })
  }
  // `prefix` is null below a mount that couldn't be read.
  const walk = (file: string, prefix: string | null, above: readonly string[]): void => {
    const module = urls.get(file)
    if (!module || above.includes(file) || above.length > MAX_DEPTH) return
    if (prefix === null) {
      if (lost.has(file)) return
      lost.add(file)
    } else {
      const at = known.get(file) ?? new Set<string>()
      if (at.has(prefix)) return
      known.set(file, at.add(prefix))
    }
    for (const inc of module.includes) {
      const target = resolve(file, inc.module)
      if (target === null) continue
      if (inc.prefix === null) note(file, inc.line, inc.expression, inc.reason)
      walk(target, prefix === null || inc.prefix === null ? null : prefix + inc.prefix, [...above, file])
    }
  }

  const named = roots.map((r) => resolve(r.from, r.module)).filter((f): f is string => f !== null && urls.has(f))
  const included = new Set([...urls].flatMap(([file, m]) => m.includes.map((i) => resolve(file, i.module))))
  const starts = named.length > 0 ? named : [...urls.keys()].filter((f) => !included.has(f))
  for (const file of [...new Set(starts)].sort()) walk(file, '', [])

  for (const [file, module] of urls) {
    const prefixes = [...(known.get(file) ?? [])].sort()
    out.mounts.set(file, { prefixes })
    if (prefixes.length === 0 && !lost.has(file)) note(file, module.line, 'urlpatterns', 'no include it can read reaches this urls module from the root')
  }
  return out
}
