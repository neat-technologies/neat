import { promises as fs, closeSync, fstatSync, openSync, readSync } from 'node:fs'
import path from 'node:path'
import { GateRunRecordSchema, type GateRunRecord } from '@neat.is/types'

// The gate-runs ledger (persistence.md, gate-runs.ndjson; ADR-282 decision 8): one
// row per `neat gate` run posted to the daemon, so GET /gate/verdict can serve the
// latest. Append-only and bounded: past GATE_RUNS_MAX_ROWS the oldest rows are
// dropped through a temp file and a rename, the findings ledger's shape. A row is a
// GateRunRecord: the verdict, the shas, when it ran, and the providers' evidence.

export const GATE_RUNS_MAX_ROWS = 1000
// One posted run. Larger is refused, so one run can't grow the ledger unboundedly.
export const GATE_RUN_MAX_BYTES = 256 * 1024
// How much of the ledger's tail is read to find the latest run: room for one run
// at its largest plus the newline before it.
const LATEST_TAIL_BYTES = GATE_RUN_MAX_BYTES + 2

export class GateRunTooLargeError extends Error {}

/** Append one run, dropping the oldest rows past the bound. Throws GateRunTooLargeError past the size cap. */
export async function appendGateRun(ledgerPath: string, record: GateRunRecord): Promise<void> {
  const line = JSON.stringify(GateRunRecordSchema.parse(record))
  if (Buffer.byteLength(line, 'utf8') > GATE_RUN_MAX_BYTES) throw new GateRunTooLargeError('gate run too large')
  await fs.mkdir(path.dirname(ledgerPath), { recursive: true })
  let existing: string[] = []
  try {
    existing = (await fs.readFile(ledgerPath, 'utf8')).split('\n').filter(Boolean)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  if (existing.length + 1 <= GATE_RUNS_MAX_ROWS) {
    await fs.appendFile(ledgerPath, line + '\n', 'utf8')
    return
  }
  const keep = [...existing.slice(existing.length + 1 - GATE_RUNS_MAX_ROWS), line]
  const tmp = `${ledgerPath}.${process.pid}.tmp`
  await fs.writeFile(tmp, keep.join('\n') + '\n', 'utf8')
  await fs.rename(tmp, ledgerPath)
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
