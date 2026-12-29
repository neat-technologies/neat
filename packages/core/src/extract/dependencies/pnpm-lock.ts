import path from 'node:path'
import { isMap, isScalar, isSeq, parseAllYamlDocuments } from '../../safe-parse.js'
import { allows, byName, locked, overridden, staleOverrides, type Declaration, type DeclaredPackage } from './coverage.js'
import { TreeFold, type ServiceInventory } from './resolved.js'

// pnpm-lock.yaml, lockfile versions 5, 6 and 9 (dependency-inventory.md §3).
//
// `importers` maps each workspace path ("." for the root) to its direct
// dependencies, each `{ specifier, version }`. The tree lives in `snapshots`
// (v9) or `packages` (v6, keys prefixed with "/"), keyed by
// `name@version(peer@x)…`. The peer suffix belongs to the key, so the same version
// installed against two peer sets is two keys and one DependencyNode.
// A `link:` version is a workspace package: first-party code, walked through
// rather than counted.

type DepMap = Record<string, string | { specifier?: string; version: string }>

interface Importer {
  dependencies?: DepMap
  optionalDependencies?: DepMap
  devDependencies?: DepMap
}

interface SnapshotEntry {
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

export interface PnpmLock extends Importer {
  lockfileVersion?: string | number
  importers?: Record<string, Importer>
  packages?: Record<string, SnapshotEntry>
  snapshots?: Record<string, SnapshotEntry>
  overrides?: Record<string, string>
  catalogs?: Record<string, Record<string, { specifier?: string; version?: string }>>
}

/** What pnpm-workspace.yaml sets that a lockfile has to follow. */
export interface PnpmSettings {
  overrides?: unknown
  catalog?: unknown
  catalogs?: unknown
}

// The catalog entries the lockfile uses with another range than the workspace gives now.
function staleCatalogs(lock: PnpmLock, settings: PnpmSettings | undefined): string[] {
  if (!settings) return []
  const now: Record<string, unknown> = { ...(settings.catalogs as Record<string, unknown> | undefined), ...(settings.catalog ? { default: settings.catalog } : {}) }
  return Object.entries(lock.catalogs ?? {}).flatMap(([catalog, used]) =>
    Object.entries(used ?? {}).flatMap(([name, at]) => {
      const range = (now[catalog] as Record<string, unknown> | undefined)?.[name]
      return typeof range === 'string' && at?.specifier !== undefined && at.specifier !== range ? [`${name}@${range}`] : []
    }),
  )
}

// v5 (pnpm 3 to 7) names a package by path, `/name/1.0.0_peer`, and keeps the ranges apart in `specifiers`.
interface V5Importer {
  specifiers?: Record<string, string>
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

function v5Path(at: string): string {
  const m = /^\/((?:@[^/]+\/)?[^/]+)\/([^/_(]+)(?:[_/](.+))?$/.exec(at)
  return m ? `${m[1]}@${m[2]}${m[3] ? `(${m[3]})` : ''}` : at
}

function v5Ref(ref: string): string {
  if (ref.startsWith('/')) return v5Path(ref)
  const m = /^(\d[^_/(]*)_(.+)$/.exec(ref)
  return m ? `${m[1]}(${m[2]})` : ref
}

const mapped = <A, B>(from: Record<string, A> | undefined, to: (value: A, key: string) => B): Record<string, B> | undefined =>
  from && Object.fromEntries(Object.entries(from).map(([k, v]) => [k, to(v, k)]))

function fromV5(lock: V5Importer & { importers?: Record<string, V5Importer>; packages?: Record<string, SnapshotEntry>; overrides?: Record<string, string> }): PnpmLock {
  const importer = (i: V5Importer): Importer => {
    const deps = (d?: Record<string, string>) => mapped(d, (ref, name) => ({ specifier: i.specifiers?.[name], version: v5Ref(ref) }))
    return { dependencies: deps(i.dependencies), optionalDependencies: deps(i.optionalDependencies), devDependencies: deps(i.devDependencies) }
  }
  return {
    lockfileVersion: 5,
    importers: mapped(lock.importers, importer) ?? { '.': importer(lock) },
    snapshots: Object.fromEntries(
      Object.entries(lock.packages ?? {}).map(([k, v]) => [
        v5Path(k),
        { dependencies: mapped(v?.dependencies, v5Ref), optionalDependencies: mapped(v?.optionalDependencies, v5Ref) },
      ]),
    ),
    ...(lock.overrides ? { overrides: lock.overrides } : {}),
  }
}

// Newer pnpm puts the packages it runs itself with (`packageManager`, config dependencies) in a document of
// their own before the project's. Those aren't what the project installs, so only the second is read.
const PNPM_OWN = new Set(['configDependencies', 'packageManagerDependencies'])

function projectDocument(raw: string): PnpmLock | null {
  const docs = parseAllYamlDocuments(raw, { uniqueKeys: false })
  for (const doc of docs) refuseRepeatedKeys(doc.contents)
  if (!Array.isArray(docs)) return null
  const read = docs.map((d) => {
    if (d.errors.length > 0) throw d.errors[0]!
    return d.toJS() as PnpmLock | null
  })
  if (read.length <= 1) return read[0] ?? null
  const own = Object.values(read[0]?.importers ?? {}).every((i) => Object.keys(i ?? {}).every((k) => PNPM_OWN.has(k)))
  if (read.length > 2 || !own) throw new Error('pnpm-lock.yaml has more documents than pnpm writes')
  return read[1] ?? null
}

/** A pnpm-lock.yaml NEAT reads, v5 written as the later ones are. Throws when it isn't one. */
// pnpm refuses a lockfile that names a key twice, and so does this. The YAML package's own check compares each key
// with every other, which takes minutes on a large workspace's lockfile.
function refuseRepeatedKeys(node: unknown): void {
  if (isSeq(node)) return node.items.forEach(refuseRepeatedKeys)
  if (!isMap(node)) return
  const seen = new Set<unknown>()
  for (const { key, value } of node.items) {
    const name = isScalar(key) ? key.value : key
    if (seen.has(name)) throw new Error('a key is there twice')
    seen.add(name)
    refuseRepeatedKeys(value)
  }
}

export function parsePnpmLock(raw: string): PnpmLock {
  const lock = projectDocument(raw)
  const major = Number(String(lock?.lockfileVersion ?? '0').split('.')[0])
  if (!lock || !(major >= 5)) throw new Error('not a pnpm-lock.yaml version NEAT reads')
  return major === 5 ? fromV5(lock as never) : lock
}

function versionRef(v: DepMap[string]): string {
  return typeof v === 'string' ? v : v.version
}

// The snapshot key a dependency reference points at. Usually `name@ref`. An
// alias (`npm:other@1.0.0`, or v9's bare `other@1.0.0`) and a v6 path (`/x@1.0.0`)
// already name the target package.
function snapshotKey(name: string, ref: string): string {
  if (ref.startsWith('/')) return ref.slice(1)
  if (ref.startsWith('npm:')) return ref.slice(4)
  if (/^[^\d]/.test(ref) && ref.includes('@')) return ref
  return `${name}@${ref}`
}

// `@scope/name@1.2.3(peer@1)` → { name: '@scope/name', version: '1.2.3' }.
function parseKey(key: string): { name: string; version: string } | null {
  const at = key.indexOf('@', key.startsWith('@') ? 1 : 0)
  if (at <= 0) return null
  const rest = key.slice(at + 1)
  const paren = rest.indexOf('(')
  const version = paren >= 0 ? rest.slice(0, paren) : rest
  return version ? { name: key.slice(0, at), version } : null
}

function children(entry: SnapshotEntry | Importer): Array<[string, string]> {
  return [
    ...Object.entries(entry.dependencies ?? {}),
    ...Object.entries(entry.optionalDependencies ?? {}),
  ].map(([n, v]) => [n, versionRef(v as DepMap[string])])
}

/**
 * Resolve one service's tree. `importerKey` is the service directory relative to
 * the lockfile's directory ("" for the same directory). Returns null when the
 * lockfile has no importer for the service.
 */
export function resolvePnpmLock(lock: PnpmLock, lockPath: string, importerKey: string, asked: { declared: readonly Declaration[]; root: unknown; settings?: PnpmSettings } = { declared: [], root: null }): ServiceInventory | null {
  const importers: Record<string, Importer> = lock.importers ?? {
    '.': { dependencies: lock.dependencies, optionalDependencies: lock.optionalDependencies, devDependencies: lock.devDependencies },
  }
  const ownKey = importerKey === '' ? '.' : importerKey
  const importer = importers[ownKey]
  if (!importer) return null

  const snapshots: Record<string, SnapshotEntry> = {}
  if (lock.snapshots) Object.assign(snapshots, lock.snapshots)
  else for (const [k, v] of Object.entries(lock.packages ?? {})) snapshots[k.startsWith('/') ? k.slice(1) : k] = v

  const fold = new TreeFold('npm')
  const roots: Array<{ name: string; ref: string; dev: boolean; from: string }> = [
    ...children(importer).map(([name, ref]) => ({ name, ref, dev: false, from: ownKey })),
    ...Object.entries(importer.devDependencies ?? {})
      .filter(([n]) => !(importer.dependencies ?? {})[n])
      .map(([name, v]) => ({ name, ref: versionRef(v), dev: true, from: ownKey })),
  ]

  const missing = new Set<string>()
  for (const root of roots) {
    // Work items are either a snapshot key or a linked workspace importer.
    const queue: Array<{ kind: 'pkg'; key: string; isDirect: boolean } | { kind: 'ws'; key: string }> = []
    const enqueueRef = (name: string, ref: string, from: string, isDirect: boolean) => {
      if (ref.startsWith('link:')) {
        const target = path.posix.normalize(path.posix.join(from === '.' ? '' : from, ref.slice(5))) || '.'
        queue.push({ kind: 'ws', key: target })
      } else {
        queue.push({ kind: 'pkg', key: snapshotKey(name, ref), isDirect })
      }
    }
    enqueueRef(root.name, root.ref, root.from, true)
    const seen = new Set<string>()
    while (queue.length > 0) {
      const item = queue.shift()!
      const seenKey = `${item.kind}:${item.key}`
      if (seen.has(seenKey)) continue
      seen.add(seenKey)
      if (item.kind === 'ws') {
        const ws = importers[item.key]
        if (!ws) continue
        for (const [n, r] of children(ws)) enqueueRef(n, r, item.key, false)
        continue
      }
      const parsed = parseKey(item.key)
      if (!parsed) continue
      fold.visit(parsed.name, parsed.version, { direct: root.name, dev: root.dev, isDirect: item.isDirect })
      const entry = snapshots[item.key]
      if (!entry) {
        missing.add(`${parsed.name}@${parsed.version}`)
        continue
      }
      for (const [n, r] of children(entry)) enqueueRef(n, r, '.', false)
    }
  }
  const versions = byName(Object.keys(snapshots).flatMap((k) => {
    const p = parseKey(k)
    return p ? [[p.name, p.version] as const] : []
  }))
  const stale = [...staleOverrides((asked.root as { pnpm?: { overrides?: unknown } } | null)?.pnpm?.overrides, versions), ...staleOverrides(asked.settings?.overrides, versions), ...staleCatalogs(lock, asked.settings)]
  const all = { ...importer.devDependencies, ...importer.dependencies, ...importer.optionalDependencies }
  const pnpm = (asked.root as { pnpm?: { overrides?: unknown } } | null)?.pnpm
  const declared: DeclaredPackage[] = asked.declared.map((d) => {
    const at = all[d.name]
    const specifier = typeof at === 'object' && at !== null ? at.specifier : undefined
    const version = at === undefined ? undefined : versionRef(at).replace(/\(.*$/, '').replace(/^.*@(?=\d)/, '')
    // A version, or a path, a workspace link or an address in its place.
    const known = version !== undefined && (locked(version) !== undefined || /^[a-z+]+:/i.test(version))
    const found =
      (known && (specifier === d.range || allows(d.range, version))) ||
      // An override's range stands in for the manifest's, and `-` leaves the package out.
      overridden(d.name, lock.overrides, pnpm?.overrides)
    return { name: d.name, range: d.range, found }
  })
  return { source: lockPath, resolution: 'complete', dependencies: fold.result(), answer: { declared, missing: [...missing], stale } }
}
