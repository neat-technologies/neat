import { promises as fs, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { ExtractionPassRowSchema, type ExtractionPassRow } from '@neat.is/types'
import { EVENT_BUS_CHANNEL, eventBus, type NeatEventEnvelope } from './events.js'

// The extractions ledger (persistence.md, extractions.ndjson): one row per extraction
// pass, so the project feed has the pass history on a cold load. Written from the
// project's `extraction-complete` events, never from the extractor itself. Bounded:
// past EXTRACTIONS_MAX_ROWS the oldest rows are dropped, the same shape as the
// findings ledger's bound. A row holds counts only.

export const EXTRACTIONS_MAX_ROWS = 1000
// A row is well under 300 bytes, so a ledger past this is not one this code wrote.
export const EXTRACTIONS_MAX_BYTES = 1024 * 1024

/**
 * Append one pass to the ledger, dropping the oldest rows past the bound. The whole ledger is
 * rewritten through a temp file and a rename when it is trimmed, so a crash leaves the old ledger.
 */
export async function appendExtractionPass(ledgerPath: string, row: ExtractionPassRow): Promise<void> {
  const line = JSON.stringify(ExtractionPassRowSchema.parse(row))
  let existing: string[] = []
  try {
    existing = (await fs.readFile(ledgerPath, 'utf8')).split('\n').filter(Boolean)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  await fs.mkdir(path.dirname(ledgerPath), { recursive: true })
  if (existing.length + 1 <= EXTRACTIONS_MAX_ROWS) {
    await fs.appendFile(ledgerPath, line + '\n', 'utf8')
    return
  }
  const keep = [...existing.slice(existing.length + 1 - EXTRACTIONS_MAX_ROWS), line]
  const tmp = `${ledgerPath}.${process.pid}.tmp`
  await fs.writeFile(tmp, keep.join('\n') + '\n', 'utf8')
  await fs.rename(tmp, ledgerPath)
}

/**
 * Every pass in the ledger, oldest first. A missing ledger is empty. A ledger that is oversized or
 * holds a row this schema rejects throws, so a reader can report the source as unavailable rather
 * than serve part of it.
 */
export function readExtractionPasses(ledgerPath: string): ExtractionPassRow[] {
  let raw: string
  try {
    if (statSync(ledgerPath).size > EXTRACTIONS_MAX_BYTES) throw new Error('extractions ledger unavailable')
    raw = readFileSync(ledgerPath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new Error('extractions ledger unavailable')
  }
  const rows: ExtractionPassRow[] = []
  for (const line of raw.split('\n')) {
    if (!line) continue
    const parsed = ExtractionPassRowSchema.safeParse(JSON.parse(line))
    if (!parsed.success) throw new Error('extractions ledger unavailable')
    rows.push(parsed.data)
  }
  return rows
}

export interface ExtractionLedgerHandle {
  stop(): void
  // Resolves once every pass seen so far is written. For tests and shutdown.
  flushed(): Promise<void>
}

/**
 * Record this project's extraction passes: each `extraction-complete` event for `project` becomes a
 * ledger row. Writes are chained so rows land in event order. A failed write is reported once
 * through onError and never stops the next one.
 */
export function startExtractionLedger(input: {
  project: string
  ledgerPath: string
  now?: () => Date
  onError?: (err: Error) => void
}): ExtractionLedgerHandle {
  let chain: Promise<void> = Promise.resolve()
  const listener = (envelope: NeatEventEnvelope): void => {
    if (envelope.type !== 'extraction-complete' || envelope.project !== input.project) return
    const p = (envelope as NeatEventEnvelope<'extraction-complete'>).payload
    const row: ExtractionPassRow = {
      at: (input.now ?? (() => new Date()))().toISOString(),
      project: input.project,
      fileCount: p.fileCount,
      nodesAdded: p.nodesAdded,
      edgesAdded: p.edgesAdded,
      nodesRemoved: p.nodesRemoved ?? 0,
      edgesRemoved: p.edgesRemoved ?? 0,
    }
    chain = chain.then(() => appendExtractionPass(input.ledgerPath, row)).catch((err: Error) => input.onError?.(err))
  }
  eventBus.on(EVENT_BUS_CHANNEL, listener)
  return {
    stop: () => void eventBus.off(EVENT_BUS_CHANNEL, listener),
    flushed: () => chain,
  }
}
