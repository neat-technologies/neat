import type { CrmAccess, GraphEdge, N8nStep, SymbolNode } from '@neat.is/types'
import {
  EdgeType,
  NodeType,
  Provenance,
  confidenceForExtracted,
  extractedEdgeId,
  infraId,
  parseInfraId,
} from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import { declared } from '../declare.js'

// n8n steps that read or write a HubSpot object (ADR-304, static-extraction.md "n8n
// workflow extraction", connectors.md section 15).
//
// The extractor reads a HubSpot step's `resource` and `operation` (or a trigger's
// event names) through a closed table into the step's `crmAccess`. `linkN8nCrmSteps`
// then joins each such step to the HubSpot object node a HubSpot read put in the
// graph: `step ──CALLS──▶ infra:hubspot-object:<portalId>/<objectType>`, EXTRACTED.
// The export never names the portal, so a step resolves only when the graph holds
// exactly one. Nothing here mints a node.

export const HUBSPOT_PLATFORM = 'hubspot'
// The InfraNode kinds the HubSpot connector lands on (connectors/hubspot/types.ts).
// Repeated here so extraction doesn't import a connector.
export const CRM_PORTAL_KIND = 'hubspot-portal'
export const CRM_OBJECT_KIND = 'hubspot-object'

const HUBSPOT_NODE = 'n8n-nodes-base.hubspot'
const HUBSPOT_TRIGGER = 'n8n-nodes-base.hubspotTrigger'

// What a resource is in the CRM's own object types. `engagement`, `contactList`
// and `form` name no object type and stay unknown.
const RESOURCE_OBJECT_TYPE: Record<string, string> = {
  contact: 'contacts',
  company: 'companies',
  deal: 'deals',
  ticket: 'tickets',
}

// Every operation the node offers on those resources at typeVersion 1 to 2.3, read
// from n8n's `nodes/Hubspot/V1` and `V2` descriptions.
const OPERATION_ACCESS: Record<string, 'read' | 'write'> = {
  get: 'read',
  getAll: 'read',
  search: 'read',
  searchByDomain: 'read',
  getRecentlyCreated: 'read',
  getRecentlyModified: 'read',
  getRecentlyCreatedUpdated: 'read',
  create: 'write',
  update: 'write',
  upsert: 'write',
  delete: 'write',
}

// The operations each resource offers, so an operation from another resource
// doesn't pass.
const RESOURCE_OPERATIONS: Record<string, readonly string[]> = {
  contact: ['upsert', 'delete', 'get', 'getAll', 'getRecentlyCreatedUpdated', 'search'],
  company: ['create', 'delete', 'get', 'getAll', 'getRecentlyCreated', 'getRecentlyModified', 'getRecentlyCreatedUpdated', 'searchByDomain', 'update'],
  deal: ['create', 'delete', 'get', 'getAll', 'getRecentlyCreated', 'getRecentlyModified', 'getRecentlyCreatedUpdated', 'search', 'update'],
  ticket: ['create', 'delete', 'get', 'getAll', 'update'],
}

// An export leaves out a parameter equal to its default, and the defaults are the
// node version's own (`Hubspot.node.ts` maps 1 to V1 and 2 to 2.3 to V2).
const RESOURCE_DEFAULT: Record<string, string> = { '1': 'deal', '2': 'contact', '2.1': 'contact', '2.2': 'contact', '2.3': 'contact' }
const OPERATION_DEFAULT: Record<string, string> = { contact: 'upsert', company: 'create', deal: 'create', ticket: 'create' }
// The trigger's one version; an event entry with no name is its default.
const TRIGGER_EVENT_DEFAULT: Record<string, string> = { '1': 'contact.creation' }
const EVENT_OBJECT_TYPE: Record<string, string> = {
  contact: 'contacts',
  company: 'companies',
  deal: 'deals',
  ticket: 'tickets',
}

function unknown(reason: string): CrmAccess {
  return { platform: HUBSPOT_PLATFORM, objectTypes: [], unknown: reason }
}

// A literal value, its default, or why neither. An expression starts with `=`.
function literalOr(value: string | undefined, fallback: string | undefined, what: string): string | { reason: string } {
  if (value === undefined) return fallback ?? { reason: `${what} omitted at a version with no known default` }
  if (value.startsWith('=')) return { reason: `${what} is an expression` }
  return value
}

/**
 * What a step reads or writes in HubSpot, from its export. Undefined for a step that
 * isn't a HubSpot node. The value of an expression is never kept.
 */
export function crmAccessOf(step: N8nStep): CrmAccess | undefined {
  const version = String(step.typeVersion)
  if (step.type === HUBSPOT_NODE) {
    const resource = literalOr(step.parameters?.resource, RESOURCE_DEFAULT[version], 'resource')
    if (typeof resource !== 'string') return unknown(resource.reason)
    const objectType = RESOURCE_OBJECT_TYPE[resource]
    if (!objectType) return unknown('resource names no CRM object type')
    const operation = literalOr(step.parameters?.operation, RESOURCE_DEFAULT[version] ? OPERATION_DEFAULT[resource] : undefined, 'operation')
    if (typeof operation !== 'string') return unknown(operation.reason)
    const access = OPERATION_ACCESS[operation]
    if (!access || !RESOURCE_OPERATIONS[resource]?.includes(operation)) return unknown('operation not in the table')
    return { platform: HUBSPOT_PLATFORM, access, operation, objectTypes: [objectType] }
  }
  if (step.type === HUBSPOT_TRIGGER) {
    const events = step.parameters?.eventsUi?.eventValues
    if (!events || events.length === 0) return unknown('no events')
    const types = new Set<string>()
    for (const event of events) {
      const name = literalOr(event.name, TRIGGER_EVENT_DEFAULT[version], 'event')
      if (typeof name !== 'string') return unknown(name.reason)
      const objectType = EVENT_OBJECT_TYPE[name.split('.')[0] ?? '']
      if (objectType) types.add(objectType)
    }
    if (types.size === 0) return unknown('events name no CRM object type')
    return { platform: HUBSPOT_PLATFORM, access: 'read', operation: 'trigger', objectTypes: [...types].sort() }
  }
  return undefined
}

/** The one HubSpot portal in the graph, or null when there is none or more than one. */
export function soleCrmPortal(graph: NeatGraph): string | null {
  let found: string | null = null
  let many = false
  graph.forEachNode((id, attrs) => {
    if (many || (attrs as { type?: string }).type !== NodeType.InfraNode) return
    const parsed = parseInfraId(id)
    if (!parsed || parsed.kind !== CRM_PORTAL_KIND) return
    if (found !== null) many = true
    else found = parsed.name
  })
  return many ? null : found
}

/** The object node a step's object type resolves to, or null. Never mints. */
export function crmObjectNodeFor(graph: NeatGraph, portalId: string | null, objectType: string): string | null {
  if (portalId === null) return null
  const id = infraId(CRM_OBJECT_KIND, `${portalId}/${objectType}`)
  return graph.hasNode(id) ? id : null
}

function isCrmObjectNode(id: string): boolean {
  return parseInfraId(id)?.kind === CRM_OBJECT_KIND
}

function isStep(attrs: unknown): attrs is SymbolNode {
  const node = attrs as Partial<SymbolNode>
  return node.type === NodeType.SymbolNode && node.kind === 'workflow-step'
}

export interface CrmLinkResult {
  linked: number
  dropped: number
  // Object types named by a step that resolved to no node: no portal, several, or
  // the portal's read hasn't named that type.
  unresolved: number
}

/**
 * Make the graph hold exactly one EXTRACTED `step CALLS object` edge per HubSpot step
 * and object type that resolves (ADR-304 decision 6). Recomputed from the graph, so
 * it can run after extraction, after a HubSpot read and after a snapshot replace.
 */
export function linkN8nCrmSteps(graph: NeatGraph): CrmLinkResult {
  const result: CrmLinkResult = { linked: 0, dropped: 0, unresolved: 0 }
  const portal = soleCrmPortal(graph)
  const wanted = new Set<string>()
  const steps: SymbolNode[] = []
  graph.forEachNode((_id, attrs) => {
    if (isStep(attrs) && attrs.crmAccess && attrs.crmAccess.objectTypes.length > 0) steps.push(attrs)
  })
  for (const step of steps) {
    for (const objectType of step.crmAccess!.objectTypes) {
      const target = crmObjectNodeFor(graph, portal, objectType)
      if (!target) {
        result.unresolved++
        continue
      }
      const id = extractedEdgeId(step.id, target, EdgeType.CALLS)
      wanted.add(id)
      declared(graph, 'edge', id)
      const edge: GraphEdge = {
        id,
        source: step.id,
        target,
        type: EdgeType.CALLS,
        provenance: Provenance.EXTRACTED,
        confidence: confidenceForExtracted('structural'),
        evidence: { file: step.relPath, line: step.span.startLine },
        ...(step.disabled === true ? { disabled: true } : {}),
      }
      if (!graph.hasEdge(id)) {
        graph.addEdgeWithKey(id, step.id, target, edge)
        result.linked++
        continue
      }
      const previous = graph.getEdgeAttributes(id) as GraphEdge
      const next: GraphEdge = { ...previous, ...edge }
      if (step.disabled !== true) delete next.disabled
      if (JSON.stringify(previous) !== JSON.stringify(next)) graph.replaceEdgeAttributes(id, next)
    }
  }
  // An EXTRACTED step-to-object edge nothing resolves to now: the step's operation
  // moved, the step went, or the portal is no longer the only one.
  const stale: string[] = []
  graph.forEachEdge((id, attrs, source, target) => {
    const e = attrs as GraphEdge
    if (e.provenance !== Provenance.EXTRACTED || e.type !== EdgeType.CALLS || wanted.has(id)) return
    if (!isCrmObjectNode(target) || !isStep(graph.getNodeAttributes(source))) return
    stale.push(id)
  })
  for (const id of stale) graph.dropEdge(id)
  result.dropped = stale.length
  return result
}
