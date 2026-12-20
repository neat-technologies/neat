// The App Store Connect connector (connectors.md §10, neat#2243): one app's refused builds, rejected TestFlight
// reviews and rejected App Store versions, as incidents on the app's service.

import type { NeatGraph } from '../../graph.js'
import { resolveFusedServiceId } from '../../ingest/service.js'
import type { ConnectorContext, ObservedConnector, ObservedSignal } from '../types.js'
import type { ResolveConnectorTarget } from '../index.js'
import { StateOccurrences } from '../occurrence.js'
import { DEFAULT_ASC_API_URL, DEFAULT_MAX_LOOKBACK_MS, fetchBuilds, fetchBundleId, fetchVersions } from './client.js'
import { mapAsc } from './map.js'
import { createAscResolveTarget, serviceForBundleId } from './resolve.js'
import { mintAscToken } from './token.js'
import { readAscCredentials, type AscConnectorConfig } from './types.js'

export * from './client.js'
export * from './map.js'
export * from './resolve.js'
export * from './token.js'
export * from './types.js'

/** How many incident ids a connector remembers having written, so a standing state isn't appended every poll. */
const MAX_REMEMBERED = 2000

export class AscConnector implements ObservedConnector {
  readonly provider = 'app-store-connect'
  private readonly written = new Set<string>()
  // A state's run of being seen, so a recurrence gets its own id (occurrence.ts).
  private readonly occurrences = new StateOccurrences('asc:version:')

  constructor(
    private readonly config: AscConnectorConfig,
    private readonly graph?: NeatGraph,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  async poll(ctx: ConnectorContext): Promise<ObservedSignal[]> {
    const creds = readAscCredentials(ctx.credentials)
    const token = 'accessToken' in creds ? creds.accessToken : mintAscToken(creds)
    const apiUrl = this.config.apiUrl ?? DEFAULT_ASC_API_URL
    const now = ctx.until ? new Date(ctx.until) : new Date()
    const lookbackFloorIso = new Date(now.getTime() - (this.config.maxLookbackMs ?? DEFAULT_MAX_LOOKBACK_MS)).toISOString()

    const [bundleId, { builds, reviews }, versions] = await Promise.all([
      fetchBundleId(token, apiUrl, this.config.appId, this.fetchImpl),
      fetchBuilds(token, apiUrl, this.config.appId, this.fetchImpl),
      fetchVersions(token, apiUrl, this.config.appId, this.fetchImpl),
    ])

    // The service is chosen here, once, so each incident's service is the one it lands under.
    const byBundle = this.graph ? serviceForBundleId(this.graph, bundleId) : null
    const fallback = this.config.serviceName && this.graph?.hasNode(resolveFusedServiceId(this.graph, this.config.serviceName, 'unknown')) ? this.config.serviceName : null
    const service = byBundle ?? fallback
    if (!service) return []

    const signals = mapAsc({ service, ...(bundleId ? { bundleId } : {}), builds, reviews, versions, lookbackFloorIso, nowIso: now.toISOString() })
    // A rejected version stays rejected across polls with no new time; write each incident once per process.
    this.occurrences.stamp(signals, now.toISOString())
    // A state that cleared is forgotten, so it is written again if it comes back (rejected again, halted again).
    const standing = new Set(signals.map((s) => s.incident!.id).filter((id) => id.startsWith('asc:version:')))
    for (const id of [...this.written]) if (id.startsWith('asc:version:') && !standing.has(id)) this.written.delete(id)
    const fresh = signals.filter((s) => !this.written.has(s.incident!.id))
    for (const s of fresh) this.written.add(s.incident!.id)
    if (this.written.size > MAX_REMEMBERED) this.written.clear()
    return fresh
  }
}

export function createAscConnector(
  graph: NeatGraph,
  config: AscConnectorConfig,
  fetchImpl?: typeof fetch,
): { connector: ObservedConnector; resolveTarget: ResolveConnectorTarget } {
  return { connector: new AscConnector(config, graph, fetchImpl), resolveTarget: createAscResolveTarget(graph) }
}
