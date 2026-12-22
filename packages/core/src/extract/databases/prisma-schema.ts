import { promises as fs } from 'node:fs'
import path from 'node:path'
import semver from 'semver'
import { readIfExists } from './shared.js'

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

// The `schema: "..."` property of a prisma.config file, when it is a plain
// string literal. Anything computed (`path.join(...)`) is not evaluated.
export function schemaFromPrismaConfig(content: string): string | null {
  const stripped = content.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1')
  const m = stripped.match(/(?:^|[\s{,])schema\s*:\s*(['"`])([^'"`$]+)\1/)
  return m ? m[2]! : null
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

async function configuredSchemaPath(
  serviceDir: string,
): Promise<{ abs: string; source: PrismaSchema['source'] } | null> {
  for (const name of CONFIG_FILES) {
    const content = await readIfExists(path.join(serviceDir, name))
    if (content === null) continue
    const rel = schemaFromPrismaConfig(content)
    if (rel) return { abs: path.resolve(serviceDir, rel), source: 'prisma.config' }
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

export async function resolvePrismaSchema(serviceDir: string): Promise<PrismaSchema | null> {
  const configured = await configuredSchemaPath(serviceDir)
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

// The generator block's `previewFeatures` names `tracing`. Any generator in
// any of the schema's files counts.
export function schemaEnablesTracingPreview(files: readonly PrismaSchemaFile[]): boolean {
  for (const f of files) {
    const text = f.content.replace(/\/\/.*$/gm, '')
    for (const block of text.matchAll(/generator\s+\w+\s*\{([^}]*)\}/g)) {
      const pf = block[1]!.match(/previewFeatures\s*=\s*\[([^\]]*)\]/)
      if (pf && /["']tracing["']/.test(pf[1]!)) return true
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
