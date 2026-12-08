// HubSpot connector (ADR-295, docs/connectors/hubspot.md): a pull provider on the
// connectors plane, plus a gated write path.
//
// Read: every CRM object type the token can see, at column grain (one column per
// property), a small scrubbed record sample per type, and the portal's workflows when
// the optional `automation` scope is granted. A full read runs at most every
// `readEveryMs`, since a portal's schema changes slowly; a poll in between returns
// nothing.
//
// Write: `runHubspotWrite` proposes one record update through the HubSpot gate and the
// shared seam, records the attempt, and marks the changed nodes when it was written.
// The HubSpot gate refuses every write until the n8n sandbox replay exists (gate.ts).

import type { NeatGraph } from '../../graph.js'
import { markNeatWrite } from '../../ingest/connector-write.js'
import type { ResolveConnectorTarget } from '../index.js'
import { bearerAuthHeader } from '../junction.js'
import type { ConnectorContext, ObservedConnector, ObservedSignal } from '../types.js'
import { runGatedConnectorWrite, type ConnectorWriteRecorder, type ConnectorWriteRequest, type ConnectorWriteResult } from '../write.js'
import { readHubspotPortal } from './client.js'
import { createHubspotWriteGate } from './gate.js'
import { mapHubspotPortalToSignals } from './map.js'
import { createHubspotResolveTarget } from './resolve.js'
import {
  DEFAULT_HUBSPOT_API_URL,
  DEFAULT_HUBSPOT_READ_EVERY_MS,
  readHubspotCredentials,
  type HubspotConnectorConfig,
} from './types.js'
import { createHubspotWriter } from './write.js'

export * from './client.js'
export * from './gate.js'
export * from './map.js'
export * from './resolve.js'
export * from './scrub.js'
export * from './types.js'
export * from './write.js'

export interface HubspotConnectorDeps {
  fetchImpl?: typeof fetch
  now?: () => Date
}

export class HubspotConnector implements ObservedConnector {
  readonly provider = 'hubspot'
  private lastReadAt: number | null = null

  constructor(
    private readonly config: HubspotConnectorConfig,
    private readonly deps: HubspotConnectorDeps = {},
  ) {}

  async poll(ctx: ConnectorContext): Promise<ObservedSignal[]> {
    const credentials = readHubspotCredentials(ctx.credentials)
    const now = this.deps.now?.() ?? new Date()
    const every = this.config.readEveryMs ?? DEFAULT_HUBSPOT_READ_EVERY_MS
    if (this.lastReadAt !== null && now.getTime() - this.lastReadAt < every) return []
    const read = await readHubspotPortal(this.config, credentials, now, this.deps.fetchImpl)
    this.lastReadAt = now.getTime()
    return mapHubspotPortalToSignals(read)
  }
}

export function createHubspotConnector(
  config: HubspotConnectorConfig,
  deps: HubspotConnectorDeps = {},
): { connector: ObservedConnector; resolveTarget: ResolveConnectorTarget } {
  if (!config || typeof config.portalId !== 'string' || !/^[0-9]{1,20}$/.test(config.portalId)) {
    throw new Error('hubspot: options need a numeric portalId')
  }
  return { connector: new HubspotConnector(config, deps), resolveTarget: createHubspotResolveTarget() }
}

/**
 * A recorder that also marks the graph (ADR-295 decision 9): when a record comes back
 * `written`, each node it names gets `neatWrite`, through the ingest primitive.
 */
export function withNeatWriteMark(graph: NeatGraph, recorder: ConnectorWriteRecorder): ConnectorWriteRecorder {
  return async (record) => {
    await recorder(record)
    markNeatWrite(graph, record)
  }
}

export interface RunHubspotWriteInput {
  graph: NeatGraph
  request: ConnectorWriteRequest
  // The HubSpot access token. Handed to the seam's transport only, never the writer.
  token: string
  portalId: string
  apiUrl?: string
  recorder: ConnectorWriteRecorder
  fetchImpl?: typeof fetch
}

/**
 * Propose one HubSpot write through the HubSpot gate and, only if it passes, send it.
 * The gate isn't a parameter: a HubSpot write is judged by the HubSpot gate, which
 * refuses every write until the n8n sandbox replay exists.
 */
export function runHubspotWrite(input: RunHubspotWriteInput): Promise<ConnectorWriteResult> {
  const apiUrl = input.apiUrl ?? DEFAULT_HUBSPOT_API_URL
  return runGatedConnectorWrite({
    request: input.request,
    gate: createHubspotWriteGate(),
    writer: createHubspotWriter({ apiUrl }),
    authHeaders: bearerAuthHeader(input.token),
    accountKey: input.portalId,
    origin: apiUrl,
    recorder: withNeatWriteMark(input.graph, input.recorder),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  })
}
