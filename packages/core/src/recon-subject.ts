// The subject a Recon verdict speaks for (neat-infra recon-runs.md rule 1; rest-api.md, GET
// /recon/subject): the checkout's GitHub repository, HEAD's full SHA, and `subjectDigest`, the
// file-hash set of every path that differs from HEAD, in one byte encoding so every reader (the
// daemon's routes, `neat recon`, the ship-gate hook) gets the same digest for the same tree.
// Only the digest leaves this module's callers, never a path or a file hash.

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, promises as fs } from 'node:fs'
import path from 'node:path'
import type { ReconSubject } from '@neat.is/types'
import { parseGitHubRemote } from './login-connect.js'

export class NotAGitCheckoutError extends Error {}

const GIT_TIMEOUT_MS = 30_000
const GIT_MAX_BUFFER = 64 * 1024 * 1024

/** Run git with fixed arguments and no shell. Resolves to stdout's raw bytes. */
function git(cwd: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, encoding: 'buffer' }, (err, stdout) =>
      err ? reject(err) : resolve(stdout as Buffer),
    )
  })
}

const text = async (cwd: string, args: string[]): Promise<string> => (await git(cwd, args)).toString('utf8').trim()

/** Split git's `-z` output into each path's raw bytes. */
function zPaths(out: Buffer): Buffer[] {
  const paths: Buffer[] = []
  let start = 0
  for (let i = 0; i < out.length; i++) {
    if (out[i] !== 0) continue
    if (i > start) paths.push(out.subarray(start, i))
    start = i + 1
  }
  if (start < out.length) paths.push(out.subarray(start))
  return paths
}

const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex')

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')))
  })
}

/**
 * One path's hash, as rest-api.md's GET /recon/subject defines it: a regular file's raw
 * working-tree bytes; a symbolic link's target string, never what it points to; a submodule's
 * (or a nested repository's) checked-out commit SHA as text; or `deleted` when it's gone.
 */
async function pathHash(root: string, rel: string): Promise<string> {
  const abs = path.join(root, rel)
  let st
  try {
    st = await fs.lstat(abs)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return 'deleted'
    throw err
  }
  if (st.isSymbolicLink()) return sha256Hex(await fs.readlink(abs, { encoding: 'buffer' }))
  if (st.isDirectory()) {
    const commit = await text(abs, ['rev-parse', 'HEAD']).catch(() => null)
    return commit && /^[0-9a-f]{40}$/.test(commit) ? sha256Hex(commit) : 'deleted'
  }
  return sha256File(abs)
}

/**
 * The digest over the lines `<path>\0<hash>\n`, sorted bytewise over each path's bytes (git's
 * `-z` spelling, relative to the repository root). The empty set is sha256 of ''.
 */
export function digestOf(entries: ReadonlyArray<{ path: Buffer; hash: string }>): string {
  const sorted = [...entries].sort((a, b) => Buffer.compare(a.path, b.path))
  const hash = createHash('sha256')
  for (const e of sorted) {
    hash.update(e.path)
    hash.update(Buffer.from([0]))
    hash.update(`${e.hash}\n`)
  }
  return hash.digest('hex')
}

/**
 * The paths in the subject's file set, as git decides them: what `git diff HEAD` names
 * (working tree against HEAD itself, so an edit staged and then reverted is out; a chmod alone
 * is out under core.fileMode=false; a submodule only when its commit moved), plus the untracked
 * files git doesn't ignore. `git status --porcelain=v2` isn't used: it also reports index
 * changes, so a tree equal to HEAD could read as dirty.
 */
async function changedPaths(root: string): Promise<Buffer[]> {
  const diff = await git(root, ['-c', 'core.fileMode=false', 'diff', 'HEAD', '--name-only', '-z', '--no-renames', '--ignore-submodules=dirty'])
  const untracked = await git(root, ['ls-files', '-z', '--others', '--exclude-standard'])
  const seen = new Map<string, Buffer>()
  for (const p of [...zPaths(diff), ...zPaths(untracked)]) {
    // An untracked nested repository is listed as `dir/`: the same path as its directory.
    const bytes = p[p.length - 1] === 0x2f ? p.subarray(0, p.length - 1) : p
    seen.set(bytes.toString('hex'), bytes)
  }
  return [...seen.values()]
}

/**
 * The subject of the checkout holding `dir`. Throws NotAGitCheckoutError outside a git working
 * tree, or before its first commit. The digest is taken over the whole repository, not `dir`.
 */
export async function readSubject(dir: string): Promise<ReconSubject> {
  let root: string
  let commit: string
  try {
    root = await text(dir, ['rev-parse', '--show-toplevel'])
    commit = await text(root, ['rev-parse', 'HEAD'])
  } catch {
    throw new NotAGitCheckoutError(`${dir} is not inside a git checkout with a commit`)
  }
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new NotAGitCheckoutError(`${dir}: HEAD is not a full SHA`)

  const paths = await changedPaths(root)
  const entries = await Promise.all(paths.map(async (p) => ({ path: p, hash: await pathHash(root, p.toString('utf8')) })))

  const origin = await text(root, ['remote', 'get-url', 'origin']).catch(() => '')
  const repo = origin ? parseGitHubRemote(origin) : null
  const remoteBranches = await text(root, ['branch', '-r', '--contains', commit]).catch(() => '')

  return {
    owner: repo?.owner ?? null,
    name: repo?.name ?? null,
    commit,
    clean: entries.length === 0,
    pushed: remoteBranches.length > 0,
    subjectDigest: digestOf(entries),
  }
}
