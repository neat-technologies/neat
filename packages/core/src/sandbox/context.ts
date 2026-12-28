import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { gitRootAbove, isInside, linksNote, linkStaysInside, removeLinksLeaving, treeRootOf, treeLinksLeftOut } from '../copy-links.js'
import { decide, isIgnored, loadIgnoreChain, extendIgnoreChain, type IgnoreChain } from '../extract/gitignore.js'

// What a sandbox image build may read from a checkout (#1777). The build has network, so what
// goes into its context matters: an env file or a credentials file on disk must not ride along.
//
// A build never reads the checkout itself. It reads a filtered copy, so what is left out does
// not depend on which Docker builder runs or on what the repo's own `.dockerignore` says. Left
// out of the copy: version control, installed dependencies, virtual environments, env files other
// than committed examples, and every path git ignores. In a git checkout git
// itself is asked, so `.git/info/exclude`
// and the user's global excludes file count the same as a `.gitignore`, and if git cannot
// answer there is no copy and no build. The `.gitignore`
// reading extraction uses runs as well, and is the whole answer for a directory git does not
// know. A file git does not ignore is part of the change being checked, tracked or not, which
// is how the gate reads a working tree everywhere else.

// Never copied, at any depth, whatever git says about them.
const EXCLUDED_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__'])
const isEnvFile = (name: string): boolean => name === '.env' || name.startsWith('.env.')

// A committed example of the settings, by its last word (`.env.example`, `.env.local.sample`). `.env.test` and a
// `.env` kept with the tests are real env files, so they stay out.
const isExampleEnv = (name: string): boolean => /^\.env(?:\.[\w-]+)*[.-](?:example|sample|template|dist)$/i.test(name)

export { leavesRepository, markWrittenFromTree } from '../copy-links.js'

/** The copy could not be made safely. The message is fit to show in a condition's detail. */
export class BuildContextError extends Error {}

// A path the repo names (a compose build context, a Dockerfile) is looked up here, in the build's copy, before anything
// reads or builds it.
// The copy holds no link that leaves it, and `leadsOutside` says which ones it had, so a path that led outside is told
// apart from one that was never there. The copy is NEAT's own and no repo code runs between the copy and the build,
// so what this answers is what the build then reads.

// As many as the system itself follows before it calls a path a loop.
const MAX_LINK_HOPS = 40

export type InCopy = { at: 'inside'; real: string; kind: 'file' | 'dir' } | { at: 'missing' } | { at: 'outside' }

/** Where `rel`, a path the repo names, leads in the build's copy: inside (its real path), nowhere, or outside the copy. */
export async function lookInCopy(copy: string, leadsOutside: readonly string[], rel: string): Promise<InCopy> {
  const wanted = path.normalize(rel)
  if (path.isAbsolute(wanted) || wanted === '..' || wanted.startsWith(`..${path.sep}`)) return { at: 'outside' }
  const root = await fs.realpath(copy).catch(() => null)
  if (root === null) return { at: 'missing' }
  const left = new Set(leadsOutside.map((l) => path.join(root, ...l.split('/'))))
  // Each link is followed by hand, one step at a time, so a chain that ends at a link the copy left out is outside too.
  const steps = (p: string) => p.split(path.sep).filter((s) => s !== '' && s !== '.')
  const ahead = steps(wanted)
  let real = root
  for (let hops = 0; ahead.length > 0; ) {
    const part = ahead.shift()!
    const next = part === '..' ? path.dirname(real) : path.join(real, part)
    if (left.has(next) || !isInside(root, next)) return { at: 'outside' }
    const entry = await fs.lstat(next).catch(() => null)
    if (entry === null) return { at: 'missing' }
    if (!entry.isSymbolicLink()) {
      real = next
      continue
    }
    const target = await fs.readlink(next)
    if (path.isAbsolute(target)) return { at: 'outside' }
    if (++hops > MAX_LINK_HOPS) return { at: 'missing' }
    ahead.unshift(...steps(target))
  }
  const stat = await fs.stat(real).catch(() => null)
  if (stat?.isDirectory()) return { at: 'inside', real, kind: 'dir' }
  return stat?.isFile() ? { at: 'inside', real, kind: 'file' } : { at: 'missing' }
}

/**
 * The untracked paths git ignores under `dir`, relative to it, with `/` separators. An ignored
 * directory is one entry and stands for everything below it. Null when `dir` is not in a git
 * checkout. Inside a checkout a git call that fails throws: carrying on without git's answer
 * would let a file ignored through `.git/info/exclude` or the global excludes file into the
 * image, so the copy is not made at all.
 */
export async function gitIgnoredPaths(dir: string): Promise<Set<string> | null> {
  if ((await gitRootAbove(dir)) === null) return null
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', dir, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
      { maxBuffer: 256 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const said = String(stderr).trim().split('\n')[0] || err.message.split('\n')[0]
          return reject(new BuildContextError(`git could not say which files are ignored (${said})`))
        }
        // Null-separated, so a newline in a name is just part of the name.
        resolve(new Set(stdout.split('\0').filter(Boolean).map((p) => p.replace(/\/$/, ''))))
      },
    )
  })
}

/** The env files git tracks under `dir`, relative to it. None outside a git checkout. */
async function trackedEnvFiles(dir: string): Promise<Set<string>> {
  if ((await gitRootAbove(dir)) === null) return new Set()
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', dir, 'ls-files', '-z'], { maxBuffer: 256 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(new BuildContextError('git could not say which files are tracked'))
      resolve(new Set(stdout.split('\0').filter((p) => isEnvFile(path.posix.basename(p)))))
    })
  })
}

/** Whether the commit at `dir` holds `rel`: git's own answer in a checkout, any file in a tree the gate wrote. */
export async function isCommitted(dir: string, rel: string): Promise<boolean> {
  if (treeRootOf(dir) !== null || (await gitRootAbove(dir)) === null) return true
  return new Promise((resolve) => {
    execFile('git', ['-C', dir, 'ls-files', '--error-unmatch', '--', rel], (err) => resolve(!err))
  })
}

/** What is at `rel` under `root`, with no link followed on the way: `other` is a link, a folder, or anything behind a linked folder. */
async function kindAt(root: string, rel: string): Promise<'file' | 'none' | 'other'> {
  const parts = rel.split('/')
  for (let i = 1; i <= parts.length; i++) {
    const st = await fs.lstat(path.join(root, ...parts.slice(0, i))).catch(() => null)
    if (st === null) return 'none'
    if (i < parts.length ? !st.isDirectory() : !st.isFile()) return 'other'
  }
  return 'file'
}

/** Whether `rel` is a plain file under plain folders that the commit at `dir` holds. */
export const isCommittedFile = async (dir: string, rel: string): Promise<boolean> => (await kindAt(dir, rel)) === 'file' && isCommitted(dir, rel)

/** A file of a checkout or of its copy, or null when it isn't a plain file under plain folders: a link can lead anywhere on this machine. */
export async function readPlainFile(root: string, rel: string): Promise<string | null> {
  return (await kindAt(root, rel)) === 'file' ? fs.readFile(path.join(root, rel), 'utf8').catch(() => null) : null
}

/**
 * Write a file into a build's copy. Everything NEAT puts into one goes through here. It never writes
 * through a link: a link in the file's place is replaced, and a linked folder on the way refuses.
 */
export async function writeInCopy(copy: string, rel: string, text: string): Promise<void> {
  const refused = new BuildContextError(`\`${rel}\` could not be written into the build's copy of the checkout`)
  const parts = rel.split('/')
  if (parts.some((p) => p === '' || p === '.' || p === '..')) throw refused
  for (let i = 1; i < parts.length; i++) {
    const folder = path.join(copy, ...parts.slice(0, i))
    await fs.mkdir(folder).catch(() => undefined)
    if (!(await fs.lstat(folder).catch(() => null))?.isDirectory()) throw refused
  }
  const target = path.join(copy, ...parts)
  const there = await fs.lstat(target).catch(() => null)
  if (there?.isDirectory()) throw refused
  if (there) await fs.unlink(target)
  // `wx` creates the file and follows nothing.
  await fs.writeFile(target, text, { flag: 'wx', ...(there?.isFile() ? { mode: there.mode } : {}) })
}

/** The env files a repo's CI has, which the copy took and which it left out, and the links it left out. */
export interface BuildContextReport {
  /** Tracked example env files the copy holds, relative to the checkout. */
  envCopied: string[]
  /** Every other tracked env file, relative to the checkout. */
  envLeftOut: string[]
  /** Symbolic links that lead out of the checkout, relative to it. Never where they lead. */
  linksLeftOut: string[]
  /** Those, and the ones a copy written from git never had: what `lookInCopy` reads as leading outside. */
  leadsOutside: string[]
}

const ENV_NAMED = 5
/** What a check's detail says about what the copy took and left out, or null: paths only, never contents. */
export function envNote(report: BuildContextReport): string | null {
  const say = (files: string[], kind: string, where: string): string[] =>
    files.length === 0 ? [] : [`${files.length} committed ${kind}${files.length === 1 ? '' : 's'} ${where} the sandbox: ${files.slice(0, ENV_NAMED).join(', ')}${files.length > ENV_NAMED ? ', ...' : ''}`]
  return [...say(report.envCopied, 'example env file', 'used in'), ...say(report.envLeftOut, 'env file', 'left out of'), ...[linksNote(report.linksLeftOut) ?? []].flat()].join('; ') || null
}

const envNotes = new AsyncLocalStorage<Set<string>>()
/**
 * One check's run, with what its builds did about env files added to its detail when the check didn't
 * say it (sandbox-qa.md section 1). The gate runs every check through this, so none has to remember.
 */
export async function sayingEnvFiles<R extends { detail: string }>(run: () => Promise<R>): Promise<R> {
  const notes = new Set<string>()
  const result = await envNotes.run(notes, run)
  const unsaid = [...notes].filter((n) => !result.detail.includes(n))
  return unsaid.length === 0 ? result : { ...result, detail: [result.detail, ...unsaid].join('; ') }
}

/**
 * Copy the checkout at `dir` into `dest`, leaving out everything a build must not read.
 * A symbolic link is copied as a link and never followed, and only when it stays inside the copy
 * (copy-links.ts), so nothing that reads the copy can be led out of it. Throws a BuildContextError when the checkout is a git checkout and git
 * cannot be asked what it ignores.
 */
export async function copyBuildContext(dir: string, dest: string): Promise<BuildContextReport> {
  const rootChain = await loadIgnoreChain(dir)
  const gitIgnored = await gitIgnoredPaths(dir)
  const treeRoot = treeRootOf(dir)
  const tracked = treeRoot === null ? await trackedEnvFiles(dir) : null
  const envCopied: string[] = []
  const envLeftOut: string[] = []
  const links: string[] = []
  const linksLeftOut: string[] = []
  const ignoredByGit = (from: string): boolean =>
    gitIgnored !== null && gitIgnored.has(path.relative(dir, from).split(path.sep).join('/'))
  async function walk(current: string, target: string, inherited: IgnoreChain): Promise<void> {
    await fs.mkdir(target, { recursive: true })
    const entries = await fs.readdir(current, { withFileTypes: true })
    const chain = entries.some((e) => e.isFile() && e.name === '.gitignore') ? await extendIgnoreChain(inherited, current) : inherited
    for (const entry of entries) {
      const from = path.join(current, entry.name)
      const to = path.join(target, entry.name)
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name) || ignoredByGit(from)) continue
        const verdict = decide(chain, from, true)
        if (verdict.ignored) continue
        await walk(from, to, verdict.subtree)
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        // `.git` is a file in a linked worktree or a submodule: it names a host path, and git refuses it in the image.
        if (entry.name === '.git') continue
        if (isEnvFile(entry.name)) {
          const rel = path.relative(dir, from).split(path.sep).join('/')
          if (tracked !== null && !tracked.has(rel)) continue
          if (!isExampleEnv(entry.name) || !entry.isFile()) {
            envLeftOut.push(rel)
            continue
          }
          envCopied.push(rel)
          // A tracked file is in CI's checkout even when an ignore rule matches it, so env files are asked first.
        } else if (ignoredByGit(from) || isIgnored(chain, from, false)) continue
        if (entry.isSymbolicLink()) {
          const rel = path.relative(dir, from).split(path.sep).join('/')
          const leadsTo = await fs.readlink(from)
          if (linkStaysInside(rel, leadsTo)) {
            await fs.symlink(leadsTo, to)
            links.push(rel)
          } else linksLeftOut.push(rel)
        } else await fs.copyFile(from, to)
      }
    }
  }
  await walk(dir, dest, rootChain.filter((layer) => path.resolve(layer.dir) !== path.resolve(dir)))
  linksLeftOut.push(...(await removeLinksLeaving(dest, links)))
  linksLeftOut.sort()
  // A copy written from git already lacks its own such links: they count when a path is looked up, and the gate has
  // named them, so the note doesn't.
  const under = treeRoot === null ? '' : path.relative(treeRoot, path.resolve(dir)).split(path.sep).join('/')
  const fromTree = treeRoot === null ? [] : treeLinksLeftOut(treeRoot).flatMap((l) => (under === '' ? [l] : l.startsWith(`${under}/`) ? [l.slice(under.length + 1)] : []))
  const report = { envCopied: envCopied.sort(), envLeftOut: envLeftOut.sort(), linksLeftOut, leadsOutside: [...linksLeftOut, ...fromTree] }
  const note = envNote(report)
  if (note) envNotes.getStore()?.add(note)
  return report
}
