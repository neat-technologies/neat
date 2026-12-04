import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { decide, isIgnored, loadIgnoreChain, extendIgnoreChain, type IgnoreChain } from '../extract/gitignore.js'

// What a sandbox image build may read from a checkout (#1777). The build has network, so what
// goes into its context matters: an env file or a credentials file on disk must not ride along.
//
// A build never reads the checkout itself. It reads a filtered copy, so what is left out does
// not depend on which Docker builder runs or on what the repo's own `.dockerignore` says. Left
// out of the copy: version control, installed dependencies, virtual environments, env files,
// and every path git ignores. In a git checkout git itself is asked, so `.git/info/exclude`
// and the user's global excludes file count the same as a `.gitignore`, and if git cannot
// answer there is no copy and no build. The `.gitignore`
// reading extraction uses runs as well, and is the whole answer for a directory git does not
// know. A file git does not ignore is part of the change being checked, tracked or not, which
// is how the gate reads a working tree everywhere else.

// Never copied, at any depth, whatever git says about them.
const EXCLUDED_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__'])
const isEnvFile = (name: string): boolean => name === '.env' || name.startsWith('.env.')

/** Whether the filtered copy leaves this entry out by name alone. */
export function excludedByName(name: string, isDir: boolean): boolean {
  return isDir ? EXCLUDED_DIRS.has(name) : isEnvFile(name)
}

/** The copy could not be made safely. The message is fit to show in a condition's detail. */
export class BuildContextError extends Error {}

/** Whether `dir` sits in a git checkout: it or a directory above it holds a `.git` entry. */
async function inGitCheckout(dir: string): Promise<boolean> {
  let current = path.resolve(dir)
  for (;;) {
    try {
      await fs.lstat(path.join(current, '.git'))
      return true
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return false
      current = parent
    }
  }
}

/**
 * The untracked paths git ignores under `dir`, relative to it, with `/` separators. An ignored
 * directory is one entry and stands for everything below it. Null when `dir` is not in a git
 * checkout. Inside a checkout a git call that fails throws: carrying on without git's answer
 * would let a file ignored through `.git/info/exclude` or the global excludes file into the
 * image, so the copy is not made at all.
 */
export async function gitIgnoredPaths(dir: string): Promise<Set<string> | null> {
  if (!(await inGitCheckout(dir))) return null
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

/**
 * Copy the checkout at `dir` into `dest`, leaving out everything a build must not read.
 * Symbolic links are copied as links and never followed, so a link cannot pull in a file from
 * outside the checkout. Throws a BuildContextError when the checkout is a git checkout and git
 * cannot be asked what it ignores.
 */
export async function copyBuildContext(dir: string, dest: string): Promise<void> {
  const rootChain = await loadIgnoreChain(dir)
  const gitIgnored = await gitIgnoredPaths(dir)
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
        if (excludedByName(entry.name, true) || ignoredByGit(from)) continue
        const verdict = decide(chain, from, true)
        if (verdict.ignored) continue
        await walk(from, to, verdict.subtree)
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        if (excludedByName(entry.name, false) || ignoredByGit(from) || isIgnored(chain, from, false)) continue
        if (entry.isSymbolicLink()) await fs.symlink(await fs.readlink(from), to)
        else await fs.copyFile(from, to)
      }
    }
  }
  await walk(dir, dest, rootChain.filter((layer) => path.resolve(layer.dir) !== path.resolve(dir)))
}
