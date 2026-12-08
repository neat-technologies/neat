// HubSpot mapping: one portal read into ObservedSignals (docs/connectors/hubspot.md).
//
// Each object type becomes one spec signal for its `hubspot-object` InfraNode: the
// properties as OBSERVED columns (column grain, ADR-157's attribute shape) and an
// `observedSpec` holding each property's metadata and a small scrubbed record sample.
// The portal becomes one spec signal for its `hubspot-portal` InfraNode, listing the
// object types it read, the ones it couldn't, and its workflows when the `automation`
// scope is granted. No signal mints an edge: callCount is 0.
//
// Everything stored is built here and passes the full scrub (scrub.ts) last, so no
// string leaves this module unscrubbed.

import type { ObservedSignal } from '../types.js'
import { scrubHubspotRecordValue, scrubHubspotStored, scrubHubspotString } from './scrub.js'
import {
  HUBSPOT_OBJECT_TARGET_KIND,
  HUBSPOT_PORTAL_TARGET_KIND,
  type HubspotFlow,
  type HubspotObjectRead,
  type HubspotPortalRead,
  type HubspotProperty,
} from './types.js'

// Bounds on what one node stores, so a portal with a huge picklist or a long
// description can't bloat the graph.
const MAX_OPTIONS = 50
const MAX_TEXT = 500

// The standard objects' type ids, so a workflow's `objectTypeId` names the object.
const STANDARD_TYPE_IDS: Record<string, string> = {
  '0-1': 'contacts',
  '0-2': 'companies',
  '0-3': 'deals',
  '0-5': 'tickets',
  '0-7': 'products',
  '0-8': 'line_items',
  '0-14': 'quotes',
}

function clip(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text
}

function propertySpec(p: HubspotProperty): Record<string, unknown> {
  const options = (p.options ?? []).slice(0, MAX_OPTIONS).map((o) => ({
    ...(o.label !== undefined ? { label: o.label } : {}),
    ...(o.value !== undefined ? { value: o.value } : {}),
    ...(o.hidden ? { hidden: true } : {}),
  }))
  return {
    name: p.name,
    ...(p.label !== undefined ? { label: p.label } : {}),
    ...(p.type !== undefined ? { type: p.type } : {}),
    ...(p.fieldType !== undefined ? { fieldType: p.fieldType } : {}),
    ...(p.groupName !== undefined ? { groupName: p.groupName } : {}),
    ...(p.description ? { description: clip(p.description) } : {}),
    ...(p.calculated ? { calculated: true } : {}),
    ...(p.hidden ? { hidden: true } : {}),
    ...(p.hubspotDefined ? { hubspotDefined: true } : {}),
    ...(p.modificationMetadata?.readOnlyValue ? { readOnly: true } : {}),
    ...(options.length > 0 ? { options } : {}),
  }
}

function objectSignal(portalId: string, o: HubspotObjectRead, readAt: string): ObservedSignal {
  const byName = new Map(o.properties.map((p) => [p.name, p]))
  const records = o.records.map((r) => {
    const values: Record<string, string | null> = {}
    for (const [name, value] of Object.entries(r.properties ?? {})) {
      values[name] = scrubHubspotRecordValue(name, value, byName.get(name))
    }
    return {
      id: r.id,
      ...(r.createdAt ? { createdAt: r.createdAt } : {}),
      ...(r.updatedAt ? { updatedAt: r.updatedAt } : {}),
      properties: values,
    }
  })
  const spec = scrubHubspotStored({
    portalId,
    objectType: o.objectType,
    ...(o.objectTypeId ? { objectTypeId: o.objectTypeId } : {}),
    ...(o.label ? { label: o.label } : {}),
    custom: o.custom,
    properties: [...o.properties].sort((a, b) => a.name.localeCompare(b.name)).map(propertySpec),
    records,
    readAt,
  })
  return {
    targetKind: HUBSPOT_OBJECT_TARGET_KIND,
    targetName: `${portalId}/${o.objectType}`,
    callCount: 0,
    errorCount: 0,
    lastObservedIso: readAt,
    columns: o.properties.map((p) => scrubHubspotString(p.name)),
    infraSpec: { spec },
  }
}

function workflowSpec(f: HubspotFlow, customTypeIds: Map<string, string>): Record<string, unknown> {
  const objectType = f.objectTypeId ? (STANDARD_TYPE_IDS[f.objectTypeId] ?? customTypeIds.get(f.objectTypeId)) : undefined
  return {
    id: f.id,
    ...(f.name !== undefined ? { name: clip(f.name) } : {}),
    ...(typeof f.isEnabled === 'boolean' ? { isEnabled: f.isEnabled } : {}),
    ...(f.flowType !== undefined ? { flowType: f.flowType } : {}),
    ...(f.type !== undefined ? { type: f.type } : {}),
    ...(f.objectTypeId !== undefined ? { objectTypeId: f.objectTypeId } : {}),
    ...(objectType ? { objectType } : {}),
    ...(f.revisionId !== undefined ? { revisionId: String(f.revisionId) } : {}),
    ...(f.createdAt ? { createdAt: f.createdAt } : {}),
    ...(f.updatedAt ? { updatedAt: f.updatedAt } : {}),
  }
}

function portalSignal(read: HubspotPortalRead): ObservedSignal {
  const customTypeIds = new Map<string, string>()
  for (const o of read.objects) if (o.custom && o.objectTypeId) customTypeIds.set(o.objectTypeId, o.objectType)
  const spec = scrubHubspotStored({
    portalId: read.portalId,
    objectTypes: read.objects.map((o) => o.objectType).sort(),
    unreadable: [...read.unreadable].sort(),
    // `automation` is optional (Deniz, ADR-295 decision 11). Without it the workflows
    // are unread, which is said here rather than shown as an empty list.
    workflowsRead: read.workflows !== null,
    ...(read.workflows !== null
      ? { workflows: read.workflows.map((f) => workflowSpec(f, customTypeIds)).sort((a, b) => String(a.id).localeCompare(String(b.id))) }
      : {}),
    readAt: read.readAt,
  })
  return {
    targetKind: HUBSPOT_PORTAL_TARGET_KIND,
    targetName: read.portalId,
    callCount: 0,
    errorCount: 0,
    lastObservedIso: read.readAt,
    infraSpec: { spec },
  }
}

/** The signals one portal read produces: the portal, then one per readable object type. */
export function mapHubspotPortalToSignals(read: HubspotPortalRead): ObservedSignal[] {
  return [portalSignal(read), ...read.objects.map((o) => objectSignal(read.portalId, o, read.readAt))]
}
