// Cloud Logging `entries.list` — the fetch half of the GCP HTTP(S) Load
// Balancer connector (docs/connectors/gcp-lb.md, ADR-218). This file owns the
// filter; the wire shape and the HTTP call are ../gcp-request-logs.ts. Mapping a
// `LogEntry` to an `ObservedSignal` lives in map.ts, and target resolution in
// resolve.ts, the same fetch/map/resolve split every other provider module keeps
// (connectors.md §Authority). Passive and ambient only (connectors.md §2): one read-only
// query, never a mutation, never a synthetic request.
//
// This is the same Cloud Logging surface the Cloud Run connector (ADR-165)
// reads; only the log name and monitored-resource type differ. Every field name
// below was confirmed live against Google's own docs rather than recalled from
// training data (ADR-218 §Context, ADR-150/152 discipline):
//   - request/response envelope + endpoint:
//     https://cloud.google.com/logging/docs/reference/v2/rest/v2/entries/list
//   - LogEntry + HttpRequest field names:
//     https://cloud.google.com/logging/docs/reference/v2/rest/v2/LogEntry
//   - http_load_balancer monitored-resource labels:
//     https://cloud.google.com/logging/docs/api/v2/resource-list
//   - the external ALB request log (logName ".../logs/requests", resource type
//     http_load_balancer, and httpRequest.protocol NOT populated for it):
//     https://cloud.google.com/load-balancing/docs/https/https-logging-monitoring

import { fetchLogEntries, type LogEntry } from '../gcp-request-logs.js'
import type { GcpLbCredentials } from './types.js'

export {
  DEFAULT_LOOKBACK_MS,
  boundedSinceIso,
  type EntriesListRequest,
  type EntriesListResponse,
  type HttpRequest,
  type LogEntry,
  type MonitoredResource,
} from '../gcp-request-logs.js'

// ── filter construction ──────────────────────────────────────────────────

// The external HTTP(S) Load Balancer request log's own name (confirmed at
// cloud.google.com/load-balancing/docs/https/https-logging-monitoring):
// `projects/<id>/logs/requests`. Unlike Cloud Run's `run.googleapis.com%2Frequests`,
// the LB log id is a plain `requests` with no `/` to URL-encode. Pinning the log
// name + the `http_load_balancer` resource type is what scopes this connector to
// exactly the LB's own request record.
export function gcpLbRequestLogName(projectId: string): string {
  return `projects/${projectId}/logs/requests`
}

// Cloud Logging query-language operators confirmed against
// https://cloud.google.com/logging/docs/view/logging-query-language:
//   - `logName = "..."` pins the request log
//   - `resource.type = "..."` pins the monitored resource (the external ALB)
//   - `httpRequest.requestMethod != ""` requires a request (an httpRequest that
//     actually carries a method), rather than any entry on the resource
//   - `timestamp >= "<RFC3339>"` for the watermark lower bound
// Joined with explicit `AND`.
export function buildGcpLbEntriesFilter(projectId: string, sinceIso: string): string {
  return [
    `logName = "${gcpLbRequestLogName(projectId)}"`,
    `resource.type = "${GCP_LB_RESOURCE_TYPE}"`,
    'httpRequest.requestMethod != ""',
    `timestamp >= "${sinceIso}"`,
  ].join(' AND ')
}

const GCP_LB_RESOURCE_TYPE = 'http_load_balancer'

export async function fetchGcpLbRequestLogEntries(
  creds: GcpLbCredentials,
  sinceIso: string,
  apiUrl?: string,
): Promise<LogEntry[]> {
  return fetchLogEntries('gcp-lb', creds, buildGcpLbEntriesFilter(creds.projectId, sinceIso), apiUrl)
}
