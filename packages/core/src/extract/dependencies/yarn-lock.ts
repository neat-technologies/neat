import { parseYaml } from '../../safe-parse.js'
import { byName, LOCAL, locked, overridden, staleOverrides, type Declaration, type DeclaredPackage } from './coverage.js'
import type { ServiceManifest } from './npm-lock.js'
import { TreeFold, type ServiceInventory } from './resolved.js'

// yarn.lock, classic (v1) and Berry (v2+) (dependency-inventory.md §3). Both key
// each resolved package by the descriptors (`name@range`) that resolved to it,
// so the walk is: a manifest range → its descriptor → the entry → that entry's
// dependency ranges → their descriptors. Berry also lists the workspaces
// themselves (`name@workspace:path`). Those are first-party code: walked through,
// never counted.

interface YarnEntry {
  name: string
  version: string
  deps: Array<[string, string]>
  workspace: boolean
  /** Berry's name for this very package, which its patches and links are keyed by. */
  locator?: string
}

/** What `.yarnrc.yml` beside the lockfile says of `catalog:` ranges. */
export interface YarnSettings {
  catalog?: unknown
  catalogs?: unknown
}

// `"@scope/a@^1.0.0", a@npm:^1.1.0` → ['@scope/a@^1.0.0', 'a@npm:^1.1.0']
function splitDescriptors(header: string): string[] {
  return header
    .split(',')
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
}

function descriptorName(descriptor: string): string {
  const at = descriptor.indexOf('@', descriptor.startsWith('@') ? 1 : 0)
  return at > 0 ? descriptor.slice(0, at) : descriptor
}

function unquote(s: string): string {
  return s.trim().replace(/^"|"$/g, '')
}

export function parseYarnV1(text: string): Map<string, YarnEntry> {
  // A file with an unresolved merge has two answers, and this would keep one of them.
  if (/^(?:<{7}|={7}|>{7})(?: |\r?$)/m.test(text)) throw new Error('yarn.lock has an unresolved merge')
  const out = new Map<string, YarnEntry>()
  let descriptors: string[] = []
  let entry: YarnEntry | null = null
  let section: 'deps' | null = null
  const flush = () => {
    if (entry) for (const d of descriptors) out.set(d, entry)
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue
    if (!line.startsWith(' ')) {
      flush()
      descriptors = splitDescriptors(line.replace(/:\s*$/, ''))
      // An alias (`safe@npm:real@^1.0.0`) installs the package it names.
      const real = /^npm:((?:@[^/]+\/)?[^@/]+)@/.exec((descriptors[0] ?? '').slice(descriptorName(descriptors[0] ?? '').length + 1))
      entry = { name: real?.[1] ?? descriptorName(descriptors[0] ?? ''), version: '', deps: [], workspace: false }
      section = null
      continue
    }
    if (!entry) continue
    if (/^ {2}\S/.test(line)) {
      const t = line.trim()
      section = t === 'dependencies:' || t === 'optionalDependencies:' ? 'deps' : null
      const v = /^version\s+(.+)$/.exec(t)
      if (v?.[1]) entry.version = unquote(v[1])
      continue
    }
    if (section === 'deps' && /^ {4}\S/.test(line)) {
      const m = /^\s+("?[^"\s]+"?)\s+(.+)$/.exec(line)
      if (m?.[1] && m[2]) entry.deps.push([unquote(m[1]), unquote(m[2])])
    }
  }
  flush()
  for (const e of out.values()) e.version = locked(e.version) ?? ''
  return out
}

interface BerryEntry {
  version?: string
  resolution?: string
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

// What is installed is the resolution; an entry whose version says otherwise gives neither.
function berryVersion(value: BerryEntry, resolution: string): string {
  const version = locked(String(value.version ?? '')) ?? ''
  const at = /@npm:([^:]+)$/.exec(resolution)?.[1]
  return at !== undefined && locked(at) !== undefined && at !== version ? '' : version
}

export function parseYarnBerry(text: string): Map<string, YarnEntry> {
  // Yarn reads a file with an entry twice, the last one counting, and a merge can leave one so.
  // To Yarn every value is text, and it writes a range such as `2` or `1.10` without quotes.
  const doc = (parseYaml(text, { uniqueKeys: false, schema: 'failsafe' }) ?? {}) as Record<string, BerryEntry>
  const out = new Map<string, YarnEntry>()
  for (const [header, value] of Object.entries(doc)) {
    if (header === '__metadata' || !value || typeof value !== 'object') continue
    const descriptors = splitDescriptors(header)
    const resolution = value.resolution ?? descriptors[0] ?? ''
    const entry: YarnEntry = {
      name: descriptorName(resolution),
      version: berryVersion(value, resolution),
      deps: Object.entries(value.dependencies ?? {}),
      workspace: resolution.includes('@workspace:') || resolution.includes('@link:'),
      locator: resolution,
    }
    for (const d of descriptors) out.set(d, entry)
  }
  return out
}

export function isYarnBerry(text: string): boolean {
  return /^__metadata:/m.test(text)
}

export function parseYarnLock(text: string): ReadonlyMap<string, YarnEntry> {
  return isYarnBerry(text) ? parseYarnBerry(text) : parseYarnV1(text)
}

// The range `catalog:` or `catalog:<name>` stands for. Any other range is itself.
function fromCatalog(name: string, range: string, settings: YarnSettings | null | undefined): string {
  if (!range.startsWith('catalog:')) return range
  const which = range.slice('catalog:'.length)
  const from = which === '' ? settings?.catalog : (settings?.catalogs as Record<string, unknown> | null | undefined)?.[which]
  const to = (from as Record<string, unknown> | null | undefined)?.[name]
  return typeof to === 'string' ? to : range
}

// Yarn versions differ in how much of a patch's address they encode, and whether they write its `npm:`.
function patchKey(descriptor: string): string {
  return descriptor.replace(/::locator=.*$/, '').replace(/%3A/gi, ':').replace(/%2F/gi, '/').replace(/%40/g, '@').replace('@npm:', '@')
}

const patches = new WeakMap<ReadonlyMap<string, YarnEntry>, Map<string, YarnEntry>>()
function patchesOf(entries: ReadonlyMap<string, YarnEntry>): Map<string, YarnEntry> {
  let of = patches.get(entries)
  if (!of) patches.set(entries, (of = new Map([...entries].filter(([k]) => k.includes('@patch:')).map(([k, e]) => [patchKey(k), e] as const))))
  return of
}

function lookup(entries: ReadonlyMap<string, YarnEntry>, name: string, asked: string, by: { locator?: string; settings?: YarnSettings | null } = {}): YarnEntry | undefined {
  const range = fromCatalog(name, asked, by.settings)
  return (
    entries.get(`${name}@${range}`) ??
    // A patch, link or file given by a relative path is keyed with the package that asks for it.
    (by.locator ? entries.get(`${name}@${range}::locator=${encodeURIComponent(by.locator)}`) : undefined) ??
    (range.startsWith('patch:') ? patchesOf(entries).get(patchKey(`${name}@${range}`)) : undefined) ??
    entries.get(`${name}@npm:${range}`) ??
    // Berry writes `npm:` into dependency values for aliases; v1 doesn't.
    (range.startsWith('npm:') ? entries.get(`${name}@${range.slice(4)}`) : undefined)
  )
}

/**
 * Resolve one service's tree from its manifest's direct ranges. In yarn v1 a
 * workspace sibling isn't in the lockfile, so a dependency on one resolves to
 * nothing here and its subtree isn't attributed to this service.
 */
export function resolveYarnLock(
  entries: ReadonlyMap<string, YarnEntry>,
  lockPath: string,
  manifest: ServiceManifest,
  opts: { ownsLockfile: boolean } = { ownsLockfile: true },
  asked: { declared: readonly Declaration[]; root: unknown; workspace: string; settings?: YarnSettings | null } = { declared: [], root: null, workspace: '' },
): ServiceInventory {
  const fold = new TreeFold('npm')
  const roots: Array<{ name: string; range: string; dev: boolean }> = [
    ...Object.entries(manifest.dependencies ?? {}).map(([name, range]) => ({ name, range, dev: false })),
    ...Object.entries(manifest.optionalDependencies ?? {}).map(([name, range]) => ({ name, range, dev: false })),
    ...Object.entries(manifest.devDependencies ?? {})
      .filter(([n]) => !(manifest.dependencies ?? {})[n])
      .map(([name, range]) => ({ name, range, dev: true })),
  ]
  const resolutions = (asked.root as { resolutions?: unknown } | null)?.resolutions
  const { settings } = asked
  const missing = new Set<string>()
  for (const root of roots) {
    const queue: Array<{ entry: YarnEntry; isDirect: boolean }> = []
    const first = lookup(entries, root.name, root.range, { locator: asked.workspace, settings })
    if (first) queue.push({ entry: first, isDirect: true })
    const seen = new Set<YarnEntry>()
    while (queue.length > 0) {
      const { entry, isDirect } = queue.shift()!
      if (seen.has(entry)) continue
      seen.add(entry)
      if (!entry.workspace && entry.version) {
        fold.visit(entry.name, entry.version, { direct: root.name, dev: root.dev, isDirect })
      }
      for (const [n, r] of entry.deps) {
        const next = lookup(entries, n, r, { locator: entry.locator, settings })
        if (next && !seen.has(next)) queue.push({ entry: next, isDirect: false })
        if ((!next || (!next.version && !next.workspace)) && !LOCAL.test(r) && !overridden(n, resolutions)) missing.add(`${n}@${r}`)
      }
    }
  }
  // Yarn v1 installs and locks peer dependencies without recording the peer edge,
  // so no walk from the manifest reaches them. When the lockfile belongs to this
  // service alone, everything it locks is installed for this service: an entry
  // the walk missed is still present, so it is kept as transitive with no
  // known introducer. A workspace lockfile is shared, so there the missed
  // entries could belong to a sibling and are left out.
  if (opts.ownsLockfile) {
    for (const entry of new Set(entries.values())) {
      if (entry.workspace || !entry.version) continue
      fold.visitUnattributed(entry.name, entry.version)
    }
  }
  // Berry lists each workspace with its own ranges; v1 lists none.
  const own = entries.get(asked.workspace)?.deps
  const declared: DeclaredPackage[] = asked.declared.map((d) => {
    const listed = own?.some(([n, r]) => n === d.name && (r === d.range || r === `npm:${d.range}`)) === true
    const at = lookup(entries, d.name, d.range, { locator: asked.workspace, settings })
    const found =
      (at !== undefined && (at.version !== '' || at.workspace)) ||
      // An address is keyed by what it resolved to.
      (listed && /^(?!npm:|catalog:|patch:)[a-z+]+:/i.test(d.range)) ||
      (overridden(d.name, resolutions) && [...entries].some(([k, e]) => descriptorName(k) === d.name && e.version !== ''))
    return { name: d.name, range: d.range, found }
  })
  return { source: lockPath, resolution: 'complete', dependencies: fold.result(), answer: { declared, missing: [...missing], stale: staleOverrides(resolutions, byName([...new Map([...entries].map(([k, e]) => [e, descriptorName(k)] as const))].flatMap(([e, n]) => (e.version && !e.workspace ? [[n, e.version] as const] : [])))) } }
}
