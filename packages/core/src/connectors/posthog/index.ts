// The PostHog connector (connectors.md §10, neat#2243): the project's `$exception` events, read through the query
// API with a `query:read` personal API key, as incidents on the file their stack names.

import type { NeatGraph } from '../../graph.js'
import { resolveFusedServiceId } from '../../ingest/service.js'
import type { ConnectorContext, ObservedConnector, ObservedSignal } from '../types.js'
import type { ResolveConnectorTarget } from '../index.js'
import { boundedSinceIso } from '../eas/index.js'
import { DEFAULT_MAX_ISSUES, DEFAULT_MAX_LOOKBACK_MS, DEFAULT_OVERLAP_MS, fetchExceptions } from './client.js'
import { fileIndex, landException } from './land.js'
import { mapExceptions, type Landing } from './map.js'
import { createPosthogResolveTarget } from './resolve.js'
import { readPosthogCredentials, type PosthogConnectorConfig } from './types.js'

export * from './client.js'
export * from './land.js'
export * from './map.js'
export * from './resolve.js'
export * from './types.js'

/** How many incident ids a connector remembers having written. */
const MAX_REMEMBERED = 2000

export class PosthogConnector implements ObservedConnector {
  readonly provider = 'posthog'
  // Each incident id names one occurrence: written once, across restarts too (connectors.md §10).
  readonly incidentsOnce = true
  private readonly written = new Set<string>()

  constructor(
    private readonly config: PosthogConnectorConfig,
    private readonly graph?: NeatGraph,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  async poll(ctx: ConnectorContext): Promise<ObservedSignal[]> {
    const { apiKey } = readPosthogCredentials(ctx.credentials)
    const now = ctx.until ? new Date(ctx.until) : new Date()
    const bounded = boundedSinceIso(ctx.since, now, this.config.maxLookbackMs ?? DEFAULT_MAX_LOOKBACK_MS)
    // Reach back past the last poll: a phone sends events late, stamped with when they happened.
    const sinceIso = new Date(Date.parse(bounded) - (ctx.since ? (this.config.overlapMs ?? DEFAULT_OVERLAP_MS) : 0)).toISOString()
    const exceptions = await fetchExceptions(apiKey, this.config, sinceIso, now.toISOString(), this.config.maxIssues ?? DEFAULT_MAX_ISSUES, this.fetchImpl)

    // Landing is decided here, once, from the graph, so the incident's service is the one it lands under.
    const index = this.graph ? fileIndex(this.graph) : new Map<string, string[]>()
    const fallback = this.config.serviceName
    const land = (ex: Parameters<typeof landException>[1]): Landing | null => {
      const hit = landException(index, ex)
      if (hit) return hit
      if (fallback && this.graph?.hasNode(resolveFusedServiceId(this.graph, fallback, 'unknown'))) return { service: fallback }
      return null
    }
    // The overlap reads an issue's newest event again until a newer one comes; write each incident once per process.
    const fresh = mapExceptions(exceptions, land).filter((s) => !this.written.has(s.incident!.id))
    for (const s of fresh) this.written.add(s.incident!.id)
    if (this.written.size > MAX_REMEMBERED) this.written.clear()
    return fresh
  }
}

export function createPosthogConnector(
  graph: NeatGraph,
  config: PosthogConnectorConfig,
  fetchImpl?: typeof fetch,
): { connector: ObservedConnector; resolveTarget: ResolveConnectorTarget } {
  return { connector: new PosthogConnector(config, graph, fetchImpl), resolveTarget: createPosthogResolveTarget(graph) }
}
