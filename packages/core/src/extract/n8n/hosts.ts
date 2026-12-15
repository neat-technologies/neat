import type { N8nStep } from '@neat.is/types'
import { canonicalizeTemplate } from '../../identity/route.js'

// Where an n8n step calls out, and where a webhook trigger listens (static-extraction.md,
// "n8n workflow extraction", ADR-293). Pure: the producer turns these into edges.

/**
 * The curated vendor-host table: an n8n node type to the API hosts it calls. Closed: a type
 * not listed has no host, and no host is ever derived from a type name. Read from the node
 * sources in n8nio/n8n:3.4.4 (each node's request base URL); the Google nodes also refresh
 * their OAuth token at oauth2.googleapis.com (GoogleOAuth2Api's token URL).
 */
export const N8N_VENDOR_HOSTS: Readonly<Record<string, readonly string[]>> = {
  'n8n-nodes-base.googleSheets': ['sheets.googleapis.com', 'www.googleapis.com', 'oauth2.googleapis.com'],
  'n8n-nodes-base.gmail': ['www.googleapis.com', 'oauth2.googleapis.com'],
  'n8n-nodes-base.twilio': ['api.twilio.com'],
  'n8n-nodes-base.slack': ['slack.com'],
  'n8n-nodes-base.stripe': ['api.stripe.com'],
  'n8n-nodes-base.clickUp': ['api.clickup.com'],
  'n8n-nodes-base.hubspot': ['api.hubapi.com'],
}

const HTTP_REQUEST = 'n8n-nodes-base.httpRequest'
const WEBHOOK = 'n8n-nodes-base.webhook'
const HOSTNAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/

export type StepHosts = { hosts: string[] } | { unknown: 'expression' | 'no-url' } | null

/**
 * The host of a URL parameter, when it is literal up to the host. n8n marks an expression
 * with a leading `=`; text before the first `{{` counts as literal, and only a scheme and a
 * whole host there give a host (host grain, nothing finer). Anything else is unknown.
 */
export function literalHost(url: string): string | 'expression' {
  const raw = url.startsWith('=') ? url.slice(1) : url
  const cut = raw.indexOf('{{')
  const literal = cut === -1 ? raw : raw.slice(0, cut)
  const m = /^https?:\/\/([^/:?#\s]+)([/:?#]|$)/i.exec(literal.trim())
  if (!m) return 'expression'
  // A host that runs into the expression (`https://api.{{ $env.x }}`) isn't whole.
  if (m[2] === '' && cut !== -1) return 'expression'
  const host = m[1]!.toLowerCase()
  return HOSTNAME.test(host) ? host : 'expression'
}

/** The hosts a step calls: an HTTP Request's literal host, or the vendor table's. Null when the step doesn't call out. */
export function stepHosts(step: N8nStep): StepHosts {
  const vendor = N8N_VENDOR_HOSTS[step.type]
  if (vendor) return { hosts: [...vendor] }
  if (step.type !== HTTP_REQUEST) return null
  const url = step.parameters?.url
  if (url === undefined || url === '') return { unknown: 'no-url' }
  const host = literalHost(url)
  return host === 'expression' ? { unknown: 'expression' } : { hosts: [host] }
}

// An id-shaped path segment: a UUID, 16+ hex, or 20+ base64url characters mixing letters and
// digits. n8n's default webhook path is a random UUID and is the endpoint's only guard, so it
// never enters a route template (static-extraction.md, n8n): it becomes `:token`.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function isTokenSegment(seg: string): boolean {
  if (UUID.test(seg) || /^[0-9a-f]{16,}$/i.test(seg)) return true
  return /^[A-Za-z0-9_-]{20,}$/.test(seg) && /[0-9]/.test(seg) && /[A-Za-z]/.test(seg)
}

/** A webhook trigger's route: its method (GET by default) and `/webhook/<path>`, when the path is literal, with id-shaped segments as `:token`. */
export function webhookRoute(step: N8nStep): { method: string; template: string } | null {
  if (step.type !== WEBHOOK) return null
  const p = step.parameters?.path
  if (p === undefined || p === '' || p.startsWith('=') || p.includes('{{')) return null
  const method = (step.parameters?.httpMethod ?? 'GET').toUpperCase()
  if (!/^[A-Z]+$/.test(method)) return null
  const segments = p.replace(/^\/+/, '').split('/').map((seg) => (isTokenSegment(seg) ? ':token' : seg))
  return { method, template: canonicalizeTemplate(`/webhook/${segments.join('/')}`) }
}
