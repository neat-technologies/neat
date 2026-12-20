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
  /** Only builds uploaded after this count; a version has no state-change time, so its state is read as current. */
  sinceIso: string
  nowIso: string
}

function signal(service: string, id: string, at: string, errorType: string, message: string, attributes: SpanAttributes): ObservedSignal {
  return {
    targetKind: ASC_TARGET_KIND,
    targetName: packAscTarget(service),
    callCount: 0,
    errorCount: 0,
    lastObservedIso: at,
    incident: { id, timestamp: at, service, errorType, errorMessage: message, attributes },
  }
}

export function mapAsc(input: AscMapInput): ObservedSignal[] {
  const out: ObservedSignal[] = []
  const since = Date.parse(input.sinceIso)
  const base: SpanAttributes = input.bundleId ? { 'asc.bundleId': input.bundleId } : {}
  for (const b of input.builds) {
    const a = b.attributes ?? {}
    const uploaded = str(a['uploadedDate'])
    if (!uploaded || !(Date.parse(uploaded) > since)) continue
    const version = str(a['version']) ?? b.id
    const state = str(a['processingState'])
    if (state && FAILED_BUILD_STATES.has(state)) {
      out.push(signal(input.service, `asc:build:${b.id}:${state}`, uploaded, 'app-store-build-failed', `App Store Connect refused build ${version} (${state})`, { ...base, 'asc.buildId': b.id, 'asc.buildVersion': version, 'asc.processingState': state }))
    }
    const reviewRef = b.relationships?.['betaAppReviewSubmission']?.data
    const review = reviewRef ? input.reviews.get(reviewRef.id) : undefined
    const reviewState = str(review?.attributes?.['betaReviewState'])
    if (review && reviewState === 'REJECTED') {
      const at = str(review.attributes?.['submittedDate']) ?? uploaded
      out.push(signal(input.service, `asc:beta-review:${review.id}`, at, 'testflight-review-rejected', `TestFlight review rejected build ${version}`, { ...base, 'asc.buildId': b.id, 'asc.buildVersion': version, 'asc.betaReviewState': reviewState }))
    }
  }
  for (const v of input.versions) {
    const a = v.attributes ?? {}
    const state = str(a['appStoreState'])
    if (!state || !REJECTED_VERSION_STATES.has(state)) continue
    const versionString = str(a['versionString']) ?? v.id
    out.push(
      signal(input.service, `asc:version:${v.id}:${state}`, str(a['createdDate']) ?? input.nowIso, 'app-store-review-rejected', `App Store version ${versionString} is ${state.toLowerCase().replace(/_/g, ' ')}`, {
        ...base,
        'asc.versionId': v.id,
        'asc.versionString': versionString,
        'asc.appStoreState': state,
        ...(str(a['platform']) ? { 'asc.platform': str(a['platform'])! } : {}),
      }),
    )
  }
  return out
}
