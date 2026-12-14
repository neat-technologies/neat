import { randomBytes } from 'node:crypto'
import { promises as fs, closeSync, fstatSync, openSync, readSync } from 'node:fs'
import path from 'node:path'
import { GateRunRecordSchema, type GateRunRecord } from '@neat.is/types'
import { serialized } from './serial-queue.js'

// The gate-runs ledger (persistence.md, gate-runs.ndjson; ADR-282 decision 8): one
// row per `neat gate` run posted to the daemon, so GET /gate/verdict can serve the
// latest. Bounded: once past GATE_RUNS_MAX_ROWS plus slack, or GATE_RUNS_MAX_BYTES,
// the oldest rows are dropped through a temp file and a rename. A row is a
// GateRunRecord: the verdict, the shas, when it ran, and the providers' evidence.

export const GATE_RUNS_MAX_ROWS = 1000
// One posted run. Larger is refused, so one run can't grow the ledger unboundedly.
export const GATE_RUN_MAX_BYTES = 256 * 1024
// How much of the ledger's tail is read to find the latest run: room for one run
// at its largest plus the newline before it.
const LATEST_TAIL_BYTES = GATE_RUN_MAX_BYTES + 2

export class GateRunTooLargeError extends Error {}

// Trimming is amortised: an append is one appendFile, and the ledger is rewritten
// only once it is past GATE_RUNS_MAX_ROWS by TRIM_SLACK_ROWS rows, or past
// GATE_RUNS_MAX_BYTES. A trim keeps the newest rows that fit both bounds. So the
// ledger holds at most MAX_ROWS + TRIM_SLACK_ROWS rows between trims.
export const GATE_RUNS_TRIM_SLACK_ROWS = 100
export const GATE_RUNS_MAX_BYTES = 32 * 1024 * 1024

// One queue per ledger path: appends and trims to a ledger run one at a time in this
// process, so two concurrent POSTs can't both rewrite it and lose a row.
// Rows per ledger, counted once on first use and kept in step with each append.
const rowCounts = new Map<string, number>()

async function countRows(ledgerPath: string): Promise<number> {
  try {
    return (await fs.readFile(ledgerPath, 'utf8')).split('\n').filter(Boolean).length
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw err
  }
}

// Keep the newest rows within both bounds, rewritten through a temp file unique to
// this trim and a rename, so a crash leaves the old ledger whole.
async function trim(ledgerPath: string): Promise<number> {
  const rows = (await fs.readFile(ledgerPath, 'utf8')).split('\n').filter(Boolean)
  const keep: string[] = []
  let bytes = 0
  for (let i = rows.length - 1; i >= 0 && keep.length < GATE_RUNS_MAX_ROWS; i--) {
    const size = Buffer.byteLength(rows[i]!, 'utf8') + 1
    if (keep.length > 0 && bytes + size > GATE_RUNS_MAX_BYTES) break
    keep.push(rows[i]!)
    bytes += size
  }
  keep.reverse()
  const tmp = `${ledgerPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  await fs.writeFile(tmp, keep.join('\n') + '\n', 'utf8')
  await fs.rename(tmp, ledgerPath)
  return keep.length
}

/**
 * Append one run. Appends to one ledger are serialized in this process, an append never re-reads the
 * ledger, and the oldest rows are trimmed only past the row bound plus slack or past the byte cap.
 * Throws GateRunTooLargeError past the per-run size cap.
 */
export function appendGateRun(ledgerPath: string, record: GateRunRecord): Promise<void> {
  const line = JSON.stringify(GateRunRecordSchema.parse(record))
  if (Buffer.byteLength(line, 'utf8') > GATE_RUN_MAX_BYTES) {
    return Promise.reject(new GateRunTooLargeError('gate run too large'))
  }
  const key = path.resolve(ledgerPath)
  return serialized(key, async () => {
    await fs.mkdir(path.dirname(key), { recursive: true })
    let count = rowCounts.get(key)
    if (count === undefined) count = await countRows(key)
    await fs.appendFile(key, line + '\n', 'utf8')
    count += 1
    const size = (await fs.stat(key)).size
    if (count > GATE_RUNS_MAX_ROWS + GATE_RUNS_TRIM_SLACK_ROWS || size > GATE_RUNS_MAX_BYTES) count = await trim(key)
    rowCounts.set(key, count)
  })
}

/** Forget the cached row counts. For tests that write a ledger behind the appender's back. */
export function resetGateRunCounts(): void {
  rowCounts.clear()
}

/**
 * The latest run in the ledger, read from its tail, or null when no gate has run (no ledger, or an
 * empty one). A last row this schema rejects throws, so the route reports the ledger as unreadable
 * instead of serving an older run as if it were the latest.
 */
export function readLatestGateRun(ledgerPath: string): GateRunRecord | null {
  let fd: number
  try {
    fd = openSync(ledgerPath, 'r')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  let text: string
  try {
    const size = fstatSync(fd).size
    const start = Math.max(0, size - LATEST_TAIL_BYTES)
    const buf = Buffer.alloc(size - start)
    readSync(fd, buf, 0, buf.length, start)
    text = buf.toString('utf8')
  } finally {
    closeSync(fd)
  }
  const lines = text.split('\n').filter(Boolean)
  const last = lines[lines.length - 1]
  if (last === undefined) return null
  return GateRunRecordSchema.parse(JSON.parse(last))
}

/**
 * Every run in the ledger, oldest first, for a lookup by subject (GET /recon/verdict). A row this
 * schema rejects is skipped, so one bad row never hides the others; the ledger is capped
 * (GATE_RUNS_MAX_ROWS, GATE_RUNS_MAX_BYTES), so a whole read is bounded.
 */
export async function readGateRuns(ledgerPath: string): Promise<GateRunRecord[]> {
  let text: string
  try {
    text = await fs.readFile(ledgerPath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  const out: GateRunRecord[] = []
  for (const line of text.split('\n')) {
    if (!line) continue
    try {
      const parsed = GateRunRecordSchema.safeParse(JSON.parse(line))
      if (parsed.success) out.push(parsed.data)
    } catch {
      // a torn or foreign line: skipped
    }
  }
  return out
}
