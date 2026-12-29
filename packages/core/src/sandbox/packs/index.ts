import { CLICKUP_PACK } from './clickup.js'
import { GOOGLE_PACK } from './google.js'
import { GOOGLE_SHEETS_PACK } from './google-sheets.js'
import { SLACK_PACK } from './slack.js'
import { STRIPE_PACK } from './stripe.js'
import { TWILIO_PACK } from './twilio.js'
import { packLabel, packRef, type VendorPack } from './types.js'

export { packLabel, packRef, type VendorPack } from './types.js'

/**
 * Every vendor answer pack NEAT ships (sandbox-qa.md section 10, ADR-313 R3). Their hosts don't
 * overlap and no two of their fixtures tie, so which pack answers a request never depends on order.
 */
export const VENDOR_PACKS: readonly VendorPack[] = [GOOGLE_PACK, GOOGLE_SHEETS_PACK, SLACK_PACK, STRIPE_PACK, TWILIO_PACK, CLICKUP_PACK]

/** How a verdict names the pack a stub-log row carries (`google-sheets@1`): `NEAT's Google Sheets pack v1`. */
export function packLabelOf(ref: string, packs: readonly VendorPack[] = VENDOR_PACKS): string {
  const p = packs.find((x) => packRef(x) === ref)
  if (p) return packLabel(p)
  const at = ref.lastIndexOf('@')
  return at > 0 ? `NEAT's ${ref.slice(0, at)} pack v${ref.slice(at + 1)}` : `NEAT's ${ref} pack`
}

/** Pack references named for a reader, sorted and joined: `NEAT's Google pack v1 and NEAT's Google Sheets pack v1`. */
export function describePacks(refs: Iterable<string>, packs: readonly VendorPack[] = VENDOR_PACKS): string {
  const labels = [...new Set([...refs].map((r) => packLabelOf(r, packs)))].sort()
  if (labels.length <= 1) return labels[0] ?? ''
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`
}
