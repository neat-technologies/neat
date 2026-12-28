// Imports between a workspace's packages (static-extraction.md, "Imports between a workspace's packages",
// neat#2482). A bare specifier that names another package of the same workspace resolves to that package's
// source file, so blast radius can follow it. A name no workspace package carries stays external.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { DiscoveredService } from './shared.js'
import { expandWorkspaceGlobs, workspaceGlobs } from './services.js'

const WORKSPACE_VERSION = /^(?:workspace:|file:|link:|portal:)/
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']
const BUILT_DIRS = new Set(['dist', 'build', 'lib', 'out'])
const CONDITIONS = ['source', 'import', 'module', 'default', 'require', 'node', 'types']
const ENTRY_FIELDS = ['source', 'module', 'main', 'types', 'typings']

interface RawPackage {
  name?: unknown
  exports?: unknown
  dependencies?: Record<string, unknown>
  devDependencies?: Record<string, unknown>
  peerDependencies?: Record<string, unknown>
  [field: string]: unknown
}

export interface WorkspacePackage {
  /** The service's name, which its FileNodes are keyed by. */
  service: string
  dir: string
  pkg: RawPackage
}

export interface WorkspaceIndex {
  byName: Map<string, WorkspacePackage>
  /** Every discovered service directory, deepest first, so a nested package owns its own files. */
  owners: Array<{ dir: string; service: string }>
  /** The workspace root each service directory belongs to, when one declares it. */
  rootOf: Map<string, string>
  /** The importer's own manifest, by service directory. */
  manifests: Map<string, RawPackage>
}

async function readJson(file: string): Promise<RawPackage | null> {
  try {
    const v = JSON.parse(await fs.readFile(file, 'utf8')) as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as RawPackage) : null
  } catch {
    return null
  }
}

/** The workspace globs a directory declares: its `package.json` `workspaces`, else `pnpm-workspace.yaml`'s `packages`. */
async function globsAt(dir: string): Promise<string[] | null> {
  const pkg = await readJson(path.join(dir, 'package.json'))
  const fromPkg = pkg ? workspaceGlobs(pkg as { workspaces?: string[] | { packages?: string[] } }) : null
  if (fromPkg && fromPkg.length > 0) return fromPkg
  try {
    const y = parseYaml(await fs.readFile(path.join(dir, 'pnpm-workspace.yaml'), 'utf8')) as { packages?: unknown } | null
    const list = Array.isArray(y?.packages) ? y!.packages.filter((p): p is string => typeof p === 'string') : []
    return list.length > 0 ? list : null
  } catch {
    return null
  }
}

function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** Index the JavaScript packages among the discovered services, and which workspace each belongs to. */
export async function buildWorkspaceIndex(services: readonly DiscoveredService[]): Promise<WorkspaceIndex> {
  const byName = new Map<string, WorkspacePackage>()
  const manifests = new Map<string, RawPackage>()
  const owners = services.map((s) => ({ dir: path.resolve(s.dir), service: s.pkg.name })).sort((a, b) => b.dir.length - a.dir.length)
  for (const s of services) {
    const pkg = await readJson(path.join(s.dir, 'package.json'))
    if (!pkg) continue
    manifests.set(path.resolve(s.dir), pkg)
    // A name two packages declare is ambiguous: neither is linked by name.
    if (typeof pkg.name === 'string' && pkg.name !== '') {
      if (byName.has(pkg.name)) byName.set(pkg.name, { service: '', dir: '', pkg: {} })
      else byName.set(pkg.name, { service: s.pkg.name, dir: path.resolve(s.dir), pkg })
    }
  }
  for (const [name, p] of byName) if (p.service === '') byName.delete(name)

  // Workspace roots: any ancestor of a service (or the service itself) that declares workspace globs.
  const rootOf = new Map<string, string>()
  const candidates = new Set<string>()
  for (const { dir } of owners) {
    let d = dir
    for (;;) {
      candidates.add(d)
      const up = path.dirname(d)
      if (up === d) break
      d = up
    }
  }
  const members = new Map<string, Set<string>>()
  for (const root of candidates) {
    if (!owners.some((o) => isWithin(o.dir, root))) continue
    const globs = await globsAt(root)
    if (!globs) continue
    const dirs = await expandWorkspaceGlobs(root, globs.filter((g) => !g.startsWith('!')))
    members.set(root, new Set([root, ...dirs.map((d) => path.resolve(d))]))
  }
  // The nearest root that lists a service is its workspace.
  for (const { dir } of owners) {
    let best: string | null = null
    for (const [root, set] of members) if (set.has(dir) && (best === null || root.length > best.length)) best = root
    if (best) rootOf.set(dir, best)
  }
  return { byName, owners, rootOf, manifests }
}

/** The package name and subpath of a bare specifier, or null for a relative, absolute or builtin one. */
export function splitBareSpecifier(specifier: string): { name: string; subpath: string } | null {
  if (!specifier || specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:') || specifier.includes(':')) return null
  const parts = specifier.split('/')
  if (specifier.startsWith('@')) {
    if (parts.length < 2 || !parts[0]!.slice(1) || !parts[1]) return null
    return { name: `${parts[0]}/${parts[1]}`, subpath: parts.slice(2).join('/') }
  }
  return { name: parts[0]!, subpath: parts.slice(1).join('/') }
}

/** The discovered service that owns an absolute path, and the path relative to it. */
export function ownerOf(abs: string, index: WorkspaceIndex): { service: string; rel: string } | null {
  for (const o of index.owners) {
    if (abs !== o.dir && isWithin(abs, o.dir)) return { service: o.service, rel: path.relative(o.dir, abs).split(path.sep).join('/') }
  }
  return null
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile()
  } catch {
    return false
  }
}

/** `base`, `base.<ext>` or `base/index.<ext>`, the way a relative import resolves; `.js` written for `.ts` too. */
async function sourceCandidate(base: string): Promise<string | null> {
  const ext = path.extname(base)
  if (ext && SOURCE_EXTENSIONS.includes(ext)) {
    if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') {
      const stem = base.slice(0, -ext.length)
      for (const ts of ['.ts', '.tsx', '.mts', '.cts']) if (await isFile(stem + ts)) return stem + ts
    }
    if (!base.endsWith('.d.ts') && (await isFile(base))) return base
  }
  for (const e of SOURCE_EXTENSIONS) if (await isFile(base + e)) return base + e
  for (const e of SOURCE_EXTENSIONS) if (await isFile(path.join(base, `index${e}`))) return path.join(base, `index${e}`)
  return null
}

/** A target inside a package, as source: the file itself, or built output mapped back under `src`. */
async function sourceFor(pkgDir: string, target: string): Promise<string | null> {
  const abs = path.resolve(pkgDir, target)
  if (!isWithin(abs, pkgDir)) return null
  const stripped = abs.replace(/\.d\.(m|c)?ts$/, '')
  const direct = await sourceCandidate(stripped)
  if (direct && !isBuilt(direct, pkgDir)) return direct
  // Built output: the first directory under the package is dist/build/lib/out; the source is under src.
  const rel = path.relative(pkgDir, stripped).split(path.sep)
  if (rel.length > 1 && BUILT_DIRS.has(rel[0]!)) {
    const mapped = await sourceCandidate(path.join(pkgDir, 'src', ...rel.slice(1)))
    if (mapped) return mapped
  }
  return direct
}

function isBuilt(file: string, pkgDir: string): boolean {
  const first = path.relative(pkgDir, file).split(path.sep)[0] ?? ''
  return BUILT_DIRS.has(first)
}

/** The targets a conditional export names, in the order they're tried. */
function conditionTargets(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(conditionTargets)
  if (value && typeof value === 'object') {
    const v = value as Record<string, unknown>
    return CONDITIONS.filter((c) => c in v).flatMap((c) => conditionTargets(v[c]))
  }
  return []
}

/** What `exports` names for a subpath (`.` for the bare name), with `*` patterns. */
function exportTargets(exportsField: unknown, subpath: string): string[] {
  const key = subpath === '' ? '.' : `./${subpath}`
  if (typeof exportsField === 'string' || Array.isArray(exportsField)) return key === '.' ? conditionTargets(exportsField) : []
  if (!exportsField || typeof exportsField !== 'object') return []
  const map = exportsField as Record<string, unknown>
  const isSubpathMap = Object.keys(map).some((k) => k.startsWith('.'))
  if (!isSubpathMap) return key === '.' ? conditionTargets(map) : []
  if (key in map) return conditionTargets(map[key])
  // The longest matching `*` pattern wins.
  let best: { prefix: string; suffix: string; value: unknown } | null = null
  for (const [k, value] of Object.entries(map)) {
    const star = k.indexOf('*')
    if (star < 0) continue
    const prefix = k.slice(0, star)
    const suffix = k.slice(star + 1)
    if (key.startsWith(prefix) && key.endsWith(suffix) && key.length >= prefix.length + suffix.length) {
      if (!best || prefix.length > best.prefix.length) best = { prefix, suffix, value }
    }
  }
  if (!best) return []
  const matched = key.slice(best.prefix.length, key.length - best.suffix.length)
  return conditionTargets(best.value).map((t) => t.split('*').join(matched))
}

/** Whether the importer may link this name: same workspace, or declared with a workspace protocol. */
function linkable(importerDir: string, target: WorkspacePackage, name: string, index: WorkspaceIndex): boolean {
  const root = index.rootOf.get(importerDir)
  if (root && index.rootOf.get(target.dir) === root) return true
  const own = index.manifests.get(importerDir)
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
    const v = own?.[field]?.[name]
    if (typeof v === 'string' && WORKSPACE_VERSION.test(v)) return true
  }
  return false
}

/**
 * The source file a bare specifier names in another package of the importer's workspace, as the owning service and
 * its service-relative path. Null for a name no workspace package carries (external), or one that can't be resolved
 * to a file.
 */
export async function resolveWorkspaceImport(
  specifier: string,
  importerServiceDir: string,
  index: WorkspaceIndex,
): Promise<{ service: string; rel: string } | null> {
  const split = splitBareSpecifier(specifier)
  if (!split) return null
  const target = index.byName.get(split.name)
  const importerDir = path.resolve(importerServiceDir)
  if (!target || target.dir === importerDir) return null
  if (!linkable(importerDir, target, split.name, index)) return null
  const { pkg, dir } = target
  let targets: string[]
  if (pkg.exports !== undefined) targets = exportTargets(pkg.exports, split.subpath)
  else if (split.subpath === '') targets = ENTRY_FIELDS.map((f) => pkg[f]).filter((v): v is string => typeof v === 'string')
  else targets = [split.subpath]
  if (targets.length === 0 && pkg.exports === undefined && split.subpath === '') targets = ['index', 'src/index']
  for (const t of targets) {
    const file = await sourceFor(dir, t)
    if (file) {
      const owner = ownerOf(file, index)
      // A file a nested package owns isn't this package's.
      if (owner && owner.service === target.service) return owner
    }
  }
  return null
}
