// HubSpot connector types (ADR-295 decisions 6 to 11, docs/connectors/hubspot.md).
//
// The connector reads a portal's CRM at column grain: every object type the token can
// see (standard and custom), its properties, a small bounded sample of records, and,
// when a workflow read scope is granted, the portal's workflows. Record values are
// stored only after the full scrub (scrub.ts). Writes go through the gated seam
// (connectors/write.ts), limited to contacts, companies, deals and tickets.

export const HUBSPOT_PROVIDER = 'hubspot'
export const DEFAULT_HUBSPOT_API_URL = 'https://api.hubapi.com'

// The InfraNode kinds the connector lands on (identity.md: `infra:<kind>:<name>`).
// An object type's name is `<portalId>/<objectType>`, the portal's is `<portalId>`, so
// two connected portals never share a node.
export const HUBSPOT_OBJECT_KIND = 'hubspot-object'
export const HUBSPOT_PORTAL_KIND = 'hubspot-portal'

// Signal target kinds, the provider's own vocabulary (connectors/types.ts).
export const HUBSPOT_OBJECT_TARGET_KIND = 'hubspot-object'
export const HUBSPOT_PORTAL_TARGET_KIND = 'hubspot-portal'

// The standard CRM object types read by default. Deniz ruled the read is "All CRM
// objects" (ADR-295 decision 7): this list plus every custom object the schemas
// endpoint returns. A type the token can't read (its scope wasn't granted, or the
// portal's tier lacks it) answers 403 or 404 and is listed as unreadable, never an
// error for the whole poll.
export const HUBSPOT_STANDARD_OBJECT_TYPES: readonly string[] = [
  'contacts',
  'companies',
  'deals',
  'tickets',
  'products',
  'line_items',
  'quotes',
  'leads',
  'calls',
  'emails',
  'meetings',
  'notes',
  'tasks',
  'communications',
  'postal_mail',
  'invoices',
  'orders',
  'carts',
  'discounts',
  'fees',
  'taxes',
  'payments',
  'subscriptions',
  'appointments',
  'courses',
  'listings',
  'services',
  'feedback_submissions',
]

// The only object types a write may change (Deniz, 2026-12-07, ADR-295 decision 11:
// HubSpot write scopes are contacts, companies, deals and tickets).
export const HUBSPOT_WRITE_OBJECT_TYPES: readonly string[] = ['contacts', 'companies', 'deals', 'tickets']

// The OAuth scopes that let the connector read workflows; any one is enough. Optional:
// a customer can untick it. HubSpot retired `automation` for new apps in favour of the
// granular `workflows.all.read` (its granular-scopes migration maps one to the other);
// `automation` stays for grants made before the rename.
export const HUBSPOT_WORKFLOW_READ_SCOPES: readonly string[] = ['workflows.all.read', 'automation']

export const DEFAULT_HUBSPOT_RECORD_SAMPLE = 5
// The most properties asked for on one record read. The list rides in the query
// string, so it is bounded; a type with more properties samples the first ones by name.
export const DEFAULT_HUBSPOT_MAX_SAMPLED_PROPERTIES = 100
export const DEFAULT_HUBSPOT_MAX_WORKFLOW_PAGES = 10
// A portal's schema changes slowly and a full read costs two calls per object type,
// so the connector reads at most this often and returns nothing in between.
export const DEFAULT_HUBSPOT_READ_EVERY_MS = 15 * 60 * 1000

export interface HubspotConnectorConfig {
  // The portal (hub id). Hosted: the connection's `projectRef`.
  portalId: string
  apiUrl?: string
  // Override the standard object types read. Custom objects are always added.
  objectTypes?: string[]
  // How many recent records to sample per object type. 0 reads no record values.
  recordSample?: number
  maxSampledProperties?: number
  maxWorkflowPages?: number
  readEveryMs?: number
}

export interface HubspotCredentials {
  token: string
  // The scopes the portal granted, when known (hosted delivers them). Absent for a
  // local private-app token: then a 403 from the workflows endpoint is read as the
  // workflow read scope (`workflows.all.read`, or the older `automation`) being absent.
  scopes?: string[]
}

export function readHubspotCredentials(raw: Record<string, unknown>): HubspotCredentials {
  const token = raw.token ?? raw.accessToken
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('hubspot: credentials need a token')
  }
  const scopes = Array.isArray(raw.scopes) ? raw.scopes.filter((s): s is string => typeof s === 'string') : undefined
  return { token, ...(scopes ? { scopes } : {}) }
}

// ── HubSpot API response shapes (only the fields the connector reads) ──────────

export interface HubspotPaging {
  next?: { after?: string }
}

export interface HubspotPropertyOption {
  label?: string
  value?: string
  hidden?: boolean
}

export interface HubspotProperty {
  name: string
  label?: string
  type?: string
  fieldType?: string
  description?: string
  groupName?: string
  options?: HubspotPropertyOption[]
  calculated?: boolean
  hidden?: boolean
  hubspotDefined?: boolean
  modificationMetadata?: { readOnlyValue?: boolean }
}

export interface HubspotSchema {
  objectTypeId?: string
  name?: string
  fullyQualifiedName?: string
  labels?: { singular?: string; plural?: string }
  archived?: boolean
}

export interface HubspotRecord {
  id: string
  properties?: Record<string, string | null>
  createdAt?: string
  updatedAt?: string
  archived?: boolean
}

export interface HubspotFlow {
  id: string
  name?: string
  isEnabled?: boolean
  flowType?: string
  type?: string
  objectTypeId?: string
  revisionId?: string
  createdAt?: string
  updatedAt?: string
}

export interface HubspotList<T> {
  results?: T[]
  paging?: HubspotPaging
}

// One object type as the client read it.
export interface HubspotObjectRead {
  objectType: string
  objectTypeId?: string
  label?: string
  custom: boolean
  properties: HubspotProperty[]
  records: HubspotRecord[]
}

export interface HubspotPortalRead {
  portalId: string
  objects: HubspotObjectRead[]
  // Object types the token couldn't read (403/404), by name.
  unreadable: string[]
  // What HubSpot refused outright (403), in plain words, for the poll's warning (connectors.md §8).
  refused: string[]
  // Null when no workflow read scope is granted, so workflows weren't read.
  workflows: HubspotFlow[] | null
  readAt: string
}
