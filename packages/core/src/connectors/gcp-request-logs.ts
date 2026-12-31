// Cloud Logging `entries.list`, and the request log entry it returns, for the
// connectors that read a GCP request log: Cloud Run (ADR-165), the HTTP(S) load
// balancer (ADR-218) and Firebase (ADR-128). A connector brings its own filter and
// says which resource an entry belongs to; the paging, the entry's shape and the
// request fields a signal needs are the same for all of them and live here.
//
// Passive and ambient only (connectors.md §2): one read-only query, never a
// mutation, never a synthetic request.
//
// Field names were confirmed against Google's own docs:
//   - request/response envelope + endpoint:
//     https://cloud.google.com/logging/docs/reference/v2/rest/v2/entries/list
//   - LogEntry + HttpRequest field names:
//     https://cloud.google.com/logging/docs/reference/v2/rest/v2/LogEntry

import { bearerAuthHeader, junctionFetch } from './junction.js'
import type { ObservedSignal } from './types.js'

// ── wire types ───────────────────────────────────────────────────────────

// LogEntry.resource. `labels` carries the identity fields of the resource type,
// which each connector reads for itself.
export interface MonitoredResource {
  type: string
  labels?: Record<string, string>
}

// LogEntry.httpRequest. Every field is optional on the wire, so a reader treats an
// absent one as an honest miss rather than guessing a default. `protocol` is not
// populated for a load balancer entry, and the cache fields are Hosting's.
export interface HttpRequest {
  requestMethod?: string
  requestUrl?: string
  requestSize?: string
  status?: number
  responseSize?: string
  userAgent?: string
  remoteIp?: string
  serverIp?: string
  referer?: string
  latency?: string
  cacheLookup?: boolean
  cacheHit?: boolean
  cacheValidatedWithOriginServer?: boolean
  cacheFillBytes?: string
  protocol?: string
}

// The subset of LogEntry these connectors read. `timestamp` is the request's own
// event time, used as `ObservedSignal.lastObservedIso`, never `receiveTimestamp`
// (ingest time), matching the "provider's own event time, never poll-arrival time"
// rule (connectors/README.md §Poll cadence and backfill).
export interface LogEntry {
  logName?: string
  resource?: MonitoredResource
  timestamp?: string
  receiveTimestamp?: string
  severity?: string
  insertId?: string
  httpRequest?: HttpRequest
}

export interface EntriesListRequest {
  resourceNames: string[]
  filter?: string
  orderBy?: string
  pageSize?: number
  pageToken?: string
}

export interface EntriesListResponse {
  entries?: LogEntry[]
  nextPageToken?: string
}

// ── fetch ────────────────────────────────────────────────────────────────

// entries.list documents no lookback cap of its own (only the log bucket's
// retention, typically 30 days on `_Default`), so a first poll with no prior
// high-water mark reads 24h, never an unbounded first query (connectors.md "Poll
// cadence and backfill").
export const DEFAULT_LOOKBACK_MS = 24 * 60 * 60 * 1000

// `since` bounded by the provider's max lookback window (connectors.md "Poll
// cadence and backfill"): a gap wider than the window (a laptop off for a
// week) backfills from `now - maxLookbackMs`, never an unbounded full-history
// replay. An absent or unparseable `since` (no prior poll) gets the same floor.
export function boundedSinceIso(since: string | undefined, now: Date, maxLookbackMs: number): string {
  const floor = new Date(now.getTime() - maxLookbackMs)
  if (!since) return floor.toISOString()
  const sinceMs = new Date(since).getTime()
  if (Number.isNaN(sinceMs)) return floor.toISOString()
  return sinceMs < floor.getTime() ? floor.toISOString() : new Date(sinceMs).toISOString()
}

const ENTRIES_LIST_URL = 'https://logging.googleapis.com/v2/entries:list'
const PAGE_SIZE = 1000
// entries.list documents no page-count limit, so this bounds the loop.
const MAX_PAGES = 20

/** Every entry the filter matches, oldest first, up to the page cap. */
export async function fetchLogEntries(
  provider: string,
  creds: { projectId: string; accessToken: string },
  filter: string,
  apiUrl: string = ENTRIES_LIST_URL,
): Promise<LogEntry[]> {
  const out: LogEntry[] = []
  let pageToken: string | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    const body: EntriesListRequest = {
      resourceNames: [`projects/${creds.projectId}`],
      filter,
      orderBy: 'timestamp asc',
      pageSize: PAGE_SIZE,
      ...(pageToken ? { pageToken } : {}),
    }
    const res = await junctionFetch(
      apiUrl,
      {
        method: 'POST',
        headers: {
          ...bearerAuthHeader(creds.accessToken),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      },
      // One customer's Cloud Logging quota is scoped per GCP project, so the
      // project id is the account the rate limit is kept for (ADR-131).
      { provider, accountKey: creds.projectId },
    )
    if (!res.ok) {
      throw new Error(`Cloud Logging entries.list failed: ${res.status} ${res.statusText}`)
    }
    const json = (await res.json()) as EntriesListResponse
    // A well-formed page carries an array (absent when the window is empty); a
    // shape drift handing back a non-array `entries` drops honestly rather than
    // throwing on `push(...nonIterable)` (connectors.md §4).
    if (Array.isArray(json.entries)) out.push(...json.entries)
    if (!json.nextPageToken) break
    pageToken = json.nextPageToken
  }
  return out
}

// ── entry to signal ──────────────────────────────────────────────────────

// `httpRequest.requestUrl` is usually a bare path on Cloud Run and Firebase and a
// full URL on a load balancer; both are read. Returns null when the value is
// neither, the same "honest miss, never guessed" discipline `pathOf` uses in
// extract/calls/route-match.ts.
function pathFromRequestUrl(requestUrl: unknown): string | null {
  // Typed a string upstream, but this reads a raw Cloud Logging record, so a
  // shape drift handing a number/object here drops honestly rather than
  // throwing on `.startsWith` (connectors.md §4).
  if (typeof requestUrl !== 'string' || requestUrl.length === 0) return null
  if (requestUrl.startsWith('/')) {
    const withoutQuery = requestUrl.split('?')[0]
    return withoutQuery && withoutQuery.length > 0 ? withoutQuery : '/'
  }
  try {
    const candidate = requestUrl.startsWith('//') ? `https:${requestUrl}` : requestUrl
    const parsed = new URL(candidate)
    return parsed.pathname || '/'
  } catch {
    return null
  }
}

// A response is counted as an error at the 5xx threshold, the same
// unambiguous-failure line ingest.ts draws for a failing HTTP response. A 4xx is
// a plausible client error, not necessarily a service defect, so it isn't counted.
const ERROR_STATUS_THRESHOLD = 500

/** What a request was made to, in the connector's own vocabulary. */
export interface RequestTarget {
  targetKind: string
  targetName: (method: string, path: string) => string
}

/**
 * One request log entry as one ObservedSignal, with no aggregation, so each request
 * stays traceable to its log line (connectors/index.ts replays callCount and
 * errorCount as individual upserts, so nothing is lost). `targetOf` says what the
 * entry's resource is, or null when it isn't one the connector reads. Null as well
 * for an entry with no method, path or timestamp: nothing here is guessed.
 */
export function requestLogSignal(
  entry: LogEntry | null | undefined,
  targetOf: (resource: MonitoredResource) => RequestTarget | null,
): ObservedSignal | null {
  // A shape-drifted response can carry a null/garbage slot; drop it honestly
  // rather than throwing on `.resource` (connectors.md §4).
  if (!entry || typeof entry !== 'object' || !entry.resource) return null
  const target = targetOf(entry.resource)
  if (!target) return null

  const req = entry.httpRequest
  if (!req) return null
  if (typeof req.requestMethod !== 'string' || req.requestMethod.length === 0) return null
  const method = req.requestMethod.toUpperCase()
  const path = pathFromRequestUrl(req.requestUrl)
  if (path === null) return null

  const timestamp = entry.timestamp
  if (typeof timestamp !== 'string' || timestamp.length === 0) return null

  const isError = typeof req.status === 'number' && req.status >= ERROR_STATUS_THRESHOLD

  return {
    targetKind: target.targetKind,
    targetName: target.targetName(method, path),
    callCount: 1,
    errorCount: isError ? 1 : 0,
    lastObservedIso: timestamp,
  }
}
