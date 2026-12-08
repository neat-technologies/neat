// The record scrub for n8n execution values (ADR-295 section 12, ADR-299 decision 6).
// Executions are fetched unredacted, so this is the one place a value from one is
// turned into something stored: credentials first, then emails, then phone numbers,
// then a clip. Nothing from an execution reaches the graph or the incident ledger
// without coming through here.

import { redactEmails, redactPhoneNumbers, redactSecretValues } from '../../credential-scrub.js'

export const N8N_STORED_TEXT_MAX = 1024

/** One stored string: scrubbed in the ruled order, then clipped. */
export function scrubN8nText(value: unknown, max: number = N8N_STORED_TEXT_MAX): string {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
  const scrubbed = redactPhoneNumbers(redactEmails(redactSecretValues(text)))
  return scrubbed.length > max ? `${scrubbed.slice(0, max)}...` : scrubbed
}
