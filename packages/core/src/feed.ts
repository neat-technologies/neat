import { createHash } from 'node:crypto'
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs'
import { ErrorEventSchema, GateRunRecordSchema, blastRadiusWarns, blockingConditions, gateUntested, incidentKindOf } from '@neat.is/types'
import type { ExtractionPassRow, FeedItem, FeedItemType, FeedPage, FindingEventPayload } from '@neat.is/types'
import { readExtractionPasses } from './extraction-ledger.js'
import { loadFindingReplay } from './findings-ledger.js'

// The project feed (rest-api.md, GET /feed): one newest-first list across the
// project's ledgers, for the hosted News page. Every item is built from a ledger
// row's identifiers, kinds and counts, never a message or a snippet. A ledger that
// can't be read (corrupt, oversized) is reported in `unavailable` and its items are
// left out, so one bad source never blanks the feed. A missing ledger is empty.

export const FEED_DEFAULT_LIMIT = 50
export const FEED_MAX_LIMIT = 200
// How much of the incident ledger's tail the feed reads. The ledger is append-only
// and unbounded, and a busy project is the case the feed matters most for, so the
// feed reads only the newest incidents, never the whole file.
export const FEED_INCIDENT_TAIL_BYTES = 4 * 1024 * 1024
// The same for the gate-runs ledger, whose rows carry provider evidence and can be
// large: the feed reads its newest 4 MiB.
export const FEED_GATE_RUN_TAIL_BYTES = 4 * 1024 * 1024

export interface FeedSources {
  errorsPath?: string
  // Overrides FEED_INCIDENT_TAIL_BYTES. For tests.
  incidentTailBytes?: number
  // The gate-runs ledger (ADR-282 decision 8, gate-runs.ndjson).
  gateRunsPath?: string
  findingsPath?: string
  extractionsPath?: string
}

export class FeedQueryError extends Error {}

interface Keyed extends FeedItem {
  ms: number
}

const CURSOR = /^[A-Za-z0-9_-]{1,400}$/

export function encodeFeedCursor(item: { at: string; id: string }): string {
  return Buffer.from(JSON.stringify([item.at, item.id]), 'utf8').toString('base64url')
}

function decodeFeedCursor(cursor: string): { ms: number; id: string } {
  if (!CURSOR.test(cursor)) throw new FeedQueryError('invalid cursor')
  try {
    const [at, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown[]
    const ms = typeof at === 'string' ? Date.parse(at) : NaN
    if (Number.isNaN(ms) || typeof id !== 'string' || !id) throw new Error()
    return { ms, id }
  } catch {
    throw new FeedQueryError('invalid cursor')
  }
}

/** Parse `limit` and `before` from a query. Throws FeedQueryError on a malformed value. */
export function parseFeedQuery(query: { limit?: unknown; before?: unknown }): { limit: number; before?: { ms: number; id: string } } {
  let limit = FEED_DEFAULT_LIMIT
  if (query.limit !== undefined) {
    if (typeof query.limit !== 'string' || !/^\d{1,4}$/.test(query.limit)) throw new FeedQueryError('invalid limit')
    limit = Number(query.limit)
    if (limit < 1 || limit > FEED_MAX_LIMIT) throw new FeedQueryError(`limit must be 1 to ${FEED_MAX_LIMIT}`)
  }
  if (query.before === undefined) return { limit }
  if (typeof query.before !== 'string') throw new FeedQueryError('invalid cursor')
  return { limit, before: decodeFeedCursor(query.before) }
}

function shortSha(sha: string): string {
  return sha.slice(0, 7)
}

function findingItem(row: FindingEventPayload): FeedItem {
  if ('cleared' in row) {
    return {
      id: `finding:${row.findingId}:${row.sha}:cleared`,
      type: 'finding',
      at: row.clearedAt,
      summary: `${row.kind === 'vulnerability' ? 'Vulnerability' : 'Divergence'} finding cleared at ${shortSha(row.sha)}`,
      ref: row.findingId,
    }
  }
  const summary =
    row.kind === 'vulnerability'
      ? `New vulnerability${row.advisoryId ? ` ${row.advisoryId}` : ''} on ${row.affectedNode}`
      : `New divergence${row.divergenceType ? ` (${row.divergenceType})` : ''} on ${row.affectedNode}`
  return { id: `finding:${row.findingId}:${row.sha}:present`, type: 'finding', at: row.firstSeenAt, summary, ref: row.findingId }
}

function extractionItem(row: ExtractionPassRow): FeedItem {
  const digest = createHash('sha256').update(JSON.stringify(row)).digest('hex').slice(0, 12)
  return {
    id: `extraction:${row.at}:${digest}`,
    type: 'extraction',
    at: row.at,
    summary: `Extraction pass: +${row.nodesAdded}/-${row.nodesRemoved} nodes, +${row.edgesAdded}/-${row.edgesRemoved} edges`,
    ref: row.project,
  }
}

/**
 * The newest incidents in the ledger, from its last `tailBytes`. A cut first line is dropped, and so
 * are extraction-failure rows (`source: 'extract'`), which share the ledger. An id seen twice is one
 * incident. A line in the tail that is neither throws, so the source reads as unavailable rather
 * than partly served.
 */
// The complete lines in a file's last `tailBytes`: the line the bound cuts is dropped.
function tailLines(file: string, tailBytes: number): string[] {
  const fd = openSync(file, 'r')
  let text: string
  let cut: boolean
  try {
    const size = fstatSync(fd).size
    const start = Math.max(0, size - tailBytes)
    const buf = Buffer.alloc(size - start)
    readSync(fd, buf, 0, buf.length, start)
    text = buf.toString('utf8')
    cut = start > 0
  } finally {
    closeSync(fd)
  }
  const lines = text.split('\n')
  if (cut) lines.shift()
  return lines.filter(Boolean)
}

export function readIncidentTail(errorsPath: string, tailBytes = FEED_INCIDENT_TAIL_BYTES): FeedItem[] {
  const lines = tailLines(errorsPath, tailBytes)
  const seen = new Set<string>()
  const items: FeedItem[] = []
  for (const line of lines) {
    if (!line) continue
    const row = JSON.parse(line) as Record<string, unknown>
    if (row && row.source === 'extract') continue
    const event = ErrorEventSchema.parse(row)
    if (seen.has(event.id)) continue
    seen.add(event.id)
    items.push({
      id: `incident:${event.id}`,
      type: 'incident',
      at: event.timestamp,
      summary: `${incidentKindOf(event)} incident on ${event.service}`,
      ref: event.affectedNode,
    })
  }
  return items
}

/**
 * The newest stored gate runs, from the gate-runs ledger's last `tailBytes`. A run with no
 * `computedAt` has no time to place it by and is left out. A row the schema rejects throws, so the
 * source reads as unavailable. The id is the run's time plus a digest of the row, stable across reads.
 */
export function readGateRunTail(gateRunsPath: string, tailBytes = FEED_GATE_RUN_TAIL_BYTES): FeedItem[] {
  const items: FeedItem[] = []
  for (const line of tailLines(gateRunsPath, tailBytes)) {
    const run = GateRunRecordSchema.parse(JSON.parse(line))
    if (!run.computedAt) continue
    const v = run.verdict
    const notPassing = blockingConditions(v).filter((c) => c.status !== 'pass').length
    const warns = v.conditions.some((c) => blastRadiusWarns(v, c))
    const digest = createHash('sha256').update(line).digest('hex').slice(0, 12)
    const untested = gateUntested(v)
    const sha = run.headSha ?? run.baseSha ?? ''
    items.push({
      id: `gate-verdict:${run.computedAt}:${digest}`,
      type: 'gate-verdict',
      at: run.computedAt,
      summary: v.passed ? (untested ? `${untested}. The rest of the gate passed` : warns ? 'Gate passed; blast radius over the default limit, which only warns' : 'Gate passed') : `Gate did not pass: ${notPassing} condition(s) not passing`,
      ref: sha,
    })
  }
  return items
}

function read<T>(path: string | undefined, load: (p: string) => T[]): T[] {
  if (!path || !existsSync(path)) return []
  return load(path)
}

/**
 * One page of the feed, newest first. Ties on `at` break on `id`, descending, so paging is stable.
 * `before` returns only items strictly older than the cursor's item.
 */
export function buildFeed(sources: FeedSources, query: { limit: number; before?: { ms: number; id: string } }): FeedPage {
  const items: Keyed[] = []
  const unavailable: FeedItemType[] = []
  const collect = (type: FeedItemType, fn: () => FeedItem[]): void => {
    try {
      for (const item of fn()) {
        const ms = Date.parse(item.at)
        if (!Number.isNaN(ms)) items.push({ ...item, ms })
      }
    } catch {
      unavailable.push(type)
    }
  }
  collect('incident', () => read(sources.errorsPath, (p) => readIncidentTail(p, sources.incidentTailBytes)))
  collect('finding', () => read(sources.findingsPath, (p) => loadFindingReplay(p)).map(findingItem))
  collect('extraction', () => read(sources.extractionsPath, readExtractionPasses).map(extractionItem))
  collect('gate-verdict', () => read(sources.gateRunsPath, (p) => readGateRunTail(p)))

  items.sort((a, b) => b.ms - a.ms || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
  const before = query.before
  const older = before ? items.filter((i) => i.ms < before.ms || (i.ms === before.ms && i.id < before.id)) : items
  const page = older.slice(0, query.limit)
  const out: FeedPage = { items: page.map(({ ms: _ms, ...item }) => item) }
  if (older.length > query.limit) out.next = encodeFeedCursor(page[page.length - 1]!)
  if (unavailable.length) out.unavailable = unavailable
  return out
}
