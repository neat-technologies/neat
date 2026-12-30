// The App Store Connect read client (connectors.md §2): GETs only, through the junction.

import { bearerAuthHeader, junctionFetch } from '../junction.js'
import type { AscResource } from './types.js'

export const DEFAULT_ASC_API_URL = 'https://api.appstoreconnect.apple.com'
export const DEFAULT_MAX_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000

interface Doc {
  data?: AscResource | AscResource[]
  included?: AscResource[]
}

async function get(token: string, url: URL, appId: string, fetchImpl?: typeof fetch): Promise<Doc> {
  const res = await junctionFetch(url, { headers: bearerAuthHeader(token) }, { provider: 'app-store-connect', accountKey: appId, ...(fetchImpl ? { fetchImpl } : {}) })
  if (!res.ok) throw new Error(`app-store-connect: ${url.pathname} answered ${res.status}`)
  return (await res.json()) as Doc
}

/** The app's bundle id. */
export async function fetchBundleId(token: string, apiUrl: string, appId: string, fetchImpl?: typeof fetch): Promise<string | undefined> {
  const url = new URL(`/v1/apps/${encodeURIComponent(appId)}`, apiUrl)
  url.searchParams.set('fields[apps]', 'bundleId')
  const doc = await get(token, url, appId, fetchImpl)
  const app = Array.isArray(doc.data) ? doc.data[0] : doc.data
  const id = app?.attributes?.['bundleId']
  return typeof id === 'string' ? id : undefined
}

/** The app's newest builds, with each one's beta review submission. */
export async function fetchBuilds(token: string, apiUrl: string, appId: string, fetchImpl?: typeof fetch): Promise<{ builds: AscResource[]; reviews: Map<string, AscResource> }> {
  const url = new URL('/v1/builds', apiUrl)
  url.searchParams.set('filter[app]', appId)
  url.searchParams.set('sort', '-uploadedDate')
  url.searchParams.set('limit', '50')
  url.searchParams.set('fields[builds]', 'version,uploadedDate,processingState,betaAppReviewSubmission')
  url.searchParams.set('include', 'betaAppReviewSubmission')
  url.searchParams.set('fields[betaAppReviewSubmissions]', 'betaReviewState,submittedDate')
  const doc = await get(token, url, appId, fetchImpl)
  const reviews = new Map((doc.included ?? []).filter((r) => r.type === 'betaAppReviewSubmissions').map((r) => [r.id, r]))
  return { builds: Array.isArray(doc.data) ? doc.data : [], reviews }
}

/** The app's newest App Store versions. */
export async function fetchVersions(token: string, apiUrl: string, appId: string, fetchImpl?: typeof fetch): Promise<AscResource[]> {
  const url = new URL(`/v1/apps/${encodeURIComponent(appId)}/appStoreVersions`, apiUrl)
  url.searchParams.set('limit', '10')
  url.searchParams.set('fields[appStoreVersions]', 'versionString,platform,appStoreState,createdDate')
  const doc = await get(token, url, appId, fetchImpl)
  return Array.isArray(doc.data) ? doc.data : []
}
