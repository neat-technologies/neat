import { promises as fs } from 'node:fs'
import path from 'node:path'
import { leavesRepository } from '../copy-links.js'
import { parseYaml, TextLimitError } from '../safe-parse.js'
import { workspaceGlobs } from '../extract/services.js'

// What a checkout's own files say about its packages: its package manager, and where its workspaces are.

export type PackageManagerName = 'npm' | 'pnpm' | 'yarn'

async function readJson(file: string): Promise<Record<string, unknown> | null> {
  if (await leavesRepository(path.dirname(file), file)) return null
  try {
    const v = JSON.parse(await fs.readFile(file, 'utf8')) as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** The workspace globs a checkout declares: root `workspaces`, else `pnpm-workspace.yaml`'s `packages`. Null for no monorepo. Throws TextLimitError for a workspace file past a limit, so it never reads as none. */
export async function monorepoGlobs(dir: string): Promise<string[] | null> {
  const root = await readJson(path.join(dir, 'package.json'))
  const fromPkg = root ? workspaceGlobs(root as { workspaces?: string[] | { packages?: string[] } }) : null
  if (fromPkg) return fromPkg
  if (await leavesRepository(dir, path.join(dir, 'pnpm-workspace.yaml'))) return null
  try {
    const y = parseYaml(await fs.readFile(path.join(dir, 'pnpm-workspace.yaml'), 'utf8')) as { packages?: unknown } | null
    const pk = Array.isArray(y?.packages) ? y!.packages.filter((p): p is string => typeof p === 'string') : []
    return pk.length > 0 ? pk : null
  } catch (err) {
    if (err instanceof TextLimitError) throw err
    return null
  }
}

/** The package manager a checkout's lockfile names, else its `packageManager` field, else npm (runtime.ts plans the install with it). */
export async function packageManagerOf(dir: string): Promise<PackageManagerName> {
  const exists = (f: string) => fs.access(path.join(dir, f)).then(() => true, () => false)
  if (await exists('pnpm-lock.yaml')) return 'pnpm'
  if (await exists('yarn.lock')) return 'yarn'
  if (await exists('package-lock.json')) return 'npm'
  const named = (await readJson(path.join(dir, 'package.json')))?.packageManager
  const pm = typeof named === 'string' ? named.split('@')[0] : undefined
  return pm === 'pnpm' || pm === 'yarn' ? pm : 'npm'
}
