import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { Exec } from './docker.js'
import { DOCKERIGNORE } from './runtime.js'

// What a sandbox image build may read from a checkout (#1777). The build has network, so what
// goes into its context matters: an env file or a credentials file on disk must not ride along.
//
// Every build gets the same ignore file, whichever Dockerfile it uses: the fixed list (version
// control, installed dependencies, env files), the repo's own `.dockerignore`, and every path
// git ignores in that checkout. A file git does not ignore is part of the change being
// checked, tracked or not, which is how the gate reads a working tree everywhere else.

// dockerignore patterns are Go filepath patterns: escape what a literal path could trip on.
function literalPattern(relPath: string): string {
  const escaped = relPath.replace(/[\\*?[\]]/g, '\\$&')
  return /^[#!]/.test(escaped) ? `\\${escaped}` : escaped
}

async function gitIgnoredPaths(exec: Exec, dir: string): Promise<string[]> {
  let stdout: string
  try {
    const listed = await exec('git', ['-C', dir, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], {
      timeoutMs: 30_000,
    })
    if (listed.code !== 0 || listed.timedOut) return []
    stdout = listed.stdout
  } catch {
    return []
  }
  const entries = stdout.split('\0')
  // The last entry is empty when the list is whole. Anything else is a cut-off path: drop it.
  entries.pop()
  return entries.filter((entry) => entry.length > 0 && !entry.includes('\n')).map((entry) => entry.replace(/\/$/, ''))
}

/** The ignore file for a build of the checkout at `dir`. */
export async function buildIgnoreFile(exec: Exec, dir: string): Promise<string> {
  const own = await fs.readFile(path.join(dir, '.dockerignore'), 'utf8').catch(() => '')
  const ignored = await gitIgnoredPaths(exec, dir)
  // The fixed list goes last, so a `!.env` in the repo's own file cannot bring an env file back.
  return [own.trimEnd(), ...ignored.map(literalPattern), DOCKERIGNORE].filter((part) => part.length > 0).join('\n')
}
