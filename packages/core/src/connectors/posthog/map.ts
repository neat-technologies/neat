// PostHog issues -> incident signals (connectors.md §10). One incident per issue on its newest event, carrying the
// count of its events in the window.

import { parseFileId, type SpanAttributes } from '@neat.is/types'
import { redactSecretValues } from '../../credential-scrub.js'
import type { ObservedSignal } from '../types.js'
import { POSTHOG_TARGET_KIND, packPosthogTarget, type PosthogException, type PosthogFrame } from './types.js'

const MAX_MESSAGE = 500

/** The issue's key: PostHog's issue id or fingerprint, else the newest event's first type and value. */
export function issueKey(ex: PosthogException): string {
  if (ex.issue) return `issue:${ex.issue}`
  const first = ex.exceptionList[0]
  return `type:${first?.type ?? 'Error'}:${(first?.value ?? '').slice(0, 120)}`
}

function message(ex: PosthogException): string {
  const first = ex.exceptionList[0]
  const text = `${first?.type ?? 'Error'}${first?.value ? `: ${first.value}` : ''}`
  return redactSecretValues(text).slice(0, MAX_MESSAGE)
}

export interface Landing {
  service: string
  fileId?: string
  frame?: PosthogFrame
}

/** Each issue to one incident signal. `land` says where it lands (land.ts, or the configured service). */
export function mapExceptions(issues: PosthogException[], land: (ex: PosthogException) => Landing | null): ObservedSignal[] {
  const out: ObservedSignal[] = []
  for (const ex of issues) {
    const landing = land(ex)
    if (!landing) continue
    const key = issueKey(ex)
    const attributes: SpanAttributes = { 'posthog.issue': key, 'posthog.count': ex.count, 'posthog.eventUuid': ex.uuid }
    if (ex.appVersions.length) attributes['posthog.appVersions'] = ex.appVersions.join(',')
    if (ex.os) attributes['posthog.os'] = ex.os
    if (ex.screen) attributes['posthog.screen'] = redactSecretValues(ex.screen)
    if (ex.lib) attributes['posthog.lib'] = ex.lib
    // The repo-relative path the frame matched, never the device's raw filename (which can name a person's home).
    const rel = landing.fileId ? parseFileId(landing.fileId)?.relPath : undefined
    if (rel) {
      attributes['posthog.frame'] = `${rel}${landing.frame?.lineno ? `:${landing.frame.lineno}` : ''}${landing.frame?.function ? ` in ${landing.frame.function}` : ''}`
    }
    out.push({
      targetKind: POSTHOG_TARGET_KIND,
      targetName: packPosthogTarget({ service: landing.service, ...(landing.fileId ? { fileId: landing.fileId } : {}) }),
      callCount: 0,
      errorCount: 0,
      lastObservedIso: ex.timestamp,
      incident: {
        id: `posthog:exception:${key}:${ex.uuid}`,
        timestamp: ex.timestamp,
        service: landing.service,
        errorType: 'posthog-exception',
        // One reported exception: written once, across restarts too.
        once: true,
        errorMessage: `${message(ex)}${ex.count > 1 ? ` (${ex.count} times)` : ''}`,
        attributes,
      },
    })
  }
  return out
}
