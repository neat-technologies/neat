// Stripe connector types (connectors.md §10, neat#2243). A read-only pull of the account's
// payment failures and undelivered webhooks, through a restricted key.

/** The connector's one credential: a restricted key, test or live. Its prefix names the mode. */
export interface StripeCredentials {
  apiKey: string
  mode: 'test' | 'live'
}

export function readStripeCredentials(raw: Record<string, unknown>): StripeCredentials {
  const apiKey = raw['apiKey']
  if (typeof apiKey !== 'string' || apiKey.length === 0) {
    throw new Error('stripe connector: credentials.apiKey (a restricted key) must be a non-empty string')
  }
  // A restricted key only: a secret key (sk_) can move money. Test keys belong to non-production
  // environments and live keys to production; the connection's binding enforces which (connections.md).
  if (apiKey.startsWith('rk_test_')) return { apiKey, mode: 'test' }
  if (apiKey.startsWith('rk_live_')) return { apiKey, mode: 'live' }
  throw new Error('stripe connector: only a restricted key (rk_test_... or rk_live_...) is accepted')
}

export interface StripeConnectorConfig {
  // The NEAT service that calls Stripe, when it can't be read from the graph (the service that
  // serves the account's webhook route). Hosted passes the project's service name.
  serviceName?: string
  apiUrl?: string
  maxLookbackMs?: number
  maxPages?: number
  // How old an undelivered event must be before it counts: Stripe retries for days, and a
  // delivery in flight is not a failure.
  pendingGraceMs?: number
}

/** The fields of a Stripe Event this connector reads. */
export interface StripeEvent {
  id: string
  type: string
  created: number
  livemode?: boolean
  pending_webhooks?: number
  data?: { object?: Record<string, unknown> }
}

export interface StripeWebhookEndpoint {
  id: string
  url: string
  status?: string
  enabled_events?: string[]
}

export const STRIPE_PAYMENTS_KIND = 'stripe-payments'
export const STRIPE_WEBHOOK_KIND = 'stripe-webhook'
export const STRIPE_ACCOUNT_KIND = 'stripe-account'

/** The payment event types read. A failed charge counts only when no PaymentIntent owns it. */
export const PAYMENT_EVENT_TYPES = ['payment_intent.succeeded', 'payment_intent.payment_failed', 'charge.failed'] as const

/**
 * Stripe's own error types (`last_payment_error.type`) that are the integration's fault: a request the
 * code built wrong, or one Stripe couldn't process. `card_error` is the customer's (a decline) and is
 * counted, never an incident.
 */
export const INTEGRATION_ERROR_TYPES = new Set(['invalid_request_error', 'api_error', 'idempotency_error'])

/** A packed target: what resolve.ts needs, carried on the signal's targetName as JSON. */
export interface StripeTarget {
  mode: 'test' | 'live'
  serviceName?: string
  // The account's enabled webhook endpoint paths: the route owner is the service that calls Stripe.
  webhookPaths: string[]
  // Set on a webhook signal: the endpoint's path.
  path?: string
}

export function packStripeTarget(t: StripeTarget): string {
  return JSON.stringify(t)
}

export function parseStripeTarget(name: string): StripeTarget | null {
  try {
    const t = JSON.parse(name) as Partial<StripeTarget>
    if (t.mode !== 'test' && t.mode !== 'live') return null
    if (!Array.isArray(t.webhookPaths) || !t.webhookPaths.every((p) => typeof p === 'string')) return null
    return {
      mode: t.mode,
      webhookPaths: t.webhookPaths,
      ...(typeof t.serviceName === 'string' && t.serviceName ? { serviceName: t.serviceName } : {}),
      ...(typeof t.path === 'string' ? { path: t.path } : {}),
    }
  } catch {
    return null
  }
}
