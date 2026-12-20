// The PostHog read client (connectors.md §2): one HogQL query per poll through the query API, which needs only
// the `query:read` scope. It aggregates `$exception` events by issue and reads a few non-personal properties;
// never a person, a distinct id or an event's other properties.

import { bearerAuthHeader, junctionFetch } from '../junction.js'
import type { PosthogConnectorConfig, PosthogException, PosthogExceptionEntry } from './types.js'

export const DEFAULT_MAX_LOOKBACK_MS = 24 * 60 * 60 * 1000
export const DEFAULT_MAX_ISSUES = 500
export const DEFAULT_OVERLAP_MS = 15 * 60 * 1000

/** A UTC `YYYY-MM-DD HH:MM:SS` literal for HogQL, from our own clock only (never user input). */
function hogqlTime(iso: string): string {
  return new Date(iso).toISOString().replace('T', ' ').slice(0, 19)
}

/**
 * Every `$exception` event in the window, grouped by issue in the query itself, so none is lost to a row cap: the
 * count, the newest event's id, time and stack, and the app versions seen. Newest issues first.
 */
export function exceptionQuery(sinceIso: string, untilIso: string, limit: number): string {
  return (
    "SELECT coalesce(nullIf(toString(properties.$exception_issue_id), ''), nullIf(toString(properties.$exception_fingerprint), ''), '') AS issue, " +
    'count() AS n, max(timestamp) AS last, argMax(uuid, timestamp), argMax(properties.$exception_list, timestamp), ' +
    'groupUniqArray(properties.$app_version), argMax(properties.$os, timestamp), argMax(properties.$screen_name, timestamp), argMax(properties.$lib, timestamp) ' +
    "FROM events WHERE event = '$exception' " +
    `AND timestamp > toDateTime('${hogqlTime(sinceIso)}', 'UTC') AND timestamp <= toDateTime('${hogqlTime(untilIso)}', 'UTC') ` +
    `GROUP BY issue ORDER BY last DESC LIMIT ${Math.max(1, Math.floor(limit))}`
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

const isoOf = (t: string): string => new Date(t.includes('T') || t.endsWith('Z') ? t : `${t.replace(' ', 'T')}Z`).toISOString()

export function rowToException(row: unknown[]): PosthogException | null {
  const [issue, n, last, uuid, list, versions, os, screen, lib] = row
  if (typeof uuid !== 'string' || typeof last !== 'string') return null
  const count = typeof n === 'number' ? n : Number(n)
  return {
    issue: typeof issue === 'string' ? issue : '',
    count: Number.isFinite(count) && count > 0 ? count : 1,
    uuid,
    timestamp: isoOf(last),
    exceptionList: exceptionList(list),
    appVersions: Array.isArray(versions) ? versions.filter((v): v is string => typeof v === 'string' && v.length > 0).sort() : [],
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
