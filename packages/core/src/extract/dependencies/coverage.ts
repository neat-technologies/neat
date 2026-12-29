import { createHash } from 'node:crypto'
import semver from 'semver'
import { comparePep440, parsePep440 } from '../../advisories/pep440.js'
import { REFUSED_PATTERN } from '../errors.js'

// What a service's manifest declares, and whether NEAT knows which version of each is used
// (dependency-inventory.md §3, "Declared packages and the lockfile"). The gate compares the two sides.

export interface DeclaredPackage {
  name: string
  range: string
  /** The lockfile resolves it, or with no lockfile its version is an exact pin. */
  found: boolean
}

export interface PackageCoverage {
  service: string
  ecosystem: 'npm' | 'PyPI'
  /** Relative to the scan, with forward slashes. */
  manifest: string
  /** The lockfile that governs the service, or null when there is none NEAT reads. */
  lockfile: string | null
  /** Set when that lockfile is there and could not be read: a digest of its content, so two sides can be compared. */
  unread: string | null
  declared: DeclaredPackage[]
  /** What locked packages need and the lockfile doesn't have. */
  missing: string[]
  /** Overrides, resolutions and catalog entries (`name@range`) the locked versions don't follow. */
  stale?: string[]
  /** The lockfiles in the directory it was read from, when there can be more than one. */
  beside?: string[]
  /** Another file than the service's own manifest, read or not. */
  included?: true
}

/** What one resolver says of a declaration, before the paths are known. */
export interface LockAnswer {
  declared: DeclaredPackage[]
  missing: string[]
  stale?: string[]
}

export type Declaration = { name: string; range: string; optional: boolean }

interface NpmManifest {
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

// First-party code by path or workspace, and git addresses: never looked up by version.
export const LOCAL = /^(?:workspace|file|link|portal|git|github|gitlab|bitbucket|gist|git\+[a-z]+|ssh):|^(?:\.{1,2}|~)?\/|^[\w.-]+\/[\w.-]+(?:#.*)?$|\.git(?:#.*)?$/

/** The packages a manifest declares, without peers, first-party paths and the workspace's own packages. */
export function declarationsOf(manifest: NpmManifest, own: { has(name: string): boolean }): Declaration[] {
  const out = new Map<string, Declaration>()
  const add = (deps: Record<string, string> | undefined, optional: boolean): void => {
    for (const [name, range] of Object.entries(deps ?? {})) {
      if (typeof range !== 'string' || LOCAL.test(range) || own.has(name)) continue
      out.set(name, { name, range: range.trim(), optional })
    }
  }
  add(manifest.devDependencies, false)
  add(manifest.dependencies, false)
  // npm reads a name in both as optional.
  add(manifest.optionalDependencies, true)
  return [...out.values()]
}

/** Whether a root manifest's `overrides` or `resolutions` names a package: its locked version need not match the range. */
export function overridden(name: string, ...from: unknown[]): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // `name`, `name@range`, `parent/name`, `parent>name`, `**/name`.
  const key = new RegExp(`(?:^|[/>])${escaped}(?:@.*)?$`)
  const within = (v: unknown): boolean =>
    v !== null && typeof v === 'object' && Object.entries(v).some(([k, inner]) => key.test(k) || within(inner))
  return from.some(within)
}

/** A lockfile entry's version, or undefined when it isn't one, so nothing could be looked up by it. */
export function locked(version: unknown): string | undefined {
  return typeof version === 'string' && semver.valid(version, { loose: true }) !== null ? version : undefined
}

/**
 * The overrides that name one package everywhere, as `name@range`, that a locked version doesn't follow. Only
 * plain versions and ranges are taken.
 */
export function staleOverrides(overrides: unknown, versions: ReadonlyMap<string, readonly string[]>, oneIsEnough = false): string[] {
  if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) return []
  const named = new Map<string, number>()
  const count = (v: unknown): void => {
    if (v === null || typeof v !== 'object') return
    for (const [key, inner] of Object.entries(v)) {
      const name = /(?:^|[/>])((?:@[^/@>]+\/)?[^/@>]+)(?:@.*)?$/.exec(key)?.[1]
      if (name !== undefined) named.set(name, (named.get(name) ?? 0) + 1)
      count(inner)
    }
  }
  count(overrides)
  const out: string[] = []
  for (const [key, value] of Object.entries(overrides)) {
    const name = key.replace(/^\*\*\//, '')
    if (typeof value !== 'string') continue
    // With a narrower one for the same package, more than one version is right.
    if ((named.get(name) ?? 0) > 1) continue
    const range = value.replace(/^npm:(?=[^@]*$)/, '')
    if (semver.validRange(range, { loose: true }) === null) continue
    const at = versions.get(name) ?? []
    if (at.some((v) => !allows(range, v)) && !(oneIsEnough && at.some((v) => allows(range, v)))) out.push(`${name}@${range}`)
  }
  return out
}

/** Every version by package name, for the overrides above. */
export function byName(entries: Iterable<readonly [string, string]>): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const [name, version] of entries) {
    const same = out.get(name)
    if (same) same.push(version)
    else out.set(name, [version])
  }
  return out
}

/** Whether a resolved version is one the range allows. A range that isn't semver (a tag, a git address) says nothing: false. */
export function allows(range: string, version: string): boolean {
  const wanted = /^npm:(?:@[^/]+\/)?[^@]+@(.+)$/.exec(range)?.[1] ?? range
  return semver.validRange(wanted, { loose: true }) !== null && semver.satisfies(version, wanted, { loose: true, includePrerelease: true })
}

/** Whether a Python version is one a specifier allows, or null when the specifier isn't one this reads. */
export function allowsPython(specifier: string, version: string): boolean | null {
  const v = parsePep440(version)
  if (!v) return null
  for (const part of specifier.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (part === '*') continue
    const m = /^(===?|!=|~=|>=|<=|>|<|\^|~)?\s*(\d[^\s]*)$/.exec(part)
    if (!m) return null
    const op = m[1] ?? '=='
    const wild = m[2]!.endsWith('.*')
    const text = m[2]!.replace(/\.\*$/, '')
    const at = parsePep440(text)
    if (!at) return null
    const order = comparePep440({ ...v, local: null }, { ...at, local: null })
    const under = (keep: number): boolean => at.release.slice(0, keep).every((n, i) => (v.release[i] ?? 0) === n)
    if (op === '==' || op === '===') { if (wild ? !under(at.release.length) : order !== 0) return false }
    else if (op === '!=') { if (wild ? under(at.release.length) : order === 0) return false }
    else if (op === '>=') { if (order < 0) return false }
    else if (op === '<=') { if (order > 0) return false }
    else if (op === '>') { if (order <= 0) return false }
    else if (op === '<') { if (order >= 0) return false }
    else if (op === '~=') { if (order < 0 || !under(Math.max(1, at.release.length - 1))) return false }
    else if (op === '~') { if (order < 0 || !under(Math.min(2, at.release.length))) return false }
    else {
      // Poetry's caret: nothing up to and including the first number that isn't 0 changes.
      const first = at.release.findIndex((n) => n !== 0)
      if (order < 0 || !under(first < 0 ? at.release.length : first + 1)) return false
    }
  }
  return true
}

/** The digest an unreadable lockfile is compared by. Null content is a file that is there and gives no text. */
export function unreadMark(raw: string | null): string {
  return raw === null ? 'no text' : createHash('sha256').update(raw).digest('hex')
}

export interface PackageGaps {
  /** Files that could not be read. */
  files: string[]
  /** Packages whose version isn't known, each with the manifest that declares it. */
  packages: Array<{ name: string; manifest: string }>
  /** Lockfiles base had and head doesn't. */
  gone: string[]
  /** A lockfile head added next to the one base used, which is still there. */
  second: Array<{ added: string; kept: string }>
  /** Files that could not be read on head, the same on base, so the answer stays and the note names them. */
  sameUnread: string[]
  /** Declared packages with a range and no lockfile on either side. They were not looked up. */
  unlocked: number
}

interface CoverageRead {
  packageCoverage?: PackageCoverage[]
  errorEntries?: Array<{ producer: string; file: string }>
}

/** The files the inventory reads packages from, by name. A requirements file can include one with any other. */
export const isDependencyFile = (rel: string): boolean =>
  /(?:^|\/)(?:package\.json|npm-shrinkwrap\.json|package-lock\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|\.yarnrc\.yml|pyproject\.toml|uv\.lock|poetry\.lock|requirements[^/]*(?:\/[^/]+)?\.(?:txt|in))$/.test(rel) &&
  !/(?:^|\/)node_modules\//.test(rel)

/**
 * How large such a file may be in a copy of a commit. JSON is quicker to read than YAML and TOML, so it has
 * more room. Both limits are set above what real repositories hold.
 */
export const dependencyFileLimit = (rel: string): number => (/\.(?:ya?ml|lock)$/.test(rel) ? 8 : 64) * 1024 * 1024

const MANIFEST = /(?:^|\/)(?:package\.json|pyproject\.toml|requirements[^/]*\.txt)$/

const WORKSPACE_LIST = /(?:^|[\\/])(?:package\.json|pnpm-workspace\.yaml)$/

const nameOf = (id: string): string => id.replace(/(?!^)@.*$/, '')

/** What of head's packages isn't known, for what the change added, changed or lost (no-regression-gate.md section 3). */
export function packageGaps(base: CoverageRead | undefined, head: CoverageRead | undefined): PackageGaps {
  const files = new Set<string>()
  const sameUnread = new Set<string>()
  const gone = new Set<string>()
  const packages = new Map<string, { name: string; manifest: string }>()
  const second = new Map<string, { added: string; kept: string }>()
  let unlocked = 0
  // With a workspace pattern left unread, which packages are members isn't known, so neither is the lockfile each uses,
  // and nothing said of them here would be sure. The file counts as refused, which leaves `security` unknown and named.
  if ([base, head].some((r) => r?.errorEntries?.some((e) => e.producer === REFUSED_PATTERN && WORKSPACE_LIST.test(e.file)))) {
    return { files: [], packages: [], gone: [], second: [], sameUnread: [], unlocked: 0 }
  }
  // A repository can have thousands of them, so each is found by its key.
  const before = new Map<string, { first?: PackageCoverage; byManifest: Map<string, PackageCoverage> }>()
  const byPath = new Map<string, PackageCoverage>()
  const pathOf = (c: PackageCoverage): string => `${c.ecosystem} ${c.manifest}`
  const keyOf = (c: PackageCoverage): string => `${c.ecosystem} ${c.service}`
  for (const c of base?.packageCoverage ?? []) {
    const at = before.get(keyOf(c)) ?? { byManifest: new Map<string, PackageCoverage>() }
    if (!c.included) at.first ??= c
    if (!at.byManifest.has(c.manifest)) at.byManifest.set(c.manifest, c)
    before.set(keyOf(c), at)
    if (!byPath.has(pathOf(c))) byPath.set(pathOf(c), c)
  }
  for (const h of head?.packageCoverage ?? []) {
    const same = before.get(keyOf(h))
    // What a requirements file includes is paired only with itself: another file's answer isn't its own.
    // A service base doesn't have under this name can be one that was renamed.
    const b = same ? (same.byManifest.get(h.manifest) ?? (h.included ? undefined : same.first)) : byPath.get(pathOf(h))
    const was = new Map((b?.declared ?? []).map((d) => [d.name, d]))
    if (h.unread !== null) {
      const unchanged = b?.unread === h.unread && h.declared.length === was.size && h.declared.every((d) => was.get(d.name)?.range === d.range)
      ;(unchanged ? sameUnread : files).add(h.lockfile ?? h.manifest)
      continue
    }
    if (h.lockfile === null) {
      // A requirements file is its own manifest: one base couldn't read and head can isn't a lockfile gone.
      if (b?.lockfile && b.lockfile !== b.manifest) gone.add(b.lockfile)
      else unlocked += h.declared.filter((d) => !d.found).length
      continue
    }
    if (b?.lockfile && b.lockfile !== h.lockfile && h.beside?.includes(b.lockfile) && !b.beside?.includes(h.lockfile)) {
      second.set(h.lockfile, { added: h.lockfile, kept: b.lockfile })
    }
    for (const d of h.declared) {
      const old = was.get(d.name)
      // Nothing was known on base without a lockfile it could read, so there is no mismatch base already had.
      if (!d.found && (!b?.lockfile || b.unread !== null || !old || old.range !== d.range || old.found)) packages.set(`${h.manifest} ${d.name}`, { name: d.name, manifest: h.manifest })
    }
    if (b?.lockfile && b.unread === null) {
      const had = new Set(b.missing.map(nameOf))
      for (const m of h.missing.map(nameOf)) if (!had.has(m)) packages.set(`${h.lockfile} ${m}`, { name: m, manifest: h.lockfile })
      const were = new Set(b.stale ?? [])
      for (const s of h.stale ?? []) if (!were.has(s)) packages.set(`${h.lockfile} ${nameOf(s)}`, { name: nameOf(s), manifest: h.lockfile })
    }
  }
  const failed = (r: CoverageRead | undefined): string[] =>
    (r?.errorEntries ?? []).map((e) => e.file.split('\\').join('/')).filter((f) => MANIFEST.test(f))
  const already = new Set(failed(base))
  for (const f of failed(head)) (already.has(f) ? sameUnread : files).add(f)
  return { files: [...files].sort(), packages: [...packages.values()], gone: [...gone].sort(), second: [...second.values()], sameUnread: [...sameUnread].sort(), unlocked }
}

// Names come from the repository, so only what a path or a package name is made of is shown.
const shown = (s: string, max: number): string => {
  const plain = s.replace(/[^\w@./+-]/g, '?')
  return plain.length > max ? `...${plain.slice(-(max - 3))}` : plain
}

// What stands for the files a requirements file includes by address, and for those past the limit on how many are read.
export const BY_ADDRESS = ':address'
export const PAST_LIMIT = ':rest'
const file = (s: string, max: number): string => {
  const end = [BY_ADDRESS, PAST_LIMIT].find((e) => s.endsWith(e))
  if (end === undefined) return shown(s, max)
  return `${end === BY_ADDRESS ? 'An address' : 'A later file'} in ${shown(s.slice(0, -end.length), max - 16)}`
}

/** The one line that says what isn't known, at most 200 characters with the name first; null when all is known. */
export function gapNote(g: PackageGaps): string | null {
  const more = (n: number): string => (n > 1 ? ` and ${n - 1} more` : '')
  if (g.files.length > 0) return `${file(g.files[0]!, 80)}${more(g.files.length)} could not be read, so NEAT doesn't know which packages are used.`
  if (g.gone.length > 0) return `${shown(g.gone[0]!, 80)}${more(g.gone.length)} is gone or no longer covers a service, so NEAT doesn't know which package versions are used.`
  if (g.second.length > 0) return `${shown(g.second[0]!.added, 55)} is new beside ${shown(g.second[0]!.kept, 55)}, so NEAT doesn't know which one is installed from.`
  if (g.packages.length > 0) {
    const p = g.packages[0]!
    return `${shown(p.name, 45)}${more(g.packages.length)} (${shown(p.manifest, 50)}): the lockfile has no matching version.`
  }
  return null
}

/** What a pass says of packages it didn't look up: a file neither side could read, else no lockfile. Null when neither. */
export function passNote(g: PackageGaps): string | null {
  if (g.sameUnread.length > 0) {
    const n = g.sameUnread.length
    return `${file(g.sameUnread[0]!, 60)}${n > 1 ? ` and ${n - 1} more` : ''} could not be read, on base or on head, so its packages were not looked up. This change didn't alter them.`
  }
  return g.unlocked === 0
    ? null
    : `${g.unlocked} declared package(s) not looked up: there is no lockfile NEAT reads, and the manifest doesn't give an exact version.`
}
