// HubSpot target resolution (connectors.md section 4). A spec signal names the
// portal or one of its object types; both land on InfraNodes the shared pipeline
// ensures (connectors/index.ts, the infra-spec stamp). This module never mutates the
// graph (ADR-030).

import { EdgeType, infraId, workflowId } from '@neat.is/types'
import type { ResolveConnectorTarget, ResolvedConnectorTarget } from '../index.js'
import {
  HUBSPOT_OBJECT_KIND,
  HUBSPOT_OBJECT_TARGET_KIND,
  HUBSPOT_PORTAL_KIND,
  HUBSPOT_PORTAL_TARGET_KIND,
  HUBSPOT_PROVIDER,
} from './types.js'

/** The node id of one object type in one portal. */
export function hubspotObjectNodeId(portalId: string, objectType: string): string {
  return infraId(HUBSPOT_OBJECT_KIND, `${portalId}/${objectType}`)
}

export function hubspotPortalNodeId(portalId: string): string {
  return infraId(HUBSPOT_PORTAL_KIND, portalId)
}

/** A HubSpot workflow's node id (ADR-301): keyed by portal and flow id. */
export function hubspotWorkflowNodeId(portalId: string, flowId: string): string {
  return workflowId(HUBSPOT_PROVIDER, `${portalId}/${flowId}`)
}

export function createHubspotResolveTarget(): ResolveConnectorTarget {
  return (signal): ResolvedConnectorTarget | null => {
    if (!signal.targetName) return null
    const kind =
      signal.targetKind === HUBSPOT_OBJECT_TARGET_KIND
        ? HUBSPOT_OBJECT_KIND
        : signal.targetKind === HUBSPOT_PORTAL_TARGET_KIND
          ? HUBSPOT_PORTAL_KIND
          : null
    if (!kind) return null
    return {
      targetNodeId: infraId(kind, signal.targetName),
      // Required by the shape, unused on the spec path: a spec signal mints no edge.
      serviceName: HUBSPOT_PROVIDER,
      edgeType: EdgeType.CALLS,
      ensureInfraNode: { kind, name: signal.targetName, provider: HUBSPOT_PROVIDER },
    }
  }
}
