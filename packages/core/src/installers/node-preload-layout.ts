/**
 * Where an install puts `@neat.is/otel-node`, and the preload specifier that
 * resolves to it from a container command's working directory (#2369,
 * docs/contracts/sdk-install.md "Dockerfile preload resolution").
 *
 * Node resolves a `--import` / `--require` specifier from the process's
 * working directory, not from the entry file. A pnpm workspace image that
 * runs `node apps/api/main.mjs` from the workspace root has the package in
 * `apps/api/node_modules` only, so the bare specifier fails there and the app
 * stops at boot. Everything here is read from files; nothing is guessed.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { detectPackageManager } from './package-manager.js'

const NODE_PRELOAD_PACKAGE = '@neat.is/otel-node'

// Where the install puts a workspace member's direct dependency.
//   own:  the member's own node_modules (pnpm isolated, npm linked/nested, Yarn pnpm linker)
//   root: the install root's node_modules (npm and Yarn classic workspaces, hoisted linkers)
export type InstallPlacement = { kind: 'own' | 'root'; root: string } | { kind: 'unplaced'; root: string; reason: string }

async function readText(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, 'utf8')
  } catch {
    return null
  }
}

// `key=value` lines of an .npmrc, keys lower-cased.
function npmrc(raw: string | null): Map<string, string> {
  const out = new Map<string, string>()
  for (const line of (raw ?? '').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9_.-]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (m && !line.trim().startsWith('#') && !line.trim().startsWith(';')) out.set(m[1]!.toLowerCase(), m[2]!.replace(/^["']|["']$/g, ''))
  }
  return out
}

// A top-level `key: value` in a YAML file, without a YAML parser: the files
// read here (pnpm-workspace.yaml, .yarnrc.yml) keep these settings top level.
function yamlTop(raw: string | null, key: string): string | undefined {
  const m = new RegExp(`^${key}\\s*:\\s*["']?([^"'#\\s]+)`, 'm').exec(raw ?? '')
  return m?.[1]
}

/**
 * Where the repo's install puts a direct dependency of the package in
 * `serviceDir`. The install root is the directory holding the lockfile (the
 * service's own directory when there is none).
 */
export async function installPlacement(serviceDir: string): Promise<InstallPlacement> {
  const { pm, cwd: root } = await detectPackageManager(serviceDir)
  // A single package: its direct dependencies are in its own node_modules,
  // whatever the layout.
  if (path.resolve(root) === path.resolve(serviceDir)) return { kind: 'own', root }
  const rc = npmrc(await readText(path.join(root, '.npmrc')))
  if (pm === 'pnpm') {
    const ws = await readText(path.join(root, 'pnpm-workspace.yaml'))
    const linker = (rc.get('node-linker') ?? yamlTop(ws, 'nodeLinker'))?.toLowerCase()
    if (linker === 'hoisted') return { kind: 'root', root }
    if (linker === 'pnp') return { kind: 'unplaced', root, reason: "pnpm's `node-linker=pnp` installs no node_modules; a preload through Plug'n'Play is not verified" }
    // dedupe-direct-deps drops a member's direct dependency that the root
    // also declares at the same version, leaving it in the root's node_modules.
    const dedupe = (rc.get('dedupe-direct-deps') ?? yamlTop(ws, 'dedupeDirectDeps'))?.toLowerCase() === 'true'
    if (dedupe && /"@neat\.is\/otel-node"\s*:/.test((await readText(path.join(root, 'package.json'))) ?? '')) return { kind: 'root', root }
    // isolated (the default), with or without shamefully-hoist: direct
    // dependencies stay symlinked in the member's own node_modules.
    return { kind: 'own', root }
  }
  if (pm === 'yarn') {
    // Yarn 2+ (Berry) writes .yarnrc.yml when it is set up, and names itself
    // in packageManager; Yarn classic has neither.
    const yarnrc = await readText(path.join(root, '.yarnrc.yml'))
    const declared = /"packageManager"\s*:\s*"yarn@(\d+)/.exec((await readText(path.join(root, 'package.json'))) ?? '')?.[1]
    const berry = yarnrc !== null || (declared !== undefined && Number(declared) >= 2)
    if (!berry) return { kind: 'root', root }
    const linker = (yamlTop(yarnrc, 'nodeLinker') ?? 'pnp').toLowerCase()
    if (linker === 'node-modules') return { kind: 'root', root }
    if (linker === 'pnpm') return { kind: 'own', root }
    return { kind: 'unplaced', root, reason: "Yarn Plug'n'Play installs no node_modules; a preload through .pnp.cjs is not verified" }
  }
  if (pm === 'bun') {
    const bunfig = await readText(path.join(root, 'bunfig.toml'))
    const linker = /^\s*linker\s*=\s*["']?(isolated|hoisted)/m.exec(bunfig ?? '')?.[1]
    if (linker === 'hoisted') return { kind: 'root', root }
    if (linker === 'isolated') return { kind: 'own', root }
    return { kind: 'unplaced', root, reason: "a Bun workspace member's install layout depends on the Bun version unless bunfig.toml sets `linker`" }
  }
  const strategy = rc.get('install-strategy')?.toLowerCase()
  if (strategy === 'linked' || strategy === 'nested') return { kind: 'own', root }
  return { kind: 'root', root }
}

export type PreloadFlagName = '--require' | '--import'

export type PreloadSpecifier = { ok: true; specifier: string } | { ok: false; reason: string }

/**
 * The preload specifier for a container command, all paths POSIX and absolute
 * inside the image: `cwd` is the command's working directory, `serviceDir`
 * where the service sits, `rootDir` where the install root sits.
 */
export function preloadSpecifierFor(opts: {
  cwd: string
  serviceDir: string
  rootDir: string
  placement: InstallPlacement
  flag: PreloadFlagName
}): PreloadSpecifier {
  const { placement } = opts
  if (placement.kind === 'unplaced') return { ok: false, reason: placement.reason }
  const p = path.posix
  const modules = p.join(placement.kind === 'own' ? opts.serviceDir : opts.rootDir, 'node_modules')
  // Node walks node_modules up from the working directory.
  for (let dir = p.normalize(opts.cwd); ; dir = p.dirname(dir)) {
    if (p.join(dir, 'node_modules') === modules) return { ok: true, specifier: `${NODE_PRELOAD_PACKAGE}/register` }
    if (dir === '/') break
  }
  const file = p.join(modules, NODE_PRELOAD_PACKAGE, opts.flag === '--import' ? 'register.mjs' : 'register.cjs')
  const rel = p.relative(p.normalize(opts.cwd), file)
  return { ok: true, specifier: rel.startsWith('..') ? file : `./${rel}` }
}
