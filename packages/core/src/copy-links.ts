import { promises as fs } from 'node:fs'
import path from 'node:path'

// The one rule for a repo's symbolic links in a copy NEAT makes of it (sandbox-qa.md section 1): a link is kept only
// when it stays inside the copy. `materializeRef` writes a commit under it, `copyBuildContext` a working tree, and
// `keepLinksInside` holds a clone to it.

/** True when `target`, read relative to the link at `rel` (POSIX, inside the copy), stays inside it. An absolute one never does. */
export function linkStaysInside(rel: string, target: string): boolean {
  if (target === '' || path.posix.isAbsolute(target) || target.includes('\\') || /^[A-Za-z]:/.test(target)) return false
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), target))
  return resolved !== '..' && !resolved.startsWith('../') && !path.posix.isAbsolute(resolved)
}

/**
 * Remove the `links` made in `copy` that can still leave it, and answer them. Links through links can (one to `.`,
 * another through it to `..`), so each is followed where the links on disk go (`walksOut`), whether or not what it
 * names is there yet. All are followed first, then the ones that leave removed: removing a link can only leave another
 * dangling, never send it out, so one pass decides every link (linear in the links, neat#2375 review).
 */
export async function removeLinksLeaving(copy: string, links: readonly string[]): Promise<string[]> {
  if (links.length === 0) return []
  const root = await fs.realpath(copy)
  const outside: string[] = []
  const seen: Seen = new Map()
  for (const rel of links) if (await walksOut(root, path.join(root, ...rel.split('/')), seen)) outside.push(rel)
  for (const rel of outside) await fs.unlink(path.join(copy, ...rel.split('/')))
  return outside
}

const MISSING = Symbol('missing')
type Seen = Map<string, string | typeof MISSING | null>
/** Where the link at `file` points, null for anything else that is there, MISSING when nothing can be read there. */
const linkAt = (file: string): Promise<string | typeof MISSING | null> =>
  fs.readlink(file).catch((err: NodeJS.ErrnoException) => (err.code === 'EINVAL' ? null : MISSING))
const MAX_LINKS = 40 // Linux follows no more in one path.
const MAX_NAMES = 1000

/**
 * Whether the path `file`, below the real path `root`, can leave it. It is followed one name at a time, as the system
 * follows it: `..` after a link goes up from the folder the link leads to, which the path's text doesn't show. Any step
 * outside counts, and so does `..` after a name that isn't there, since where that goes depends on what is made there
 * later. A name that isn't there is otherwise inside. A path too long to follow counts as leaving.
 */
async function walksOut(root: string, file: string, seen: Seen = new Map()): Promise<boolean> {
  if (!isInside(root, file)) return true
  const names = path.relative(root, file).split(path.sep).reverse()
  let at = root
  let missing = false
  let links = 0
  for (let n = 0; names.length > 0; n++) {
    if (n > MAX_NAMES) return true
    const name = names.pop()!
    if (name === '' || name === '.') continue
    if (name === '..') {
      if (missing || at === root) return true
      at = path.dirname(at)
      continue
    }
    const next = path.join(at, name)
    let to = seen.get(next)
    if (to === undefined) seen.set(next, (to = await linkAt(next)))
    if (to === null || to === MISSING) {
      at = next
      missing ||= to === MISSING
      continue
    }
    if (++links > MAX_LINKS) return true
    if (path.isAbsolute(to)) {
      if (!isInside(root, to)) return true
      at = root
      to = to.slice(root.length)
    }
    names.push(...to.split('/').reverse())
  }
  return false
}

/**
 * Hold a clone NEAT just made to the rule, before anything reads it: remove every link that leaves it, and answer
 * their paths. The paths are kept for the checks that ask (`leavesRepository`) until `forgetTree`.
 */
export async function keepLinksInside(clone: string): Promise<string[]> {
  const made: string[] = []
  const left: string[] = []
  const folders = ['']
  while (folders.length > 0) {
    const at = folders.pop()!
    for (const e of await fs.readdir(path.join(clone, at), { withFileTypes: true })) {
      const rel = at === '' ? e.name : `${at}/${e.name}`
      if (e.isSymbolicLink()) (linkStaysInside(rel, await fs.readlink(path.join(clone, rel))) ? made : left).push(rel)
      else if (e.isDirectory() && rel !== '.git') folders.push(rel)
    }
  }
  // Followed while every link is still there, so a chain through a leaving one is seen to leave too.
  const through = await removeLinksLeaving(clone, made)
  for (const rel of left) await fs.unlink(path.join(clone, rel))
  const all = [...left, ...through].sort()
  if (all.length > 0) markWrittenFromTree(clone, all)
  return all
}

/** Whether `real` is `root` or below it. Both are real paths. */
export function isInside(root: string, real: string): boolean {
  return real === root || real.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
}

/** What a check says about the links a copy left out, or null: their own paths in one order, so two checks' notes match, never where they lead. */
export function linksNote(left: readonly string[]): string | null {
  if (left.length === 0) return null
  return `${left.length} symbolic link${left.length === 1 ? '' : 's'} leaving the checkout not copied: ${[...left].sort().slice(0, 5).join(', ')}${left.length > 5 ? ', ...' : ''}`
}

// Directories NEAT wrote from git, where every file is tracked: a gate's copies (no `.git` in them) and a daemon's
// clones that had such links. With each, the links that led out of it, which are not there and which NEAT names itself.
const writtenFromTree = new Map<string, readonly string[]>()
const filesLeftOut = new Map<string, ReadonlyMap<string, string>>()
export function markWrittenFromTree(dir: string, linksLeftOut: readonly string[] = [], leftOut: ReadonlyMap<string, string> = new Map()): void {
  writtenFromTree.set(path.resolve(dir), linksLeftOut)
  filesLeftOut.set(path.resolve(dir), leftOut)
}
/** Every file NEAT left out when it wrote `root`, by path, with what git calls its content. */
export const treeFilesLeftOut = (root: string): ReadonlyMap<string, string> => filesLeftOut.get(path.resolve(root)) ?? new Map()
/** Forget a directory about to be removed, and any below it. */
export function forgetTree(dir: string): void {
  const root = path.resolve(dir)
  for (const d of writtenFromTree.keys()) if (isInside(root, d)) writtenFromTree.delete(d)
  for (const d of filesLeftOut.keys()) if (isInside(root, d)) filesLeftOut.delete(d)
}
/** The links NEAT left out when it wrote `root`. */
export const treeLinksLeftOut = (root: string): readonly string[] => writtenFromTree.get(path.resolve(root)) ?? []

/** The marked directory `dir` is or sits in, or null. */
export function treeRootOf(dir: string): string | null {
  for (let current = path.resolve(dir); ; current = path.dirname(current)) {
    if (writtenFromTree.has(current)) return current
    if (path.dirname(current) === current) return null
  }
}

/** The checkout `dir` sits in: it, or the nearest directory above it, that holds a `.git` entry. Null outside one. */
export async function gitRootAbove(dir: string): Promise<string | null> {
  for (let current = path.resolve(dir); ; current = path.dirname(current)) {
    if (await fs.lstat(path.join(current, '.git')).then(() => true, () => false)) return current
    if (path.dirname(current) === current) return null
  }
}

/** Whether `file` is, or sits below, a link that a copy written from git had to leave out. */
export function leftOutOfCopy(dir: string, file: string): boolean {
  const tree = treeRootOf(dir)
  if (tree === null) return false
  const rel = path.relative(tree, path.resolve(file)).split(path.sep).join('/')
  return treeLinksLeftOut(tree).some((l) => rel === l || rel.startsWith(`${l}/`))
}

/**
 * Whether a file a check reads from the checkout itself, `file`, leads out of its repository through a link. `dir`'s
 * git root is the boundary, so a package in a monorepo may link to a file elsewhere in it. A link out counts whether
 * or not anything is there, and so does one a copy written from git had to leave out: neither may read as a file the
 * repo doesn't have. False for a file that isn't there otherwise.
 */
export async function leavesRepository(dir: string, file: string): Promise<boolean> {
  if (leftOutOfCopy(dir, file)) return true
  const root = await fs.realpath(treeRootOf(dir) ?? (await gitRootAbove(dir)) ?? dir).catch(() => null)
  if (root === null) return false
  const real = await fs.realpath(file).catch(() => null)
  if (real !== null) return !isInside(root, real)
  // Not there, or not yet. `file` is read from the nearest folder above it that is.
  const rest: string[] = []
  let above = path.resolve(file)
  for (; path.dirname(above) !== above; above = path.dirname(above)) {
    rest.unshift(path.basename(above))
    const folder = await fs.realpath(path.dirname(above)).catch(() => null)
    if (folder !== null) return walksOut(root, path.join(folder, ...rest))
  }
  return false
}

/** What a check says of a file it didn't read for that. Never where the file leads. */
export const notReadText = (rel: string): string => `${rel} points outside the repository, so NEAT did not read it`
