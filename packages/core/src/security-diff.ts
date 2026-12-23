import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import git from 'isomorphic-git'
import type { SecurityCard, SecurityDiff, SecurityDiffEntry, ServiceNode } from '@neat.is/types'
import { NodeType } from '@neat.is/types'
import { inventoryFromGraph, loadAdvisorySnapshot, matchAdvisories } from './advisories/index.js'
import type { InventoryItem } from './advisories/index.js'
import { extractFromDirectory } from './extract.js'
import { makeGraph, type NeatGraph } from './graph.js'
import { buildSecurityCards, isImportedDependency, rankSecurityCards, reconcileSecurityCards } from './security-card.js'
import { loadMatchedCode, unknownVersionsOf, type LoadDependencyCode } from './security-scan.js'
import { loadMatchedDependencyCode } from './dependency-code-loop.js'
import { setCheckoutSubdir } from './extract/scan-guard.js'

// scan_diff (security-card.md §6): the known vulnerabilities a change introduced,
// removed and left in place. It is the check behind "the fix removed the CVE and
// introduced none": the PR gate and a remediation run both read it.
//
// Both sides are judged against ONE advisory snapshot, loaded for the union of
// their inventories, so every difference comes from the change, never from the
// feed moving between two scans. The diff itself is pure.

type Side = 'before' | 'after'

const keyOf = (c: SecurityCard) =>
  [c.advisory.id, c.dependency.ecosystem, c.dependency.name, c.service].join('\u0000')

function entry(before: SecurityCard | undefined, after: SecurityCard | undefined): SecurityDiffEntry {
  const c = (after ?? before)!
  return {
    advisoryId: c.advisory.id,
    ecosystem: c.dependency.ecosystem,
    package: c.dependency.name,
    service: c.service,
    before: before ?? null,
    after: after ?? null,
  }
}

// Ranked by the card that matters for the bucket (the after side for what's
// there now, the before side for what went), so the most exposed comes first.
function ordered(entries: SecurityDiffEntry[], side: Side): SecurityDiffEntry[] {
  const pick = (e: SecurityDiffEntry) => (side === 'after' ? (e.after ?? e.before) : (e.before ?? e.after))!
  const rank = new Map(rankSecurityCards(entries.map(pick)).map((c, i) => [c.id, i]))
  return entries.sort((a, b) => rank.get(pick(a).id)! - rank.get(pick(b).id)!)
}

/**
 * The before/after comparison of two sets of cards. An advisory, package and
 * service is one entry whatever the version on each side; with several versions
 * of a package in one service, the most exposed card stands for it.
 *
 * - `introduced`: a finding after (`imported` or above) that wasn't one before,
 *   including a package that was only in the lockfile and is now imported, or whose
 *   affected n8n node a workflow step now uses.
 * - `removed`: a finding before that isn't one after, whether the package went,
 *   moved to an unaffected version, or is no longer imported or used.
 * - `stillPresent`: a finding on both sides.
 * - `context`: matches that are only in the lockfile, appearing or going.
 */
export function diffSecurityCards(before: SecurityCard[], after: SecurityCard[]): Omit<
  SecurityDiff,
  'advisories' | 'asOf' | 'stale' | 'errors' | 'base' | 'head'
> {
  const best = (cards: SecurityCard[]) => {
    const m = new Map<string, SecurityCard>()
    for (const c of rankSecurityCards(cards)) if (!m.has(keyOf(c))) m.set(keyOf(c), c)
    return m
  }
  const b = best(before)
  const a = best(after)
  const finding = (c: SecurityCard | undefined) => !!c && c.reachability.level !== 'present'

  const introduced: SecurityDiffEntry[] = []
  const removed: SecurityDiffEntry[] = []
  const stillPresent: SecurityDiffEntry[] = []
  const ctxIntroduced: SecurityDiffEntry[] = []
  const ctxRemoved: SecurityDiffEntry[] = []
  for (const key of new Set([...b.keys(), ...a.keys()])) {
    const [x, y] = [b.get(key), a.get(key)]
    if (finding(x) && finding(y)) stillPresent.push(entry(x, y))
    else if (finding(y)) introduced.push(entry(x, y))
    else if (finding(x)) removed.push(entry(x, y))
    else if (y && !x) ctxIntroduced.push(entry(x, y))
    else if (x && !y) ctxRemoved.push(entry(x, y))
  }
  return {
    introduced: ordered(introduced, 'after'),
    removed: ordered(removed, 'before'),
    stillPresent: ordered(stillPresent, 'after'),
    context: { introduced: ordered(ctxIntroduced, 'after'), removed: ordered(ctxRemoved, 'before') },
  }
}

export interface ScanDiffOptions {
  fetchImpl?: typeof fetch
  env?: NodeJS.ProcessEnv
  now?: () => number
  // Only this service (its name or its node id).
  service?: string
  // Load matched dependency code into each side's graph before its cards are
  // built (security-scan.ts). scanDiffLocal passes it for its scratch graphs.
  loadDependencyCode?: LoadDependencyCode
}

function serviceName(graph: NeatGraph, service: string): string {
  if (graph.hasNode(service)) {
    const node = graph.getNodeAttributes(service) as ServiceNode
    if (node.type === NodeType.ServiceNode) return node.name
  }
  return service
}

/** The comparison of two already-extracted graphs, judged against one snapshot. */
export async function scanDiffGraphs(
  before: NeatGraph,
  after: NeatGraph,
  refs: { base: string; head: string },
  opts: ScanDiffOptions = {},
): Promise<SecurityDiff> {
  const invB = inventoryFromGraph(before)
  const invA = inventoryFromGraph(after)
  const union = new Map<string, InventoryItem>()
  for (const i of [...invB, ...invA]) union.set(i.dependencyId, i)
  const loaded = await loadAdvisorySnapshot([...union.values()], {
    ...opts,
    fixDiffFor: (i) => isImportedDependency(before, i.dependencyId) || isImportedDependency(after, i.dependencyId),
  })
  const head = {
    advisories: loaded.source,
    stale: loaded.stale,
    errors: loaded.errors,
    base: { ref: refs.base, inventory: invB.length },
    head: { ref: refs.head, inventory: invA.length },
    // What the head doesn't pin can't be matched, so the diff says so (dependency-inventory.md §3).
    ...((): { unknownVersions?: ReturnType<typeof unknownVersionsOf> } => {
      const u = unknownVersionsOf(after, opts.service)
      return u.length > 0 ? { unknownVersions: u } : {}
    })(),
  }
  if (!loaded.snapshot) {
    return { ...head, asOf: null, introduced: [], removed: [], stillPresent: [], context: { introduced: [], removed: [] } }
  }
  const snapshot = loaded.snapshot
  const cardsOf = async (graph: NeatGraph, inv: InventoryItem[]) => {
    const want = opts.service ? serviceName(graph, opts.service) : undefined
    const matches = matchAdvisories(inv, snapshot)
    const notInstalled = await loadMatchedCode(graph, matches, opts.loadDependencyCode, snapshot)
    // One fix target per dependency across its advisories, as scanProjectCves
    // gives it, so a diff and a scan never suggest different bumps for one package.
    return reconcileSecurityCards(matches.flatMap((m) => buildSecurityCards(graph, m, snapshot, { notInstalled })), snapshot)
      .filter((c) => !want || c.service === want)
  }
  return { ...head, asOf: snapshot.asOf, ...diffSecurityCards(await cardsOf(before, invB), await cardsOf(after, invA)) }
}

const MAX_BLOB_BYTES = 2 * 1024 * 1024

// Where a checkout's git data is. A linked worktree (`git worktree add`) has a
// `.git` FILE naming its own gitdir, which holds its HEAD; its objects and refs
// live in the main repository's common dir. isomorphic-git reads one gitdir, so
// HEAD is read by hand there and everything else from the common dir.
interface Repo {
  gitdir: string
  headFile: string
}

async function openRepo(root: string): Promise<Repo> {
  const dotGit = path.join(root, '.git')
  const st = await fs.stat(dotGit)
  if (st.isDirectory()) return { gitdir: dotGit, headFile: path.join(dotGit, 'HEAD') }
  const m = /^gitdir:\s*(.+)$/m.exec(await fs.readFile(dotGit, 'utf8'))
  if (!m) throw new Error(`${dotGit} is not a git directory or a gitdir pointer`)
  const own = path.resolve(root, m[1]!.trim())
  let common = own
  try {
    common = path.resolve(own, (await fs.readFile(path.join(own, 'commondir'), 'utf8')).trim())
  } catch {
    // no commondir: a submodule-style pointer, the gitdir is complete
  }
  return { gitdir: common, headFile: path.join(own, 'HEAD') }
}

async function resolveName(repo: Repo, name: string): Promise<string> {
  if (name === 'HEAD') {
    const head = (await fs.readFile(repo.headFile, 'utf8')).trim()
    const ref = /^ref:\s*(.+)$/.exec(head)
    return ref ? git.resolveRef({ fs, gitdir: repo.gitdir, ref: ref[1]! }) : head
  }
  return git.resolveRef({ fs, gitdir: repo.gitdir, ref: name }).catch(() => git.expandOid({ fs, gitdir: repo.gitdir, oid: name }))
}

/**
 * A commit for a ref name, a full or short sha, or either followed by `~N` /
 * `^` (first parents), the forms a PR or an agent writes: `main`, `HEAD~1`,
 * `abc123^`. isomorphic-git resolves names and shas but not the suffixes.
 */
export async function resolveRevision(repoRoot: string, rev: string): Promise<string> {
  return resolveIn(await openRepo(repoRoot), rev)
}

/**
 * The best common ancestor of two revisions (the commit a branch forked from), or null when
 * they share no history.
 */
export async function mergeBaseOf(repoRoot: string, a: string, b: string): Promise<string | null> {
  const repo = await openRepo(repoRoot)
  const oids = [await resolveIn(repo, a), await resolveIn(repo, b)]
  const bases = await git.findMergeBase({ fs, gitdir: repo.gitdir, oids })
  return bases[0] ?? null
}

async function resolveIn(repo: Repo, rev: string): Promise<string> {
  const m = /^(.*?)((?:~\d*|\^)*)$/.exec(rev.trim())!
  const name = m[1]!
  const suffix = m[2] ?? ''
  if (!name) throw new Error(`not a revision: ${rev}`)
  let oid = await resolveName(repo, name)
  let back = 0
  for (const step of suffix.match(/~\d*|\^/g) ?? []) back += step === '^' || step === '~' ? 1 : Number(step.slice(1))
  for (let i = 0; i < back; i++) {
    const { commit } = await git.readCommit({ fs, gitdir: repo.gitdir, oid })
    const parent = commit.parent[0]
    if (!parent) throw new Error(`${rev}: ${name} has fewer than ${back} ancestors`)
    oid = parent
  }
  return oid
}

/**
 * Write the tree of `ref` under `subdir` of the repository at `repoRoot` into
 * `outDir`, from the local object store (no network). Blobs over 2MB are left
 * out; extraction doesn't read them. With `full` (a sandboxed gate run, whose
 * tests and build read the checkout as git has it, sandbox-qa.md section 1),
 * every blob is written whatever its size, an executable keeps its mode and a
 * symbolic link stays a link, unfollowed (neat#2375).
 */
/** The most a `full` copy may hold: generous for a real repository, bounded for the worker's disk. */
export const FULL_COPY_MAX_BYTES = 2 * 1024 * 1024 * 1024

/** A `full` copy that would pass FULL_COPY_MAX_BYTES. Nothing is used from a copy that threw it. */
export class CopyTooLargeError extends Error {
  constructor(readonly limitBytes: number) {
    super(`the checkout is over ${Math.round(limitBytes / (1024 * 1024))} MB, more than the sandbox copies`)
  }
}

/** What a `full` copy left out: symbolic links whose target is absolute or resolves outside the copy. */
export interface MaterializeReport {
  linksLeftOut: string[]
}

// True when `target`, read relative to the link at `rel` (POSIX, inside the copy), stays inside it.
function linkStaysInside(rel: string, target: string): boolean {
  if (target === '' || path.posix.isAbsolute(target) || target.includes('\\') || /^[A-Za-z]:/.test(target)) return false
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), target))
  return resolved !== '..' && !resolved.startsWith('../') && !path.posix.isAbsolute(resolved)
}

// Make `dir` (inside `root`) with no component a symbolic link, so nothing is written through one.
async function mkdirNoLinks(root: string, dir: string, made: Set<string>): Promise<void> {
  if (made.has(dir)) return
  const rel = path.relative(root, dir)
  let at = root
  for (const part of rel === '' ? [] : rel.split(path.sep)) {
    at = path.join(at, part)
    if (made.has(at)) continue
    // The walk writes in parallel, so another writer may make the same directory first: whoever
    // made it, what stands there is checked after the attempt, never assumed.
    await fs.mkdir(at).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'EEXIST') throw e
    })
    const st = await fs.lstat(at)
    if (st.isSymbolicLink()) throw new Error(`refusing to write through a link at ${path.relative(root, at)}`)
    if (!st.isDirectory()) throw new Error(`${path.relative(root, at)} is not a directory`)
    made.add(at)
  }
}

export async function materializeRef(repoRoot: string, ref: string, subdir: string, outDir: string, opts: { full?: boolean; maxBytes?: number } = {}): Promise<MaterializeReport> {
  const report: MaterializeReport = { linksLeftOut: [] }
  const maxBytes = opts.maxBytes ?? FULL_COPY_MAX_BYTES
  let total = 0
  const made = new Set<string>()
  const links: string[] = []
  if (opts.full) await fs.mkdir(outDir, { recursive: true })
  setCheckoutSubdir(subdir)
  const repo = await openRepo(repoRoot)
  const oid = await resolveIn(repo, ref)
  const prefix = subdir ? `${subdir.split(path.sep).join('/')}/` : ''
  await git.walk({
    fs,
    gitdir: repo.gitdir,
    trees: [git.TREE({ ref: oid })],
    map: async (filepath, [entry]) => {
      if (!entry || filepath === '.') return true
      // Only descend into the scan root's own subtree.
      if (prefix && !(filepath + '/').startsWith(prefix) && !prefix.startsWith(filepath + '/')) return null
      if ((await entry.type()) !== 'blob') return true
      if (prefix && !filepath.startsWith(prefix)) return null
      const content = await entry.content()
      if (!content) return null
      const rel = filepath.slice(prefix.length)
      const dest = path.join(outDir, ...rel.split('/'))
      if (!opts.full) {
        if (content.byteLength > MAX_BLOB_BYTES) return null
        await fs.mkdir(path.dirname(dest), { recursive: true })
        await fs.writeFile(dest, content)
        return null
      }
      total += content.byteLength
      if (total > maxBytes) throw new CopyTooLargeError(maxBytes)
      await mkdirNoLinks(outDir, path.dirname(dest), made)
      const mode = await entry.mode()
      if (mode === 0o120000) {
        const target = Buffer.from(content).toString('utf8')
        // A link that leaves the copy is never made: host-side reads of the copy can't be led out of it.
        if (linkStaysInside(rel, target)) {
          await fs.symlink(target, dest)
          links.push(rel)
        } else report.linksLeftOut.push(rel)
        return null
      }
      // wx: never write over, or through, anything already there.
      await fs.writeFile(dest, content, { flag: 'wx', mode: mode === 0o100755 ? 0o755 : 0o644 })
      return null
    },
  })
  // Links through links can still leave the copy (one to `.`, another through it to `..`), so each
  // made link is resolved on disk and removed when it lands outside. Removing one can only leave
  // another dangling, never send it out, so one pass is enough; it runs until nothing changes anyway.
  if (links.length > 0) {
    const root = await fs.realpath(outDir)
    let removed = true
    while (removed) {
      removed = false
      for (const rel of links) {
        const at = path.join(outDir, ...rel.split('/'))
        const real = await fs.realpath(at).catch(() => null)
        if (real === null || real === root || real.startsWith(root + path.sep)) continue
        await fs.unlink(at)
        links.splice(links.indexOf(rel), 1)
        report.linksLeftOut.push(rel)
        removed = true
        break
      }
    }
  }
  return report
}

/**
 * scan_diff on a local checkout: `base` (a ref or commit) against `head` (a ref
 * or commit, or the working tree when omitted). Each side is extracted into its
 * own scratch graph, never the project's. The scratch copies take the scan
 * root's directory name, so a service named after its directory (a nameless
 * package.json) is the same service on both sides.
 */
export async function scanDiffLocal(
  scanPath: string,
  refs: { base: string; head?: string },
  opts: ScanDiffOptions & { tmpRoot?: string } = {},
): Promise<SecurityDiff> {
  const repoRoot = await git.findRoot({ fs, filepath: path.resolve(scanPath) })
  const subdir = path.relative(repoRoot, path.resolve(scanPath))
  const tmp = await fs.mkdtemp(path.join(opts.tmpRoot ?? os.tmpdir(), 'neat-scan-diff-'))
  const name = path.basename(path.resolve(scanPath))
  try {
    const baseDir = path.join(tmp, 'base', name)
    await materializeRef(repoRoot, refs.base, subdir, baseDir)
    let headDir = path.resolve(scanPath)
    if (refs.head) {
      headDir = path.join(tmp, 'head', name)
      await materializeRef(repoRoot, refs.head, subdir, headDir)
    }
    const before = makeGraph()
    const after = makeGraph()
    await extractFromDirectory(before, baseDir, { announce: false, scope: 'security' })
    await extractFromDirectory(after, headDir, { announce: false, scope: 'security' })
    // Each side reads dependency code from its own tree. A side materialized from
    // git carries no installed packages, so its cards say the package isn't
    // installed rather than borrowing another tree's copy.
    const dirOf = new Map([[before, baseDir], [after, headDir]])
    const loadDependencyCode: LoadDependencyCode = (g, ids, callees) => loadMatchedDependencyCode(g, dirOf.get(g)!, ids, opts.env, callees)
    return await scanDiffGraphs(before, after, { base: refs.base, head: refs.head ?? 'working tree' }, { loadDependencyCode, ...opts })
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
}
