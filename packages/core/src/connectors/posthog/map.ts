// PostHog exceptions -> incident signals (connectors.md §10). One incident per issue and newest event, so a
// later poll with no new event for that issue adds nothing, and a new one adds one incident carrying the count.

import type { SpanAttributes } from '@neat.is/types'
import { redactSecretValues } from '../../credential-scrub.js'
import type { ObservedSignal } from '../types.js'
import { POSTHOG_TARGET_KIND, packPosthogTarget, type PosthogException, type PosthogFrame } from './types.js'

const MAX_MESSAGE = 500

/** What groups exceptions into one issue: PostHog's issue id, else its fingerprint, else the first type and value. */
export function issueKey(ex: PosthogException): string {
  if (ex.issueId) return `issue:${ex.issueId}`
  if (ex.fingerprint) return `fingerprint:${ex.fingerprint}`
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

/**
 * Group the exceptions by issue and map each group to one incident signal. `land` says where an exception lands
 * (land.ts, or the configured service); one that lands nowhere drops.
 */
export function mapExceptions(exceptions: PosthogException[], land: (ex: PosthogException) => Landing | null): ObservedSignal[] {
  const groups = new Map<string, PosthogException[]>()
  for (const ex of exceptions) {
    const key = issueKey(ex)
    const g = groups.get(key) ?? []
    g.push(ex)
    groups.set(key, g)
  }
  const out: ObservedSignal[] = []
  for (const [key, group] of groups) {
    const newest = group.reduce((a, b) => (Date.parse(b.timestamp) > Date.parse(a.timestamp) ? b : a))
    const landing = land(newest)
    if (!landing) continue
    const versions = [...new Set(group.map((e) => e.appVersion).filter((v): v is string => !!v))].sort()
    const attributes: SpanAttributes = { 'posthog.issue': key, 'posthog.count': group.length, 'posthog.eventUuid': newest.uuid }
    if (versions.length) attributes['posthog.appVersions'] = versions.join(',')
    if (newest.os) attributes['posthog.os'] = newest.os
    if (newest.screen) attributes['posthog.screen'] = redactSecretValues(newest.screen)
    if (newest.lib) attributes['posthog.lib'] = newest.lib
    if (landing.frame?.filename) {
      attributes['posthog.frame'] = `${landing.frame.filename}${landing.frame.lineno ? `:${landing.frame.lineno}` : ''}${landing.frame.function ? ` in ${landing.frame.function}` : ''}`
    }
    out.push({
      targetKind: POSTHOG_TARGET_KIND,
      targetName: packPosthogTarget({ service: landing.service, ...(landing.fileId ? { fileId: landing.fileId } : {}) }),
      callCount: 0,
      errorCount: 0,
      lastObservedIso: newest.timestamp,
      incident: {
        id: `posthog:exception:${key}:${newest.uuid}`,
        timestamp: newest.timestamp,
        service: landing.service,
        errorType: 'posthog-exception',
        errorMessage: `${message(newest)}${group.length > 1 ? ` (${group.length} times)` : ''}`,
        attributes,
      },
    })
  }
  return out
}
