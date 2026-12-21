// The Google Play connector (connectors.md §10, neat#2243): one app's halted releases and Android vitals error
// issues, as incidents on the app's service.

import type { NeatGraph } from '../../graph.js'
import { resolveFusedServiceId } from '../../ingest/service.js'
import type { ConnectorContext, ObservedConnector, ObservedSignal } from '../types.js'
import type { ResolveConnectorTarget } from '../index.js'
import { StateOccurrences } from '../occurrence.js'
import { DEFAULT_MAX_LOOKBACK_MS, DEFAULT_PUBLISHER_URL, DEFAULT_REPORTING_URL, fetchErrorIssues, fetchTracks } from './client.js'
import { mapPlay } from './map.js'
import { createPlayResolveTarget, serviceForPackage } from './resolve.js'
import { readPlayCredentials, type PlayConnectorConfig } from './types.js'

export * from './client.js'
export * from './map.js'
export * from './resolve.js'
export * from './types.js'

const MAX_REMEMBERED = 2000

export class PlayConnector implements ObservedConnector {
  readonly provider = 'google-play'
  private readonly written = new Set<string>()
  // A state's run of being seen, so a recurrence gets its own id (occurrence.ts).
  private readonly occurrences = new StateOccurrences('play:release:')
  private warning: string | undefined

  constructor(
    private readonly config: PlayConnectorConfig,
    private readonly graph?: NeatGraph,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  async poll(ctx: ConnectorContext): Promise<ObservedSignal[]> {
    const { accessToken } = readPlayCredentials(ctx.credentials)
    const now = ctx.until ? new Date(ctx.until) : new Date()
    const pkg = this.config.packageName
    // Releases and vitals are read apart: a releases read the service account's Play Console permissions refuse must
    // not take vitals with it. Vitals failing fails the poll; releases failing is the status's warning.
    const [tracksRead, issuesRead] = await Promise.allSettled([
      fetchTracks(accessToken, this.config.publisherUrl ?? DEFAULT_PUBLISHER_URL, pkg, this.fetchImpl),
      fetchErrorIssues(accessToken, this.config.reportingUrl ?? DEFAULT_REPORTING_URL, pkg, this.fetchImpl),
    ])
    if (issuesRead.status === 'rejected') throw issuesRead.reason
    const issues = issuesRead.value
    const tracks = tracksRead.status === 'fulfilled' ? tracksRead.value : []
    this.warning = tracksRead.status === 'rejected' ? `releases not read: ${(tracksRead.reason as Error).message}` : undefined
    // The service is chosen here, once, so each incident's service is the one it lands under.
    const byPackage = this.graph ? serviceForPackage(this.graph, pkg) : null
    const fallback = this.config.serviceName && this.graph?.hasNode(resolveFusedServiceId(this.graph, this.config.serviceName, 'unknown')) ? this.config.serviceName : null
    const service = byPackage ?? fallback
    if (!service) return []
    const signals = mapPlay({
      service,
      packageName: pkg,
      tracks,
      issues,
      lookbackFloorIso: new Date(now.getTime() - (this.config.maxLookbackMs ?? DEFAULT_MAX_LOOKBACK_MS)).toISOString(),
      nowIso: now.toISOString(),
    })
    this.occurrences.stamp(signals, now.toISOString())
    // A state that cleared is forgotten, so it is written again if it comes back (rejected again, halted again).
    const standing = new Set(signals.map((s) => s.incident!.id).filter((id) => id.startsWith('play:release:')))
    for (const id of [...this.written]) if (id.startsWith('play:release:') && !standing.has(id)) this.written.delete(id)
    const fresh = signals.filter((s) => !this.written.has(s.incident!.id))
    for (const s of fresh) this.written.add(s.incident!.id)
    if (this.written.size > MAX_REMEMBERED) this.written.clear()
    return fresh
  }

  pollWarning(): string | undefined {
    return this.warning
  }
}

export function createPlayConnector(
  graph: NeatGraph,
  config: PlayConnectorConfig,
  fetchImpl?: typeof fetch,
): { connector: ObservedConnector; resolveTarget: ResolveConnectorTarget } {
  return { connector: new PlayConnector(config, graph, fetchImpl), resolveTarget: createPlayResolveTarget(graph) }
}
