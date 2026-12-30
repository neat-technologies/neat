// HubSpot connector (ADR-295, docs/connectors/hubspot.md): a pull provider on the
// connectors plane, plus a gated write path.
//
// Read: every CRM object type the token can see, at column grain (one column per
// property), a small scrubbed record sample per type, and the portal's workflows when
// an optional workflow read scope is granted (`workflows.all.read`, or the older
// `automation`). A full read runs at most every `readEveryMs`, since a portal's schema
// changes slowly; a poll in between returns nothing.
//
// Write: `runHubspotWrite` proposes one record update through the HubSpot gate and the
// shared seam, records the attempt, and returns the write's record. Marking the graph
// is the plane's job (`markConnectorWrite` in connectors/index.ts), since a provider
// module has no mutation authority (connectors.md section 4a, ADR-030). The HubSpot
// gate's `tests` comes only from the n8n sandbox replay (replay.ts, ADR-303); with no
// replay, or with the other three CRM conditions still unruled, the write is refused.

import { createHash } from 'node:crypto'
import type { ResolveConnectorTarget } from '../index.js'
import { bearerAuthHeader } from '../junction.js'
import type { ConnectorContext, ObservedConnector, ObservedSignal } from '../types.js'
import { runGatedConnectorWrite, type ConnectorWriteRecorder, type ConnectorWriteRequest, type ConnectorWriteResult } from '../write.js'
import { HubspotRefusedError, hubspotRefusal, readHubspotPortal } from './client.js'
import { createHubspotWriteGate } from './gate.js'
import type { HubspotReplayDeps } from './replay.js'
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
export * from './replay.js'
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
  // What the last full read was refused. Kept through the polls in between, which read nothing.
  private refused: readonly string[] = []
  // The last full read's failure when HubSpot refused everything, kept until the next read so the status holds it.
  private failure: HubspotRefusedError | null = null
  // A hash of the token that was refused, in memory only: another token (a reconnect, a renewal) is read at once.
  private failedToken: string | null = null

  constructor(
    private readonly config: HubspotConnectorConfig,
    private readonly deps: HubspotConnectorDeps = {},
  ) {}

  async poll(ctx: ConnectorContext): Promise<ObservedSignal[]> {
    const credentials = readHubspotCredentials(ctx.credentials)
    const now = this.deps.now?.() ?? new Date()
    const every = this.config.readEveryMs ?? DEFAULT_HUBSPOT_READ_EVERY_MS
    const token = createHash('sha256').update(credentials.token).digest('hex')
    const renewed = this.failure !== null && token !== this.failedToken
    if (this.lastReadAt !== null && !renewed && now.getTime() - this.lastReadAt < every) {
      if (this.failure) throw this.failure
      return []
    }
    let read
    try {
      read = await readHubspotPortal(this.config, credentials, now, this.deps.fetchImpl)
    } catch (err) {
      // A refusal won't change in a minute: wait out the interval like a good read. Anything else is tried next poll.
      if (err instanceof HubspotRefusedError) {
        this.lastReadAt = now.getTime()
        this.failure = err
        this.failedToken = token
        this.refused = []
      }
      throw err
    }
    this.lastReadAt = now.getTime()
    this.failure = null
    this.failedToken = null
    this.refused = read.refused
    return mapHubspotPortalToSignals(read)
  }

  pollWarning(): string | undefined {
    return this.refused.length > 0 ? hubspotRefusal(this.refused) : undefined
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

export interface RunHubspotWriteInput {
  request: ConnectorWriteRequest
  // The HubSpot access token. Handed to the seam's transport only, never the writer.
  token: string
  portalId: string
  apiUrl?: string
  recorder: ConnectorWriteRecorder
  fetchImpl?: typeof fetch
  // The n8n sandbox replay for `tests` (ADR-303). Without it, `tests` is unknown.
  replay?: HubspotReplayDeps
  // The connection's writes setting on a hosted daemon (connectors.md §3c); absent locally.
  writes?: boolean
}

/**
 * Propose one HubSpot write through the HubSpot gate and, only if it passes, send it.
 * The gate isn't a parameter: a HubSpot write is judged by the HubSpot gate, whose
 * `tests` comes only from the n8n sandbox replay, and whose other CRM conditions aren't
 * ruled yet, so on main every write is refused. The caller hands the returned record
 * to `markConnectorWrite` to mark the graph.
 */
export function runHubspotWrite(input: RunHubspotWriteInput): Promise<ConnectorWriteResult> {
  const apiUrl = input.apiUrl ?? DEFAULT_HUBSPOT_API_URL
  return runGatedConnectorWrite({
    request: input.request,
    gate: createHubspotWriteGate(input.replay ? { replay: input.replay } : {}),
    writer: createHubspotWriter({ apiUrl }),
    authHeaders: bearerAuthHeader(input.token),
    accountKey: input.portalId,
    origin: apiUrl,
    recorder: input.recorder,
    ...(input.writes !== undefined ? { writes: input.writes } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  })
}
