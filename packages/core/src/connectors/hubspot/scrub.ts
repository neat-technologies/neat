// The record scrub for HubSpot (ADR-295 decision 6, connectors.md section 12).
//
// Deniz ruled the connector may store "Scrubbed record values". Every string the
// connector stores passes the full scrub first, in the ruled order:
// redactSecretValues (credentials), then redactEmails, then redactPhoneNumbers. The
// mapping layer (map.ts) builds what it stores only through `scrubHubspotStored`, so a
// value never reaches the graph, the snapshot or a log unscrubbed.
//
// Two field-level rules sit on top, because the value scrub reads shape and a field's
// type says more than its shape (credential-scrub.ts notes an unseparated national
// number is missed, "so a connector also redacts phone-typed fields by name"):
//   - a property HubSpot types as a phone number has its value replaced whole;
//   - a property whose name says it holds a credential has its value replaced whole.

import { REDACTED, redactEmails, redactPhoneNumbers, redactSecretValues } from '../../credential-scrub.js'
import type { HubspotProperty } from './types.js'

export const PHONE_PLACEHOLDER = '[phone]'

// A HubSpot private-app token (`pat-<region>-<uuid>`). The shared value scrub doesn't
// know this format, and it's the one most likely to be pasted into a HubSpot note or
// property, so the credential step here catches it too.
const HUBSPOT_PRIVATE_APP_TOKEN = /\bpat-[a-z]{2}\d-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi

/** The credential step: the shared value scrub, plus HubSpot's own token format. */
function redactCredentials(value: string): string {
  return redactSecretValues(value).replace(HUBSPOT_PRIVATE_APP_TOKEN, REDACTED)
}

/** The full record scrub, in Deniz's order: credentials, emails, phone numbers. Idempotent. */
export function scrubHubspotString(value: string): string {
  return redactPhoneNumbers(redactEmails(redactCredentials(value)))
}

/** Any JSON-shaped value with every string in it, at any depth, through the full scrub. */
export function scrubHubspotStored<T>(value: T): T {
  if (typeof value === 'string') return scrubHubspotString(value) as T
  if (Array.isArray(value)) return value.map((v) => scrubHubspotStored(v)) as T
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[scrubHubspotString(k)] = scrubHubspotStored(v)
    return out as T
  }
  return value
}

const CREDENTIAL_NAME = /(?:^|_)(?:password|passwd|secret|token|api_?key|apikey|credential|credentials|private_?key|access_?key)(?:_|$)/i

function isPhoneProperty(p: HubspotProperty | undefined): boolean {
  return p?.fieldType === 'phonenumber' || p?.type === 'phone_number'
}

/**
 * One record property value as stored: null stays null, a phone-typed or
 * credential-named property is replaced whole, everything else takes the full scrub.
 */
export function scrubHubspotRecordValue(name: string, value: string | null | undefined, property?: HubspotProperty): string | null {
  if (value === null || value === undefined) return null
  if (value.length === 0) return value
  if (isPhoneProperty(property)) return PHONE_PLACEHOLDER
  if (CREDENTIAL_NAME.test(name)) return REDACTED
  return scrubHubspotString(value)
}
