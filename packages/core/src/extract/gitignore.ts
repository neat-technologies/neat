// `.gitignore`, the way git reads it: the file in every directory from the repo
// root down to the one being walked, with a deeper file able to override a
// shallower one.
//
// Service discovery honoured the root `.gitignore` and file enumeration honoured
// nothing (#1255), so a gitignored directory was skipped when looking for
// services and then walked in full when collecting one service's files. A built
// bundle under an ignored path came into the graph as first-party source, and
// the first anyone knew was a snapshot too large to write (#1254).
//
// Root *and* nested matters for the shape NEAT is usually pointed at: a monorepo
// whose packages carry their own `.gitignore`, and a service directory that sits
// well below the repo root. Walking up to the repo root is what makes an
// ancestor's rules apply to a service nested under it, with no scan-root
// plumbing through `addFiles` → `walkSourceFiles`.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { Ignore } from 'ignore'
import { recordRefusedPatterns } from './errors.js'
import { ignoreRules, NO_SIZE, refusedTogether, type IgnoreSize, type RefusedPatternError } from './repo-globs.js'
import { displayPath } from './scan-guard.js'

/** One `.gitignore`, and the directory its patterns are relative to. */
export interface IgnoreLayer {
  dir: string
  ig: Ignore
  size: IgnoreSize
  /** The lines that weren't read (repo-globs.ts). */
  refused?: readonly RefusedPatternError[]
}

/** Layers outermost first — the order git resolves them in. */
export type IgnoreChain = readonly IgnoreLayer[]

// A cache of "what does this directory's .gitignore say", emptied before and after each pass.
// The walk asks per directory, and a miss is a failed `readFile`; without this
// a deep tree pays that on every descent. `null` records "no file here", which
// is the common answer and worth remembering too.
//
// Compiled lines are large, and a repository can hold any number of files, so the layers asked for
// longest ago are dropped past MAX_CACHED_WEIGHT. A walk keeps those above the folder it is in.
const LAYER_CACHE = new Map<string, IgnoreLayer | null>()
let cachedWeight = 0
/** Roughly in units of a hundred bytes of compiled lines. Set above what real repositories hold. */
export const MAX_CACHED_WEIGHT = 200_000
const weightOf = (layer: IgnoreLayer | null): number => (layer ? 1 + 10 * layer.size.lines + 10 * layer.size.repeatingChars : 1)

/** What the layers held now weigh, for tests. */
export const cachedIgnoreWeight = (): number => cachedWeight

/** Forget every layer: a file may change between passes, and the cache is keyed by absolute path. */
export function clearIgnoreCache(): void {
  LAYER_CACHE.clear()
  cachedWeight = 0
}

async function layerFor(dir: string): Promise<IgnoreLayer | null> {
  let layer = LAYER_CACHE.get(dir)
  if (layer === undefined) {
    const raw = await fs.readFile(path.join(dir, '.gitignore'), 'utf8').catch(() => null)
    if (raw === null) layer = null
    else {
      const { rules, refused, size } = ignoreRules(raw)
      layer = { dir, ig: rules, size, ...(refused.length > 0 ? { refused } : {}) }
    }
    if (!LAYER_CACHE.has(dir)) cachedWeight += weightOf(layer)
  } else LAYER_CACHE.delete(dir)
  // Last in the map is asked for last.
  LAYER_CACHE.set(dir, layer)
  for (const [oldest, dropped] of LAYER_CACHE) {
    if (cachedWeight <= MAX_CACHED_WEIGHT || oldest === dir) break
    LAYER_CACHE.delete(oldest)
    cachedWeight -= weightOf(dropped)
  }
  return layer
}

// The chain with one more file under it. Every line of a chain may be tried on a path, so
// a file that takes it past the limits is refused whole and adds no rules.
function withLayer(chain: IgnoreChain, layer: IgnoreLayer | null): IgnoreChain {
  if (!layer) return chain
  const tooMuch = refusedTogether([...chain, layer].map((l) => l.size))
  const read = tooMuch ? { dir: layer.dir, ig: ignoreRules('').rules, size: NO_SIZE, refused: [tooMuch] } : layer
  // On every read, not only the first: each pass reports what it left out.
  if (read.refused) recordRefusedPatterns(displayPath(path.join(layer.dir, '.gitignore')), read.refused)
  return [...chain, read]
}

async function isRepoRoot(dir: string): Promise<boolean> {
  try {
    // `.git` is a directory in a normal clone and a file in a worktree or
    // submodule, so existence is the test, not `isDirectory()`.
    await fs.stat(path.join(dir, '.git'))
    return true
  } catch {
    return false
  }
}

/**
 * The chain governing `startDir`: every `.gitignore` from the repo root down to
 * it, outermost first.
 *
 * Stops at the directory holding `.git`, or at the filesystem root when there
 * isn't one — a scan of a plain directory still honours whatever `.gitignore`
 * files it contains, and never climbs into a parent project that has nothing to
 * do with it.
 */
export async function loadIgnoreChain(startDir: string): Promise<IgnoreChain> {
  const dirs: string[] = []
  let current = path.resolve(startDir)
  for (;;) {
    dirs.push(current)
    if (await isRepoRoot(current)) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  dirs.reverse() // outermost first
  let chain: IgnoreChain = []
  for (const dir of dirs) chain = withLayer(chain, await layerFor(dir))
  return chain
}

/** The chain plus `dir`'s own `.gitignore`, if it has one. */
export async function extendIgnoreChain(chain: IgnoreChain, dir: string): Promise<IgnoreChain> {
  return withLayer(chain, await layerFor(path.resolve(dir)))
}

/**
 * Whether git would ignore this path.
 *
 * Layers are applied outermost first so a deeper `.gitignore` can re-include
 * something an ancestor excluded — `ignore`'s `test()` reports an explicit
 * un-ignore, which a plain boolean `ignores()` cannot. A path outside a layer's
 * directory is not that layer's business and is skipped.
 */
export function isIgnored(chain: IgnoreChain, fullPath: string, isDir: boolean): boolean {
  return decide(chain, fullPath, isDir).ignored
}

/**
 * The verdict, plus the chain that governs this path's subtree.
 *
 * git prunes at the directory: an excluded directory is never descended into, so
 * a pattern like `build/` excludes what's underneath by never looking rather
 * than by matching each file. That distinction is load-bearing once a deeper
 * `.gitignore` re-includes such a directory — git then walks it, and the
 * ancestor's `build/` does not apply to the files inside, because it matches a
 * directory named `build` and not `build/keep.js`. Testing each file against the
 * whole chain independently would re-exclude them and quietly lose the
 * re-include, so a layer that explicitly un-ignores a directory also ends the
 * reach of everything above it for that subtree.
 */
export function decide(
  chain: IgnoreChain,
  fullPath: string,
  isDir: boolean,
): { ignored: boolean; subtree: IgnoreChain } {
  if (chain.length === 0) return { ignored: false, subtree: chain }
  const abs = path.resolve(fullPath)
  let ignored = false
  let unignoredAt = -1
  for (let i = 0; i < chain.length; i++) {
    const layer = chain[i]!
    const rel = path.relative(layer.dir, abs)
    // A path outside this layer's directory is not its business.
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
    // Trailing slash so a directory pattern (`dist/`) matches; `ignore`
    // distinguishes the file and directory tests.
    const candidate = rel.split(path.sep).join('/') + (isDir ? '/' : '')
    const result = layer.ig.test(candidate)
    if (result.ignored) ignored = true
    else if (result.unignored) {
      ignored = false
      unignoredAt = i
    }
  }
  return {
    ignored,
    subtree: unignoredAt >= 0 ? chain.slice(unignoredAt) : chain,
  }
}
