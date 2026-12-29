// The Google Play read client (connectors.md §2). Releases come from the Android Publisher API, which reads tracks
// only inside an edit: the client opens one, reads, and deletes it in a `finally`, whether the read worked or not.
// It never commits an edit: a commit is a write and goes through the gate (§11). Vitals come from the Play
// Developer Reporting API. Nothing else is called.

import { bearerAuthHeader, junctionFetch } from '../junction.js'
import type { PlayErrorIssue, PlayTrack } from './types.js'

export const DEFAULT_PUBLISHER_URL = 'https://androidpublisher.googleapis.com'
export const DEFAULT_REPORTING_URL = 'https://playdeveloperreporting.googleapis.com'
export const DEFAULT_MAX_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000

async function call(token: string, url: string, method: 'GET' | 'POST' | 'DELETE', packageName: string, fetchImpl?: typeof fetch): Promise<Response> {
  return junctionFetch(
    url,
    { method, headers: { ...bearerAuthHeader(token), ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) }, ...(method === 'POST' ? { body: '{}' } : {}) },
    // A delete or an edit insert must not be retried into a duplicate; reads may be.
    { provider: 'google-play', accountKey: packageName, ...(method === 'GET' ? {} : { maxAttempts: 1 }), ...(fetchImpl ? { fetchImpl } : {}) },
  )
}

/** The app's tracks, read inside an edit that is always deleted and never committed. */
export async function fetchTracks(token: string, baseUrl: string, packageName: string, fetchImpl?: typeof fetch): Promise<PlayTrack[]> {
  const app = `${baseUrl}/androidpublisher/v3/applications/${encodeURIComponent(packageName)}`
  const opened = await call(token, `${app}/edits`, 'POST', packageName, fetchImpl)
  if (!opened.ok) throw new Error(`google-play: opening an edit answered ${opened.status}`)
  const editId = ((await opened.json()) as { id?: unknown }).id
  if (typeof editId !== 'string' || !editId) throw new Error('google-play: the edit came back without an id')
  try {
    const res = await call(token, `${app}/edits/${encodeURIComponent(editId)}/tracks`, 'GET', packageName, fetchImpl)
    if (!res.ok) throw new Error(`google-play: reading tracks answered ${res.status}`)
    const body = (await res.json()) as { tracks?: unknown }
    return Array.isArray(body.tracks) ? (body.tracks as PlayTrack[]) : []
  } finally {
    // Best effort: an undeleted edit expires on its own, and a failed delete must not hide the read's own error.
    await call(token, `${app}/edits/${encodeURIComponent(editId)}`, 'DELETE', packageName, fetchImpl).catch(() => undefined)
  }
}

/** The app's Android vitals error issues (crashes, ANRs), up to 100. */
export async function fetchErrorIssues(token: string, baseUrl: string, packageName: string, fetchImpl?: typeof fetch): Promise<PlayErrorIssue[]> {
  const url = `${baseUrl}/v1beta1/apps/${encodeURIComponent(packageName)}/errorIssues:search?pageSize=100`
  const res = await call(token, url, 'GET', packageName, fetchImpl)
  if (!res.ok) throw new Error(`google-play: error issues answered ${res.status}`)
  const body = (await res.json()) as { errorIssues?: unknown }
  return Array.isArray(body.errorIssues) ? (body.errorIssues as PlayErrorIssue[]) : []
}
