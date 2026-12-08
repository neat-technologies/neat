// The n8n Cloud connector (ADR-299, connectors.md section 13). poll() lists the
// instance's finished executions since the watermark, unredacted (client.ts), and
// maps them to step-grain signals with every kept value scrubbed (map.ts, scrub.ts).
// resolve.ts fuses them onto the WorkflowNode and step symbols ADR-293's extractor
// built. The shared pipeline (connectors/index.ts) mints the OBSERVED edges and
// incidents; this module never mutates the graph (ADR-030).

import type { NeatGraph } from '../../graph.js'
import type { ResolveConnectorTarget } from '../index.js'
import type { ConnectorContext, ObservedConnector, ObservedSignal } from '../types.js'
import { DEFAULT_N8N_MAX_LOOKBACK_MS, fetchExecutionsSince } from './client.js'
import { mapExecutionsToSignals, type N8nServiceLookup } from './map.js'
import { createN8nResolveTarget, findN8nWorkflow } from './resolve.js'
import { N8N_PROVIDER, readN8nCredentials, type N8nConnectorConfig } from './types.js'

export * from './client.js'
export * from './map.js'
export * from './resolve.js'
export * from './scrub.js'
export * from './stage.js'
export * from './types.js'
export * from './write.js'

/** The watermark, floored at the lookback window. */
export function n8nWindowStart(since: string | undefined, now: Date, maxLookbackMs: number): string {
  const floor = now.getTime() - maxLookbackMs
  const sinceMs = since ? Date.parse(since) : Number.NaN
  return new Date(Number.isFinite(sinceMs) && sinceMs > floor ? sinceMs : floor).toISOString()
}

export class N8nConnector implements ObservedConnector {
  readonly provider = N8N_PROVIDER

  constructor(
    private readonly config: N8nConnectorConfig,
    private readonly serviceOf: N8nServiceLookup = () => undefined,
    // Test seam for the junction's fetch. Production leaves it undefined.
    private readonly fetchImpl?: typeof fetch,
  ) {}

  async poll(ctx: ConnectorContext): Promise<ObservedSignal[]> {
    const { apiKey } = readN8nCredentials(ctx.credentials)
    const sinceIso = n8nWindowStart(ctx.since, new Date(), this.config.maxLookbackMs ?? DEFAULT_N8N_MAX_LOOKBACK_MS)
    const executions = await fetchExecutionsSince(apiKey, this.config, sinceIso, this.fetchImpl)
    return mapExecutionsToSignals(executions, this.serviceOf)
  }
}

/** The connector and its resolver, built together because both read the graph. */
export function createN8nConnector(
  graph: NeatGraph,
  config: N8nConnectorConfig,
  fetchImpl?: typeof fetch,
): { connector: ObservedConnector; resolveTarget: ResolveConnectorTarget } {
  if (typeof config.baseUrl !== 'string' || config.baseUrl.length === 0) {
    throw new Error('n8n connector: options.baseUrl is required')
  }
  const serviceOf: N8nServiceLookup = (workflowId) => findN8nWorkflow(graph, workflowId)?.service
  return {
    connector: new N8nConnector(config, serviceOf, fetchImpl),
    resolveTarget: createN8nResolveTarget(graph),
  }
}
