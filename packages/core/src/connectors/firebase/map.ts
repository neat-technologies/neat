// LogEntry -> ObservedSignal mapping (docs/connectors/firebase.md, ADR-128).
// One signal per log entry — no aggregation across entries — so each
// concrete request stays individually traceable back to the raw log line it
// came from; the shared pipeline (connectors/index.ts) already replays a
// signal's callCount/errorCount as individual upserts, so nothing is lost by
// keeping this 1:1.
//
// This module never touches Firestore or Firebase Auth data or APIs —
// out of scope per firebase.md §Scope. It only reads the httpRequest /
// resource fields off a Cloud Logging LogEntry.

import type { ObservedSignal } from '../types.js'
import { requestLogSignal } from '../gcp-request-logs.js'
import { isFirebaseResourceType, type FirebaseResourceType, type LogEntry } from './logging-api.js'

// The provider-vocabulary identity this connector's signals carry through
// the shared pipeline (targetKind/targetName, per types.ts's ObservedSignal
// doc comment: "the provider's own vocabulary"). Packed into a single string
// because ObservedSignal.targetName is a plain string field; unpacked only by
// this connector's own resolveTarget (resolve.ts), never surfaced to the
// graph. `\x00` is used as a separator since it cannot appear in an HTTP
// method token, a GCP resource name, or a URL path.
const FIELD_SEP = '\x00'

export interface FirebaseTargetIdentity {
  resourceName: string
  method: string
  path: string
}

export function packFirebaseTargetName(identity: FirebaseTargetIdentity): string {
  return [identity.resourceName, identity.method, identity.path].join(FIELD_SEP)
}

export function parseFirebaseTargetName(targetName: string): FirebaseTargetIdentity | null {
  // Split on the first two separators only — a path (always the last field)
  // may itself carry no separator characters in practice, but splitting
  // greedily here rather than on every occurrence keeps this correct even if
  // it ever did.
  const firstSep = targetName.indexOf(FIELD_SEP)
  if (firstSep === -1) return null
  const resourceName = targetName.slice(0, firstSep)
  const rest = targetName.slice(firstSep + 1)
  const secondSep = rest.indexOf(FIELD_SEP)
  if (secondSep === -1) return null
  const method = rest.slice(0, secondSep)
  const path = rest.slice(secondSep + 1)
  if (!resourceName || !method || !path) return null
  return { resourceName, method, path }
}

// The resource-identity label Google's own monitored-resource schema carries
// per type (confirmed at
// https://cloud.google.com/logging/docs/api/v2/resource-list):
//   cloud_function      -> labels.function_name
//   cloud_run_revision   -> labels.service_name
//   firebase_domain      -> labels.site_name
function resourceNameFor(
  type: FirebaseResourceType,
  labels: Record<string, string> | undefined,
): string | null {
  if (!labels) return null
  switch (type) {
    case 'cloud_function':
      return labels['function_name'] ?? null
    case 'cloud_run_revision':
      return labels['service_name'] ?? null
    case 'firebase_domain':
      return labels['site_name'] ?? null
  }
}

// Maps one Cloud Logging LogEntry to one ObservedSignal. Returns null for an
// entry this connector can't honestly attribute — an unrecognised resource
// type (filter should already exclude these, but never trust the filter
// alone), a resource with no identity label, or an httpRequest missing the
// method/path a signal needs. Nothing here is guessed or fabricated.
export function mapLogEntryToSignal(entry: LogEntry | null | undefined): ObservedSignal | null {
  return requestLogSignal(entry, (resource) => {
    if (!isFirebaseResourceType(resource.type)) return null
    const resourceName = resourceNameFor(resource.type, resource.labels)
    if (!resourceName) return null
    return {
      targetKind: resource.type,
      targetName: (method, path) => packFirebaseTargetName({ resourceName, method, path }),
    }
  })
}

export function mapLogEntriesToSignals(entries: LogEntry[]): ObservedSignal[] {
  const out: ObservedSignal[] = []
  for (const entry of entries) {
    const signal = mapLogEntryToSignal(entry)
    if (signal) out.push(signal)
  }
  return out
}
