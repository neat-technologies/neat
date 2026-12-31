// LogEntry -> ObservedSignal mapping (docs/connectors/gcp-lb.md, ADR-218). One
// signal per request-log entry — no aggregation — so each concrete request stays
// traceable back to the raw log line it came from; the shared pipeline
// (connectors/index.ts) already replays a signal's callCount/errorCount as
// individual upserts, so nothing is lost by keeping this 1:1. This mirrors Cloud
// Run's mapper (ADR-165) exactly, differing only in the resource type it accepts
// and the label it keys on.

import type { ObservedSignal } from '../types.js'
import { requestLogSignal, type LogEntry } from '../gcp-request-logs.js'
import { GCP_LB_TARGET_KIND, packGcpLbTargetName } from './types.js'

// Only the external HTTP(S) Load Balancer request-log resource. The filter
// (client.ts) already pins `resource.type = "http_load_balancer"`, but the
// mapper never trusts the filter alone — a shape drift or a hand-supplied
// fixture entry of another resource type drops honestly rather than being
// mis-attributed.
const GCP_LB_RESOURCE_TYPE = 'http_load_balancer'

// Maps one Cloud Logging LogEntry to one ObservedSignal. Returns null for an
// entry this connector can't honestly attribute — a non-LB resource, a resource
// with no `backend_service_name` label (an LB-synthesized response that never
// reached a backend), or an httpRequest missing the method/path a signal needs.
// Nothing here is guessed or fabricated.
export function mapLogEntryToSignal(entry: LogEntry | null | undefined): ObservedSignal | null {
  return requestLogSignal(entry, (resource) => {
    if (resource.type !== GCP_LB_RESOURCE_TYPE) return null
    const backendServiceName = resource.labels?.['backend_service_name']
    if (typeof backendServiceName !== 'string' || backendServiceName.length === 0) return null
    return {
      targetKind: GCP_LB_TARGET_KIND,
      targetName: (method, path) => packGcpLbTargetName({ backendServiceName, method, path }),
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
