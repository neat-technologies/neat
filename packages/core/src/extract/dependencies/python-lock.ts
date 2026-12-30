import { allowsPython, type Declaration, type DeclaredPackage, type LockAnswer } from './coverage.js'
import { parsePep440 } from '../../advisories/pep440.js'
import { TreeFold, normalizePypiName, type ServiceInventory } from './resolved.js'

// Python lockfiles (dependency-inventory.md §3): poetry.lock and uv.lock resolve
// the whole tree; a requirements.txt resolves only what it pins exactly.

interface LockedPackage {
  name: string
  version: string
  // Normalized names of what this package depends on.
  deps: string[]
  // The repository's own code, which may give no version.
  own?: boolean
}

function add(packages: Map<string, LockedPackage[]>, p: LockedPackage): void {
  const same = packages.get(p.name)
  if (same) same.push(p)
  else packages.set(p.name, [p])
}

function walk(
  packages: ReadonlyMap<string, readonly LockedPackage[]>,
  roots: Array<{ name: string; dev: boolean }>,
): TreeFold {
  const fold = new TreeFold('PyPI')
  for (const root of roots) {
    const queue: Array<{ name: string; isDirect: boolean }> = [{ name: root.name, isDirect: true }]
    const seen = new Set<string>()
    while (queue.length > 0) {
      const { name, isDirect } = queue.shift()!
      if (seen.has(name)) continue
      seen.add(name)
      // A lockfile split by platform or Python version lists a package once for each; which is used isn't known.
      for (const pkg of packages.get(name) ?? []) {
        if (pkg.version) fold.visit(pkg.name, pkg.version, { direct: root.name, dev: root.dev, isDirect })
        for (const d of pkg.deps) if (!seen.has(d)) queue.push({ name: d, isDirect: false })
      }
    }
  }
  return fold
}

// Strip extras and markers from a dependency name: "requests[socks] ; python_version<'4'".
function bareName(spec: string): string {
  return normalizePypiName(spec.split(/[\s\[;<>=!~(]/, 1)[0] ?? spec)
}

// What locked packages need and the lockfile doesn't have, and the version each declared package resolves to.
function answerFrom(
  packages: ReadonlyMap<string, readonly LockedPackage[]>,
  asked: readonly Declaration[],
  inSync: (d: Declaration) => boolean | null,
): LockAnswer {
  const declared: DeclaredPackage[] = asked.map((d) => {
    const at = (packages.get(d.name) ?? []).filter((p) => p.own || parsePep440(p.version) !== null)
    // A specifier NEAT can't compare says nothing against the lockfile that has the package.
    const found = at.length > 0 && (inSync(d) ?? at.some((p) => p.own || (allowsPython(d.range, p.version) ?? true)))
    return { name: d.name, range: d.range, found }
  })
  const missing = new Set<string>()
  for (const p of [...packages.values()].flat()) for (const n of p.deps) if (!packages.has(n)) missing.add(n)
  return { declared, missing: [...missing] }
}

function fromSpec(spec: unknown, optional: boolean): Declaration | null {
  if (typeof spec !== 'string') return null
  const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*(@\s*\S+|[^;]*)/.exec(spec)
  if (!m) return null
  const range = m[2]!.trim().replace(/^\((.*)\)$/, '$1').replace(/\s+/g, '')
  // `name @ file:…`: a path, never looked up.
  if (/^@(?:file:|\.{0,2}\/)/.test(range)) return null
  return { name: normalizePypiName(m[1]!), range, optional }
}

/** The packages a pyproject.toml declares, without the ones it takes from a path or a workspace. */
export function declaredInPyproject(p: PoetryProject): Declaration[] {
  const out = new Map<string, Declaration>()
  const put = (d: Declaration | null): void => {
    if (d && d.name !== 'python') out.set(d.name, d)
  }
  for (const g of Object.values(p['dependency-groups'] ?? {})) for (const s of Array.isArray(g) ? g : []) put(fromSpec(s, false))
  for (const g of Object.values(p.project?.['optional-dependencies'] ?? {})) for (const s of Array.isArray(g) ? g : []) put(fromSpec(s, true))
  for (const s of Array.isArray(p.project?.dependencies) ? p.project.dependencies : []) put(fromSpec(s, false))
  const poetry = p.tool?.poetry
  const groups = [poetry?.['dev-dependencies'], ...Object.values(poetry?.group ?? {}).map((g) => g.dependencies), poetry?.dependencies]
  for (const deps of groups) for (const [name, v] of Object.entries(deps ?? {})) {
    const t = (v && typeof v === 'object' && !Array.isArray(v) ? v : {}) as { version?: unknown; path?: unknown; git?: unknown; url?: unknown }
    if (t.path !== undefined) {
      out.delete(normalizePypiName(name))
      continue
    }
    const range = typeof v === 'string' ? v : typeof t.version === 'string' ? t.version : JSON.stringify(v)
    put({ name: normalizePypiName(name), range: range.replace(/\s+/g, ''), optional: false })
  }
  for (const s of Array.isArray(p.tool?.uv?.['dev-dependencies']) ? p.tool.uv['dev-dependencies'] : []) put(fromSpec(s, false))
  const uv = p.tool?.uv?.sources
  for (const [name, s] of Object.entries(uv ?? {})) {
    if (s && typeof s === 'object' && ('path' in s || 'workspace' in s)) out.delete(normalizePypiName(name))
  }
  return [...out.values()]
}

// The lines of a requirements file, as pip reads them: every line break Python knows ends one, a backslash at the
// end joins the next, and a line that is only a comment joins nothing after it.
function joined(content: string): string[] {
  const out: string[] = []
  let open: string[] = []
  for (const line of content.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)) {
    const comment = line.trimStart().startsWith('#')
    if (line.endsWith('\\') && !comment) {
      open.push(line.slice(0, -1))
      continue
    }
    out.push(open.length === 0 ? line : [...open, line].join(' '))
    open = []
  }
  if (open.length > 0) out.push(open.join(' '))
  return out
}

// Those lines without comments. Every step is one pass over the text.
function requirementLines(content: string): string[] {
  return joined(content).flatMap((line) => {
    let at = line.indexOf('#')
    while (at > 0 && !/\s/.test(line[at - 1]!)) at = line.indexOf('#', at + 1)
    const text = (at < 0 ? line : line.slice(0, at)).trim()
    return text ? [text] : []
  })
}

/** The files a requirements file includes, as it writes them: `-r base.txt`, `--requirement=base.txt`, or a shorter form pip takes for it. */
export function includedRequirements(content: string): string[] {
  return requirementLines(content).flatMap((line) => {
    const option = /^(?:-r|--requirem(?:e(?:nt?)?)?(?=[\s=]))/.exec(line)?.[0]
    if (option === undefined) return []
    const name = line.slice(option.length).trim().replace(/^=/, '').trim().replace(/^["']|["']$/g, '')
    return name ? [name] : []
  })
}

/** The packages a requirements.txt names, found when pinned exactly. */
export function declaredInRequirements(content: string): DeclaredPackage[] {
  const out = new Map<string, DeclaredPackage>()
  for (const line of requirementLines(content)) {
    if (line.startsWith('-')) continue
    const hash = line.indexOf('--hash=')
    const d = fromSpec(hash < 0 ? line : line.slice(0, hash), false)
    if (d) out.set(d.name, { name: d.name, range: d.range, found: /^===?[^=*,]+$/.test(d.range) })
  }
  return [...out.values()]
}

// --- poetry.lock -----------------------------------------------------------

interface PoetryLock {
  package?: Array<{ name: string; version: string; dependencies?: Record<string, unknown> }>
}

export interface PoetryProject {
  tool?: {
    uv?: { sources?: Record<string, unknown>; 'dev-dependencies'?: unknown[] }
    poetry?: {
      dependencies?: Record<string, unknown>
      'dev-dependencies'?: Record<string, unknown>
      group?: Record<string, { dependencies?: Record<string, unknown> }>
    }
  }
  project?: { dependencies?: string[]; 'optional-dependencies'?: Record<string, string[]> }
  'dependency-groups'?: Record<string, unknown[]>
}

// The direct dependencies to walk from. One that is both prod and dev is prod.
function directRoots(prod: ReadonlySet<string>, dev: ReadonlySet<string>): Array<{ name: string; dev: boolean }> {
  return [
    ...[...prod].map((name) => ({ name, dev: false })),
    ...[...dev].filter((n) => !prod.has(n)).map((name) => ({ name, dev: true })),
  ]
}

export function resolvePoetryLock(lock: PoetryLock, lockPath: string, pyproject: PoetryProject, asked: readonly Declaration[] = []): ServiceInventory {
  const packages = new Map<string, LockedPackage[]>()
  for (const p of lock.package ?? []) {
    const name = normalizePypiName(p.name)
    add(packages, { name, version: p.version, deps: Object.keys(p.dependencies ?? {}).map(normalizePypiName) })
  }
  const poetry = pyproject.tool?.poetry
  const prod = new Set<string>([
    ...Object.keys(poetry?.dependencies ?? {}),
    ...(pyproject.project?.dependencies ?? []),
  ].map(bareName))
  prod.delete('python')
  const dev = new Set<string>()
  for (const n of Object.keys(poetry?.['dev-dependencies'] ?? {})) dev.add(bareName(n))
  for (const g of Object.values(poetry?.group ?? {})) {
    for (const n of Object.keys(g.dependencies ?? {})) dev.add(bareName(n))
  }
  return { source: lockPath, resolution: 'complete', dependencies: walk(packages, directRoots(prod, dev)).result(), answer: answerFrom(packages, asked, () => null) }
}

// --- uv.lock ---------------------------------------------------------------

interface Requires {
  name: string
  specifier?: string
}

interface UvLock {
  package?: Array<{
    name: string
    version?: string
    source?: Record<string, unknown>
    dependencies?: Array<{ name: string }>
    'optional-dependencies'?: Record<string, Array<{ name: string }>>
    'dev-dependencies'?: Record<string, Array<{ name: string }>>
    metadata?: { 'requires-dist'?: Requires[]; 'requires-dev'?: Record<string, Requires[]> }
  }>
}

/**
 * uv.lock lists the project itself as a package whose source is `editable` or
 * `virtual` at ".". Its dependencies are the direct ones, and its
 * dev-dependencies groups are dev. Returns null when the project entry isn't
 * there.
 */
export function resolveUvLock(lock: UvLock, lockPath: string, member: string | null, serviceName: string, asked: readonly Declaration[] = []): ServiceInventory | null {
  const entries = lock.package ?? []
  const own = normalizePypiName(serviceName)
  // A workspace member is listed by its path from the lockfile; only a project beside it is ".".
  const project = member !== null
    ? entries.find((p) => p.source?.editable === member || p.source?.virtual === member)
    : entries.find((p) => normalizePypiName(p.name) === own && (p.source?.editable !== undefined || p.source?.virtual !== undefined)) ??
      entries.find((p) => p.source?.editable === '.' || p.source?.virtual === '.')
  if (!project) return null
  const packages = new Map<string, LockedPackage[]>()
  for (const p of entries) {
    const own = p.source?.editable !== undefined || p.source?.virtual !== undefined || p.source?.directory !== undefined
    if (p === project || (!p.version && !own)) continue
    const name = normalizePypiName(p.name)
    const deps = [
      ...(p.dependencies ?? []),
      ...Object.values(p['optional-dependencies'] ?? {}).flat(),
    ].map((d) => normalizePypiName(d.name))
    add(packages, { name, version: p.version ?? '', deps, ...(own ? { own } : {}) })
  }
  const prod = new Set((project.dependencies ?? []).map((d) => normalizePypiName(d.name)))
  const dev = new Set(Object.values(project['dev-dependencies'] ?? {}).flat().map((d) => normalizePypiName(d.name)))
  // uv keeps its own copy of what the manifest asked for, so a changed range the lockfile doesn't know shows.
  const listed = [project.metadata?.['requires-dist'] ?? [], ...Object.values(project.metadata?.['requires-dev'] ?? {})].flat()
  const parts = (s: string): string => s.split(',').map((x) => x.trim()).filter(Boolean).sort().join(',')
  const inSync = (d: Declaration): boolean | null =>
    listed.some((l) => normalizePypiName(l.name) === d.name && parts(l.specifier ?? '') === parts(d.range)) ? true : null
  return { source: lockPath, resolution: 'complete', dependencies: walk(packages, directRoots(prod, dev)).result(), answer: answerFrom(packages, asked, inSync) }
}

// --- requirements.txt ------------------------------------------------------

/**
 * Exact pins only (`name==1.2.3`). A file compiled by pip-compile records why a
 * pin is there in `# via` comments. A pin "via" other packages is transitive,
 * and one via `-r` / `-c` or nothing is direct. Without a lockfile the tree
 * isn't known, so the result is always `partial`.
 */
export function resolveRequirementsPins(content: string, sourcePath: string): ServiceInventory {
  const lines = joined(content)
  const pins: Array<{ name: string; version: string; via: string[] }> = []
  let current: { name: string; version: string; via: string[] } | null = null
  let inVia = false
  for (const raw of lines) {
    const line = raw.trim()
    const pin = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*===?\s*([^\s;#\\=]+)/.exec(line)
    if (pin && pin[1] && pin[2]) {
      const entry = { name: normalizePypiName(pin[1]), version: pin[2], via: [] as string[] }
      pins.push(entry)
      current = entry
      inVia = false
      const inline = /#\s*via\s+(.+)$/.exec(line)
      if (inline?.[1]) entry.via.push(...inline[1].split(',').map((s) => s.trim()))
      continue
    }
    if (!current || !line.startsWith('#')) {
      if (line && !line.startsWith('#')) current = null
      continue
    }
    const body = line.replace(/^#\s*/, '')
    if (/^via\b/.test(body)) {
      inVia = true
      const rest = body.replace(/^via\s*/, '')
      if (rest) current.via.push(rest)
    } else if (inVia && body) {
      current.via.push(body)
    }
  }
  const pinned = new Set(pins.map((p) => p.name))
  const parentsOf = new Map<string, string[]>()
  for (const p of pins) {
    parentsOf.set(
      p.name,
      p.via
        .filter((v) => !v.startsWith('-r') && !v.startsWith('-c') && !v.includes('.txt') && !v.includes('.in'))
        .map(bareName)
        .filter((n) => pinned.has(n) && n !== p.name),
    )
  }
  const isDirect = (name: string) => (parentsOf.get(name) ?? []).length === 0
  // `# via` names the immediate parents. introducedBy names the direct
  // dependencies at the top of those chains.
  const directAncestors = (name: string): string[] => {
    const out = new Set<string>()
    const seen = new Set<string>([name])
    const queue = [...(parentsOf.get(name) ?? [])]
    while (queue.length > 0) {
      const n = queue.shift()!
      if (seen.has(n)) continue
      seen.add(n)
      if (isDirect(n)) out.add(n)
      else queue.push(...(parentsOf.get(n) ?? []))
    }
    return [...out].sort()
  }
  const dependencies = pins.map((p) => {
    const direct = isDirect(p.name)
    return {
      ecosystem: 'PyPI' as const,
      name: p.name,
      version: p.version,
      scope: direct ? ('direct' as const) : ('transitive' as const),
      dev: false,
      introducedBy: direct ? [] : directAncestors(p.name),
    }
  })
  return { source: sourcePath, resolution: 'partial', dependencies }
}
