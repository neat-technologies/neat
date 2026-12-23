// Cloud Logging `entries.list` — the raw fetch half of the Firebase connector
// (docs/connectors/firebase.md, ADR-128). This file owns the credentials and the
// filter; the wire shape and the HTTP call are ../gcp-request-logs.ts. Mapping a
// `LogEntry` to an `ObservedSignal` lives in map.ts, and target resolution lives
// in resolve.ts, the same fetch/map/resolve split every other provider module
// keeps (connectors.md §Authority).
//
// Every field name below was confirmed live against Google's own docs rather
// than recalled from training data (per this connector's build instructions):
//   - request/response envelope + endpoint:
//     https://cloud.google.com/logging/docs/reference/v2/rest/v2/entries/list
//   - LogEntry + HttpRequest field names:
//     https://cloud.google.com/logging/docs/reference/v2/rest/v2/LogEntry
//   - monitored-resource labels for cloud_function / cloud_run_revision /
//     firebase_domain:
//     https://cloud.google.com/logging/docs/api/v2/resource-list
// Anything not directly confirmed by those pages is called out inline as
// unconfirmed rather than asserted as fact.

import { fetchLogEntries, type LogEntry } from '../gcp-request-logs.js'

export {
  DEFAULT_LOOKBACK_MS,
  type EntriesListRequest,
  type EntriesListResponse,
  type HttpRequest,
  type LogEntry,
  type MonitoredResource,
} from '../gcp-request-logs.js'

// ── credentials ──────────────────────────────────────────────────────────

// `ConnectorContext.credentials` is opaque at the shared-scaffold layer
// (types.ts) — this is the Firebase-specific shape it must carry. Per
// docs/connectors/firebase.md §Surfaces used, both the local and hosted
// profile use the same narrow grant (`roles/monitoring.viewer`,
// `roles/logging.viewer`, `roles/cloudfunctions.viewer`,
// `roles/firebasehosting.viewer`) — there's no Fork-A-style split here the
// way Supabase's `pg_stat_statements` gap forced. Minting `accessToken` (a
// service-account or ADC-derived OAuth token scoped to those roles) is a
// profile-specific broker/config concern (connectors.md §3) outside this
// connector's job — `poll()` only ever consumes an already-minted token, the
// same way Railway's connector consumes an already-minted
// `Project-Access-Token` rather than performing its own auth handshake.
export interface FirebaseCredentials {
  projectId: string
  accessToken: string
}

export function readFirebaseCredentials(raw: Record<string, unknown>): FirebaseCredentials {
  const projectId = raw['projectId']
  const accessToken = raw['accessToken']
  if (typeof projectId !== 'string' || projectId.length === 0) {
    throw new Error('firebase connector: credentials.projectId must be a non-empty string')
  }
  if (typeof accessToken !== 'string' || accessToken.length === 0) {
    throw new Error('firebase connector: credentials.accessToken must be a non-empty string')
  }
  return { projectId, accessToken }
}

// ── resource types ───────────────────────────────────────────────────────

// The three monitored-resource types this connector polls (firebase.md
// §Surfaces used). 2nd-gen Cloud Functions can surface under either
// `cloud_function` or `cloud_run_revision` depending on how Google's own
// logging pipeline attributes the request — both are polled so neither shape
// is missed.
export type FirebaseResourceType = 'cloud_function' | 'cloud_run_revision' | 'firebase_domain'

const RESOURCE_TYPES: readonly FirebaseResourceType[] = [
  'cloud_function',
  'cloud_run_revision',
  'firebase_domain',
]

export function isFirebaseResourceType(value: string): value is FirebaseResourceType {
  return (RESOURCE_TYPES as readonly string[]).includes(value)
}

// ── filter construction ──────────────────────────────────────────────────

// Cloud Logging query-language operators confirmed against
// https://cloud.google.com/logging/docs/view/logging-query-language:
//   - `resource.type = ("a" OR "b")` for a multi-value match
//   - `httpRequest:*` as the field-exists test
//   - `timestamp >= "<RFC3339>"` for a lower bound
// Joined with explicit `AND` rather than relying on the query language's
// documented (but not directly re-confirmed here) implicit-AND-per-line
// behaviour.
export function buildEntriesFilter(
  sinceIso: string,
  resourceTypes: readonly FirebaseResourceType[] = RESOURCE_TYPES,
): string {
  return [
    `resource.type = (${resourceTypes.map((t) => `"${t}"`).join(' OR ')})`,
    'httpRequest:*',
    `timestamp >= "${sinceIso}"`,
  ].join(' AND ')
}

export async function fetchHttpRequestLogEntries(
  creds: FirebaseCredentials,
  sinceIso: string,
  resourceTypes?: readonly FirebaseResourceType[],
): Promise<LogEntry[]> {
  return fetchLogEntries('firebase', creds, buildEntriesFilter(sinceIso, resourceTypes))
}
