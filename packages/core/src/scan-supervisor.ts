import { spawn } from 'node:child_process'
import { promises as fs, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { configureScanGuard, scanGuardConfigFromEnv } from './extract/scan-guard.js'

// The scan supervisor (#1821): runs `neat security scan|diff` or `neat gate` as a
// worker process, so a native parser crash costs one file rather than the whole
// command. A native abort (an assert in a tree-sitter grammar's C scanner) kills the
// process outright and no try/catch can catch it.
//
// The worker records, before each file can reach a parser, the content hash and path
// of the file in hand (scan-guard.ts). If the worker dies on a signal, the supervisor
// reads the last record, adds that content hash to the skip list, and starts the
// worker again, up to MAX_RESTARTS times. The worker reports what it skipped in the
// result's `coverage`. The deadline is fixed once, so restarts share one budget.
//
// The worker's stdout is held and written only once it has exited normally, so a
// crashed or killed attempt's partial output never reaches the caller.
//
// The worker's temp directory (TMPDIR, and TEMP and TMP for Windows) is inside the
// supervisor's own, so the temp checkouts a diff or gate materializes are swept after
// a crash (the worker's own cleanup never ran) and when the supervisor itself is done. SIGTERM and SIGINT
// sent to the supervisor go on to the worker, and the directory is removed before
// the supervisor exits on them. That covers files only. What a sandboxed gate run has
// in Docker (containers, a network, images) is removed by the worker's own handler for
// the same two signals (sandbox/cleanup.ts), and the supervisor waits for the worker to
// stop, up to WORKER_STOP_WAIT_MS, before it goes itself.

export const MAX_RESTARTS = 5
// How long a signalled supervisor waits for its worker to stop before going anyway.
export const WORKER_STOP_WAIT_MS = 20_000
const CRASH_SIGNALS = new Set(['SIGABRT', 'SIGSEGV', 'SIGBUS', 'SIGILL', 'SIGFPE'])

export const WORKER_ENV = 'NEAT_SCAN_WORKER'

export interface SuperviseOptions {
  // The deadline every attempt shares (epoch ms), and the budget it came from.
  deadline?: number
  limitMs?: number
  // Test seams.
  execPath?: string
  scriptPath?: string
  out?: (s: string) => void
  err?: (s: string) => void
  env?: NodeJS.ProcessEnv
}

interface Attempt {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
}

const FORWARDED_SIGNALS = ['SIGTERM', 'SIGINT'] as const

function runAttempt(
  argv: string[],
  env: NodeJS.ProcessEnv,
  opts: SuperviseOptions,
  onChild: (c: ReturnType<typeof spawn> | null) => void,
): Promise<Attempt> {
  return new Promise((resolve, reject) => {
    const child = spawn(opts.execPath ?? process.execPath, [opts.scriptPath ?? process.argv[1]!, ...argv], {
      env,
      stdio: ['inherit', 'pipe', 'inherit'],
    })
    onChild(child)
    child.on('exit', () => onChild(null))
    const chunks: Buffer[] = []
    child.stdout!.on('data', (c: Buffer) => chunks.push(c))
    child.on('error', reject)
    child.on('close', (code, signal) => resolve({ code, signal, stdout: Buffer.concat(chunks).toString('utf8') }))
  })
}

// The last file a worker recorded before it died: `<sha256>\t<path>`.
function lastInHand(progressFile: string): { hash: string; path: string } | null {
  let text: string
  try {
    text = readFileSync(progressFile, 'utf8')
  } catch {
    return null
  }
  const lines = text.split('\n').filter(Boolean)
  const last = lines[lines.length - 1]
  if (!last) return null
  const tab = last.indexOf('\t')
  if (tab !== 64) return null
  return { hash: last.slice(0, 64), path: last.slice(65) }
}

/**
 * Run `argv` (the neat command line after the binary) as a supervised worker. Returns the exit code
 * to use: the worker's, or 1 when it kept crashing or crashed with no file to blame (fail-closed).
 */
export async function runSupervised(argv: string[], opts: SuperviseOptions = {}): Promise<number> {
  const out = opts.out ?? ((s: string) => void process.stdout.write(s))
  const err = opts.err ?? ((s: string) => void process.stderr.write(s))
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-scan-progress-'))
  const workerTmp = path.join(dir, 'tmp')
  const skip: Array<{ hash: string; path: string }> = []
  let child: ReturnType<typeof spawn> | null = null
  let leaving = false
  let waiting = false
  const onSignal = (sig: NodeJS.Signals) => {
    const leave = () => {
      if (leaving) return
      leaving = true
      rmSync(dir, { recursive: true, force: true })
      for (const s of FORWARDED_SIGNALS) process.removeListener(s, onSignal)
      process.kill(process.pid, sig)
    }
    // No worker, or a second signal while waiting for one: go now.
    if (!child || waiting) return leave()
    // Pass the signal on and give the worker time to finish what it does on it before
    // this process goes. Whatever tears a job down tends to kill the whole group once
    // its parent has exited, which would cut the worker's own cleanup short.
    waiting = true
    const worker = child
    const timer = setTimeout(leave, WORKER_STOP_WAIT_MS)
    worker.once('exit', () => {
      clearTimeout(timer)
      leave()
    })
    worker.kill(sig)
  }
  for (const s of FORWARDED_SIGNALS) process.on(s, onSignal)
  try {
    for (let attempt = 0; attempt <= MAX_RESTARTS; attempt++) {
      const progressFile = path.join(dir, `attempt-${attempt}.log`)
      // A fresh temp root per attempt: a crashed attempt's checkouts go with it.
      await fs.rm(workerTmp, { recursive: true, force: true })
      await fs.mkdir(workerTmp, { recursive: true })
      const env: NodeJS.ProcessEnv = {
        ...(opts.env ?? process.env),
        [WORKER_ENV]: '1',
        // Node's os.tmpdir() reads TMPDIR on POSIX and TEMP, then TMP, on Windows.
        TMPDIR: workerTmp,
        TEMP: workerTmp,
        TMP: workerTmp,
        NEAT_SCAN_PROGRESS: progressFile,
        NEAT_SCAN_SKIP: JSON.stringify(skip),
        ...(opts.deadline ? { NEAT_SCAN_DEADLINE: String(opts.deadline) } : {}),
        ...(opts.limitMs ? { NEAT_SCAN_BUDGET_MS: String(opts.limitMs) } : {}),
      }
      const result = await runAttempt(argv, env, opts, (c) => (child = c))
      const crashed = (result.signal !== null && CRASH_SIGNALS.has(result.signal)) || result.code === 134 || result.code === 139
      if (!crashed && result.signal !== null) {
        // Killed from outside (SIGKILL, an OOM killer, SIGTERM): nothing to skip, and
        // its output is partial, so none of it is passed on.
        err(`neat: the scan was stopped by ${result.signal}\n`)
        return 1
      }
      if (!crashed) {
        out(result.stdout)
        return result.code ?? 1
      }
      const culprit = lastInHand(progressFile)
      if (!culprit || skip.some((s) => s.hash === culprit.hash)) {
        err(`neat: the scan crashed in a native parser${culprit ? ` again on ${culprit.path}` : ''}, and no file could be skipped to recover\n`)
        return 1
      }
      err(`neat: a native parser crashed on ${culprit.path}; skipping that file and retrying\n`)
      skip.push({ hash: culprit.hash, path: culprit.path })
    }
    err(`neat: the scan crashed ${MAX_RESTARTS + 1} times; giving up\n`)
    return 1
  } finally {
    for (const s of FORWARDED_SIGNALS) process.removeListener(s, onSignal)
    await fs.rm(dir, { recursive: true, force: true })
  }
}

// The time budget (#1822). `--budget <seconds>` on the command, else
// NEAT_SCAN_BUDGET_SECONDS, else the default: 15 minutes, as Deniz ruled on
// 2026-11-30. 0 means no budget.
export const DEFAULT_SCAN_BUDGET_SECONDS = 900

export class ScanBudgetUsageError extends Error {}

/** The budget in ms, or null for none. Throws ScanBudgetUsageError on a malformed value. */
export function scanBudgetMs(argv: string[], env: NodeJS.ProcessEnv = process.env): number | null {
  let raw: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--budget') {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) throw new ScanBudgetUsageError('--budget needs a value: whole seconds (0 for none)')
      raw = next
    } else if (a.startsWith('--budget=')) {
      raw = a.slice('--budget='.length)
      if (raw === '') throw new ScanBudgetUsageError('--budget needs a value: whole seconds (0 for none)')
    }
  }
  raw ??= env.NEAT_SCAN_BUDGET_SECONDS
  if (raw === undefined || raw === '') return DEFAULT_SCAN_BUDGET_SECONDS * 1000
  if (!/^\d{1,7}$/.test(raw)) throw new ScanBudgetUsageError(`--budget takes whole seconds (0 for none), not "${raw}"`)
  const seconds = Number(raw)
  return seconds === 0 ? null : seconds * 1000
}

/**
 * Run a scan, diff or gate under the guard. In a supervised worker, configure the guard from what the
 * supervisor passed and run. Otherwise resolve the budget once and either supervise the command in a
 * worker (the default) or, with NEAT_SCAN_SUPERVISE=0, run it here with only the budget guarded.
 */
export async function runGuarded(
  argv: string[],
  run: () => Promise<number>,
  opts: SuperviseOptions = {},
): Promise<number> {
  const env = opts.env ?? process.env
  const err = opts.err ?? ((s: string) => void process.stderr.write(s))
  if (env[WORKER_ENV] === '1') {
    configureScanGuard(scanGuardConfigFromEnv(env))
    return run()
  }
  let limitMs: number | null
  try {
    limitMs = scanBudgetMs(argv, env)
  } catch (e) {
    err(`neat: ${(e as Error).message}\n`)
    return 2
  }
  const deadline = limitMs ? Date.now() + limitMs : undefined
  if (env.NEAT_SCAN_SUPERVISE === '0') {
    configureScanGuard({ ...(deadline ? { deadline } : {}), ...(limitMs ? { limitMs } : {}) })
    return run()
  }
  return runSupervised(argv, { ...opts, ...(deadline ? { deadline } : {}), ...(limitMs ? { limitMs } : {}) })
}
