// Stripe events -> ObservedSignals (connectors.md §10, neat#2243). Three outputs from one read:
// - one counted signal for the account's payments (service -> stripe-account), errors = the
//   integration's own faults;
// - one incident per payment the integration broke (`invalid_request_error`, `api_error`,
//   `idempotency_error`); a decline (`card_error`) is the customer's and is counted only;
// - one incident per webhook endpoint with undelivered events, on the route that receives it.

import type { SpanAttributes } from '@neat.is/types'
import { redactSecretValues } from '../../credential-scrub.js'
import type { ObservedSignal } from '../types.js'
import {
  INTEGRATION_ERROR_TYPES,
  STRIPE_PAYMENTS_KIND,
  STRIPE_WEBHOOK_KIND,
  packStripeTarget,
  type StripeEvent,
  type StripeWebhookEndpoint,
} from './types.js'

const iso = (sec: number): string => new Date(sec * 1000).toISOString()
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)

/** The path a webhook endpoint posts to, or null for a URL that doesn't parse. */
export function endpointPath(url: string): string | null {
  try {
    return new URL(url).pathname || '/'
  } catch {
    return null
  }
}

/** A payment event's failure, classified. Null for a success, or a charge a PaymentIntent already reports. */
export function paymentFailure(event: StripeEvent): { integration: boolean; type?: string; code?: string; message?: string; docUrl?: string; objectId?: string } | null | 'success' {
  const obj = event.data?.object ?? {}
  if (event.type === 'payment_intent.succeeded') return 'success'
  if (event.type === 'payment_intent.payment_failed') {
    const err = (obj['last_payment_error'] ?? {}) as Record<string, unknown>
    const type = str(err['type'])
    return {
      integration: type !== undefined && INTEGRATION_ERROR_TYPES.has(type),
      ...(type ? { type } : {}),
      ...(str(err['code']) ? { code: str(err['code'])! } : {}),
      ...(str(err['message']) ? { message: str(err['message'])! } : {}),
      ...(str(err['doc_url']) ? { docUrl: str(err['doc_url'])! } : {}),
      ...(str(obj['id']) ? { objectId: str(obj['id'])! } : {}),
    }
  }
  if (event.type === 'charge.failed') {
    // A PaymentIntent's charge is already counted through payment_intent.payment_failed.
    if (str(obj['payment_intent'])) return null
    const outcome = (obj['outcome'] ?? {}) as Record<string, unknown>
    // `invalid` is Stripe saying the request was malformed; issuer declines and blocks are the customer's.
    const integration = outcome['type'] === 'invalid'
    return {
      integration,
      ...(str(outcome['type']) ? { type: `charge:${str(outcome['type'])}` } : {}),
      ...(str(obj['failure_code']) ? { code: str(obj['failure_code'])! } : {}),
      ...(str(obj['failure_message']) ? { message: str(obj['failure_message'])! } : {}),
      ...(str(obj['id']) ? { objectId: str(obj['id'])! } : {}),
    }
  }
  return null
}

export interface StripeMapInput {
  mode: 'test' | 'live'
  serviceName?: string
  payments: StripeEvent[]
  undelivered: StripeEvent[]
  endpoints: StripeWebhookEndpoint[]
}

/** Every endpoint subscribed to an event type (or to everything), enabled or not: a disabled endpoint's backlog is its own. */
function subscribers(endpoints: StripeWebhookEndpoint[], type: string): StripeWebhookEndpoint[] {
  return endpoints.filter((e) => (e.enabled_events ?? []).some((t) => t === '*' || t === type))
}

/** The enabled endpoints' paths: the service serving them is the one that talks to Stripe. */
export function webhookPaths(endpoints: StripeWebhookEndpoint[]): string[] {
  return [...new Set(endpoints.filter((e) => e.status !== 'disabled').map((e) => endpointPath(e.url)).filter((p): p is string => p !== null))].sort()
}

export function mapStripe(input: StripeMapInput): ObservedSignal[] {
  const base = { mode: input.mode, webhookPaths: webhookPaths(input.endpoints), ...(input.serviceName ? { serviceName: input.serviceName } : {}) }
  const service = input.serviceName ?? 'stripe'
  const out: ObservedSignal[] = []

  let calls = 0
  let errors = 0
  let latest = 0
  for (const event of input.payments) {
    const f = paymentFailure(event)
    if (f === null) continue
    calls++
    latest = Math.max(latest, event.created)
    if (f === 'success' || !f.integration) continue
    errors++
    const attributes: SpanAttributes = { 'stripe.eventId': event.id, 'stripe.eventType': event.type, 'stripe.livemode': event.livemode === true }
    if (f.objectId) attributes['stripe.objectId'] = f.objectId
    if (f.type) attributes['stripe.errorType'] = f.type
    if (f.code) attributes['stripe.errorCode'] = f.code
    if (f.docUrl) attributes['stripe.docUrl'] = f.docUrl
    const detail = f.message ? redactSecretValues(f.message) : f.code ?? 'no error detail reported'
    out.push({
      targetKind: STRIPE_PAYMENTS_KIND,
      targetName: packStripeTarget(base),
      callCount: 0,
      errorCount: 0,
      lastObservedIso: iso(event.created),
      incident: {
        id: `stripe:event:${event.id}`,
        timestamp: iso(event.created),
        service,
        errorType: 'stripe-payment-error',
        errorMessage: `Stripe refused a payment request (${f.type ?? 'unknown type'}${f.code ? `, ${f.code}` : ''}): ${detail}`,
        attributes,
      },
    })
  }
  if (calls > 0) {
    out.push({ targetKind: STRIPE_PAYMENTS_KIND, targetName: packStripeTarget(base), callCount: calls, errorCount: errors, lastObservedIso: iso(latest) })
  }

  // Undelivered events, attributed to an endpoint only when exactly one would receive that type.
  const byEndpoint = new Map<string, { endpoint: StripeWebhookEndpoint; events: StripeEvent[] }>()
  for (const event of input.undelivered) {
    // Attributed only when exactly one endpoint subscribes and it is enabled: a disabled endpoint's backlog
    // never lands on a healthy one that shares the type.
    const subs = subscribers(input.endpoints, event.type)
    if (subs.length !== 1 || subs[0]!.status === 'disabled') continue
    const e = subs[0]!
    const entry = byEndpoint.get(e.id) ?? { endpoint: e, events: [] }
    entry.events.push(event)
    byEndpoint.set(e.id, entry)
  }
  for (const { endpoint, events } of byEndpoint.values()) {
    const path = endpointPath(endpoint.url)
    if (path === null) continue
    const newest = events.reduce((a, b) => (b.created > a.created ? b : a))
    const types = [...new Set(events.map((e) => e.type))].sort()
    out.push({
      targetKind: STRIPE_WEBHOOK_KIND,
      targetName: packStripeTarget({ ...base, path }),
      callCount: 0,
      errorCount: 0,
      lastObservedIso: iso(newest.created),
      incident: {
        // One per endpoint and newest undelivered event: a later poll with the same backlog collapses onto it.
        id: `stripe:webhook:${endpoint.id}:${newest.id}`,
        timestamp: iso(newest.created),
        service,
        errorType: 'stripe-webhook-undelivered',
        errorMessage: `Stripe could not deliver ${events.length} event${events.length === 1 ? '' : 's'} to POST ${path} (${types.join(', ')})`,
        attributes: {
          'stripe.webhookEndpointId': endpoint.id,
          'stripe.webhookPath': path,
          'stripe.undeliveredCount': events.length,
          'stripe.newestEventId': newest.id,
          'stripe.eventTypes': types.join(','),
        },
      },
    })
  }
  return out
}
