import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { scrubLedgerRow } from './credential-scrub.js'
import { replaceLedgerViaSidecar } from './durable-incident.js'

// The at-rest half of the credential scrub. The write path (appendRuntimeIncident)
// and the read path (readErrorEvents) already keep credentials away from every
// surface, but a ledger written before those existed still holds the raw bytes on
// disk. The daemon rewrites each project's errors.ndjson once at slot bootstrap,
// before any producer for that slot is running. Another neat process can still append to
// it (an extraction, a watch), and an append never waits: what lands in the replaced file is
// copied onto the new one.
//
// The marker file next to the ledger records which scrub version the ledger has
// been through. Bump LEDGER_SCRUB_VERSION when credential-scrub.ts learns a new
// pattern, and every ledger is rewritten once more on the next daemon start.
//
// Version 2 extends the rewrite from incident records to every row: extraction
// errors and any other JSON row get the same value redaction (scrubLedgerRow).
// Version 3 adds credentials written inline: unquoted keys, lower-case and
// camelCase assignments, env-read fallbacks and error prose (#1769).
// Version 4 drops user-identity attributes (session.id, enduser.id, user.*) from incidents.
// Version 5 holds an incident's texts to the size cap (text-cap.ts), so a record written
// before the cap is read once at its full length and never again.
// Version 6 adds the tokens of more providers and more spellings of a password's name (#2602).
export const LEDGER_SCRUB_VERSION = 6

export function ledgerScrubMarkerPath(errorsPath: string): string {
  return `${errorsPath}.scrubbed`
}

export type LedgerScrubResult =
  | { status: 'current' }
  | { status: 'clean'; records: number }
  | { status: 'rewritten'; records: number; scrubbed: number }
  // The ledger was replaced or changed in place while it was being rewritten, or
  // (hosted) grew each time it was resent. The rewrite is dropped, the
  // original is left untouched, and the next start tries again.
  | { status: 'skipped-busy' }
  // Hosted only: the sidecar refused the rewrite as too large to hold in its
  // memory (413). Nothing was written; the next start tries again.
  | { status: 'too-large'; records: number; scrubbed: number }

/** How many times a hosted rewrite re-reads and resends after the ledger moved underneath it (409). */
const SIDECAR_REPLACE_ATTEMPTS = 3

/**
 * The at-rest rewrite on a hosted tenant, where the snapshot sidecar owns the
 * ledger and its archive (neat-infra #273). Same row scrub as scrubLedgerAtRest,
 * but the result goes to the sidecar's verified replace instead of a rename:
 *
 * - Complete records only. A torn last line is dropped, the same way the sidecar
 *   never archives one; the sidecar refuses a ledger that doesn't end in a newline.
 * - 409 means an append landed between the read and the replace, so the record
 *   count moved. Re-read and resend, a bounded number of times, then leave it to
 *   the next start ('skipped-busy').
 * - 413 means the ledger is too large for the sidecar to rewrite in memory. Logged
 *   by the caller; the slot carries on and the next start tries again.
 * - Anything else throws, and the caller logs it without blocking the slot.
 *
 * The marker lives beside the ledger on the instance's in-memory volume, which a
 * cold start doesn't keep, so a clean ledger is re-read on each cold start and
 * left alone.
 */
export async function scrubLedgerThroughSidecar(
  errorsPath: string,
  project: string,
  options: { token: string; fetchImpl?: typeof fetch; attempts?: number },
): Promise<LedgerScrubResult> {
  if ((await markerVersion(errorsPath)) >= LEDGER_SCRUB_VERSION) return { status: 'current' }
  const attempts = options.attempts ?? SIDECAR_REPLACE_ATTEMPTS
  for (let attempt = 0; attempt < attempts; attempt++) {
    let text: string
    try {
      text = await fs.readFile(errorsPath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      await writeMarker(errorsPath)
      return { status: 'clean', records: 0 }
    }
    const complete = text.slice(0, text.lastIndexOf('\n') + 1)
    let records = 0
    let scrubbed = 0
    const out: string[] = []
    for (const raw of complete.split('\n').slice(0, -1)) {
      const r = scrubLine(raw)
      if (r.record) records++
      if (r.changed) scrubbed++
      out.push(r.line)
    }
    if (scrubbed === 0) {
      await writeMarker(errorsPath)
      return { status: 'clean', records }
    }
    const status = await replaceLedgerViaSidecar(project, out.map((l) => `${l}\n`).join(''), options)
    if (status === 204) {
      await writeMarker(errorsPath)
      return { status: 'rewritten', records, scrubbed }
    }
    if (status === 413) return { status: 'too-large', records, scrubbed }
    if (status !== 409) throw new Error(`ledger replace failed: sidecar answered ${status}`)
  }
  return { status: 'skipped-busy' }
}

async function markerVersion(errorsPath: string): Promise<number> {
  try {
    const parsed = JSON.parse(await fs.readFile(ledgerScrubMarkerPath(errorsPath), 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'number' ? parsed.version : 0
  } catch {
    return 0
  }
}

// A fresh project has no neat-out/ yet, so the marker creates the directory the
// ledger will live in rather than failing the scrub on every start (#1693).
async function writeMarker(errorsPath: string): Promise<void> {
  await fs.mkdir(path.dirname(errorsPath), { recursive: true })
  await fs.writeFile(
    ledgerScrubMarkerPath(errorsPath),
    JSON.stringify({ version: LEDGER_SCRUB_VERSION, at: new Date().toISOString() }) + '\n',
    'utf8',
  )
}

// One line of the ledger, scrubbed. A JSON object row (an incident, an
// extraction error) goes through scrubLedgerRow; anything else (a torn write)
// comes back byte-for-byte, as does a row with nothing to scrub.
function scrubLine(line: string): { line: string; changed: boolean; record: boolean } {
  let row: unknown
  try {
    row = JSON.parse(line)
  } catch {
    return { line, changed: false, record: false }
  }
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return { line, changed: false, record: false }
  const scrubbed = scrubLedgerRow(row)
  if (scrubbed === row) return { line, changed: false, record: true }
  return { line: JSON.stringify(scrubbed), changed: true, record: true }
}

const READ_BYTES = 1 << 20
const NEWLINE = 0x0a
/** When the replaced file is looked at for writes that were under way, in ms after the last look. */
const LATE_APPEND_LOOKS = [50, 200, 750]
/** A copy untouched for this long is left over, whatever process now has its number. */
const ABANDONED_MS = 60 * 60_000

interface Counts {
  records: number
  scrubbed: number
}

// Writes the rewritten form of `from` to its end, and returns where it stopped: the start of
// a last line with no newline yet. `toEnd` writes that one too when it is a whole record; a
// part of one may still be being written. Lines end at \n and nothing else: node:readline
// also ends one at U+2028 and U+2029 on newer Node versions, and JSON leaves both as they
// are. A line with nothing to scrub is copied as its own bytes.
async function copyScrubbed(ledger: FileHandle, from: number, out: FileHandle, counts: Counts, toEnd: boolean): Promise<number> {
  const line = (bytes: Buffer, r = scrubLine(bytes.toString('utf8'))): Buffer => {
    if (r.record) counts.records++
    if (r.changed) counts.scrubbed++
    return r.changed ? Buffer.from(r.line) : bytes
  }
  let at = from
  let held: Buffer[] = []
  let start = from
  for (;;) {
    const chunk = Buffer.allocUnsafe(READ_BYTES)
    const { bytesRead } = await ledger.read(chunk, 0, READ_BYTES, at)
    if (bytesRead === 0) break
    at += bytesRead
    const read = chunk.subarray(0, bytesRead)
    const ready: Buffer[] = []
    let begin = 0
    for (let end = read.indexOf(NEWLINE); end !== -1; end = read.indexOf(NEWLINE, begin)) {
      held.push(read.subarray(begin, end))
      ready.push(line(held.length === 1 ? held[0]! : Buffer.concat(held)), Buffer.of(NEWLINE))
      held = []
      begin = end + 1
      start = at - bytesRead + begin
    }
    if (begin < bytesRead) held.push(read.subarray(begin))
    // writeFile, not write: write can stop short on a full disk without an error.
    if (ready.length > 0) await out.writeFile(Buffer.concat(ready))
  }
  const last = Buffer.concat(held)
  if (!toEnd || last.length === 0) return start
  const r = scrubLine(last.toString('utf8'))
  if (!r.record) return start
  await out.writeFile(line(last, r))
  return at
}

// Another process can open the ledger before the rename and write after it, and its bytes
// land in the file that was replaced. They go onto the new one. A record that was appended
// to the new one in between then stands before them. A line without its end waits for the
// last look, so that no other record lands inside it.
async function carryAppends(old: FileHandle, from: number, errorsPath: string, last = false): Promise<number> {
  const { size } = await old.stat()
  if (size <= from) return from
  const tail = Buffer.alloc(size - from)
  const { bytesRead } = await old.read(tail, 0, tail.length, from)
  const read = tail.subarray(0, bytesRead)
  const carried = last ? read : read.subarray(0, read.lastIndexOf(NEWLINE) + 1)
  if (carried.length > 0) await fs.appendFile(errorsPath, carried)
  return from + carried.length
}

// Keeps looking for a while, beside the daemon's start, and then lets go of the old file.
async function carryLateAppends(old: FileHandle, from: number, errorsPath: string): Promise<void> {
  try {
    let at = from
    for (const wait of LATE_APPEND_LOOKS) {
      await sleep(wait)
      at = await carryAppends(old, at, errorsPath)
    }
    await carryAppends(old, at, errorsPath, true)
  } catch (err) {
    console.warn(`[neat] a record written while ${errorsPath} was replaced may be missing: ${(err as Error).message}`)
  } finally {
    await old.close().catch(() => {})
  }
}

// A copy's name: the ledger's, the process that makes it, and a part of its own, because two
// containers on one volume can have the same process number. Up to 0.14.3 it ended at the number.
const COPY_NAME = /^\.scrub-(\d+)(?:-[0-9a-f]{16})?\.tmp$/

function processRuns(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Whether another process is rewriting this ledger now. Removes every other copy beside it,
 * which a killed rewrite left. One that a process NEAT can't see still writes to goes too:
 * its rename then finds nothing, and it leaves the ledger alone.
 */
async function rewrittenElsewhere(errorsPath: string, own?: string): Promise<boolean> {
  const dir = path.dirname(errorsPath)
  const ledger = path.basename(errorsPath)
  let running = false
  for (const name of await fs.readdir(dir).catch(() => [])) {
    const pid = Number(name.startsWith(ledger) && COPY_NAME.exec(name.slice(ledger.length))?.[1])
    const copy = path.join(dir, name)
    if (!pid || copy === own) continue
    const touched = await fs.stat(copy).then((s) => s.mtimeMs, () => null)
    if (touched === null) continue
    if (pid !== process.pid && processRuns(pid) && Date.now() - touched < ABANDONED_MS) running = true
    else await fs.rm(copy, { force: true }).catch(() => {})
  }
  return running
}

/**
 * Rewrite a project's errors.ndjson so no record on disk carries a credential the
 * scrub would drop or redact today. Runs once per LEDGER_SCRUB_VERSION. The
 * rewrite goes to a temp file next to the ledger and is renamed over it, so a
 * crash or a failure part way leaves the original as it was.
 *
 * Two rewrites never both replace it. Each makes its own copy before it looks for
 * another's, so at least one sees the other, and either gives up or removes that copy,
 * and then the other's rename fails. One that has just finished is seen by the ledger
 * being another file. Whoever loses leaves the ledger alone until the next start.
 */
export async function scrubLedgerAtRest(errorsPath: string): Promise<LedgerScrubResult> {
  const elsewhere = await rewrittenElsewhere(errorsPath)
  if ((await markerVersion(errorsPath)) >= LEDGER_SCRUB_VERSION) return { status: 'current' }
  if (elsewhere) return { status: 'skipped-busy' }

  let ledger: FileHandle
  try {
    ledger = await fs.open(errorsPath, 'r')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    // No ledger yet: every record from here on goes through the write-path scrub.
    await writeMarker(errorsPath)
    return { status: 'clean', records: 0 }
  }
  const counts: Counts = { records: 0, scrubbed: 0 }
  // The replaced file stays open a little longer (carryLateAppends).
  let watched = false
  try {
    const before = await ledger.stat()
    const tmpPath = path.join(path.dirname(errorsPath), `${path.basename(errorsPath)}.scrub-${process.pid}-${randomBytes(8).toString('hex')}.tmp`)
    const out = await fs.open(tmpPath, 'wx', before.mode & 0o777)
    try {
      if (await rewrittenElsewhere(errorsPath, tmpPath)) return { status: 'skipped-busy' }
      const read = await copyScrubbed(ledger, 0, out, counts, false)
      await out.sync()
      // What was appended meanwhile is little. It goes last, so the rename follows at once.
      const end = await copyScrubbed(ledger, read, out, counts, true)
      if (counts.scrubbed === 0) {
        await writeMarker(errorsPath)
        return { status: 'clean', records: counts.records }
      }
      await out.close()
      const now = await fs.stat(errorsPath)
      if (now.ino !== before.ino || now.dev !== before.dev || now.size < end || (now.size === before.size && now.mtimeMs !== before.mtimeMs)) return { status: 'skipped-busy' }
      // Windows won't replace a file that is open.
      const windows = process.platform === 'win32'
      if (windows) await ledger.close()
      try {
        await fs.rename(tmpPath, errorsPath)
      } catch (err) {
        // Another rewrite removed this copy.
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'skipped-busy' }
        throw err
      }
      if (!windows) {
        const at = await carryAppends(ledger, end, errorsPath)
        watched = true
        void carryLateAppends(ledger, at, errorsPath)
      }
      await writeMarker(errorsPath)
      return { status: 'rewritten', ...counts }
    } finally {
      await out.close()
      await fs.rm(tmpPath, { force: true })
    }
  } finally {
    if (!watched) await ledger.close()
  }
}
