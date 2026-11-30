import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { ExtractionPassRow, FeedItem, FeedItemType, FeedPage, FindingEventPayload } from '@neat.is/types'
import { readExtractionPasses } from './extraction-ledger.js'
import { loadFindingReplay } from './findings-ledger.js'
import { loadIncidentReplay } from './streaming.js'

// The project feed (rest-api.md, GET /feed): one newest-first list across the
// project's ledgers, for the hosted News page. Every item is built from a ledger
// row's identifiers, kinds and counts, never a message or a snippet. A ledger that
// can't be read (corrupt, oversized) is reported in `unavailable` and its items are
// left out, so one bad source never blanks the feed. A missing ledger is empty.

export const FEED_DEFAULT_LIMIT = 50
export const FEED_MAX_LIMIT = 200

export interface FeedSources {
  errorsPath?: string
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
  collect('incident', () =>
    read(sources.errorsPath, (p) => loadIncidentReplay(p)).map((t) => ({
      id: `incident:${t.incidentId}`,
      type: 'incident' as const,
      at: t.at,
      summary: `${t.incidentKind} incident on ${t.service}`,
      ref: t.affectedNode,
    })),
  )
  collect('finding', () => read(sources.findingsPath, (p) => loadFindingReplay(p)).map(findingItem))
  collect('extraction', () => read(sources.extractionsPath, readExtractionPasses).map(extractionItem))

  items.sort((a, b) => b.ms - a.ms || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
  const before = query.before
  const older = before ? items.filter((i) => i.ms < before.ms || (i.ms === before.ms && i.id < before.id)) : items
  const page = older.slice(0, query.limit)
  const out: FeedPage = { items: page.map(({ ms: _ms, ...item }) => item) }
  if (older.length > query.limit) out.next = encodeFeedCursor(page[page.length - 1]!)
  if (unavailable.length) out.unavailable = unavailable
  return out
}
