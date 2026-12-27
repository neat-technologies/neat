// HubSpot read client: the fetch half of this connector's poll() (docs/connectors/hubspot.md).
// The poll path stays read-only (connectors.md section 2): every call here is a GET,
// through the shared junction (timeout, retry, per-portal rate limit). Writes never go
// through this file; they go through connectors/write.ts and hubspot/write.ts.
//
// Endpoints (developers.hubspot.com, read 2026-12-06 and 2026-12-08):
//   GET /crm-object-schemas/v3/schemas            custom object types
//   GET /crm/v3/properties/{objectType}           an object type's properties
//   GET /crm/v3/objects/{objectType}?limit=&properties=   a bounded record sample
//   GET /automation/v4/flows?limit=&after=        workflows, `workflows.all.read` (or `automation`) only
//   GET /crm/v3/objects/{objectType}/{id}?properties=     one record's current values,
//                                                 the base of a write's replay (ADR-303)

import { bearerAuthHeader, junctionFetch } from '../junction.js'
import { unreadWarning } from '../status.js'
import type { HubspotBaseReader } from './replay.js'
import {
  DEFAULT_HUBSPOT_API_URL,
  DEFAULT_HUBSPOT_MAX_SAMPLED_PROPERTIES,
  DEFAULT_HUBSPOT_MAX_WORKFLOW_PAGES,
  DEFAULT_HUBSPOT_RECORD_SAMPLE,
  HUBSPOT_WORKFLOW_READ_SCOPES,
  HUBSPOT_PROVIDER,
  HUBSPOT_STANDARD_OBJECT_TYPES,
  type HubspotConnectorConfig,
  type HubspotCredentials,
  type HubspotFlow,
  type HubspotList,
  type HubspotObjectRead,
  type HubspotPortalRead,
  type HubspotProperty,
  type HubspotRecord,
  type HubspotSchema,
} from './types.js'

// A status that means "this token can't see that": the scope wasn't granted, or the
// portal's tier doesn't have the object. Not an error for the poll as a whole.
function isNotVisible(status: number): boolean {
  return status === 403 || status === 404
}

class HubspotReadError extends Error {
  constructor(
    readonly status: number,
    what: string,
  ) {
    super(`hubspot ${what} answered HTTP ${status}`)
  }
}

interface ReadContext {
  config: HubspotConnectorConfig
  credentials: HubspotCredentials
  fetchImpl?: typeof fetch
  // What HubSpot refused (403), by name, for the poll's warning (connectors.md §8). A 404 isn't added: the portal
  // doesn't have it.
  refused?: Set<string>
}

function noteRefused(ctx: ReadContext, err: HubspotReadError, what: string): void {
  // A custom type is named with the portal's id, so it goes by its kind.
  if (err.status === 403) ctx.refused?.add(/^[a-z_ ]+$/.test(what) ? what.replace(/_/g, ' ') : 'custom objects')
}

// The activity types have no scope of their own (contacts covers them), and payments' is named differently.
const NO_OWN_SCOPE: ReadonlySet<string> = new Set(['calls', 'emails', 'meetings', 'notes', 'tasks', 'communications', 'postal_mail'])

/** True when the grant's scopes are known and leave this object type out: that's the grant, not a refusal. */
function knownLeftOut(ctx: ReadContext, objectType: string): boolean {
  const { scopes } = ctx.credentials
  if (!scopes || NO_OWN_SCOPE.has(objectType)) return false
  const name = /^(p\d+_|\d+-\d+$)/.test(objectType) ? 'custom' : objectType === 'payments' ? 'commercepayments' : objectType
  return (
    !scopes.includes(`crm.objects.${name}.read`) &&
    !scopes.includes(`crm.schemas.${name}.read`) &&
    !(name === 'products' && scopes.includes('e-commerce'))
  )
}

/** A poll that HubSpot refused everything it tried, and that read nothing. */
export class HubspotRefusedError extends Error {}

async function getJson<T>(ctx: ReadContext, path: string, what: string): Promise<T> {
  const base = (ctx.config.apiUrl ?? DEFAULT_HUBSPOT_API_URL).replace(/\/+$/, '')
  const res = await junctionFetch(
    `${base}${path}`,
    { method: 'GET', headers: { ...bearerAuthHeader(ctx.credentials.token), accept: 'application/json' } },
    { provider: HUBSPOT_PROVIDER, accountKey: ctx.config.portalId, ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}) },
  )
  if (!res.ok) throw new HubspotReadError(res.status, what)
  return (await res.json()) as T
}

// An object type in the URL path: a standard name, a custom `p<portal>_<name>`, or an
// `0-1` / `2-123` type id. Anything else is refused before it reaches a URL.
const OBJECT_TYPE_PATTERN = /^[A-Za-z0-9_-]+$/

function objectPath(objectType: string): string {
  if (!OBJECT_TYPE_PATTERN.test(objectType)) throw new Error('hubspot: object type is not a plain name')
  return encodeURIComponent(objectType)
}

// Optional on a grant, and only some portals have custom objects, so a grant known to leave it out isn't a refusal.
const CUSTOM_SCHEMA_SCOPE = 'crm.schemas.custom.read'

export async function fetchHubspotCustomSchemas(ctx: ReadContext): Promise<HubspotSchema[]> {
  try {
    const body = await getJson<HubspotList<HubspotSchema>>(ctx, '/crm-object-schemas/v3/schemas', 'schemas')
    return (body.results ?? []).filter((s) => !s.archived)
  } catch (err) {
    // No custom-object scope: the portal has standard objects only, as far as we can see.
    if (err instanceof HubspotReadError && isNotVisible(err.status)) {
      const { scopes } = ctx.credentials
      if (!scopes || scopes.includes(CUSTOM_SCHEMA_SCOPE)) noteRefused(ctx, err, 'custom objects')
      return []
    }
    throw err
  }
}

export async function fetchHubspotProperties(ctx: ReadContext, objectType: string): Promise<HubspotProperty[] | null> {
  try {
    const body = await getJson<HubspotList<HubspotProperty>>(ctx, `/crm/v3/properties/${objectPath(objectType)}`, 'properties')
    return (body.results ?? []).filter((p) => typeof p?.name === 'string' && p.name.length > 0)
  } catch (err) {
    if (err instanceof HubspotReadError && isNotVisible(err.status)) {
      if (!knownLeftOut(ctx, objectType)) noteRefused(ctx, err, objectType)
      return null
    }
    throw err
  }
}

export async function fetchHubspotRecords(
  ctx: ReadContext,
  objectType: string,
  propertyNames: readonly string[],
  limit: number,
): Promise<HubspotRecord[]> {
  if (limit <= 0) return []
  const params = new URLSearchParams({ limit: String(Math.min(Math.trunc(limit), 100)), archived: 'false' })
  if (propertyNames.length > 0) params.set('properties', propertyNames.join(','))
  try {
    const body = await getJson<HubspotList<HubspotRecord>>(
      ctx,
      `/crm/v3/objects/${objectPath(objectType)}?${params.toString()}`,
      'records',
    )
    return (body.results ?? []).filter((r) => typeof r?.id === 'string')
  } catch (err) {
    if (err instanceof HubspotReadError && isNotVisible(err.status)) {
      if (!knownLeftOut(ctx, objectType)) noteRefused(ctx, err, `${objectType} records`)
      return []
    }
    throw err
  }
}

/**
 * One record's current values for the named properties: the base a write's sandbox
 * replay runs against (ADR-303). Null when the record can't be seen. The values are
 * handed to the replay's stub in memory and never stored.
 */
export async function fetchHubspotRecordProperties(
  ctx: ReadContext,
  objectType: string,
  recordId: string,
  propertyNames: readonly string[],
): Promise<Record<string, string | null> | null> {
  if (!/^[0-9]{1,20}$/.test(recordId)) throw new Error('hubspot: the record id is not a HubSpot id')
  const params = new URLSearchParams({ archived: 'false' })
  if (propertyNames.length > 0) params.set('properties', propertyNames.join(','))
  let body: HubspotRecord
  try {
    body = await getJson<HubspotRecord>(
      ctx,
      `/crm/v3/objects/${objectPath(objectType)}/${encodeURIComponent(recordId)}?${params.toString()}`,
      'record',
    )
  } catch (err) {
    if (err instanceof HubspotReadError && isNotVisible(err.status)) return null
    throw err
  }
  const props = body && typeof body.properties === 'object' && body.properties ? body.properties : {}
  const out: Record<string, string | null> = {}
  for (const name of propertyNames) {
    const value = (props as Record<string, unknown>)[name]
    out[name] = typeof value === 'string' ? value : null
  }
  return out
}

/** The replay's base reader (ADR-303), over the record read above. */
export function hubspotRecordBaseReader(ctx: ReadContext): HubspotBaseReader {
  return ({ objectType, recordId, propertyNames }) => fetchHubspotRecordProperties(ctx, objectType, recordId, propertyNames)
}

/**
 * The portal's workflows, or null when they can't be read. With the granted scopes
 * known (hosted), a grant with neither `workflows.all.read` nor the older `automation`
 * skips the call. Otherwise a 403 or a
 * 404 from the flows endpoint means the same, so the rest of the read still lands.
 */
export async function fetchHubspotWorkflows(ctx: ReadContext): Promise<HubspotFlow[] | null> {
  const scopes = ctx.credentials.scopes
  if (scopes && !HUBSPOT_WORKFLOW_READ_SCOPES.some((s) => scopes.includes(s))) return null
  const maxPages = ctx.config.maxWorkflowPages ?? DEFAULT_HUBSPOT_MAX_WORKFLOW_PAGES
  const flows: HubspotFlow[] = []
  let after: string | undefined
  for (let page = 0; page < maxPages; page++) {
    const params = new URLSearchParams({ limit: '100' })
    if (after) params.set('after', after)
    let body: HubspotList<HubspotFlow>
    try {
      body = await getJson<HubspotList<HubspotFlow>>(ctx, `/automation/v4/flows?${params.toString()}`, 'workflows')
    } catch (err) {
      // 403: the scope isn't granted. 404: the portal's tier has no flows API, or the
      // route moved. Either way the workflows are unread, and the CRM read stands.
      if (err instanceof HubspotReadError && isNotVisible(err.status)) {
        noteRefused(ctx, err, 'workflows')
        return null
      }
      throw err
    }
    for (const f of body.results ?? []) if (f && (typeof f.id === 'string' || typeof f.id === 'number')) flows.push({ ...f, id: String(f.id) })
    after = body.paging?.next?.after
    if (!after) break
  }
  return flows
}

function sampledPropertyNames(properties: readonly HubspotProperty[], max: number): string[] {
  return properties
    .map((p) => p.name)
    .filter((n) => OBJECT_TYPE_PATTERN.test(n))
    .sort()
    .slice(0, Math.max(0, max))
}

/** The status line for what HubSpot refused. */
export function hubspotRefusal(refused: readonly string[]): string {
  return unreadWarning(refused, 'HubSpot answered 403, permission not granted')
}

/** One full read of the portal: object types, their properties, a record sample, workflows. */
export async function readHubspotPortal(
  config: HubspotConnectorConfig,
  credentials: HubspotCredentials,
  now: Date,
  fetchImpl?: typeof fetch,
): Promise<HubspotPortalRead> {
  const refused = new Set<string>()
  const ctx: ReadContext = { config, credentials, refused, ...(fetchImpl ? { fetchImpl } : {}) }
  const sample = config.recordSample ?? DEFAULT_HUBSPOT_RECORD_SAMPLE
  const maxProps = config.maxSampledProperties ?? DEFAULT_HUBSPOT_MAX_SAMPLED_PROPERTIES

  const wanted: Array<{ objectType: string; objectTypeId?: string; label?: string; custom: boolean }> = []
  for (const t of config.objectTypes ?? HUBSPOT_STANDARD_OBJECT_TYPES) wanted.push({ objectType: t, custom: false })
  for (const s of await fetchHubspotCustomSchemas(ctx)) {
    const name = s.fullyQualifiedName ?? s.objectTypeId
    if (!name || !OBJECT_TYPE_PATTERN.test(name)) continue
    wanted.push({
      objectType: name,
      ...(s.objectTypeId ? { objectTypeId: s.objectTypeId } : {}),
      ...(s.labels?.plural ? { label: s.labels.plural } : {}),
      custom: true,
    })
  }

  const objects: HubspotObjectRead[] = []
  const unreadable: string[] = []
  for (const w of wanted) {
    const properties = await fetchHubspotProperties(ctx, w.objectType)
    if (properties === null) {
      unreadable.push(w.objectType)
      continue
    }
    const records = await fetchHubspotRecords(ctx, w.objectType, sampledPropertyNames(properties, maxProps), sample)
    objects.push({ ...w, properties, records })
  }

  const workflows = await fetchHubspotWorkflows(ctx)
  // Refused, and nothing else came back: a failed read, not an empty portal (connectors.md §8).
  if (objects.length === 0 && workflows === null && refused.size > 0) throw new HubspotRefusedError(hubspotRefusal([...refused]))
  return { portalId: config.portalId, objects, unreadable, refused: [...refused], workflows, readAt: now.toISOString() }
}
