import { createHash } from 'node:crypto'
import { openSync, writeSync } from 'node:fs'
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
  lastWritten: null,
}

export interface ScanGuardConfig {
  progressFile?: string
  skipHashes?: string[]
  deadline?: number
  limitMs?: number
}

/** Configure the guard for this process. Unset fields leave that part off. */
export function configureScanGuard(config: ScanGuardConfig): void {
  state.configured = true
  state.progressFd = config.progressFile ? openSync(config.progressFile, 'a') : null
  state.skipHashes = new Set(config.skipHashes ?? [])
  state.deadline = config.deadline ?? null
  state.limitMs = config.limitMs ?? null
  state.budgetStoppedInPhase = undefined
  state.skipped = []
  state.lastWritten = null
}

/** The guard's settings as a supervisor passes them to a worker, read from the environment. */
export function scanGuardConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ScanGuardConfig {
  const config: ScanGuardConfig = {}
  if (env.NEAT_SCAN_PROGRESS) config.progressFile = env.NEAT_SCAN_PROGRESS
  if (env.NEAT_SCAN_SKIP) {
    try {
      const parsed = JSON.parse(env.NEAT_SCAN_SKIP) as unknown
      if (Array.isArray(parsed)) config.skipHashes = parsed.filter((h): h is string => typeof h === 'string')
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

// A path for the coverage report: relative to the temp checkout a diff or gate
// materialized it in (…/base/<name>/<rel> or …/head/<name>/<rel>), else to the cwd,
// else as given. Forward slashes.
export function displayPath(p: string): string {
  const tmp = path.resolve(os.tmpdir())
  const abs = path.resolve(p)
  if (abs.startsWith(tmp + path.sep)) {
    const m = /[\\/](?:base|head)[\\/][^\\/]+[\\/](.+)$/.exec(abs)
    if (m) return m[1]!.split(path.sep).join('/')
  }
  const rel = path.relative(process.cwd(), abs)
  return (rel && !rel.startsWith('..') ? rel : abs).split(path.sep).join('/')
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
  if (state.budgetStoppedInPhase === undefined) state.budgetStoppedInPhase = callingPhase()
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
    const shown = displayPath(filePath)
    if (!state.skipped.some((s) => s.path === shown)) state.skipped.push({ path: shown, reason: 'native-abort' })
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
  return { skipped: [...state.skipped], budget }
}

/**
 * The coverage to report on this process's scan, diff or gate result: complete unless a file was
 * skipped for crashing a native parser or the budget ran out. Undefined when no guard was configured
 * (a daemon answering from its live graph, or a caller that never set one up).
 */
export function scanCoverage(): ScanCoverage | undefined {
  if (!state.configured) return undefined
  const { skipped, budget } = scanGuardReport()
  return {
    complete: skipped.length === 0 && budget === null,
    ...(skipped.length > 0 ? { skippedFiles: skipped } : {}),
    ...(budget ? { budget } : {}),
  }
}

/** A one-line human note for incomplete coverage, or null when coverage is complete or unknown. */
export function coverageNote(coverage: ScanCoverage | undefined): string | null {
  if (!coverage || coverage.complete) return null
  const parts: string[] = []
  if (coverage.skippedFiles?.length) {
    parts.push(`${coverage.skippedFiles.length} file(s) skipped after crashing a parser (${coverage.skippedFiles.map((f) => f.path).join(', ')})`)
  }
  if (coverage.budget) {
    parts.push(`the ${Math.round(coverage.budget.limitMs / 1000)}s budget ran out${coverage.budget.stoppedInPhase ? ` in ${coverage.budget.stoppedInPhase}` : ''}`)
  }
  return `coverage incomplete: ${parts.join('; ')}`
}
