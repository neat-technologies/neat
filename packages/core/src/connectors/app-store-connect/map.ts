// App Store Connect resources -> incident signals (connectors.md §10): a build App Store Connect refused, a beta
// review rejected, an App Store version rejected or with an invalid binary.

import type { SpanAttributes } from '@neat.is/types'
import type { ObservedSignal } from '../types.js'
import { ASC_TARGET_KIND, FAILED_BUILD_STATES, REJECTED_VERSION_STATES, packAscTarget, type AscResource } from './types.js'

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)

export interface AscMapInput {
  service: string
  bundleId?: string
  builds: AscResource[]
  reviews: Map<string, AscResource>
  versions: AscResource[]
  /**
   * Builds uploaded before this are left alone. Not the last poll: a build is still PROCESSING when first seen and
   * turns INVALID minutes later, and a TestFlight review is rejected days later, so a build is read again on every
   * poll inside the lookback and its incident id keeps it from being written twice.
   */
  lookbackFloorIso: string
  // When the state was seen: App Store Connect gives no state-change time, so that is the incident's time.
  nowIso: string
}

function signal(service: string, id: string, at: string, errorType: string, message: string, attributes: SpanAttributes, once = false): ObservedSignal {
  return {
    targetKind: ASC_TARGET_KIND,
    targetName: packAscTarget(service),
    callCount: 0,
    errorCount: 0,
    lastObservedIso: at,
    // A build's or a review submission's failure happens once; a version's state can clear and come back.
    incident: { id, timestamp: at, service, errorType, errorMessage: message, attributes, ...(once ? { once } : {}) },
  }
}

export function mapAsc(input: AscMapInput): ObservedSignal[] {
  const out: ObservedSignal[] = []
  const floor = Date.parse(input.lookbackFloorIso)
  const base: SpanAttributes = input.bundleId ? { 'asc.bundleId': input.bundleId } : {}
  for (const b of input.builds) {
    const a = b.attributes ?? {}
    const uploaded = str(a['uploadedDate'])
    if (!uploaded || !(Date.parse(uploaded) > floor)) continue
    const version = str(a['version']) ?? b.id
    const state = str(a['processingState'])
    if (state && FAILED_BUILD_STATES.has(state)) {
      out.push(signal(input.service, `asc:build:${b.id}:${state}`, input.nowIso, 'app-store-build-failed', `App Store Connect refused build ${version} (${state})`, { ...base, 'asc.buildId': b.id, 'asc.buildVersion': version, 'asc.processingState': state }, true))
    }
    const reviewRef = b.relationships?.['betaAppReviewSubmission']?.data
    const review = reviewRef ? input.reviews.get(reviewRef.id) : undefined
    const reviewState = str(review?.attributes?.['betaReviewState'])
    if (review && reviewState === 'REJECTED') {
      const submitted = str(review.attributes?.['submittedDate'])
      out.push(signal(input.service, `asc:beta-review:${review.id}`, input.nowIso, 'testflight-review-rejected', `TestFlight review rejected build ${version}`, { ...base, 'asc.buildId': b.id, 'asc.buildVersion': version, 'asc.betaReviewState': reviewState, ...(submitted ? { 'asc.submittedDate': submitted } : {}) }, true))
    }
  }
  // Only the newest version per platform: an older rejected version a later one replaced isn't a standing problem.
  const newest = new Map<string, AscResource>()
  for (const v of input.versions) {
    const platform = str(v.attributes?.['platform']) ?? 'IOS'
    const cur = newest.get(platform)
    const t = Date.parse(str(v.attributes?.['createdDate']) ?? '')
    if (!cur || t > Date.parse(str(cur.attributes?.['createdDate']) ?? '')) newest.set(platform, v)
  }
  for (const v of newest.values()) {
    const a = v.attributes ?? {}
    const state = str(a['appStoreState'])
    if (!state || !REJECTED_VERSION_STATES.has(state)) continue
    const versionString = str(a['versionString']) ?? v.id
    out.push(
      signal(input.service, `asc:version:${v.id}:${state}`, input.nowIso, 'app-store-review-rejected', `App Store version ${versionString} is ${state.toLowerCase().replace(/_/g, ' ')}`, {
        ...base,
        'asc.versionId': v.id,
        'asc.versionString': versionString,
        'asc.appStoreState': state,
        ...(str(a['createdDate']) ? { 'asc.createdDate': str(a['createdDate'])! } : {}),
        ...(str(a['platform']) ? { 'asc.platform': str(a['platform'])! } : {}),
      }),
    )
  }
  return out
}
