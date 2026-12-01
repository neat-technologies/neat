import { promises as fs } from 'node:fs'
import path from 'node:path'
import { decide, isIgnored, loadIgnoreChain, extendIgnoreChain, type IgnoreChain } from '../extract/gitignore.js'

// What a sandbox image build may read from a checkout (#1777). The build has network, so what
// goes into its context matters: an env file or a credentials file on disk must not ride along.
//
// A build never reads the checkout itself. It reads a filtered copy, so what is left out does
// not depend on which Docker builder runs or on what the repo's own `.dockerignore` says. Left
// out of the copy: version control, installed dependencies, virtual environments, env files,
// and every path git ignores, by the same `.gitignore` reading extraction uses. A file git
// does not ignore is part of the change being checked, tracked or not, which is how the gate
// reads a working tree everywhere else.

// Never copied, at any depth, whatever git says about them.
const EXCLUDED_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__'])
const isEnvFile = (name: string): boolean => name === '.env' || name.startsWith('.env.')

/** Whether the filtered copy leaves this entry out by name alone. */
export function excludedByName(name: string, isDir: boolean): boolean {
  return isDir ? EXCLUDED_DIRS.has(name) : isEnvFile(name)
}

/**
 * Copy the checkout at `dir` into `dest`, leaving out everything a build must not read.
 * Symbolic links are copied as links and never followed, so a link cannot pull in a file from
 * outside the checkout.
 */
export async function copyBuildContext(dir: string, dest: string): Promise<void> {
  const rootChain = await loadIgnoreChain(dir)
  async function walk(current: string, target: string, inherited: IgnoreChain): Promise<void> {
    await fs.mkdir(target, { recursive: true })
    const entries = await fs.readdir(current, { withFileTypes: true })
    const chain = entries.some((e) => e.isFile() && e.name === '.gitignore') ? await extendIgnoreChain(inherited, current) : inherited
    for (const entry of entries) {
      const from = path.join(current, entry.name)
      const to = path.join(target, entry.name)
      if (entry.isDirectory()) {
        if (excludedByName(entry.name, true)) continue
        const verdict = decide(chain, from, true)
        if (verdict.ignored) continue
        await walk(from, to, verdict.subtree)
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        if (excludedByName(entry.name, false) || isIgnored(chain, from, false)) continue
        if (entry.isSymbolicLink()) await fs.symlink(await fs.readlink(from), to)
        else await fs.copyFile(from, to)
      }
    }
  }
  await walk(dir, dest, rootChain.filter((layer) => path.resolve(layer.dir) !== path.resolve(dir)))
}
