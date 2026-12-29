import { promises as fs } from 'node:fs'
import path from 'node:path'
import semver from 'semver'
import { readIfExists } from './shared.js'
import { closedSpans, firstBlock, replaceSpans } from '../linear-scan.js'

// Where a service's Prisma schema lives, found the way the Prisma CLI finds it
// (https://www.prisma.io/docs/orm/prisma-schema/overview/location), reading
// files only:
//
//   1. a string-literal `schema` in `prisma.config.ts` (Prisma 6.x+, the only
//      config form in Prisma 7),
//   2. the `prisma.schema` field of `package.json` (Prisma up to 6.x),
//   3. the defaults `prisma/schema.prisma` and `schema.prisma`,
//   4. the `prisma/schema/` folder (the multi-file preview default before 6.6).
//
// A configured path is relative to the file that names it. A directory is a
// multi-file schema: every `*.prisma` file under it is read. A configured path
// that does not exist resolves to nothing; Prisma would not read a default then
// either, so falling back would be a guess.

export interface PrismaSchemaFile {
  path: string
  content: string
}

export interface PrismaSchema {
  files: PrismaSchemaFile[]
  // Which source named the schema.
  source: 'prisma.config' | 'package.json' | 'default'
}

const CONFIG_FILES = [
  'prisma.config.ts',
  'prisma.config.mts',
  'prisma.config.cts',
  'prisma.config.js',
  'prisma.config.mjs',
  'prisma.config.cjs',
]

const SKIP_DIRS = new Set(['node_modules', 'migrations', '.git'])

// What a prisma.config file says about the schema: a string-literal top-level
// `schema` (`{ path }`), a top-level `schema` NEAT can't evaluate (`computed`),
// or no top-level `schema` at all (`absent`). Only the config object's own
// key counts; `views: { schema: ... }` is not the schema path.
export type PrismaConfigSchema = { path: string } | { computed: true } | { absent: true }

function stripComments(content: string): string {
  return replaceSpans(content, closedSpans(content, /\/\*/g, '*/')).replace(/(^|[^:\\'"`])\/\/.*$/gm, '$1')
}

// Index of the `{` that opens the exported config object: the argument of
// `defineConfig(`, the value of `export default` / `module.exports =`, or the
// initializer of the const an `export default <name>` names.
function configObjectStart(src: string): number {
  const direct = /(?:defineConfig\s*\(|export\s+default|module\.exports\s*=)\s*\{/.exec(src)
  if (direct) return direct.index + direct[0].length - 1
  const named = /export\s+default\s+([A-Za-z_$][\w$]*)/.exec(src) ?? /module\.exports\s*=\s*([A-Za-z_$][\w$]*)/.exec(src)
  if (named) {
    const decl = new RegExp(`(?:const|let|var)\\s+${named[1]}\\b[^=]*=\\s*\\{`).exec(src)
    if (decl) return decl.index + decl[0].length - 1
  }
  return -1
}

export function prismaConfigSchema(content: string): PrismaConfigSchema {
  const src = stripComments(content)
  const open = configObjectStart(src)
  if (open < 0) {
    // No config object NEAT can read. A `schema` key somewhere means the file
    // may set one; say so rather than read another schema.
    return /\bschema\s*[:,}]/.test(src) ? { computed: true } : { absent: true }
  }
  let depth = 0
  let quote: string | null = null
  let atKeyStart = true
  for (let i = open; i < src.length; i++) {
    const ch = src[i]!
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      atKeyStart = false
      continue
    }
    if (ch === '{' || ch === '[' || ch === '(') {
      depth++
      atKeyStart = depth === 1
      continue
    }
    if (ch === '}' || ch === ']' || ch === ')') {
      depth--
      if (depth === 0) break
      continue
    }
    if (depth === 1 && ch === ',') {
      atKeyStart = true
      continue
    }
    if (depth === 1 && atKeyStart && /\s/.test(ch)) continue
    if (depth === 1 && atKeyStart) {
      atKeyStart = false
      const key = /^(?:schema|'schema'|"schema")\s*(:|,|\})/.exec(src.slice(i))
      if (!key) continue
      if (key[1] !== ':') return { computed: true } // shorthand `{ schema }`
      const rest = src.slice(i + key[0].length)
      const lit = /^\s*(['"])((?:\\.|(?!\1)[^\\])*)\1\s*(?:,|\}|$)/.exec(rest) ?? /^\s*(`)([^`$]*)`\s*(?:,|\}|$)/.exec(rest)
      return lit ? { path: lit[2]! } : { computed: true }
    }
  }
  return { absent: true }
}

// The string-literal schema path a prisma.config file names, or null.
export function schemaFromPrismaConfig(content: string): string | null {
  const r = prismaConfigSchema(content)
  return 'path' in r ? r.path : null
}

async function isDirectory(p: string): Promise<boolean | null> {
  try {
    return (await fs.stat(p)).isDirectory()
  } catch {
    return null
  }
}

async function collectPrismaFiles(dir: string, depth = 0): Promise<string[]> {
  if (depth > 8) return []
  let entries: import('node:fs').Dirent[]
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out: string[] = []
  for (const e of entries) {
    const abs = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue
      out.push(...(await collectPrismaFiles(abs, depth + 1)))
    } else if (e.isFile() && e.name.endsWith('.prisma')) {
      out.push(abs)
    }
  }
  return out
}

// Read a schema path that may be a file or a folder of `.prisma` files.
async function readSchemaAt(abs: string): Promise<PrismaSchemaFile[] | null> {
  const dir = await isDirectory(abs)
  if (dir === null) return null
  if (!dir) {
    const content = await readIfExists(abs)
    return content === null ? null : [{ path: abs, content }]
  }
  const paths = (await collectPrismaFiles(abs)).sort()
  const files: PrismaSchemaFile[] = []
  for (const p of paths) {
    const content = await readIfExists(p)
    if (content !== null) files.push({ path: p, content })
  }
  return files.length > 0 ? files : null
}

type Located =
  | { abs: string; source: PrismaSchema['source'] }
  | { unresolved: string; file: string }

async function configuredSchemaPath(serviceDir: string): Promise<Located | null> {
  for (const name of CONFIG_FILES) {
    const file = path.join(serviceDir, name)
    const content = await readIfExists(file)
    if (content === null) continue
    const r = prismaConfigSchema(content)
    if ('path' in r) return { abs: path.resolve(serviceDir, r.path), source: 'prisma.config' }
    if ('computed' in r) {
      return { unresolved: `${name} sets schema to a value NEAT does not evaluate (not a string literal)`, file }
    }
    // No top-level schema: Prisma goes on to package.json and the defaults.
    break
  }
  const pkgRaw = await readIfExists(path.join(serviceDir, 'package.json'))
  if (pkgRaw !== null) {
    try {
      const pkg = JSON.parse(pkgRaw) as { prisma?: { schema?: unknown } }
      const rel = pkg?.prisma?.schema
      if (typeof rel === 'string' && rel.trim() !== '') {
        return { abs: path.resolve(serviceDir, rel.trim()), source: 'package.json' }
      }
    } catch {
      // An unparseable package.json names no schema.
    }
  }
  return null
}

// The schema, or why it can't be read: `unresolved` when a config names a
// schema NEAT can't evaluate. Null when the service has no Prisma schema.
export async function locatePrismaSchema(
  serviceDir: string,
): Promise<PrismaSchema | { unresolved: string; file: string } | null> {
  const configured = await configuredSchemaPath(serviceDir)
  if (configured && 'unresolved' in configured) return configured
  if (configured) {
    const files = await readSchemaAt(configured.abs)
    return files ? { files, source: configured.source } : null
  }
  for (const rel of [path.join('prisma', 'schema.prisma'), 'schema.prisma', path.join('prisma', 'schema')]) {
    const files = await readSchemaAt(path.join(serviceDir, rel))
    if (files) return { files, source: 'default' }
  }
  return null
}

export async function resolvePrismaSchema(serviceDir: string): Promise<PrismaSchema | null> {
  const located = await locatePrismaSchema(serviceDir)
  return located && 'files' in located ? located : null
}

// The generator block's `previewFeatures` names `tracing`. Any generator in
// any of the schema's files counts.
export function schemaEnablesTracingPreview(files: readonly PrismaSchemaFile[]): boolean {
  for (const f of files) {
    const text = f.content.replace(/\/\/.*$/gm, '')
    for (const { body } of closedSpans(text, /generator\s+\w+\s*\{/g, '}')) {
      const features = firstBlock(body, /previewFeatures\s*=\s*\[/g, ']')
      if (features && /["']tracing["']/.test(features)) return true
    }
  }
  return false
}

async function readJson(p: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(p, 'utf8'))
  } catch {
    return null
  }
}

// The `@prisma/client` version the service runs: the installed package
// (walking up for a hoisted install), then package-lock.json, then null.
export async function installedPrismaClientVersion(serviceDir: string): Promise<string | null> {
  let dir = path.resolve(serviceDir)
  for (;;) {
    const installed = (await readJson(path.join(dir, 'node_modules', '@prisma', 'client', 'package.json'))) as
      | { version?: unknown }
      | null
    if (installed && typeof installed.version === 'string' && semver.valid(installed.version)) {
      return installed.version
    }
    const lock = (await readJson(path.join(dir, 'package-lock.json'))) as
      | { packages?: Record<string, { version?: unknown }>; dependencies?: Record<string, { version?: unknown }> }
      | null
    if (lock) {
      const entry = lock.packages?.['node_modules/@prisma/client'] ?? lock.dependencies?.['@prisma/client']
      if (entry && typeof entry.version === 'string' && semver.valid(entry.version)) return entry.version
    }
    const parent = path.dirname(dir)
    if (parent === dir) return null
    // Stop at the repo root: a node_modules above it belongs to something else.
    if (await fs.stat(path.join(dir, '.git')).then(() => true, () => false)) return null
    dir = parent
  }
}
