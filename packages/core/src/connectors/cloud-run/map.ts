// LogEntry -> ObservedSignal mapping (docs/connectors/cloud-run.md, ADR-165).
// One signal per request-log entry — no aggregation — so each concrete request
// stays traceable back to the raw log line it came from; the shared pipeline
// (connectors/index.ts) already replays a signal's callCount/errorCount as
// individual upserts, so nothing is lost by keeping this 1:1.

import type { ObservedSignal } from '../types.js'
import { requestLogSignal, type LogEntry } from '../gcp-request-logs.js'
import { CLOUD_RUN_TARGET_KIND, packCloudRunTargetName } from './types.js'

// Only the Cloud Run request-log resource. The filter (client.ts) already pins
// `resource.type = "cloud_run_revision"`, but the mapper never trusts the
// filter alone — a shape drift or a hand-supplied fixture entry of another
// resource type drops honestly rather than being mis-attributed.
const CLOUD_RUN_RESOURCE_TYPE = 'cloud_run_revision'

// Maps one Cloud Logging LogEntry to one ObservedSignal. Returns null for an
// entry this connector can't honestly attribute — a non-Cloud-Run resource, a
// resource with no `service_name` label, or an httpRequest missing the
// method/path a signal needs. Nothing here is guessed or fabricated.
export function mapLogEntryToSignal(entry: LogEntry | null | undefined): ObservedSignal | null {
  return requestLogSignal(entry, (resource) => {
    if (resource.type !== CLOUD_RUN_RESOURCE_TYPE) return null
    const serviceName = resource.labels?.['service_name']
    if (typeof serviceName !== 'string' || serviceName.length === 0) return null
    return {
      targetKind: CLOUD_RUN_TARGET_KIND,
      targetName: (method, path) => packCloudRunTargetName({ serviceName, method, path }),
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
