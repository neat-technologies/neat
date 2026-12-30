// Next.js framework hook (sdk-install.md, Framework hooks; ADR-335). Pure
// helpers: the hook file NEAT writes, the Next version it needs, and the
// `serverExternalPackages` edit to next.config. The planner and the apply live
// in javascript.ts with the rest of the Node installer.
import { promises as fs } from 'node:fs'
import path from 'node:path'
import semver from 'semver'

export const NEXT_HOOK_PACKAGE = '@neat.is/otel-node'
const HOOK_IMPORT = '@neat.is/otel-node/next'

// Where Next looks for the hook, in the order it looks.
export const NEXT_HOOK_NAMES = ['instrumentation.ts', 'instrumentation.js', 'instrumentation.mjs']

export function renderNextHook(serviceName: string, instrumentations: string[]): string {
  const opts = [`serviceName: ${JSON.stringify(serviceName)}`]
  if (instrumentations.length > 0) {
    opts.push(`instrumentations: [${[...instrumentations].sort().map((i) => JSON.stringify(i)).join(', ')}]`)
  }
  return [
    "// Added by `neat init`: starts NEAT's OpenTelemetry tracing in the Next.js",
    '// server (sdk-install.md, Framework hooks). Delete this file to remove it.',
    'export async function register() {',
    "  if (process.env.NEXT_RUNTIME !== 'nodejs') return",
    `  const { registerNeat } = await import('${HOOK_IMPORT}')`,
    `  registerNeat({ ${opts.join(', ')} })`,
    '}',
    '',
  ].join('\n')
}

// The lines to add to an existing hook's register(), for the unplaced notice.
export function nextHookLines(serviceName: string): string {
  return `if (process.env.NEXT_RUNTIME === 'nodejs') { const { registerNeat } = await import('${HOOK_IMPORT}'); registerNeat({ serviceName: ${JSON.stringify(serviceName)} }) }`
}

export function hookCarriesNeat(raw: string): boolean {
  return raw.includes(NEXT_HOOK_PACKAGE)
}

// The installed `next` version (its package.json, from the package up through
// each node_modules), else the lowest version the declared range allows.
export async function nextVersion(serviceDir: string, declared: string | undefined): Promise<string | null> {
  let dir = path.resolve(serviceDir)
  for (;;) {
    try {
      const raw = await fs.readFile(path.join(dir, 'node_modules', 'next', 'package.json'), 'utf8')
      const v = (JSON.parse(raw) as { version?: unknown }).version
      if (typeof v === 'string' && semver.valid(v)) return v
    } catch {
      // not installed here; keep walking up
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  if (!declared) return null
  try {
    const min = semver.minVersion(declared)
    return min ? min.version : null
  } catch {
    return null
  }
}

export type NextHookSupport = 'hook' | 'flagged' | 'none'

// Next 15+ loads the hook with no flag; 13.4 to 14 need
// experimental.instrumentationHook; earlier versions have no hook. An unknown
// version is treated as current: a hook Next doesn't load is inert.
export function nextHookSupport(version: string | null): NextHookSupport {
  if (!version) return 'hook'
  const v = semver.coerce(version)
  if (!v) return 'hook'
  if (v.major >= 15) return 'hook'
  if (semver.gte(v, '13.4.0')) return 'flagged'
  return 'none'
}

export const SERVER_EXTERNAL_LINE = `serverExternalPackages: ['${NEXT_HOOK_PACKAGE}'],`

export type ExternalEdit =
  | { kind: 'present' }
  | { kind: 'edit'; raw: string; before: string; after: string }
  | { kind: 'unrecognised'; reason: string }

const KEY = 'serverExternalPackages'

// Add '@neat.is/otel-node' to serverExternalPackages in a next.config, keeping
// every entry already there. Only shapes NEAT recognises are edited; anything
// else is reported, never guessed at.
export function addServerExternal(raw: string): ExternalEdit {
  const keyCount = raw.split(KEY).length - 1
  if (keyCount > 0) {
    if (keyCount > 1) return { kind: 'unrecognised', reason: `${KEY} appears more than once` }
    const m = new RegExp(`${KEY}\\s*:\\s*\\[([^\\]\\n]*)\\]`).exec(raw)
    if (!m) return { kind: 'unrecognised', reason: `${KEY} is not a single-line array literal` }
    const inner = m[1] ?? ''
    if (/['"`]@neat\.is\/otel-node['"`]/.test(inner)) return { kind: 'present' }
    const items = inner.split(',').map((s) => s.trim()).filter(Boolean)
    if (!items.every((s) => /^(['"])[^'"]+\1$/.test(s))) {
      return { kind: 'unrecognised', reason: `${KEY} holds something other than plain package names` }
    }
    const quote = items[0]?.startsWith('"') ? '"' : "'"
    const ours = `${quote}${NEXT_HOOK_PACKAGE}${quote}`
    const before = m[0]
    const after = `${KEY}: [${[...items, ours].join(', ')}]`
    return { kind: 'edit', raw: raw.slice(0, m.index) + after + raw.slice(m.index + before.length), before, after }
  }
  const at = configObjectStart(raw)
  if (at === null) {
    return { kind: 'unrecognised', reason: 'no config object literal NEAT recognises (module.exports / export default of an object, or of a const holding one)' }
  }
  const lineEnd = raw.indexOf('\n', at)
  const nextLine = lineEnd === -1 ? '' : raw.slice(lineEnd + 1, raw.indexOf('\n', lineEnd + 1) === -1 ? undefined : raw.indexOf('\n', lineEnd + 1))
  const indent = /^(\s+)\S/.exec(nextLine)?.[1] ?? '  '
  const after = `${indent}${SERVER_EXTERNAL_LINE}`
  // `{}` on one line becomes `{\n  serverExternalPackages: [...],\n}`.
  const close = raw[at] === '}'
  const insert = close ? `\n${after}\n` : `\n${after}`
  return { kind: 'edit', raw: raw.slice(0, at) + insert + raw.slice(at), before: '(none)', after: after.trim() }
}

// The offset just after the `{` of the config object, or null.
function configObjectStart(raw: string): number | null {
  const direct = /(?:module\.exports\s*=|export\s+default)\s*\{/.exec(raw)
  if (direct) return direct.index + direct[0].length
  // `export default nextConfig`, `module.exports = nextConfig`, or a wrapper
  // around it: `export default withX(nextConfig, ...)`.
  const named = /(?:module\.exports\s*=|export\s+default)\s*(?:[\w$.]+\(\s*)?([A-Za-z_$][\w$]*)\s*[;),\n]/.exec(raw)
  if (!named) return null
  const ident = named[1]!
  const decl = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?(?:const|let|var)\\s+${ident.replace(/\$/g, '\\$')}\\s*(?::\\s*[\\w$.<>]+\\s*)?=\\s*\\{`).exec(raw)
  if (!decl) return null
  return decl.index + decl[0].length
}
