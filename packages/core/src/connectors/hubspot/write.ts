// The HubSpot writer (ADR-295, connectors.md section 11). It reaches HubSpot only
// through the transport connectors/write.ts hands it, after a gate pass for this exact
// request: it holds no credential, imports no junction or HTTP client, and never calls
// fetch itself (contracts.test.ts holds every connectors/<provider>/write*.ts to that).
//
// One operation, `update-record`: set properties on one record of contacts, companies,
// deals or tickets, the only write scopes Deniz allowed (2026-12-07, ADR-295 decision
// 11). Anything else is refused before a request is built. HubSpot writes are refused at
// the gate until the n8n sandbox replay exists (gate.ts), so on main this writer only
// ever runs in tests that hand the seam a passing gate on purpose.

import type { ConnectorWriter, ConnectorWriteRequest } from '../write.js'
import { hubspotObjectNodeId } from './resolve.js'
import { DEFAULT_HUBSPOT_API_URL, HUBSPOT_PROVIDER, HUBSPOT_WRITE_OBJECT_TYPES } from './types.js'

export const HUBSPOT_UPDATE_RECORD = 'update-record'

export type HubspotPropertyValue = string | number | boolean | null

export interface HubspotRecordUpdatePayload {
  objectType: string
  recordId: string
  properties: Record<string, HubspotPropertyValue>
}

const RECORD_ID = /^[0-9]{1,20}$/
const PROPERTY_NAME = /^[A-Za-z0-9_]{1,100}$/
const MAX_PROPERTIES = 100

/** Why a record update can't be written, or null when its shape is allowed. */
export function hubspotUpdateRefusal(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return 'the payload is not a record update'
  const p = payload as Partial<HubspotRecordUpdatePayload>
  if (typeof p.objectType !== 'string' || !HUBSPOT_WRITE_OBJECT_TYPES.includes(p.objectType)) {
    return `HubSpot writes are limited to ${HUBSPOT_WRITE_OBJECT_TYPES.join(', ')}`
  }
  if (typeof p.recordId !== 'string' || !RECORD_ID.test(p.recordId)) return 'the record id is not a HubSpot id'
  if (!p.properties || typeof p.properties !== 'object' || Array.isArray(p.properties)) return 'no properties to set'
  const entries = Object.entries(p.properties)
  if (entries.length === 0) return 'no properties to set'
  if (entries.length > MAX_PROPERTIES) return `more than ${MAX_PROPERTIES} properties in one write`
  for (const [name, value] of entries) {
    if (!PROPERTY_NAME.test(name)) return 'a property name is not a plain HubSpot name'
    if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) return `property ${name} has a value HubSpot can't take`
  }
  return null
}

export interface HubspotRecordUpdateInput {
  connectorId: string
  portalId: string
  objectType: string
  recordId: string
  properties: Record<string, HubspotPropertyValue>
  // The graph nodes the write changes. Defaults to the object type's node.
  nodes?: string[]
}

/**
 * Build the write request for one record update. Throws on a shape the writer would
 * refuse, so a bad proposal never reaches the gate. The target and summary name the
 * record and the property names, never a value: they go in the write log.
 */
export function hubspotRecordUpdate(input: HubspotRecordUpdateInput): ConnectorWriteRequest {
  const payload: HubspotRecordUpdatePayload = {
    objectType: input.objectType,
    recordId: input.recordId,
    properties: { ...input.properties },
  }
  const refusal = hubspotUpdateRefusal(payload)
  if (refusal) throw new Error(`hubspot: ${refusal}`)
  if (!/^[0-9]{1,20}$/.test(input.portalId)) throw new Error('hubspot: the portal id is not a HubSpot id')
  const names = Object.keys(payload.properties).sort()
  return {
    provider: HUBSPOT_PROVIDER,
    connectorId: input.connectorId,
    operation: HUBSPOT_UPDATE_RECORD,
    target: `hubspot:${input.portalId}:${input.objectType}:${input.recordId}`,
    summary: `Set ${names.length === 1 ? 'property' : 'properties'} ${names.join(', ')} on ${input.objectType} ${input.recordId}`,
    payload,
    nodes: input.nodes ?? [hubspotObjectNodeId(input.portalId, input.objectType)],
  }
}

export interface HubspotWriterOptions {
  apiUrl?: string
}

/** The writer the seam hands a transport to. Checks the request again before it sends. */
export function createHubspotWriter(options: HubspotWriterOptions = {}): ConnectorWriter {
  const base = (options.apiUrl ?? DEFAULT_HUBSPOT_API_URL).replace(/\/+$/, '')
  return {
    provider: HUBSPOT_PROVIDER,
    async send(request: ConnectorWriteRequest, transport) {
      if (request.operation !== HUBSPOT_UPDATE_RECORD) throw new Error(`hubspot: no writer for ${request.operation}`)
      const refusal = hubspotUpdateRefusal(request.payload)
      if (refusal) throw new Error(`hubspot: ${refusal}`)
      const payload = request.payload as HubspotRecordUpdatePayload
      const res = await transport(
        `${base}/crm/v3/objects/${encodeURIComponent(payload.objectType)}/${encodeURIComponent(payload.recordId)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ properties: payload.properties }),
        },
      )
      if (!res.ok) throw new Error(`hubspot answered ${res.status}`)
    },
  }
}
