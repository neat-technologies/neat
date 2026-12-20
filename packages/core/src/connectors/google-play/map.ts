// Google Play -> incident signals (connectors.md §10): a halted release, and an Android vitals error issue that
// reported within the lookback.

import type { SpanAttributes } from '@neat.is/types'
import { redactSecretValues } from '../../credential-scrub.js'
import type { ObservedSignal } from '../types.js'
import { PLAY_TARGET_KIND, packPlayTarget, type PlayErrorIssue, type PlayTrack } from './types.js'

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)

export interface PlayMapInput {
  service: string
  packageName: string
  tracks: PlayTrack[]
  issues: PlayErrorIssue[]
  lookbackFloorIso: string
  nowIso: string
}

function signal(service: string, id: string, at: string, errorType: string, message: string, attributes: SpanAttributes, once = false): ObservedSignal {
  return {
    targetKind: PLAY_TARGET_KIND,
    targetName: packPlayTarget(service),
    callCount: 0,
    errorCount: 0,
    lastObservedIso: at,
    // An issue on a build is one occurrence; a halted release can be resumed and halted again.
    incident: { id, timestamp: at, service, errorType, errorMessage: message, attributes, ...(once ? { once } : {}) },
  }
}

export function mapPlay(input: PlayMapInput): ObservedSignal[] {
  const out: ObservedSignal[] = []
  const base: SpanAttributes = { 'play.packageName': input.packageName }
  for (const t of input.tracks) {
    for (const r of t.releases ?? []) {
      if (r.status !== 'halted') continue
      const track = str(t.track) ?? 'unknown'
      const name = str(r.name) ?? (r.versionCodes ?? []).join(',')
      // A halted rollout has no halt time in the API: stamped when seen, written once per process.
      out.push(
        signal(input.service, `play:release:${track}:${name}:halted`, input.nowIso, 'play-release-halted', `Google Play rollout of ${name} on ${track} is halted`, {
          ...base,
          'play.track': track,
          'play.release': name,
          'play.versionCodes': (r.versionCodes ?? []).join(','),
          ...(typeof r.userFraction === 'number' ? { 'play.userFraction': r.userFraction } : {}),
        }),
      )
    }
  }
  const floor = Date.parse(input.lookbackFloorIso)
  for (const issue of input.issues) {
    const last = str(issue.lastErrorReportTime)
    const id = str(issue.name)?.split('/').pop()
    if (!id || !last || !(Date.parse(last) > floor)) continue
    const kind = str(issue.type) ?? 'ERROR'
    const cause = issue.cause ? redactSecretValues(issue.cause).slice(0, 300) : 'no cause reported'
    const attrs: SpanAttributes = { ...base, 'play.issueType': kind, 'play.lastErrorReportTime': last }
    if (issue.location) attrs['play.location'] = redactSecretValues(issue.location).slice(0, 300)
    if (issue.errorReportCount) attrs['play.errorReportCount'] = issue.errorReportCount
    if (issue.distinctUsers) attrs['play.distinctUsers'] = issue.distinctUsers
    if (issue.firstAppVersion?.versionCode) attrs['play.firstVersionCode'] = issue.firstAppVersion.versionCode
    if (issue.lastAppVersion?.versionCode) attrs['play.lastVersionCode'] = issue.lastAppVersion.versionCode
    if (issue.issueUri) attrs['play.issueUri'] = issue.issueUri
    // One incident per issue and the newest app version it reached: more reports on the same build don't add one,
    // the issue reaching a newer build does (and each id is written once per process).
    const version = issue.lastAppVersion?.versionCode ?? 'unknown'
    out.push(signal(input.service, `play:issue:${id}:v${version}`, last, 'play-vitals-issue', `Android ${kind.toLowerCase()}: ${cause}${issue.location ? ` at ${attrs['play.location']}` : ''}`, attrs, true))
  }
  return out
}
