import { createHash } from 'node:crypto'
import { existsSync, openSync, writeSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ScanCoverage } from '@neat.is/types'

// The scan guard (#1821, #1822): what lets a security scan, diff or gate survive a
// native parser crash and stay inside a time budget. It is consulted in one place,
// loadSourceFiles, which every producer reads file contents through.
//
// - Progress. When a supervisor is watching (NEAT_SCAN_PROGRESS), the guard writes
//   the content hash and path of each source file a producer reads, synchronously,
//   before the producer can hand it to a native parser. If the process then dies on
//   a signal, the last line names the file that crashed it.
// - Skips. A supervised restart passes the crashing files' content hashes back
//   (NEAT_SCAN_SKIP). A file with that content is left out, wherever it is, so the
//   same file in a diff's base and head, or in a fresh temp checkout, is skipped too.
// - Budget. With a deadline (NEAT_SCAN_DEADLINE, epoch ms), loadSourceFiles returns
//   no files once it has passed, so the remaining phases read nothing. The first
//   phase cut short is recorded for the coverage report.
//
// Without a supervisor or a deadline, the guard does nothing.

export interface SkippedByGuard {
  path: string
  reason: 'native-abort'
}

interface GuardState {
  configured: boolean
  progressFd: number | null
  skipHashes: Set<string>
  deadline: number | null
  limitMs: number | null
  budgetStoppedInPhase: string | null | undefined
  skipped: SkippedByGuard[]
  refused: Set<string>
  lastWritten: string | null
}

const state: GuardState = {
  configured: false,
  progressFd: null,
  skipHashes: new Set(),
  deadline: null,
  limitMs: null,
  budgetStoppedInPhase: undefined,
  skipped: [],
  refused: new Set(),
  lastWritten: null,
}

// A file a restart skips: its content hash, and the path it crashed on (for the
// coverage report, so it is listed even when the budget stops the walk before
// the file comes round again).
export interface SkipEntry {
  hash: string
  path?: string
}

export interface ScanGuardConfig {
  progressFile?: string
  skipHashes?: Array<string | SkipEntry>
  deadline?: number
  limitMs?: number
}

/** Configure the guard for this process. Unset fields leave that part off. */
export function configureScanGuard(config: ScanGuardConfig): void {
  state.configured = true
  state.progressFd = config.progressFile ? openSync(config.progressFile, 'a') : null
  const entries = (config.skipHashes ?? []).map((e) => (typeof e === 'string' ? { hash: e } : e))
  state.skipHashes = new Set(entries.map((e) => e.hash))
  state.deadline = config.deadline ?? null
  state.limitMs = config.limitMs ?? null
  state.budgetStoppedInPhase = undefined
  state.skipped = []
  state.refused = new Set()
  for (const e of entries) {
    if (e.path && !state.skipped.some((x) => x.path === e.path)) state.skipped.push({ path: e.path, reason: 'native-abort' })
  }
  state.lastWritten = null
  checkoutSubdir = ''
}

/** The guard's settings as a supervisor passes them to a worker, read from the environment. */
export function scanGuardConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ScanGuardConfig {
  const config: ScanGuardConfig = {}
  if (env.NEAT_SCAN_PROGRESS) config.progressFile = env.NEAT_SCAN_PROGRESS
  if (env.NEAT_SCAN_SKIP) {
    try {
      const parsed = JSON.parse(env.NEAT_SCAN_SKIP) as unknown
      if (Array.isArray(parsed)) {
        config.skipHashes = parsed.flatMap((h): Array<string | SkipEntry> => {
          if (typeof h === 'string') return [h]
          if (h && typeof h === 'object' && typeof (h as SkipEntry).hash === 'string') {
            const e = h as SkipEntry
            return [{ hash: e.hash, ...(typeof e.path === 'string' ? { path: e.path } : {}) }]
          }
          return []
        })
      }
    } catch {
      // A malformed skip list skips nothing.
    }
  }
  const deadline = Number(env.NEAT_SCAN_DEADLINE)
  if (Number.isFinite(deadline) && deadline > 0) config.deadline = deadline
  const limit = Number(env.NEAT_SCAN_BUDGET_MS)
  if (Number.isFinite(limit) && limit > 0) config.limitMs = limit
  return config
}

export function contentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

// Where a diff's or gate's temp checkouts sit in the repository: the subdirectory
// they were materialized from (security-diff.ts materializeRef sets it), so a file
// read from a checkout is reported by the same repo-relative path as the working
// tree's copy of it.
let checkoutSubdir = ''
export function setCheckoutSubdir(subdir: string): void {
  checkoutSubdir = subdir.split(path.sep).join('/').replace(/\/+$/, '')
}

// The repository a file sits in: the nearest ancestor holding `.git` (a directory, or
// a file in a worktree). Memoized per directory.
const repoRoots = new Map<string, string | null>()
function repoRootOf(dir: string): string | null {
  if (repoRoots.has(dir)) return repoRoots.get(dir)!
  const parent = path.dirname(dir)
  const root = existsSync(path.join(dir, '.git')) ? dir : parent === dir ? null : repoRootOf(parent)
  repoRoots.set(dir, root)
  return root
}

// A path for the coverage report: relative to the temp checkout a diff or gate
// materialized it in (…/base/<name>/<rel> or …/head/<name>/<rel>) under the
// checkout's subdirectory, else to the repository it sits in, else to the cwd, else
// as given. Forward slashes.
export function displayPath(p: string): string {
  const tmp = path.resolve(os.tmpdir())
  const abs = path.resolve(p)
  if (abs.startsWith(tmp + path.sep)) {
    const m = /[\\/](?:base|head)[\\/][^\\/]+[\\/](.+)$/.exec(abs)
    if (m) {
      const rel = m[1]!.split(path.sep).join('/')
      return checkoutSubdir ? `${checkoutSubdir}/${rel}` : rel
    }
  }
  const root = repoRootOf(path.dirname(abs))
  const fromRoot = root ? path.relative(root, abs) : ''
  if (fromRoot && !fromRoot.startsWith('..')) return fromRoot.split(path.sep).join('/')
  const fromCwd = path.relative(process.cwd(), abs)
  return (fromCwd && !fromCwd.startsWith('..') ? fromCwd : abs).split(path.sep).join('/')
}

// The extraction phase calling loadSourceFiles, read from the stack: the first
// `add<Phase>` frame, which is how every extraction phase is named.
function callingPhase(): string | null {
  const stack = new Error().stack ?? ''
  const m = /at (?:async )?(add[A-Z]\w*)/.exec(stack)
  return m ? m[1]! : null
}

/** True when the budget has run out. Records the first phase it cut short. */
export function budgetSpent(): boolean {
  if (state.deadline === null || Date.now() < state.deadline) return false
  const phase = callingPhase()
  if (state.budgetStoppedInPhase === undefined) state.budgetStoppedInPhase = phase
  return true
}

/**
 * Decide whether loadSourceFiles keeps a file, and record it as the file in hand when
 * a supervisor is watching. Returns false for a file whose content a restart named as
 * having crashed a native parser.
 */
export function admitSourceFile(filePath: string, content: string): boolean {
  if (state.skipHashes.size === 0 && state.progressFd === null) return true
  const hash = contentHash(content)
  if (state.skipHashes.has(hash)) {
    if (!state.skipped.some((s) => s.path === filePath)) state.skipped.push({ path: filePath, reason: 'native-abort' })
    return false
  }
  return true
}

/**
 * Mark the file a producer is about to parse. Called from the content accessor
 * loadSourceFiles puts on each file, so it runs before the native parse; written
 * synchronously so it survives an abort. Repeats of the same file aren't rewritten.
 */
export function markFileInHand(filePath: string, hash: string): void {
  if (state.progressFd === null) return
  if (state.lastWritten === hash) return
  state.lastWritten = hash
  writeSync(state.progressFd, `${hash}\t${filePath}\n`)
}

export function progressWatched(): boolean {
  return state.progressFd !== null
}

/** What the guard did in this process, for the coverage report. */
export function scanGuardReport(): {
  skipped: SkippedByGuard[]
  budget: { limitMs: number; stoppedInPhase: string | null } | null
} {
  const budget =
    state.budgetStoppedInPhase !== undefined && state.limitMs !== null
      ? { limitMs: state.limitMs, stoppedInPhase: state.budgetStoppedInPhase }
      : null
  // Paths are made presentable here, not when recorded: a checkout's subdirectory is
  // known only once the checkout exists, and a restart passes the raw path.
  const skipped: SkippedByGuard[] = []
  for (const s of state.skipped) {
    const shown = displayPath(s.path)
    if (!skipped.some((x) => x.path === shown)) skipped.push({ path: shown, reason: s.reason })
  }
  return { skipped, budget }
}

/**
 * The coverage to report on this process's scan, diff or gate result: complete unless a file was
 * skipped for crashing a native parser or the budget ran out. Undefined when no guard was configured
 * (a daemon answering from its live graph, or a caller that never set one up).
 */
export function scanCoverage(): ScanCoverage | undefined {
  if (!state.configured) return undefined
  const { skipped, budget } = scanGuardReport()
  const refused = [...state.refused].sort()
  return {
    complete: skipped.length === 0 && budget === null && refused.length === 0,
    ...(skipped.length > 0 ? { skippedFiles: skipped } : {}),
    ...(budget ? { budget } : {}),
    ...(refused.length > 0 ? { notes: [refusedNote(refused)] } : {}),
  }
}

/** Record files a pass could not read in full (errors.ts, refusedFilesOf), for `scanCoverage`. */
export function noteRefusedFiles(files: readonly string[]): void {
  for (const f of files) state.refused.add(f)
}

function atMostFive(files: readonly string[]): string {
  return `${files.slice(0, 5).join(', ')}${files.length > 5 ? `, and ${files.length - 5} more` : ''}`
}

/**
 * One line naming the files NEAT could not read in full, at most five of them. `fixed` are those
 * the change itself put right: the run stays unknown, since base's graph is short of what they say,
 * and the owner is told that the next run won't be.
 */
export function refusedNote(files: readonly string[], fixed: readonly string[] = []): string {
  const some = fixed.length > 0 && fixed.length < files.length ? `; merging this change fixes ${atMostFive(fixed)}` : allFixed(files, fixed)
  return `${files.length} file(s) hold something NEAT could not read: ${atMostFive(files)}${some}`
}

/** The same without the names, for a hosted run, which keeps a condition's coverage note and not its detail. */
export function refusedCount(files: readonly string[], fixed: readonly string[] = []): string {
  return `${files.length} file(s) hold something NEAT could not read${allFixed(files, fixed)}`
}

function allFixed(files: readonly string[], fixed: readonly string[]): string {
  return fixed.length === files.length ? `; merging this change fixes ${files.length === 1 ? 'it' : 'them'}` : ''
}

/**
 * A one-line human note for incomplete coverage and any coverage notes, or null when
 * coverage is complete with no notes, or unknown.
 */
export function coverageNote(coverage: ScanCoverage | undefined): string | null {
  if (!coverage) return null
  const notes = coverage.notes ?? []
  if (coverage.complete) return notes.length > 0 ? notes.join('; ') : null
  const parts: string[] = []
  if (coverage.skippedFiles?.length) {
    parts.push(`${coverage.skippedFiles.length} file(s) skipped after crashing a parser (${coverage.skippedFiles.map((f) => f.path).join(', ')})`)
  }
  if (coverage.budget) {
    parts.push(`the ${Math.round(coverage.budget.limitMs / 1000)}s budget ran out${coverage.budget.stoppedInPhase ? ` in ${coverage.budget.stoppedInPhase}` : ''}`)
  }
  return `coverage incomplete: ${[...parts, ...notes].join('; ')}`
}
