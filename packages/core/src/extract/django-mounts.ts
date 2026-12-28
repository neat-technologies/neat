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
  // How many times an include was followed: what the pass costs on top of reading the files.
  followed: number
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

interface PyFile {
  urls: UrlsModule | null
  rootUrlconfs: string[]
  // Folders the file puts on sys.path, relative to the service. '' is the service's own folder.
  importRoots: string[]
}

// Limits a real project stays far below. A urls module past one has an unknown prefix, never part of its list.
const MAX_DEPTH = 24
const MAX_PREFIXES = 32
// Prefixes beyond the first of each module, over the whole project.
const MAX_EXTRA_PREFIXES = 1000
// Includes followed below the modules past a limit, over the whole service. Past it, no prefix is known.
const MAX_CUT_INCLUDES = 100_000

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
  const regex = name === 're_path' || name === 'url'
  if (!call || (name !== 'path' && !regex)) return { reason: name ? `the include sits in ${name}(...)` : 'the include sits in no path(...)' }
  const first = positionals(call)[0]
  const text = first?.type === 'string' ? pyStaticStringText(first) : null
  if (text === null) return { reason: `the prefix ${first?.text ?? ''} is not a plain string` }
  // `re_path(r"^up/", ...)` is the plain prefix `up/`. Without the `^` it matches anywhere in the path.
  const own = regex ? /^\^([\w/-]*)$/.exec(text)?.[1] : text
  if (own === undefined) return { reason: `the pattern ${first?.text ?? ''} is not plain text after a ^` }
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

/**
 * The folder or file a path expression in a settings file or manage.py stands for, relative to the service,
 * or null when it can't be read. `cwd` is where the app is started, which a plain relative string starts from.
 */
function readPath(node: Parser.SyntaxNode | null | undefined, file: string, cwd: string, names: ReadonlyMap<string, Parser.SyntaxNode>, depth = 0): string | null {
  if (!node || depth > MAX_DEPTH) return null
  const read = (n: Parser.SyntaxNode | null | undefined): string | null => readPath(n, file, cwd, names, depth + 1)
  const inside = (p: string | null): string | null => (p === null || p === '..' || p.startsWith('../') ? null : p)
  const under = (base: string | null, parts: ReadonlyArray<string | null>): string | null =>
    base === null || parts.some((p) => p === null || p.startsWith('/')) ? null : inside(path.posix.join(base, ...(parts as string[])))
  const text = (n: Parser.SyntaxNode | null | undefined): string | null => (n?.type === 'string' ? pyStaticStringText(n) : null)
  const up = (p: string | null): string | null => (p === null || p === '.' || p === '' ? null : path.posix.dirname(p))
  switch (node.type) {
    case 'string':
      return under(cwd, [text(node)])
    case 'identifier':
      return node.text === '__file__' ? file : read(names.get(node.text))
    case 'parenthesized_expression':
      return read(node.namedChildren[0])
    case 'binary_operator':
      return node.childForFieldName('operator')?.text === '/' ? under(read(node.childForFieldName('left')), [text(node.childForFieldName('right'))]) : null
    case 'attribute':
      return node.childForFieldName('attribute')?.text === 'parent' ? up(read(node.childForFieldName('object'))) : null
    case 'subscript': {
      // `Path(__file__).resolve().parents[1]`
      const of = node.childForFieldName('value')
      const n = Number(node.childForFieldName('subscript')?.text)
      if (of?.type !== 'attribute' || of.childForFieldName('attribute')?.text !== 'parents' || !Number.isInteger(n) || n < 0 || n > MAX_DEPTH) return null
      let at = read(of.childForFieldName('object'))
      for (let i = 0; i <= n; i++) at = up(at)
      return at
    }
    case 'call': {
      const args = positionals(node)
      switch (calleeOf(node)) {
        case 'str':
        case 'Path':
        case 'fspath':
        case 'abspath':
        case 'realpath':
        case 'normpath':
          return args.length === 1 ? read(args[0]) : null
        case 'resolve':
        case 'absolute':
          return args.length === 0 ? read(node.childForFieldName('function')?.childForFieldName('object')) : null
        case 'dirname':
          return up(read(args[0]))
        case 'join':
          return under(read(args[0]), args.slice(1).map(text))
        case 'joinpath':
          return under(read(node.childForFieldName('function')?.childForFieldName('object')), args.map(text))
      }
    }
  }
  return null
}

function readModule(root: Parser.SyntaxNode, file: string, cwd: string): PyFile {
  let line: number | null = null
  const includes: Include[] = []
  const rootUrlconfs: string[] = []
  const importRoots: string[] = []
  const names = new Map<string, Parser.SyntaxNode>()
  const visit = (node: Parser.SyntaxNode): void => {
    if (node.type === 'assignment') {
      const left = node.childForFieldName('left')
      const right = node.childForFieldName('right')
      if (left?.text === 'urlpatterns') line ??= node.startPosition.row + 1
      if (left?.text === 'ROOT_URLCONF' && right?.type === 'string') {
        const named = pyStaticStringText(right)
        if (named) rootUrlconfs.push(named)
      }
      if (left?.type === 'identifier' && right) names.set(left.text, right)
    }
    const callee = calleeOf(node)
    if (callee === 'include') {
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
    // `sys.path.insert(0, X)` and `sys.path.append(X)`
    if ((callee === 'insert' || callee === 'append') && node.childForFieldName('function')?.childForFieldName('object')?.text === 'sys.path') {
      const dir = readPath(positionals(node)[callee === 'insert' ? 1 : 0], file, cwd, names)
      if (dir !== null) importRoots.push(dir === '.' ? '' : dir.replace(/\/$/, ''))
    }
    for (const child of node.namedChildren) visit(child)
  }
  visit(root)
  return { urls: line === null ? null : { line, includes }, rootUrlconfs, importRoots }
}

/** The folders imports are looked up in, and what was found there. Projects with the same folders share one. */
interface Lookup {
  importRoots: string[]
  targets: Map<string, Target>
}

/** One Django project in the service: where it starts, and how its imports are looked up. */
interface Project {
  start: string
  lookup: Lookup
}

interface Target {
  files: string[]
  sure: boolean
  reason: string
}

/** Where each urls module of a Django service is served. `files` are the service's source files. */
export function djangoMounts(files: SourceFile[], serviceDir: string): DjangoMounts {
  const out: DjangoMounts = { mounts: new Map(), unresolved: [], followed: 0 }
  const parser = makePyParser()
  const sources = files
    .map((f) => ({ rel: toPosix(path.relative(serviceDir, f.path)), content: f.content }))
    .filter((f) => path.extname(f.rel) === '.py' && !isTestOrFixturePath(f.rel))
  const all = new Set(sources.map((f) => f.rel))
  const parentsOf = (file: string): string[] => {
    const dirs: string[] = []
    for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir)) dirs.push(dir)
    return [...dirs, '']
  }
  const inDir = (dir: string, file: string): string => (dir === '' ? file : `${dir}/${file}`)
  // The nearest folder above a file with a manage.py, which Python puts on sys.path when it runs.
  const manageDir = (file: string): string | null => parentsOf(file).find((dir) => all.has(inDir(dir, 'manage.py'))) ?? null

  const urls = new Map<string, UrlsModule>()
  const roots: Array<{ from: string; module: string }> = []
  // The folder of manage.py, null for none → the folders that project's own files put on sys.path.
  const added = new Map<string | null, Set<string>>()
  for (const { rel, content } of sources) {
    const startsApp = ['manage.py', 'wsgi.py', 'asgi.py'].includes(path.posix.basename(rel)) || rel.includes('settings') || content.includes('ROOT_URLCONF')
    if (!content.includes('urlpatterns') && !content.includes('ROOT_URLCONF') && !(startsApp && content.includes('sys.path'))) continue
    try {
      const read = readModule(parseSource(parser, content).rootNode, rel, manageDir(rel) ?? '')
      if (read.urls) urls.set(rel, read.urls)
      for (const module of read.rootUrlconfs) roots.push({ from: rel, module })
      if (startsApp) {
        const project = manageDir(rel)
        added.set(project, new Set([...(added.get(project) ?? []), ...read.importRoots]))
      }
    } catch {
      // A file that won't parse mounts nothing; the per-file reader records the failure itself.
    }
  }
  if (urls.size === 0) return out

  // The file a dotted module is in one folder, a package before a module of the same name, as Python picks.
  const moduleIn = (dir: string, dotted: string): string | null => {
    const stem = inDir(dir, dotted.split('.').join('/'))
    return [`${stem}/__init__.py`, `${stem}.py`].find((f) => all.has(f)) ?? null
  }
  const find = (dirs: readonly string[], dotted: string): string[] => [...new Set(dirs.map((dir) => moduleIn(dir, dotted)).filter((f): f is string => f !== null))]
  // Files a dotted name would fit in some folder. Never used as an answer, only to know the name is the project's own.
  // The tree holds each module's path from its last part back, so a name costs its own length to look up.
  interface Ending {
    files: string[]
    before: Map<string, Ending>
  }
  const endings: Ending = { files: [], before: new Map() }
  for (const file of urls.keys()) {
    // `a/__init__.py` is `a`, and also `a.__init__`.
    const stems = new Set([file.slice(0, -'.py'.length), file.replace(/(\/__init__)?\.py$/, '')])
    for (const stem of stems) {
      let at = endings
      for (const part of stem.split('/').reverse()) {
        let next = at.before.get(part)
        if (!next) at.before.set(part, (next = { files: [], before: new Map() }))
        next.files.push(file)
        at = next
      }
    }
  }
  const byEnding = (dotted: string): string[] => {
    let at: Ending | undefined = endings
    for (const part of dotted.split('.').reverse()) at = at?.before.get(part)
    return at?.files ?? []
  }

  const known = new Map<string, Set<string>>()
  const lost = new Set<string>()
  // Past a limit: what is known about these is part of the list at best, so it isn't used.
  const over = new Set<string>()
  let extra = 0
  const noted = new Set<string>()
  const note = (file: string, line: number, expression: string, reason: string): void => {
    if (noted.has(`${file}|${line}|${expression}`)) return
    noted.add(`${file}|${line}|${expression}`)
    out.unresolved.push({ file, line, expression, reason })
  }
  // Where an include leads: one urls module, or `sure: false` with those it could mean and the reason.
  const nowhere = new Map<string, Target>()
  const targets = (inc: Include, { lookup }: { lookup: Lookup }): Target => {
    out.followed++
    const cached = lookup.targets.get(inc.module)
    if (cached) return cached
    const found = find(lookup.importRoots, inc.module)
    const target: Target =
      found.length === 1
        ? { files: found, sure: true, reason: '' }
        : found.length > 1
          ? { files: found, sure: false, reason: `${inc.module} is in more than one import folder` }
          : (nowhere.get(inc.module) ?? { files: byEnding(inc.module), sure: false, reason: `${inc.module} is in no import folder NEAT can read` })
    if (found.length === 0) nowhere.set(inc.module, target)
    lookup.targets.set(inc.module, target)
    return target
  }
  const lostTargets = new Set<Target>()
  // The module and everything it includes have no prefix from here.
  const lose = (from: readonly string[], project: Project): void => {
    const todo = [...from]
    for (let file = todo.pop(); file !== undefined; file = todo.pop()) {
      if (lost.has(file)) continue
      lost.add(file)
      for (const inc of urls.get(file)?.includes ?? []) {
        const to = targets(inc, project)
        if (lostTargets.has(to)) continue
        lostTargets.add(to)
        for (const target of to.files) todo.push(target)
      }
    }
  }
  // The modules a walk stopped at because of a limit, by the import folders it came with.
  const cut = new Map<Lookup, Set<string>>()
  const stopAt = (file: string, { lookup }: Project): void => {
    over.add(file)
    const files = cut.get(lookup)
    if (files) files.add(file)
    else cut.set(lookup, new Set([file]))
  }
  const walk = (file: string, prefix: string, above: readonly string[], project: Project): void => {
    const module = urls.get(file)
    if (!module || above.includes(file)) return
    if (over.has(file)) return stopAt(file, project)
    const at = known.get(file) ?? new Set<string>()
    if (at.has(prefix)) return
    if (at.size > 0) extra++
    if (at.size >= MAX_PREFIXES || above.length > MAX_DEPTH || extra > MAX_EXTRA_PREFIXES) return stopAt(file, project)
    known.set(file, at.add(prefix))
    for (const inc of module.includes) {
      const to = targets(inc, project)
      if (to.files.length === 0) continue
      const reason = to.sure ? inc.reason : to.reason
      if (to.sure && inc.prefix !== null) walk(to.files[0]!, prefix + inc.prefix, [...above, file], project)
      else {
        note(file, inc.line, inc.expression, reason)
        lose(to.files, project)
      }
    }
  }

  const projects: Project[] = []
  const guessed: Project[] = []
  const lookups = new Map<string, Lookup>()
  const project = (start: string, base: string): Project => {
    const manage = manageDir(start)
    // These two settle the import folders.
    const key = JSON.stringify([base, manage])
    let lookup = lookups.get(key)
    if (!lookup) lookups.set(key, (lookup = { importRoots: [...new Set([base, ...(manage === null ? [] : [manage]), ...(added.get(manage) ?? [])])], targets: new Map() }))
    return { start, lookup }
  }
  for (const { from, module } of roots) {
    // Where the app is started decides. Without a manage.py there, the module has to fit one folder only.
    const manage = manageDir(from)
    const dirs = [...new Set([...parentsOf(from), ...(added.get(manage) ?? []), 'src'])]
    const base = manage !== null && moduleIn(manage, module) !== null ? manage : null
    const found = base === null ? find(dirs, module) : [moduleIn(base, module)!]
    for (const start of found.filter((f) => urls.has(f))) {
      const dir = base ?? dirs.find((d) => moduleIn(d, module) === start)!
      ;(found.length === 1 ? projects : guessed).push(project(start, dir))
    }
  }
  if (projects.length === 0 && guessed.length === 0) {
    // No root it can read: it starts at each urls module no other one includes.
    const each = [...urls.keys()].map((file) => project(file, manageDir(file) ?? (file.startsWith('src/') ? 'src' : '')))
    const named = new Set(each.flatMap((p) => urls.get(p.start)!.includes.map((inc) => targets(inc, p))))
    const included = new Set<string>()
    for (const to of named) for (const file of to.files) included.add(file)
    projects.push(...each.filter((p) => !included.has(p.start)))
  }
  const order = (a: Project, b: Project): number => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0)
  for (const p of guessed.sort(order)) {
    note(p.start, urls.get(p.start)!.line, 'urlpatterns', 'ROOT_URLCONF fits more than one file')
    lose([p.start], p)
  }
  for (const p of projects.sort(order)) walk(p.start, '', [], p)
  // What a module past a limit includes was followed only in part. A Set gives the ones added on the way too.
  let below = 0
  if (extra <= MAX_EXTRA_PREFIXES) {
    for (const [lookup, files] of cut) {
      const seen = new Set<Target>()
      for (const file of files) {
        over.add(file)
        for (const inc of urls.get(file)?.includes ?? []) {
          if (++below > MAX_CUT_INCLUDES) break
          const to = targets(inc, { lookup })
          if (seen.has(to)) continue
          seen.add(to)
          for (const target of to.files) files.add(target)
        }
      }
    }
  }
  // Past the total, or too much below the modules that are past their own: none is known in full.
  if (extra > MAX_EXTRA_PREFIXES || below > MAX_CUT_INCLUDES) for (const file of urls.keys()) over.add(file)

  for (const [file, module] of urls) {
    const prefixes = over.has(file) ? [] : [...(known.get(file) ?? [])].sort()
    out.mounts.set(file, { prefixes })
    if (over.has(file)) note(file, module.line, 'urlpatterns', 'it is included in more places than NEAT follows')
    else if (prefixes.length === 0 && !lost.has(file)) note(file, module.line, 'urlpatterns', 'no include it can read reaches this urls module from the root')
  }
  return out
}
