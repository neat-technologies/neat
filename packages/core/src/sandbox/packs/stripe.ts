import type { VendorPack } from './types.js'

// Stripe's API: customers, charges, coupons and the balance, the calls the n8n Stripe node makes
// in common use. Shapes from Stripe's public reference, https://docs.stripe.com/api (customers,
// charges, coupons, balance). Test-mode objects (`livemode: false`) with made-up ids. A list
// answers `has_more: false`, so a paged read stops after one page.

const CUSTOMER = {
  id: 'cus_NeatStandIn0001',
  object: 'customer',
  balance: 0,
  created: 1700000000,
  currency: 'usd',
  default_source: null,
  delinquent: false,
  description: null,
  email: 'customer@example.com',
  invoice_prefix: 'NEAT0001',
  livemode: false,
  metadata: {},
  name: 'Example Customer',
  phone: null,
  preferred_locales: [],
  shipping: null,
  tax_exempt: 'none',
}
const CHARGE = {
  id: 'ch_NeatStandIn0001',
  object: 'charge',
  amount: 1000,
  amount_captured: 1000,
  amount_refunded: 0,
  balance_transaction: 'txn_NeatStandIn0001',
  captured: true,
  created: 1700000000,
  currency: 'usd',
  customer: CUSTOMER.id,
  description: null,
  livemode: false,
  metadata: {},
  paid: true,
  refunded: false,
  status: 'succeeded',
}
const COUPON = {
  id: 'NEATSTANDIN',
  object: 'coupon',
  amount_off: null,
  created: 1700000000,
  currency: null,
  duration: 'once',
  livemode: false,
  metadata: {},
  name: null,
  percent_off: 10,
  times_redeemed: 0,
  valid: true,
}
const list = (url: string, data: unknown[]) => ({ object: 'list', url, has_more: false, data })
const at = (method: string, path: string, body: unknown) => ({ host: 'api.stripe.com', method, path, status: 200, body })

export const STRIPE_PACK: VendorPack = {
  name: 'stripe',
  vendor: 'Stripe',
  version: 1,
  nodes: ['n8n-nodes-base.stripe'],
  fixtures: [
    at('POST', '/v1/customers', CUSTOMER),
    at('GET', '/v1/customers', list('/v1/customers', [CUSTOMER])),
    at('GET', '/v1/customers/{customer}', CUSTOMER),
    at('POST', '/v1/customers/{customer}', CUSTOMER),
    at('DELETE', '/v1/customers/{customer}', { id: CUSTOMER.id, object: 'customer', deleted: true }),
    at('POST', '/v1/charges', CHARGE),
    at('GET', '/v1/charges', list('/v1/charges', [CHARGE])),
    at('GET', '/v1/charges/{charge}', CHARGE),
    at('POST', '/v1/charges/{charge}', CHARGE),
    at('POST', '/v1/coupons', COUPON),
    at('GET', '/v1/coupons', list('/v1/coupons', [COUPON])),
    at('GET', '/v1/balance', {
      object: 'balance',
      available: [{ amount: 0, currency: 'usd', source_types: { card: 0 } }],
      livemode: false,
      pending: [{ amount: 0, currency: 'usd', source_types: { card: 0 } }],
    }),
  ],
}
