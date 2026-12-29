// The Stripe read client (connectors.md §2): GETs only, through the junction. Three reads per poll:
// payment events, undelivered events, and webhook endpoints.

import { bearerAuthHeader, junctionFetch } from '../junction.js'
import type { StripeEvent, StripeWebhookEndpoint } from './types.js'

export const DEFAULT_STRIPE_API_URL = 'https://api.stripe.com'
export const DEFAULT_MAX_PAGES = 5
export const DEFAULT_MAX_LOOKBACK_MS = 24 * 60 * 60 * 1000
export const DEFAULT_PENDING_GRACE_MS = 60 * 60 * 1000
const PAGE_SIZE = 100

interface StripeList<T> {
  data?: T[]
  has_more?: boolean
}

async function getList<T extends { id: string }>(
  apiKey: string,
  url: URL,
  maxPages: number,
  fetchImpl?: typeof fetch,
): Promise<T[]> {
  const out: T[] = []
  let after: string | undefined
  for (let page = 0; page < maxPages; page++) {
    const u = new URL(url)
    u.searchParams.set('limit', String(PAGE_SIZE))
    if (after) u.searchParams.set('starting_after', after)
    const res = await junctionFetch(u, { headers: { ...bearerAuthHeader(apiKey), 'Stripe-Version': '2024-06-20' } }, {
      provider: 'stripe',
      accountKey: 'stripe',
      ...(fetchImpl ? { fetchImpl } : {}),
    })
    if (!res.ok) {
      // The status only: a Stripe error body can echo the request.
      throw new Error(`stripe: ${u.pathname} answered ${res.status}`)
    }
    const body = (await res.json()) as StripeList<T>
    const rows = Array.isArray(body.data) ? body.data.filter((r) => r && typeof r.id === 'string') : []
    out.push(...rows)
    if (!body.has_more || rows.length === 0) break
    after = rows[rows.length - 1]!.id
  }
  return out
}

export function fetchPaymentEvents(
  apiKey: string,
  apiUrl: string,
  types: readonly string[],
  sinceSec: number,
  maxPages: number,
  fetchImpl?: typeof fetch,
): Promise<StripeEvent[]> {
  const u = new URL('/v1/events', apiUrl)
  types.forEach((t, i) => u.searchParams.set(`types[${i}]`, t))
  u.searchParams.set('created[gt]', String(sinceSec))
  return getList<StripeEvent>(apiKey, u, maxPages, fetchImpl)
}

/** Events some webhook endpoint hasn't acknowledged: still retrying, or given up on (`delivery_success=false`). */
export function fetchUndeliveredEvents(
  apiKey: string,
  apiUrl: string,
  sinceSec: number,
  beforeSec: number,
  maxPages: number,
  fetchImpl?: typeof fetch,
): Promise<StripeEvent[]> {
  const u = new URL('/v1/events', apiUrl)
  u.searchParams.set('delivery_success', 'false')
  u.searchParams.set('created[gt]', String(sinceSec))
  u.searchParams.set('created[lt]', String(beforeSec))
  return getList<StripeEvent>(apiKey, u, maxPages, fetchImpl)
}

export function fetchWebhookEndpoints(apiKey: string, apiUrl: string, fetchImpl?: typeof fetch): Promise<StripeWebhookEndpoint[]> {
  return getList<StripeWebhookEndpoint>(apiKey, new URL('/v1/webhook_endpoints', apiUrl), 1, fetchImpl)
}
