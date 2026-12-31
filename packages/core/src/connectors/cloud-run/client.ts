// Cloud Logging `entries.list` — the fetch half of the Cloud Run connector
// (docs/connectors/cloud-run.md, ADR-165). This file owns the filter; the wire
// shape and the HTTP call are ../gcp-request-logs.ts. Mapping a `LogEntry` to an
// `ObservedSignal` lives in map.ts, and target resolution in resolve.ts, the same
// fetch/map/resolve split every other provider module keeps (connectors.md
// §Authority). Passive and ambient only (connectors.md §2): one read-only query,
// never a mutation, never a synthetic request.
//
// Every field name below was confirmed live against Google's own docs rather
// than recalled from training data (ADR-165 §Context, ADR-150/152 discipline):
//   - request/response envelope + endpoint:
//     https://cloud.google.com/logging/docs/reference/v2/rest/v2/entries/list
//   - LogEntry + HttpRequest field names:
//     https://cloud.google.com/logging/docs/reference/v2/rest/v2/LogEntry
//   - cloud_run_revision monitored-resource labels:
//     https://cloud.google.com/logging/docs/api/v2/resource-list
//   - the request log name (run.googleapis.com%2Frequests) + auto-emission:
//     https://cloud.google.com/run/docs/logging

import { fetchLogEntries, type LogEntry } from '../gcp-request-logs.js'
import type { CloudRunCredentials } from './types.js'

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

// The Cloud Run request log's own name (confirmed at cloud.google.com/run/docs/
// logging): `projects/<id>/logs/run.googleapis.com%2Frequests`. The `/` inside
// the log id is URL-encoded `%2F`, and the Logging query-language filter carries
// that encoded form. Pinning the log name is what separates this connector from
// Firebase's broader `cloud_run_revision` sweep — it reads exactly Cloud Run's
// own request record, never an app's stdout/stderr on the same resource.
export function cloudRunRequestLogName(projectId: string): string {
  return `projects/${projectId}/logs/run.googleapis.com%2Frequests`
}

// Cloud Logging query-language operators confirmed against
// https://cloud.google.com/logging/docs/view/logging-query-language:
//   - `logName = "..."` pins the request log
//   - `resource.type = "..."` pins the monitored resource
//   - `httpRequest.requestMethod != ""` requires a request (an httpRequest that
//     actually carries a method), rather than any entry on the resource
//   - `timestamp >= "<RFC3339>"` for the watermark lower bound
// Joined with explicit `AND`.
export function buildCloudRunEntriesFilter(projectId: string, sinceIso: string): string {
  return [
    `logName = "${cloudRunRequestLogName(projectId)}"`,
    `resource.type = "${CLOUD_RUN_RESOURCE_TYPE}"`,
    'httpRequest.requestMethod != ""',
    `timestamp >= "${sinceIso}"`,
  ].join(' AND ')
}

const CLOUD_RUN_RESOURCE_TYPE = 'cloud_run_revision'

export async function fetchCloudRunRequestLogEntries(
  creds: CloudRunCredentials,
  sinceIso: string,
  apiUrl?: string,
): Promise<LogEntry[]> {
  return fetchLogEntries('cloud-run', creds, buildCloudRunEntriesFilter(creds.projectId, sinceIso), apiUrl)
}
