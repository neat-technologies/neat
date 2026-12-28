import { promises as fs } from 'node:fs'
import path from 'node:path'
import coverage from './otelc-coverage.json' with { type: 'json' }

// What the pinned otelc instruments, checked before a Go build is placed (ADR-322,
// sdk-install.md "Never instrumented but silent"). The list is data, pinned with
// otelc: covered packages link the rule that instruments them, uncovered ones say why.

interface Covered {
  package: string
  role: string
  rule: string
  minVersion?: string
  via?: string
}
interface Uncovered {
  package: string
  role: string
  why: string
  except?: string[]
}

export const OTELC_COVERAGE = coverage as {
  otelc: string
  contrib: string
  manifest: string
  covered: Covered[]
  uncovered: Uncovered[]
}

const isServer = (role: string): boolean => role === 'http-server'

function under(imp: string, pkg: string): boolean {
  return imp === pkg || imp.startsWith(`${pkg}/`)
}

/** The packages a module's own non-test .go files import (not vendor, testdata or nested modules). */
export async function goModuleImports(moduleDir: string): Promise<Set<string>> {
  const out = new Set<string>()
  const walk = async (dir: string, isRoot: boolean): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    if (!isRoot && entries.some((e) => e.isFile() && e.name === 'go.mod')) return
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (e.name === 'vendor' || e.name === 'testdata' || e.name === 'node_modules' || e.name.startsWith('.')) continue
        await walk(full, false)
      } else if (e.isFile() && e.name.endsWith('.go') && !e.name.endsWith('_test.go')) {
        for (const imp of goFileImports(await fs.readFile(full, 'utf8'))) out.add(imp)
      }
    }
  }
  await walk(moduleDir, true)
  return out
}

/** Import paths in one Go file's import declarations. */
export function goFileImports(source: string): string[] {
  const out: string[] = []
  for (const block of source.matchAll(/^import\s*\(([\s\S]*?)^\)/gm)) {
    for (const m of (block[1] ?? '').matchAll(/^\s*(?:[\w.]+\s+)?"([^"]+)"/gm)) if (m[1]) out.push(m[1])
  }
  for (const m of source.matchAll(/^import\s+(?:[\w.]+\s+)?"([^"]+)"/gm)) if (m[1]) out.push(m[1])
  return out
}

/** go.mod's requires, module path to version. */
export function goRequires(goMod: string): Map<string, string> {
  const out = new Map<string, string>()
  const add = (line: string): void => {
    const m = line.trim().match(/^([^\s/]+\/\S+|\S+\.\S+)\s+(v\S+)/)
    if (m?.[1] && m[2]) out.set(m[1], m[2])
  }
  for (const block of goMod.matchAll(/^require\s*\(([\s\S]*?)^\)/gm)) for (const line of (block[1] ?? '').split('\n')) add(line)
  for (const m of goMod.matchAll(/^require\s+([^(\s].*)$/gm)) add(m[1] ?? '')
  return out
}

function semver(v: string): number[] {
  return (v.match(/^v(\d+)\.(\d+)\.(\d+)/)?.slice(1) ?? ['0', '0', '0']).map(Number)
}
function below(v: string, min: string): boolean {
  const a = semver(v)
  const b = semver(min)
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0)
  return false
}

// The version go.mod requires for the module that holds `pkg`: the longest require path it sits under.
function requiredVersion(pkg: string, requires: Map<string, string>): string | undefined {
  let best: string | undefined
  for (const mod of requires.keys()) if (under(pkg, mod) && (!best || mod.length > best.length)) best = mod
  return best ? requires.get(best) : undefined
}

export interface OtelcCoverageVerdict {
  /** Set when no build of this module should be placed. */
  unplaced?: string
  /** Placed, but these libraries' traffic won't be seen. */
  warnings: string[]
}

/** Whether otelc would see this module's traffic, from its imports and go.mod's versions. */
export function otelcCoverage(imports: Iterable<string>, goMod: string): OtelcCoverageVerdict {
  const requires = goRequires(goMod)
  const v = OTELC_COVERAGE.otelc
  const uncoveredServers: string[] = []
  const uncoveredOther: string[] = []
  let covered = false
  for (const imp of [...imports].sort()) {
    // The most specific entry decides: fiber/v2 (covered) over fiber (not), pgx/v5/stdlib over pgx/v5.
    const miss = OTELC_COVERAGE.uncovered
      .filter((u) => under(imp, u.package) && !(u.except ?? []).some((x) => under(imp, x)))
      .sort((a, b) => b.package.length - a.package.length)[0]
    const hits = OTELC_COVERAGE.covered.filter((c) => under(imp, c.package))
    const longestHit = Math.max(0, ...hits.map((h) => h.package.length))
    if (miss && miss.package.length > longestHit) {
      ;(isServer(miss.role) ? uncoveredServers : uncoveredOther).push(miss.package)
      continue
    }
    for (const hit of hits) {
      const version = hit.minVersion ? requiredVersion(imp, requires) : undefined
      if (hit.minVersion && version && below(version, hit.minVersion)) {
        ;(isServer(hit.role) ? uncoveredServers : uncoveredOther).push(`${hit.package}@${version} (its rule starts at ${hit.minVersion})`)
      } else {
        covered = true
      }
    }
  }
  const servers = [...new Set(uncoveredServers)]
  const others = [...new Set(uncoveredOther)]
  if (servers.length > 0) {
    const pkgs = servers.join(', ')
    const othersCovered = covered && [...imports].some((imp) => !under(imp, 'net/http') && OTELC_COVERAGE.covered.some((c) => under(imp, c.package)))
    return {
      unplaced: othersCovered
        ? `otelc ${v} doesn't instrument ${pkgs}, so this service's requests through it would go unseen`
        : `otelc ${v} doesn't instrument ${pkgs}, so this service would build instrumented but report nothing`,
      warnings: [],
    }
  }
  if (!covered) {
    return { unplaced: `otelc ${v} instruments none of the libraries this module imports, so this service would build instrumented but report nothing`, warnings: [] }
  }
  return { warnings: others.map((p) => `otelc ${v} doesn't instrument ${p}, so this service's calls through it won't be seen`) }
}
