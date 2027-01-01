import { readGoModule } from './go.js'
import { GRAMMAR_BY_EXT } from './symbols.js'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import Parser from 'tree-sitter'
import JavaScript from 'tree-sitter-javascript'
import Python from 'tree-sitter-python'
import Go from 'tree-sitter-go'
import type { GraphEdge } from '@neat.is/types'
import {
  EdgeType,
  Provenance,
  confidenceForExtracted,
  extractedEdgeId,
  fileId,
} from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { isTestPath, maskCommentsInSource, type DiscoveredService } from './shared.js'
import { buildWorkspaceIndex, ownerOf, resolveWorkspaceImport, type WorkspaceIndex } from './workspace-imports.js'
import { recordExtractionError } from './errors.js'
import { redactAndClip } from '../credential-scrub.js'
import { loadSourceFiles, toPosix } from './calls/shared.js'
import { declared } from './declare.js'

// Phase 2 — import graph extraction (ADR-092, file-awareness.md §10). Walks
// every source file's AST for import / require statements and emits IMPORTS
// edges between FileNodes within the same service. Cross-service and
// unresolvable specifiers are silent skips — Phase 3's CALLS producers cover
// the cross-service case where an external-call pattern matches.

// Same chunked-parse approach as calls/shared.ts — tree-sitter's bare string
// path throws "Invalid argument" once the source clears ~32K code units. The
// callback form streams the source in bounded slices instead.
const PARSE_CHUNK = 16384

export function parseSource(parser: Parser, source: string): Parser.Tree {
  return parser.parse((index: number) =>
    index >= source.length ? '' : source.slice(index, index + PARSE_CHUNK),
  )
}

export function makeJsParser(): Parser {
  const p = new Parser()
  p.setLanguage(JavaScript)
  return p
}

export function makePyParser(): Parser {
  const p = new Parser()
  p.setLanguage(Python)
  return p
}

export function makeGoParser(): Parser {
  const p = new Parser()
  p.setLanguage(Go)
  return p
}

// ── string-literal text ────────────────────────────────────────────────────

// The interior text of a string literal node, stripped of quote characters.
// tree-sitter-javascript wraps the content in a `string_fragment` child;
// fall back to slicing the raw text when that shape isn't present (e.g. an
// empty string literal has no fragment child at all).
function stringLiteralText(node: Parser.SyntaxNode): string | null {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i)
    if (child?.type === 'string_fragment') return child.text
  }
  const raw = node.text
  if (raw.length >= 2) return raw.slice(1, -1)
  return raw.length === 0 ? null : ''
}

// The import statement's first line, credential-scrubbed and capped, the same
// rules snippet() applies (#1759).
function clipSnippet(text: string): string {
  const oneLine = text.split('\n')[0] ?? text
  return redactAndClip(oneLine, 120).text
}

// ── JS / TS import collection ──────────────────────────────────────────────

export interface RawImport {
  specifier: string
  line: number // 1-indexed
  snippet: string
  // Names the import binds locally: an ESM default, `* as ns` or named-import
  // name (the alias when there is one), a `const x = require(...)` target, a Go
  // package alias or its package name. Read by the dependency-import phase
  // (dependency-inventory.md §4); first-party resolution ignores it.
  bindings?: string[]
}

// The package name an unaliased Go import binds, when the path shows it: the last
// segment, minus a `/vN` major-version suffix and a gopkg.in `.vN`
// (`gopkg.in/yaml.v3` binds `yaml`). The real name is the package clause in the
// imported source, and the path can't always tell it: `github.com/redis/go-redis/v9`
// binds `redis`. A segment that isn't a Go identifier gives no binding rather
// than a guessed one.
function goPackageName(importPath: string): string | null {
  const segs = importPath.split('/')
  let last = segs.at(-1) ?? importPath
  if (/^v\d+$/.test(last) && segs.length > 1) last = segs.at(-2)!
  last = last.replace(/\.v\d+$/, '')
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(last) ? last : null
}

export function collectGoImports(node: Parser.SyntaxNode, out: RawImport[]): void {
  if (node.type === 'import_spec') {
    const pathNode = node.childForFieldName('path')
    if (pathNode) {
      const specifier = pathNode.text.replace(/^`|`$/g, '').replace(/^"|"$/g, '')
      // `_` binds nothing and `.` merges the package into file scope; neither is a name.
      const alias = node.childForFieldName('name')?.text
      const local = alias ?? goPackageName(specifier)
      const bindings = local === null || alias === '_' || alias === '.' ? [] : [local]
      if (specifier) out.push({ specifier, line: node.startPosition.row + 1, snippet: clipSnippet(node.text), bindings })
    }
    return
  }
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i)
    if (child) collectGoImports(child, out)
  }
}

// Walks the AST for `import ... from 'spec'` / `import 'spec'` (ES modules)
// and `require('spec')` (CommonJS). Doesn't recurse into import_statement —
// its only string child is the source specifier, never a nested import.
// The local names an ESM import clause binds: `x` in `import x`, `ns` in
// `import * as ns`, and each named import's alias or name.
function esmBindings(stmt: Parser.SyntaxNode): string[] {
  const out: string[] = []
  for (let i = 0; i < stmt.namedChildCount; i++) {
    const clause = stmt.namedChild(i)
    if (clause?.type !== 'import_clause') continue
    for (let j = 0; j < clause.namedChildCount; j++) {
      const part = clause.namedChild(j)
      if (!part) continue
      if (part.type === 'identifier') out.push(part.text)
      else if (part.type === 'namespace_import') {
        const id = part.namedChildren.find((c) => c.type === 'identifier')
        if (id) out.push(id.text)
      } else if (part.type === 'named_imports') {
        for (const spec of part.namedChildren) {
          if (spec.type !== 'import_specifier') continue
          const local = spec.childForFieldName('alias') ?? spec.childForFieldName('name')
          if (local) out.push(local.text)
        }
      }
    }
  }
  return out
}

// What `require(...)` is assigned to: `const x = require(...)` binds `x`,
// `const { a, b: c } = require(...)` binds `a` and `c`. Anything else binds nothing.
function requireBindings(call: Parser.SyntaxNode): string[] {
  const decl = call.parent
  if (decl?.type !== 'variable_declarator' || decl.childForFieldName('value')?.id !== call.id) return []
  const target = decl.childForFieldName('name')
  if (!target) return []
  if (target.type === 'identifier') return [target.text]
  if (target.type !== 'object_pattern') return []
  const out: string[] = []
  for (const p of target.namedChildren) {
    if (p.type === 'shorthand_property_identifier_pattern') out.push(p.text)
    else if (p.type === 'pair_pattern') {
      const v = p.childForFieldName('value')
      if (v?.type === 'identifier') out.push(v.text)
    }
  }
  return out
}

export function collectJsImports(node: Parser.SyntaxNode, out: RawImport[]): void {
  if (node.type === 'import_statement') {
    const source = node.childForFieldName('source')
    if (source) {
      const specifier = stringLiteralText(source)
      if (specifier) {
        out.push({ specifier, line: node.startPosition.row + 1, snippet: clipSnippet(node.text), bindings: esmBindings(node) })
      }
    }
    return
  }

  // `export { x } from './x'` and `export * from './x'` read that file as an import does (#2691).
  if (node.type === 'export_statement') {
    const source = node.childForFieldName('source')
    const specifier = source ? stringLiteralText(source) : null
    if (specifier) out.push({ specifier, line: node.startPosition.row + 1, snippet: clipSnippet(node.text) })
  }

  if (node.type === 'call_expression') {
    const fn = node.childForFieldName('function')
    if (fn?.type === 'identifier' && fn.text === 'require') {
      const args = node.childForFieldName('arguments')
      const firstArg = args?.namedChild(0)
      if (firstArg?.type === 'string') {
        const specifier = stringLiteralText(firstArg)
        if (specifier) {
          out.push({ specifier, line: node.startPosition.row + 1, snippet: clipSnippet(node.text), bindings: requireBindings(node) })
        }
      }
    }
  }

  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i)
    if (child) collectJsImports(child, out)
  }
}

// ── Python import collection ───────────────────────────────────────────────

export interface RawPyImport {
  modulePath: string // dotted path with the leading dots stripped, e.g. 'utils.auth'
  level: number // count of leading dots; 0 = absolute import
  names: string[] // the imported names after `import` — each may be a submodule
  line: number
  snippet: string
  // The names bound locally (an `as` alias over the imported name). Read by the
  // dependency-import phase; first-party resolution keys on `names`.
  bindings?: string[]
}

// Local names a `from`-import binds: each name, or its `as` alias.
function collectPyBindings(node: Parser.SyntaxNode, out: string[]): void {
  if (node.type === 'aliased_import') {
    const local = node.childForFieldName('alias') ?? node.childForFieldName('name')
    if (local) out.push(local.text)
    return
  }
  if (node.type === 'dotted_name') {
    out.push(node.text)
    return
  }
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i)
    if (child) collectPyBindings(child, out)
  }
}

// Collects the imported names from the tail of a `from`-import — the part
// after the `import` keyword. Pushes each `name` (and the original name of an
// `as`-aliased import); descends into a parenthesised list so `from app import
// (config, db)` reads the same as the unparenthesised form. A wildcard `*`
// has no name and is left for the module-file fallback in resolution.
function collectImportedNames(node: Parser.SyntaxNode, out: string[]): void {
  if (node.type === 'aliased_import') {
    const nameNode = node.childForFieldName('name')
    if (nameNode) out.push(nameNode.text)
    return
  }
  if (node.type === 'dotted_name') {
    out.push(node.text)
    return
  }
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i)
    if (child) collectImportedNames(child, out)
  }
}

// Walks the AST for `from X import a, b` / `from .X import a`. Bare `import X`
// statements name modules without resolving to a single file (`import os.path`
// doesn't tell us which file in `os` got used), so Phase 2 limits itself to
// the `from`-form per the resolution rules in the contract. The imported names
// matter: `from app import config` names the `config` submodule, not a symbol
// on `app/__init__.py`, so resolution keys on them (see resolvePyImport).
export function collectPyImports(node: Parser.SyntaxNode, out: RawPyImport[]): void {
  if (node.type === 'import_from_statement') {
    let level = 0
    let modulePath = ''
    const names: string[] = []
    const bindings: string[] = []
    let pastFrom = false
    let pastImport = false

    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i)
      if (!child) continue
      if (!pastFrom) {
        if (child.type === 'from') pastFrom = true
        continue
      }
      if (!pastImport) {
        if (child.type === 'import') {
          pastImport = true
          continue
        }
        // The `from`-module spec, before the `import` keyword.
        if (child.type === 'relative_import') {
          for (let j = 0; j < child.childCount; j++) {
            const rc = child.child(j)
            if (!rc) continue
            // tree-sitter-python groups every leading dot into a single
            // import_prefix node — `..` parses as one import_prefix with two
            // `.` children, not two import_prefix nodes. Count the `.` tokens,
            // not the prefix nodes, or multi-dot imports under-count `level`
            // and resolve onto the wrong (sometimes self) target (#457).
            if (rc.type === 'import_prefix') {
              for (let k = 0; k < rc.childCount; k++) {
                if (rc.child(k)?.type === '.') level++
              }
            } else if (rc.type === 'dotted_name') modulePath = rc.text
          }
        } else if (child.type === 'dotted_name') {
          modulePath = child.text
        }
        continue
      }
      // Past the `import` keyword — the imported names.
      collectImportedNames(child, names)
      collectPyBindings(child, bindings)
    }

    if (level > 0 || modulePath) {
      out.push({ modulePath, level, names, line: node.startPosition.row + 1, snippet: clipSnippet(node.text), bindings })
    }
  }

  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i)
    if (child) collectPyImports(child, out)
  }
}

// Bare `import X` / `import X.Y as Z` statements, one entry per imported module.
// First-party resolution doesn't read these (see collectPyImports); the
// dependency-import phase does, since `import requests` is how most code pulls in
// a package. `import a.b` binds `a`; `import a.b as z` binds `z`.
export function collectPyBareImports(node: Parser.SyntaxNode, out: RawPyImport[]): void {
  if (node.type === 'import_statement') {
    for (const child of node.namedChildren) {
      let modulePath: string
      let local: string
      if (child.type === 'dotted_name') {
        modulePath = child.text
        local = modulePath.split('.')[0]!
      } else if (child.type === 'aliased_import') {
        const name = child.childForFieldName('name')
        const alias = child.childForFieldName('alias')
        if (!name) continue
        modulePath = name.text
        local = alias?.text ?? modulePath.split('.')[0]!
      } else continue
      out.push({ modulePath, level: 0, names: [], line: node.startPosition.row + 1, snippet: clipSnippet(node.text), bindings: [local] })
    }
    return
  }
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i)
    if (child) collectPyBareImports(child, out)
  }
}

// ── filesystem resolution helpers ──────────────────────────────────────────

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

// An import that escapes the service directory (`../../other-service/x`)
// isn't an intra-service edge — Phase 2 is scoped to within-service module
// dependencies (file-awareness.md §10).
function isWithinOrAt(candidate: string, dir: string): boolean {
  const rel = path.relative(dir, candidate)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function isWithinServiceDir(candidate: string, serviceDir: string): boolean {
  const rel = path.relative(serviceDir, candidate)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

const JS_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']
const JS_INDEX_FILES = JS_EXTENSIONS.map((ext) => `index${ext}`)

// Try `base`, `base.<ext>`, and `base/index.<ext>` in TypeScript-resolution
// order. Returns the service-relative posix path of the first hit.
async function firstExistingCandidate(
  base: string,
  serviceDir: string,
): Promise<string | null> {
  for (const ext of JS_EXTENSIONS) {
    const candidate = base + ext
    if (isWithinServiceDir(candidate, serviceDir) && (await fileExists(candidate))) {
      return toPosix(path.relative(serviceDir, candidate))
    }
  }
  for (const indexFile of JS_INDEX_FILES) {
    const candidate = path.join(base, indexFile)
    if (isWithinServiceDir(candidate, serviceDir) && (await fileExists(candidate))) {
      return toPosix(path.relative(serviceDir, candidate))
    }
  }
  return null
}

export interface TsPathConfig {
  paths: Record<string, string[]>
  baseDir: string // absolute directory compilerOptions.baseUrl resolves against
}

// `tsconfig.json` at the service root, following relative `extends` (at most five levels; the nearest `paths`
// wins, static-extraction.md "Imports between a workspace's packages"). Targets resolve against the `baseUrl` of the
// file that sets it, or the directory of the file that declares `paths` when none does. Comments and trailing commas
// are allowed, as TypeScript allows them.
const MAX_TSCONFIG_EXTENDS = 5

async function readTsconfig(file: string): Promise<{ extends?: unknown; compilerOptions?: { paths?: Record<string, string[]>; baseUrl?: string } } | null> {
  let raw: string
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch {
    return null
  }
  try {
    return JSON.parse(maskCommentsInSource(raw).replace(/,(\s*[}\]])/g, '$1')) as never
  } catch (err) {
    recordExtractionError('import alias resolution', file, err)
    return null
  }
}

export async function loadTsPathConfig(serviceDir: string, within?: string): Promise<TsPathConfig | null> {
  // `extends` is followed only inside `within` (the scan root), by real path, so a config above the repository or
  // behind a symlink out of it is never read. Without it, only the service's own tsconfig.json is read.
  const root = within ? await fs.realpath(within).catch(() => path.resolve(within)) : null
  let file: string | null = path.join(serviceDir, 'tsconfig.json')
  let paths: Record<string, string[]> | null = null
  let pathsDir: string | null = null
  let baseDir: string | null = null
  for (let depth = 0; file && depth <= MAX_TSCONFIG_EXTENDS; depth++) {
    // The real path is for the containment check only; paths keep resolving from the path as found, as the
    // service directory they're compared with is.
    if (root) {
      const real = await fs.realpath(file).catch(() => null)
      if (!real || !isWithinOrAt(real, root)) break
    }
    const parsed = await readTsconfig(file)
    if (!parsed) break
    const dir = path.dirname(file)
    const opts = parsed.compilerOptions
    if (!paths && opts?.paths && Object.keys(opts.paths).length > 0) {
      paths = opts.paths
      pathsDir = dir
    }
    if (!baseDir && typeof opts?.baseUrl === 'string') baseDir = path.resolve(dir, opts.baseUrl)
    // A relative `extends` only: a package's shared config holds no repo-local aliases.
    const ext = Array.isArray(parsed.extends) ? parsed.extends[0] : parsed.extends
    if (!root || typeof ext !== 'string' || !(ext.startsWith('./') || ext.startsWith('../'))) break
    const next = path.resolve(dir, ext)
    file = next.endsWith('.json') ? next : `${next}.json`
  }
  if (!paths || !pathsDir) return null
  return { paths, baseDir: baseDir ?? pathsDir }
}

// `paths` patterns in the order TypeScript tries them: an exact match first, then the longest prefix before `*`.
function pathPatterns(paths: Record<string, string[]>, specifier: string): Array<[string, string[], string]> {
  const out: Array<[string, string[], string, number]> = []
  for (const [pattern, targets] of Object.entries(paths)) {
    if (pattern === specifier) out.push([pattern, targets, '', Number.MAX_SAFE_INTEGER])
    else if (pattern.endsWith('/*') && specifier.startsWith(pattern.slice(0, -1))) out.push([pattern, targets, specifier.slice(pattern.length - 1), pattern.length - 1])
  }
  return out.sort((a, b) => b[3] - a[3]).map(([p, t, suffix]) => [p, t, suffix])
}

// The absolute file a `paths` alias names, wherever it is: inside this service or in another package of the
// workspace. Null when no alias matches or no target exists.
export async function resolveTsAliasAnywhere(specifier: string, config: TsPathConfig, within: string): Promise<string | null> {
  for (const [, targets, suffix] of pathPatterns(config.paths, specifier)) {
    for (const target of targets) {
      const targetBase = target.endsWith('/*') ? target.slice(0, -2) : target.replace(/\*$/, '')
      const base = path.resolve(config.baseDir, targetBase, suffix)
      for (const candidate of [base, ...JS_EXTENSIONS.map((e) => base + e), ...JS_INDEX_FILES.map((f) => path.join(base, f))]) {
        try {
          if (!(await fs.stat(candidate)).isFile()) continue
        } catch {
          continue
        }
        // Its real path must be inside the scan root: an alias never reaches out of the repository.
        const real = await fs.realpath(candidate).catch(() => null)
        return real && isWithinOrAt(real, within) ? real : null
      }
    }
  }
  return null
}

// Resolve a bare specifier against `compilerOptions.paths`: an exact pattern first, then the wildcard with the
// longest prefix, as TypeScript does, trying each mapped target in order. No match anywhere → null.
async function resolveTsAlias(
  specifier: string,
  config: TsPathConfig,
  serviceDir: string,
): Promise<string | null> {
  for (const [, targets, suffix] of pathPatterns(config.paths, specifier)) {

    for (const target of targets) {
      const targetBase = target.endsWith('/*') ? target.slice(0, -2) : target.replace(/\*$/, '')
      const resolvedBase = path.resolve(config.baseDir, targetBase, suffix)
      const hit = await firstExistingCandidate(resolvedBase, serviceDir)
      if (hit) return hit
      // The candidate may already carry its own extension (`@db/mongo.ts`).
      if (isWithinServiceDir(resolvedBase, serviceDir) && (await fileExists(resolvedBase))) {
        return toPosix(path.relative(serviceDir, resolvedBase))
      }
    }
  }
  return null
}

// Resolves a JS/TS module specifier to a service-relative posix path, or
// null when it names something outside the service (node_modules, Node
// builtins, an alias with no tsconfig match, an escaping relative path).
// Exported so the cross-file mongoose resolver (ADR-149) can reuse the same
// specifier→FileNode resolution — extensions, index/barrel files, the .js→.ts
// sibling convention — instead of re-implementing it. Relative specifiers
// resolve without `tsPaths`; a bare specifier needs the alias table (pass null
// to skip aliases).
export async function resolveJsImport(
  specifier: string,
  importerDir: string,
  serviceDir: string,
  tsPaths: TsPathConfig | null,
): Promise<string | null> {
  if (!specifier) return null

  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const base = path.resolve(importerDir, specifier)
    const ext = path.extname(specifier)

    if (ext) {
      // `./foo.js` written against a `.ts` source — the TypeScript ESM
      // convention of naming the post-build extension in source. Try the
      // TS sibling before the literal path.
      if (ext === '.js' || ext === '.jsx') {
        const tsExt = ext === '.jsx' ? '.tsx' : '.ts'
        const tsSibling = base.slice(0, -ext.length) + tsExt
        if (isWithinServiceDir(tsSibling, serviceDir) && (await fileExists(tsSibling))) {
          return toPosix(path.relative(serviceDir, tsSibling))
        }
      }
      if (isWithinServiceDir(base, serviceDir) && (await fileExists(base))) {
        return toPosix(path.relative(serviceDir, base))
      }
      // `path.extname` reads the tail of a dotted module name — `foo.controller`,
      // `bar.model`, `x.service` (the NestJS / Angular / RealWorld convention) — as
      // an extension, but the file on disk is `foo.controller.ts`. When the literal
      // path doesn't exist and the "extension" isn't one we compile, the dot is part
      // of the module name: resolve the whole specifier as extensionless.
      if (!JS_EXTENSIONS.includes(ext)) {
        return firstExistingCandidate(base, serviceDir)
      }
      return null
    }

    return firstExistingCandidate(base, serviceDir)
  }

  // Bare specifier — only a registered TS path alias can make this
  // intra-service. Anything else is node_modules / a Node builtin.
  if (tsPaths) return resolveTsAlias(specifier, tsPaths, serviceDir)
  return null
}

// Resolves a Python `from`-import to the service-relative posix paths it
// touches — one per imported module. Relative imports (level > 0) walk up from
// the importing module's directory; absolute imports match against the service
// source tree directly.
//
// `from app import config` names the `config` *submodule* (app/config.py), not
// a symbol re-exported by app/__init__.py. Resolving the whole statement onto
// the package's __init__.py was wrong: every intra-package import collapsed
// onto one target and the per-(source,target) edge dedup then made the second
// such dependency invisible. So we key on each imported name, resolving it to
// its own module file, and fall back to the package/module file only for names
// that aren't submodules (plain symbols, or a `*` wildcard).
async function resolvePyImport(
  imp: RawPyImport,
  importerPath: string,
  serviceDir: string,
): Promise<string[]> {
  let baseDir: string
  if (imp.level > 0) {
    baseDir = path.dirname(importerPath)
    for (let i = 1; i < imp.level; i++) baseDir = path.dirname(baseDir)
  } else {
    baseDir = serviceDir
  }

  // The on-disk base of the `from`-module. `from app import x` → app/ ;
  // `from . import x` → the importer's own package directory (modulePath empty).
  const moduleBase = imp.modulePath
    ? path.join(baseDir, imp.modulePath.split('.').join('/'))
    : baseDir

  const resolved = new Set<string>()
  let needModuleFile = imp.names.length === 0 // wildcard / unparsed → the module itself

  for (const name of imp.names) {
    const submoduleFile = path.join(moduleBase, `${name}.py`)
    const subpackageInit = path.join(moduleBase, name, '__init__.py')
    if (isWithinServiceDir(submoduleFile, serviceDir) && (await fileExists(submoduleFile))) {
      resolved.add(toPosix(path.relative(serviceDir, submoduleFile)))
    } else if (isWithinServiceDir(subpackageInit, serviceDir) && (await fileExists(subpackageInit))) {
      resolved.add(toPosix(path.relative(serviceDir, subpackageInit)))
    } else {
      // Not a submodule — the name is a symbol defined in the module itself.
      needModuleFile = true
    }
  }

  if (needModuleFile) {
    // An empty modulePath (`from . import x`) has no module file of its own —
    // the package is the directory, so only its __init__.py applies.
    const moduleFileCandidates = imp.modulePath
      ? [`${moduleBase}.py`, path.join(moduleBase, '__init__.py')]
      : [path.join(moduleBase, '__init__.py')]
    for (const candidate of moduleFileCandidates) {
      if (isWithinServiceDir(candidate, serviceDir) && (await fileExists(candidate))) {
        resolved.add(toPosix(path.relative(serviceDir, candidate)))
        break
      }
    }
  }

  return [...resolved]
}

async function resolveGoImport(
  specifier: string,
  modulePath: string,
  serviceDir: string,
): Promise<string | null> {
  if (specifier !== modulePath && !specifier.startsWith(`${modulePath}/`)) return null
  const suffix = specifier === modulePath ? '' : specifier.slice(modulePath.length + 1)
  const dir = path.join(serviceDir, suffix)
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
  const candidates = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.go') && !entry.name.endsWith('_test.go'))
    .map((entry) => path.join(dir, entry.name))
  if (candidates.length !== 1) return null
  return toPosix(path.relative(serviceDir, candidates[0]!))
}

// ── edge emission ──────────────────────────────────────────────────────────

function emitImportEdge(
  graph: NeatGraph,
  serviceName: string,
  importerFileId: string,
  importerRelPath: string,
  importeeRelPath: string,
  line: number,
  snippet: string,
  // Another package of the workspace, for an import that crosses packages (neat#2482).
  importeeService: string = serviceName,
): number {
  const importeeFileId = fileId(importeeService, importeeRelPath)
  // Phase 1 enumerates every source file unconditionally; a resolved path
  // that isn't a FileNode is outside SERVICE_FILE_EXTENSIONS or otherwise
  // wasn't walked — not an intra-service module edge.
  if (!graph.hasNode(importeeFileId)) return 0

  // A file whose import resolves to itself (barrel re-export / path-alias cycle)
  // is not a dependency edge, and a self-loop throws in graphology (allowSelfLoops
  // is off) — which today kills the whole extraction. Skip it: a self-import is a
  // non-edge, not a per-file failure worth logging. [surfaced extracting n8n]
  if (importerFileId === importeeFileId) return 0

  const edgeId = extractedEdgeId(importerFileId, importeeFileId, EdgeType.IMPORTS)
  declared(graph, 'edge', edgeId)
  if (graph.hasEdge(edgeId)) return 0

  const edge: GraphEdge = {
    id: edgeId,
    source: importerFileId,
    target: importeeFileId,
    type: EdgeType.IMPORTS,
    provenance: Provenance.EXTRACTED,
    confidence: confidenceForExtracted('structural'),
    evidence: { file: importerRelPath, line, snippet },
  }
  graph.addEdgeWithKey(edgeId, importerFileId, importeeFileId, edge)
  return 1
}

// A bare specifier that names a file in another package of the workspace: through a `paths` alias, or by the
// package's name (static-extraction.md, "Imports between a workspace's packages"). Null stays external.
export async function resolveAcrossPackages(
  specifier: string,
  service: DiscoveredService,
  tsPaths: TsPathConfig | null,
  workspace: WorkspaceIndex,
): Promise<{ service: string; rel: string } | null> {
  if (specifier.startsWith('.') || specifier.startsWith('/')) return null
  if (tsPaths) {
    const abs = await resolveTsAliasAnywhere(specifier, tsPaths, workspace.root)
    if (abs) {
      const owner = ownerOf(abs, workspace)
      return owner && owner.service !== service.pkg.name ? owner : null
    }
  }
  return resolveWorkspaceImport(specifier, service.dir, workspace)
}

// ── producer ───────────────────────────────────────────────────────────────

// `scanPath` is the scan root: imports between packages are linked only inside it (neat#2482). Without it, none are.
export async function addImports(
  graph: NeatGraph,
  services: DiscoveredService[],
  scanPath?: string,
): Promise<{ nodesAdded: number; edgesAdded: number }> {
  const jsParser = makeJsParser()
  const pyParser = makePyParser()
  const goParser = makeGoParser()
  let edgesAdded = 0

  const goModulePaths = new Map<string, string | null>()
  // Imports between a workspace's packages (neat#2482): built once, read only for a bare specifier that resolves
  // nowhere inside its own package.
  let workspace: WorkspaceIndex | null = null
  for (const service of services) {
    const tsPaths = await loadTsPathConfig(service.dir, scanPath)
    const files = await loadSourceFiles(service.dir, service.excludeDirs)

    for (const file of files) {
      // ADR-065 §1 — test-scope exclusion. The file stays a FileNode (Phase 1);
      // only its outbound module edges are filtered (file-awareness.md §10).
      if (isTestPath(file.path)) continue

      const relFile = toPosix(path.relative(service.dir, file.path))
      const importerFileId = fileId(service.pkg.name, relFile)
      const isPython = path.extname(file.path) === '.py'
      const isGo = path.extname(file.path) === '.go'

      // Ruby is a route-and-service-grain pilot (ADR-173): `.rb` files are
      // FileNodes and their routes.rb is read, but Ruby's autoload-driven
      // require graph isn't modelled yet — parsing it with the JS grammar would
      // fabricate nothing useful, so skip. Ruby import resolution is a later rung.
      if (path.extname(file.path) === '.rb') continue

      // PHP is a route-and-service-grain pilot (ADR-177): `.php` files are
      // FileNodes and Laravel's routes/*.php are read, but PHP's PSR-4 autoload
      // require graph isn't modelled yet — parsing it with the JS grammar would
      // fabricate nothing useful, so skip. PHP import resolution is a later rung.
      if (path.extname(file.path) === '.php') continue

      if (isGo) {
        let goImports: RawImport[] = []
        try {
          const tree = parseSource(goParser, file.content)
          collectGoImports(tree.rootNode, goImports)
        } catch (err) {
          recordExtractionError('import extraction', file.path, err)
          continue
        }
        // go.mod's module line, or a dep-layout repo's inferred import path (ADR-256).
        let modulePath = goModulePaths.get(service.dir)
        if (modulePath === undefined) {
          modulePath = (await readGoModule(service.dir))?.module ?? null
          goModulePaths.set(service.dir, modulePath)
        }
        if (!modulePath) continue
        for (const imp of goImports) {
          const resolved = await resolveGoImport(imp.specifier, modulePath, service.dir)
          if (!resolved) continue
          edgesAdded += emitImportEdge(graph, service.pkg.name, importerFileId, relFile, resolved, imp.line, imp.snippet)
        }
        continue
      }

      if (isPython) {
        let pyImports: RawPyImport[] = []
        try {
          const tree = parseSource(pyParser, file.content)
          collectPyImports(tree.rootNode, pyImports)
        } catch (err) {
          recordExtractionError('import extraction', file.path, err)
          continue
        }
        for (const imp of pyImports) {
          const resolvedPaths = await resolvePyImport(imp, file.path, service.dir)
          for (const resolved of resolvedPaths) {
            edgesAdded += emitImportEdge(
              graph,
              service.pkg.name,
              importerFileId,
              relFile,
              resolved,
              imp.line,
              imp.snippet,
            )
          }
        }
        continue
      }

      // JS/TS only. C#, Java, Kotlin, Rust and C++ files read their imports
      // elsewhere and are not parsed as JavaScript (#1821).
      if (!(path.extname(file.path) in GRAMMAR_BY_EXT)) continue
      let jsImports: RawImport[] = []
      try {
        const tree = parseSource(jsParser, file.content)
        collectJsImports(tree.rootNode, jsImports)
      } catch (err) {
        recordExtractionError('import extraction', file.path, err)
        continue
      }
      for (const imp of jsImports) {
        const resolved = await resolveJsImport(imp.specifier, path.dirname(file.path), service.dir, tsPaths)
        if (!resolved) {
          if (!scanPath) continue
          if (!workspace) {
            workspace = await buildWorkspaceIndex(services, scanPath)
            // A workspace file past the reader's limit is named once per pass, here; the dependency pass builds its own index and stays quiet.
            for (const err of workspace.refused) recordExtractionError('workspace imports', err.file ?? 'pnpm-workspace.yaml', err)
          }
          const across = await resolveAcrossPackages(imp.specifier, service, tsPaths, workspace)
          if (across) edgesAdded += emitImportEdge(graph, service.pkg.name, importerFileId, relFile, across.rel, imp.line, imp.snippet, across.service)
          continue
        }
        edgesAdded += emitImportEdge(
          graph,
          service.pkg.name,
          importerFileId,
          relFile,
          resolved,
          imp.line,
          imp.snippet,
        )
      }
    }
  }

  return { nodesAdded: 0, edgesAdded }
}
