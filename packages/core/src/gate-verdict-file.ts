import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  GateVerdictFileSchema,
  VERDICT_DEFAULT_AGE_DAYS,
  VERDICT_MAX_AGE_DAYS,
  type GateCheckReason,
  type GateCheckResult,
  type GateRunRecord,
  type GateVerdictFile,
} from '@neat.is/types'
import { CoveredTreeError, NotAGitCheckoutError, checkoutOf, digestOfFiles, readCoveredTree, type CoveredTree } from './recon-subject.js'

// The verdict file and its check (no-regression-gate.md section 7, neat-infra#490). A sandbox run
// writes its verdict with the hash of every file it covered; `neat gate check` holds that file
// against the checkout with git and the files alone, so CI can run it on every push. It says
// whether the verdict still matches, never that a run happened: the file isn't signed.

export const DEFAULT_VERDICT_FILE = path.join('.neat', 'verdict.json')
const DAY_MS = 86_400_000
/** How far ahead of this machine's clock a verdict's own time may be. */
const CLOCK_SKEW_MS = 5 * 60_000
const LISTED_CHANGES = 10

/** `--max-age`'s value: whole days from 1 to VERDICT_MAX_AGE_DAYS. Null when it isn't one. */
export function parseMaxAge(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d{1,3}$/.test(raw)) return null
  const n = Number(raw)
  return n >= 1 && n <= VERDICT_MAX_AGE_DAYS ? n : null
}

type VerdictRead = { ok: true; file: GateVerdictFile } | { ok: false; reason: 'missing' | 'unreadable'; detail: string }

/** Read a verdict file, and refuse one that isn't one or that contradicts itself. Never quotes the file. */
export async function readVerdictFile(file: string, now: Date): Promise<VerdictRead> {
  let raw: string
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
      ? { ok: false, reason: 'missing', detail: 'there is no verdict file' }
      : { ok: false, reason: 'unreadable', detail: 'the verdict file could not be read' }
  }
  const bad = (detail: string): VerdictRead => ({ ok: false, reason: 'unreadable', detail })
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return bad('the verdict file is not valid JSON')
  }
  const parsed = GateVerdictFileSchema.safeParse(json)
  if (!parsed.success) return bad(`the verdict file does not have the shape NEAT writes (${parsed.error.issues[0]?.path.join('.') || 'top level'})`)
  const v = parsed.data
  if (!v.conditions.some((c) => c.name === 'tests')) return bad('the verdict file has no tests condition')
  if (v.passed !== v.conditions.every((c) => !c.required || c.status === 'pass')) return bad('the verdict file contradicts itself: passed does not follow from its conditions')
  if (v.digest !== digestOfFiles(v.files)) return bad('the verdict file contradicts itself: its digest is not the digest of its file list')
  const from = Date.parse(v.computedAt)
  const until = Date.parse(v.expiresAt)
  if (from > now.getTime() + CLOCK_SKEW_MS) return bad('the verdict file says it was computed in the future')
  if (until <= from || until - from > VERDICT_MAX_AGE_DAYS * DAY_MS) return bad(`the verdict file gives itself more than ${VERDICT_MAX_AGE_DAYS} days, or none`)
  return { ok: true, file: v }
}

/** Whether a verdict file may be written at `file`: nothing is there, or an earlier NEAT verdict is. */
export async function verdictFileWritable(file: string): Promise<boolean> {
  let raw: string
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
  }
  try {
    return GateVerdictFileSchema.safeParse(JSON.parse(raw)).success
  } catch {
    return false
  }
}

/** The verdict file of one finished run over `tree`. */
export function verdictFileOf(run: GateRunRecord, tree: CoveredTree, computedAt: Date, maxAgeDays = VERDICT_DEFAULT_AGE_DAYS): GateVerdictFile {
  const advisory = new Set(run.advisory ?? [])
  return GateVerdictFileSchema.parse({
    version: 1,
    passed: run.verdict.passed,
    conditions: run.verdict.conditions.map((c) => ({
      name: c.name,
      status: c.status,
      ...(c.reason ? { reason: c.reason } : {}),
      required: !advisory.has(c.name),
    })),
    baseSha: run.baseSha,
    commit: tree.commit,
    computedAt: computedAt.toISOString(),
    expiresAt: new Date(computedAt.getTime() + maxAgeDays * DAY_MS).toISOString(),
    digest: tree.digest,
    files: tree.files,
  })
}

/** Write it whole or not at all: a temporary file beside it, then a rename. */
export async function writeVerdictFile(file: string, verdict: GateVerdictFile): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  try {
    await fs.writeFile(tmp, `${JSON.stringify(verdict, null, 2)}\n`)
    await fs.rename(tmp, file)
  } catch (err) {
    await fs.rm(tmp, { force: true })
    throw err
  }
}

type Change = NonNullable<GateCheckResult['changed']>[number]

/** What differs between the files a verdict covered and the ones here, sorted by path. */
export function changesBetween(covered: GateVerdictFile['files'], here: CoveredTree['files']): Change[] {
  const then = new Map(covered.map((f) => [f.path, f.hash]))
  const now = new Map(here.map((f) => [f.path, f.hash]))
  const out: Change[] = []
  for (const [p, hash] of then) {
    const h = now.get(p)
    if (h === undefined) out.push({ path: p, change: 'missing' })
    else if (h !== hash) out.push({ path: p, change: 'changed' })
  }
  for (const p of now.keys()) if (!then.has(p)) out.push({ path: p, change: 'added' })
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

const RERUN = 'run `neat gate --sandbox --verdict-file` again'

/** Hold the verdict at `file` against the checkout holding `dir`. Throws only NotAGitCheckoutError. */
export async function checkVerdictFile(o: { dir: string; file: string; now: Date; maxAgeDays?: number }): Promise<GateCheckResult> {
  const read = await readVerdictFile(o.file, o.now)
  if (!read.ok) {
    // Outside a checkout is misuse whatever the file says.
    await checkoutOf(o.dir)
    return { ok: false, reason: read.reason, detail: `${read.detail}; ${RERUN}` }
  }
  const v = read.file
  const ageEnd = o.maxAgeDays === undefined ? Infinity : Date.parse(v.computedAt) + o.maxAgeDays * DAY_MS
  const expiresAt = new Date(Math.min(Date.parse(v.expiresAt), ageEnd))
  const known = { computedAt: v.computedAt, expiresAt: expiresAt.toISOString(), digest: v.digest }
  const refuse = (reason: GateCheckReason, detail: string, more: Partial<GateCheckResult> = {}): GateCheckResult => ({ ok: false, reason, detail, ...known, ...more })

  let tree: CoveredTree
  try {
    tree = await readCoveredTree(o.dir, o.file)
  } catch (err) {
    if (err instanceof NotAGitCheckoutError) throw err
    return refuse('checkout-unreadable', err instanceof CoveredTreeError ? err.message : 'the files in this checkout could not be read')
  }
  if (!v.passed) {
    const not = v.conditions.filter((c) => c.required && c.status !== 'pass').map((c) => c.name)
    return refuse('not-passed', `the run did not pass (${not.join(', ')})`)
  }
  if (o.now.getTime() >= expiresAt.getTime()) return refuse('expired', `the verdict expired at ${expiresAt.toISOString()}; ${RERUN}`)
  const changes = changesBetween(v.files, tree.files)
  if (changes.length > 0) {
    const listed = changes.slice(0, LISTED_CHANGES)
    const rest = changes.length - listed.length
    return refuse(
      'stale',
      `${changes.length} file(s) differ from the ones the run covered: ${listed.map((c) => `${JSON.stringify(c.path)} ${c.change}`).join(', ')}${rest > 0 ? `, and ${rest} more` : ''}; ${RERUN}`,
      { changed: listed, changedCount: changes.length },
    )
  }
  return { ok: true, detail: `${v.files.length} files are the ones the run at ${v.computedAt} covered; it expires at ${expiresAt.toISOString()}`, ...known }
}

export const CHECK_USAGE = [
  'usage: neat gate check [<file>] [--max-age <days>] [--json]',
  '',
  '  Whether a verdict written by `neat gate --sandbox --verdict-file <file>` still speaks',
  `  for this checkout (default: ${DEFAULT_VERDICT_FILE}). Reads git and the files only: no Docker,`,
  '  no network. Refuses a verdict that is missing, unreadable, not a pass, expired, or stale',
  '  because a covered file changed.',
  '',
  '  It compares files. It does not prove a run happened: the file is not signed, and',
  '  anyone who can edit the repository can write one.',
  '',
  `  --max-age <days>    refuse a verdict older than this (1 to ${VERDICT_MAX_AGE_DAYS}). Only shortens`,
  '                      the age the verdict was written with',
  '  --json              print the result as one JSON object',
  '',
  '  Exit 0 when it matches, 1 when it is refused, 2 on a usage error.',
  '',
].join('\n')

export interface GateCheckDeps {
  cwd?: string
  now?: () => Date
  out?: (s: string) => void
  err?: (s: string) => void
}

/** `neat gate check`: 0 when the verdict matches, 1 when it is refused, 2 on misuse. */
export async function runGateCheckCommand(argv: string[], deps: GateCheckDeps = {}): Promise<number> {
  const out = deps.out ?? ((s: string) => void process.stdout.write(s))
  const err = deps.err ?? ((s: string) => void process.stderr.write(s))
  const cwd = deps.cwd ?? process.cwd()
  if (argv.includes('--help') || argv.includes('-h')) {
    out(CHECK_USAGE)
    return 0
  }
  let file: string | undefined
  let maxAgeDays: number | undefined
  let json = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--json' && !json) json = true
    else if (a === '--max-age' && maxAgeDays === undefined) {
      const n = parseMaxAge(argv[++i])
      if (n === null) {
        err(CHECK_USAGE)
        return 2
      }
      maxAgeDays = n
    } else if (!a.startsWith('-') && a !== '' && file === undefined) file = a
    else {
      err(CHECK_USAGE)
      return 2
    }
  }
  let result: GateCheckResult
  try {
    result = await checkVerdictFile({
      dir: cwd,
      file: path.resolve(cwd, file ?? DEFAULT_VERDICT_FILE),
      now: (deps.now ?? (() => new Date()))(),
      ...(maxAgeDays !== undefined ? { maxAgeDays } : {}),
    })
  } catch (e) {
    if (!(e instanceof NotAGitCheckoutError)) throw e
    err('neat gate check: not inside a git repository with a commit\n')
    return 2
  }
  out(json ? `${JSON.stringify(result)}\n` : result.ok ? `verdict matches: ${result.detail}\n` : `verdict refused (${result.reason}): ${result.detail}\n`)
  return result.ok ? 0 : 1
}
