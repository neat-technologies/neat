/**
 * The check on a Python lock NEAT asked for (ADR-322, ADR-186).
 *
 * After the project's own lock tool runs, the lockfile is parsed before and
 * after and compared per package. The lock is accepted only when it adds
 * packages and moves an OpenTelemetry package forward by at most one minor
 * version within its major; any other change is refused, and the apply puts
 * the lockfile and manifest back byte for byte.
 */

import { parse as parseToml } from 'smol-toml'

export interface LockChange {
  name: string
  // Absent when the package is new.
  from?: string
  // Absent when the package was removed.
  to?: string
}

function normalise(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-')
}

// `name` → its locked versions, from the `[[package]]` tables uv and Poetry
// both write. A lockfile that doesn't parse yields null.
export function lockedPackages(raw: string): Map<string, Set<string>> | null {
  let doc: unknown
  try {
    doc = parseToml(raw)
  } catch {
    return null
  }
  const out = new Map<string, Set<string>>()
  const pkgs = (doc as { package?: unknown }).package
  if (!Array.isArray(pkgs)) return out
  for (const p of pkgs) {
    const name = (p as { name?: unknown }).name
    const version = (p as { version?: unknown }).version
    if (typeof name !== 'string') continue
    const key = normalise(name)
    const set = out.get(key) ?? new Set<string>()
    set.add(typeof version === 'string' ? version : '')
    out.set(key, set)
  }
  return out
}

// Each locked package's dependencies, by name: uv writes `dependencies = [{
// name = ... }]` and `[package.optional-dependencies]`; Poetry writes a
// `[package.dependencies]` table. Null when the lockfile doesn't parse.
export function lockDependencies(raw: string): Map<string, Set<string>> | null {
  let doc: unknown
  try {
    doc = parseToml(raw)
  } catch {
    return null
  }
  const out = new Map<string, Set<string>>()
  const pkgs = (doc as { package?: unknown }).package
  if (!Array.isArray(pkgs)) return out
  for (const p of pkgs) {
    const name = (p as { name?: unknown }).name
    if (typeof name !== 'string') continue
    const deps = out.get(normalise(name)) ?? new Set<string>()
    const take = (list: unknown) => {
      if (Array.isArray(list)) {
        for (const d of list) {
          const n = typeof d === 'string' ? d : (d as { name?: unknown } | null)?.name
          if (typeof n === 'string') deps.add(normalise(n))
        }
      } else if (list && typeof list === 'object') {
        for (const n of Object.keys(list)) deps.add(normalise(n))
      }
    }
    const pkg = p as { dependencies?: unknown; 'optional-dependencies'?: unknown }
    take(pkg.dependencies)
    const optional = pkg['optional-dependencies']
    if (optional && typeof optional === 'object') for (const list of Object.values(optional)) take(list)
    out.set(normalise(name), deps)
  }
  return out
}

// The packages reachable from `roots` through the lock's dependency graph,
// never through NEAT's own packages (`neat-otel`, `opentelemetry-*`): what
// those pull in, such as grpcio for the gRPC exporter, is not the app's.
export function appPackages(graph: ReadonlyMap<string, ReadonlySet<string>>, roots: Iterable<string>): Set<string> {
  const seen = new Set<string>()
  const queue = [...roots].map(normalise).filter((n) => !isOtelPackage(n))
  while (queue.length > 0) {
    const n = queue.shift()!
    if (seen.has(n)) continue
    seen.add(n)
    for (const d of graph.get(n) ?? []) if (!seen.has(d) && !isOtelPackage(d)) queue.push(d)
  }
  return seen
}

export function diffLocks(before: Map<string, Set<string>>, after: Map<string, Set<string>>): LockChange[] {
  const names = [...new Set([...before.keys(), ...after.keys()])].sort()
  const out: LockChange[] = []
  for (const name of names) {
    const a = [...(before.get(name) ?? [])].sort()
    const b = [...(after.get(name) ?? [])].sort()
    if (a.join(',') === b.join(',')) continue
    out.push({
      name,
      ...(a.length > 0 ? { from: a.join(', ') } : {}),
      ...(b.length > 0 ? { to: b.join(', ') } : {}),
    })
  }
  return out
}

export function isOtelPackage(name: string): boolean {
  const n = normalise(name)
  return n === 'neat-otel' || n.startsWith('opentelemetry-')
}

// Major, minor and patch: `1.46.2` → [1, 46, 2], `0.67b2` → [0, 67, 0].
function release(v: string): number[] | null {
  const m = v.match(/^(\d+)\.(\d+)(?:\.(\d+))?/)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null
}

function forwardWithinOneMinor(from: string, to: string): boolean {
  const a = release(from)
  const b = release(to)
  if (!a || !b || a[0] !== b[0]) return false
  const minor = b[1]! - a[1]!
  if (minor === 1) return true
  if (minor !== 0) return false
  // Same minor: a patch or pre-release step, never backwards.
  return to.localeCompare(from, undefined, { numeric: true }) >= 0
}

// Why each change is refused; empty when the lock is accepted.
export function refusedChanges(changes: readonly LockChange[]): string[] {
  const out: string[] = []
  for (const c of changes) {
    if (c.from === undefined) continue // a new package: accepted
    if (c.to === undefined) {
      out.push(`${c.name} ${c.from} was removed`)
      continue
    }
    const single = !c.from.includes(',') && !c.to.includes(',')
    if (isOtelPackage(c.name) && single && forwardWithinOneMinor(c.from, c.to)) continue
    out.push(`${c.name} ${c.from} -> ${c.to}`)
  }
  return out
}

export function describeChange(c: LockChange): string {
  if (c.from === undefined) return `${c.name} (added) ${c.to}`
  if (c.to === undefined) return `${c.name} ${c.from} (removed)`
  return `${c.name} ${c.from} -> ${c.to}`
}
