// The PostHog read client (connectors.md §2): one HogQL query per poll through the query API, which needs only
// the `query:read` scope. It reads `$exception` events and a few non-personal properties; never a person,
// a distinct id or an event's other properties.

import { bearerAuthHeader, junctionFetch } from '../junction.js'
import type { PosthogConnectorConfig, PosthogException, PosthogExceptionEntry } from './types.js'

export const DEFAULT_MAX_LOOKBACK_MS = 24 * 60 * 60 * 1000
export const DEFAULT_MAX_ROWS = 500

const COLUMNS = [
  'uuid',
  'timestamp',
  'properties.$exception_issue_id',
  'properties.$exception_fingerprint',
  'properties.$exception_list',
  'properties.$app_version',
  'properties.$os',
  'properties.$screen_name',
  'properties.$lib',
] as const

/** A UTC `YYYY-MM-DD HH:MM:SS` literal for HogQL, from our own clock only (never user input). */
function hogqlTime(iso: string): string {
  return new Date(iso).toISOString().replace('T', ' ').slice(0, 19)
}

export function exceptionQuery(sinceIso: string, untilIso: string, limit: number): string {
  return (
    `SELECT ${COLUMNS.join(', ')} FROM events WHERE event = '$exception' ` +
    `AND timestamp > toDateTime('${hogqlTime(sinceIso)}', 'UTC') AND timestamp <= toDateTime('${hogqlTime(untilIso)}', 'UTC') ` +
    `ORDER BY timestamp ASC LIMIT ${Math.max(1, Math.floor(limit))}`
  )
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)

function exceptionList(v: unknown): PosthogExceptionEntry[] {
  let value = v
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return []
    }
  }
  return Array.isArray(value) ? (value.filter((e) => e && typeof e === 'object') as PosthogExceptionEntry[]) : []
}

export function rowToException(row: unknown[]): PosthogException | null {
  const [uuid, timestamp, issueId, fingerprint, list, appVersion, os, screen, lib] = row
  if (typeof uuid !== 'string' || typeof timestamp !== 'string') return null
  return {
    uuid,
    timestamp: new Date(timestamp.includes('T') || timestamp.endsWith('Z') ? timestamp : `${timestamp.replace(' ', 'T')}Z`).toISOString(),
    exceptionList: exceptionList(list),
    ...(str(issueId) ? { issueId: str(issueId)! } : {}),
    ...(str(fingerprint) ? { fingerprint: str(fingerprint)! } : {}),
    ...(str(appVersion) ? { appVersion: str(appVersion)! } : {}),
    ...(str(os) ? { os: str(os)! } : {}),
    ...(str(screen) ? { screen: str(screen)! } : {}),
    ...(str(lib) ? { lib: str(lib)! } : {}),
  }
}

export async function fetchExceptions(
  apiKey: string,
  config: Pick<PosthogConnectorConfig, 'host' | 'projectId'>,
  sinceIso: string,
  untilIso: string,
  limit: number,
  fetchImpl?: typeof fetch,
): Promise<PosthogException[]> {
  const url = new URL(`/api/projects/${encodeURIComponent(config.projectId)}/query/`, config.host)
  const res = await junctionFetch(
    url,
    {
      method: 'POST',
      headers: { ...bearerAuthHeader(apiKey), 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: { kind: 'HogQLQuery', query: exceptionQuery(sinceIso, untilIso, limit) } }),
    },
    { provider: 'posthog', accountKey: config.projectId, ...(fetchImpl ? { fetchImpl } : {}) },
  )
  if (!res.ok) throw new Error(`posthog: query answered ${res.status}`)
  const body = (await res.json()) as { results?: unknown }
  if (!Array.isArray(body.results)) throw new Error('posthog: query answered without results')
  return body.results.flatMap((r) => (Array.isArray(r) ? [rowToException(r)].filter((e): e is PosthogException => e !== null) : []))
}
