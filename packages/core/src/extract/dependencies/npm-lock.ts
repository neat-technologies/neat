import path from 'node:path'
import semver from 'semver'
import { allows, byName, locked, overridden, staleOverrides, type Declaration, type DeclaredPackage } from './coverage.js'
import { TreeFold, type ServiceInventory } from './resolved.js'

// package-lock.json v2/v3 (dependency-inventory.md §3). The `packages` map is
// keyed by install path: "" for the lockfile's root, "node_modules/a",
// "node_modules/a/node_modules/b", and a workspace's own path ("packages/api").
// v1 lockfiles (npm 6) nest `dependencies` instead. `parseNpmLock` turns them into
// the same map, so one walk reads all three.

interface LockEntry {
  name?: string
  version?: string
  link?: boolean
  inBundle?: boolean
  resolved?: string
  dev?: boolean
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
}

export interface PackageLock {
  lockfileVersion?: number
  packages?: Record<string, LockEntry>
}

interface V1Entry {
  version?: string
  requires?: Record<string, string> | boolean
  dependencies?: Record<string, V1Entry>
}

const EXACT = /^\d+\.\d+\.\d+/

function flattenV1(deps: Record<string, V1Entry>, under: string, out: Record<string, LockEntry>): void {
  for (const [name, e] of Object.entries(deps)) {
    const key = `${under}node_modules/${name}`
    const alias = /^npm:((?:@[^/]+\/)?[^@]+)@(.+)$/.exec(e.version ?? '')
    const version = alias?.[2] ?? e.version
    out[key] = {
      ...(alias ? { name: alias[1] } : {}),
      // A git or file address is no version, so it names no package version.
      ...(version && EXACT.test(version) ? { version } : {}),
      ...(e.requires && typeof e.requires === 'object' ? { dependencies: e.requires } : {}),
    }
    if (e.dependencies) flattenV1(e.dependencies, `${key}/`, out)
  }
}

/** A package-lock.json of any version, as v2 and v3 write it. Throws when it isn't one. */
export function parseNpmLock(raw: string): PackageLock {
  const lock = JSON.parse(raw) as PackageLock & { dependencies?: Record<string, V1Entry> }
  if (lock === null || typeof lock !== 'object') throw new Error('not a package-lock.json')
  if (lock.packages && (lock.lockfileVersion ?? 0) >= 2) return lock
  if (lock.lockfileVersion !== 1) throw new Error(`package-lock.json version ${String(lock.lockfileVersion)} is not one NEAT reads`)
  const packages: Record<string, LockEntry> = { '': {} }
  flattenV1(lock.dependencies ?? {}, '', packages)
  return { lockfileVersion: 1, packages }
}

export interface ServiceManifest {
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

// The install path one level up the node_modules chain: "a/node_modules/b" → "a",
// "node_modules/a" → "", "packages/api" → "".
function parentKey(key: string): string {
  const at = key.lastIndexOf('node_modules/')
  if (at <= 0) return ''
  return key.slice(0, at - 1)
}

// Node's resolution algorithm, over lockfile keys: look in the requester's own
// node_modules, then each ancestor's, ending at the root.
function locate(packages: Record<string, LockEntry>, fromKey: string, name: string): string | null {
  let base = fromKey
  for (;;) {
    const candidate = `${base ? `${base}/` : ''}node_modules/${name}`
    if (packages[candidate]) return candidate
    if (base === '') return null
    base = parentKey(base)
  }
}

function nameOf(key: string, entry: LockEntry): string {
  if (entry.name) return entry.name
  const at = key.lastIndexOf('node_modules/')
  return at >= 0 ? key.slice(at + 'node_modules/'.length) : path.posix.basename(key)
}

// What `npm ci` installs is the tarball at `resolved`. One in the registry's usual form names the package and
// version again, and an entry whose two answers differ gives neither.
function resolvedVersion(key: string, entry: LockEntry): string | undefined {
  const version = locked(entry.version)
  const file = /\/-\/([^/?#]+)\.tgz(?:[?#].*)?$/.exec(entry.resolved ?? '')?.[1]
  if (version === undefined || file === undefined) return version
  const name = nameOf(key, entry).split('/').pop()!
  return decodeURIComponentSafe(file) === `${name}-${version.replace(/\+.*$/, '')}` || !/-v?\d+\.\d+\.\d+/.test(file) ? version : undefined
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

function childNames(entry: LockEntry): string[] {
  const peers = Object.keys(entry.peerDependencies ?? {}).filter(
    (n) => !entry.peerDependenciesMeta?.[n]?.optional,
  )
  return [
    ...Object.keys(entry.dependencies ?? {}),
    ...Object.keys(entry.optionalDependencies ?? {}),
    ...peers,
  ]
}

/**
 * Resolve one service's dependency tree from a package-lock.json. `serviceKey`
 * is the service directory relative to the lockfile's directory ("" when they're
 * the same). Returns null when the lockfile can't answer for this service: a
 * workspace the lockfile doesn't list.
 */
export function resolveNpmLock(
  lock: PackageLock,
  lockPath: string,
  serviceKey: string,
  manifest: ServiceManifest,
  asked: { declared: readonly Declaration[]; root: unknown } = { declared: [], root: null },
): ServiceInventory | null {
  const packages = lock.packages
  if (!packages) return null
  if (serviceKey !== '' && !packages[serviceKey]) return null

  const fold = new TreeFold('npm')
  const roots: Array<{ name: string; dev: boolean }> = [
    ...Object.keys(manifest.dependencies ?? {}).map((name) => ({ name, dev: false })),
    // npm 7 and later install what a package asks of its host, so one that is locked is used.
    ...Object.keys(manifest.peerDependencies ?? {})
      .filter((n) => !(manifest.dependencies ?? {})[n] && !(manifest.devDependencies ?? {})[n])
      .map((name) => ({ name, dev: false })),
    ...Object.keys(manifest.optionalDependencies ?? {}).map((name) => ({ name, dev: false })),
    ...Object.keys(manifest.devDependencies ?? {})
      .filter((n) => !(manifest.dependencies ?? {})[n])
      .map((name) => ({ name, dev: true })),
  ]

  // A workspace link resolves to the linked package's own path. Workspace
  // packages are first-party code, so they aren't dependencies themselves, but
  // what they depend on runs in the service, so the walk goes through them.
  const follow = (key: string): { key: string; entry: LockEntry } | null => {
    const entry = packages[key]
    if (!entry) return null
    if (entry.link && entry.resolved) {
      const target = packages[entry.resolved]
      return target ? { key: entry.resolved, entry: { ...target, link: true } } : null
    }
    return { key, entry }
  }

  const missing = new Set<string>()
  for (const root of roots) {
    const start = locate(packages, serviceKey, root.name)
    if (!start) continue
    const queue: Array<{ key: string; isDirect: boolean }> = [{ key: start, isDirect: true }]
    const seen = new Set<string>()
    while (queue.length > 0) {
      const { key, isDirect } = queue.shift()!
      if (seen.has(key)) continue
      seen.add(key)
      const hit = follow(key)
      if (!hit) continue
      const { entry } = hit
      if (!entry.link && entry.version) {
        const changed = fold.visit(nameOf(key, entry), entry.version, {
          direct: root.name,
          dev: root.dev,
          isDirect,
        })
        // Already folded under this root with nothing new to record: its subtree
        // was walked from here before.
        if (!changed && !isDirect) continue
      }
      for (const child of childNames(entry)) {
        const childKey = locate(packages, hit.key, child)
        if (childKey && !seen.has(childKey)) queue.push({ key: childKey, isDirect: false })
        // A peer or an optional one may be left out on purpose.
        // One listed with no version is as unknown as one not listed. v1 gives a git address in its place.
        const at = childKey ? packages[childKey] : undefined
        const known = at !== undefined && (at.link === true || resolvedVersion(childKey!, at) !== undefined || (lock.lockfileVersion === 1 && at.version === undefined))
        if (!known && entry.dependencies?.[child] !== undefined && entry.optionalDependencies?.[child] === undefined) missing.add(child)
      }
    }
  }

  const overrides = (asked.root as { overrides?: unknown } | null)?.overrides
  const versions = byName(
    Object.entries(packages).flatMap(([k, e]) => (k.includes('node_modules/') && e.version && !e.link && !e.inBundle ? [[nameOf(k, {}), e.version] as const] : [])),
  )
  const own = packages[serviceKey]
  const listed = (d: Declaration): boolean =>
    [own?.dependencies, own?.optionalDependencies, own?.devDependencies].some((deps) => deps?.[d.name] === d.range)
  const declared: DeclaredPackage[] = asked.declared.map((d) => {
    const key = locate(packages, serviceKey, d.name)
    const hit = key ? follow(key) : null
    // One for another platform may have no entry; the lockfile still lists that it was asked for.
    if (!hit) return { name: d.name, range: d.range, found: d.optional && listed(d) }
    const { entry } = hit
    const version = entry.link ? undefined : resolvedVersion(hit.key, entry)
    const found =
      entry.link === true || (listed(d) && version !== undefined) ||
      (version !== undefined && allows(d.range, version)) ||
      (version !== undefined && overridden(d.name, overrides)) ||
      // v1 keeps no copy of the manifest to compare a tag or a git address with.
      (lock.lockfileVersion === 1 && (version !== undefined || entry.version === undefined) && semver.validRange(d.range) === null)
    return { name: d.name, range: d.range, found }
  })
  return { source: lockPath, resolution: 'complete', dependencies: fold.result(), answer: { declared, missing: [...missing], stale: staleOverrides(overrides, versions, true) } }
}
