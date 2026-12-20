// The Stripe connector (connectors.md §10, neat#2243): a read-only pull of payment failures and
// undelivered webhooks through a restricted key, test or live. poll() reads (client.ts) and maps
// (map.ts); resolve.ts lands each signal; the shared pipeline writes it (ADR-030).

import type { NeatGraph } from '../../graph.js'
import type { ConnectorContext, ObservedConnector, ObservedSignal } from '../types.js'
import type { ResolveConnectorTarget } from '../index.js'
import { boundedSinceIso } from '../eas/index.js'
import {
  DEFAULT_MAX_LOOKBACK_MS,
  DEFAULT_MAX_PAGES,
  DEFAULT_PENDING_GRACE_MS,
  DEFAULT_STRIPE_API_URL,
  fetchPaymentEvents,
  fetchUndeliveredEvents,
  fetchWebhookEndpoints,
} from './client.js'
import { mapStripe, webhookPaths } from './map.js'
import { callingService, createStripeResolveTarget } from './resolve.js'
import { PAYMENT_EVENT_TYPES, readStripeCredentials, type StripeConnectorConfig } from './types.js'

export * from './client.js'
export * from './map.js'
export * from './resolve.js'
export * from './types.js'

export class StripeConnector implements ObservedConnector {
  readonly provider = 'stripe'

  constructor(
    private readonly config: StripeConnectorConfig,
    private readonly fetchImpl?: typeof fetch,
    // The service that serves the account's webhook paths, read from the graph (resolve.ts).
    private readonly callingService?: (webhookPaths: string[]) => string | null,
  ) {}

  async poll(ctx: ConnectorContext): Promise<ObservedSignal[]> {
    const { apiKey, mode } = readStripeCredentials(ctx.credentials)
    const apiUrl = this.config.apiUrl ?? DEFAULT_STRIPE_API_URL
    const maxPages = this.config.maxPages ?? DEFAULT_MAX_PAGES
    const now = ctx.until ? new Date(ctx.until) : new Date()
    const sinceSec = Math.floor(Date.parse(boundedSinceIso(ctx.since, now, this.config.maxLookbackMs ?? DEFAULT_MAX_LOOKBACK_MS)) / 1000)
    const graceSec = Math.floor((this.config.pendingGraceMs ?? DEFAULT_PENDING_GRACE_MS) / 1000)
    const nowSec = Math.floor(now.getTime() / 1000)

    const [payments, endpoints] = await Promise.all([
      fetchPaymentEvents(apiKey, apiUrl, PAYMENT_EVENT_TYPES, sinceSec, maxPages, this.fetchImpl),
      fetchWebhookEndpoints(apiKey, apiUrl, this.fetchImpl),
    ])
    // Undelivered events older than the grace window, over the lookback: a backlog stays visible
    // across polls until Stripe delivers it or gives up.
    const lookbackSec = nowSec - Math.floor((this.config.maxLookbackMs ?? DEFAULT_MAX_LOOKBACK_MS) / 1000)
    const undelivered = await fetchUndeliveredEvents(apiKey, apiUrl, lookbackSec, nowSec - graceSec, maxPages, this.fetchImpl)

    // The calling service is chosen once, here, so every signal and incident carries the one the resolver lands on.
    const paths = webhookPaths(endpoints)
    const serviceName = this.callingService?.(paths) ?? this.config.serviceName
    return mapStripe({
      mode,
      ...(serviceName ? { serviceName } : {}),
      payments,
      undelivered,
      endpoints,
    })
  }
}

export function createStripeConnector(
  graph: NeatGraph,
  config: StripeConnectorConfig,
  fetchImpl?: typeof fetch,
): { connector: ObservedConnector; resolveTarget: ResolveConnectorTarget } {
  return {
    connector: new StripeConnector(config, fetchImpl, (paths) => callingService(graph, paths)),
    resolveTarget: createStripeResolveTarget(graph),
  }
}
