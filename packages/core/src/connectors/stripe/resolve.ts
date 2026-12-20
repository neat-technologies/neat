// Stripe target resolution (connectors.md §4, §10). The service that calls Stripe is the one that
// serves the account's webhook route, read from the graph; failing that, the configured service.
// A webhook incident lands on that RouteNode; a payment incident on the service; the payment count
// on an honest `stripe-account:<mode>` InfraNode (§4a).

import { EdgeType, NodeType, infraId, type RouteNode } from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import { resolveFusedServiceId } from '../../ingest/service.js'
import { normalizePathTemplate } from '../../identity/route.js'
import type { ResolveConnectorTarget } from '../index.js'
import { STRIPE_ACCOUNT_KIND, STRIPE_PAYMENTS_KIND, STRIPE_WEBHOOK_KIND, parseStripeTarget } from './types.js'

const NO_ENV = 'unknown'

/** The RouteNodes that receive a POST to this path, across the graph. */
export function webhookRoutes(graph: NeatGraph, path: string): RouteNode[] {
  const want = normalizePathTemplate(path)
  const out: RouteNode[] = []
  graph.forEachNode((_id, attrs) => {
    const n = attrs as RouteNode
    if (n.type !== NodeType.RouteNode) return
    if (n.method !== 'POST' && n.method !== 'ALL') return
    if (normalizePathTemplate(n.pathTemplate) === want) out.push(n)
  })
  return out
}

/** The one service that serves the account's webhook routes, or null when none or several do. */
export function callingService(graph: NeatGraph, paths: string[]): string | null {
  const services = new Set(paths.flatMap((p) => webhookRoutes(graph, p).map((r) => r.service)))
  return services.size === 1 ? [...services][0]! : null
}

export function createStripeResolveTarget(graph: NeatGraph): ResolveConnectorTarget {
  return (signal) => {
    if (signal.targetKind !== STRIPE_PAYMENTS_KIND && signal.targetKind !== STRIPE_WEBHOOK_KIND) return null
    const t = parseStripeTarget(signal.targetName)
    if (!t) return null
    // poll() already chose the calling service with the same graph read (index.ts), so the incident's own
    // `service` and the node it lands on agree.
    const serviceName = t.serviceName
    if (!serviceName) return null

    if (signal.targetKind === STRIPE_WEBHOOK_KIND && t.path) {
      const routes = webhookRoutes(graph, t.path).filter((r) => r.service === serviceName)
      if (routes.length === 1) return { targetNodeId: routes[0]!.id, serviceName, edgeType: EdgeType.CALLS }
    }
    if (signal.incident) {
      return { targetNodeId: resolveFusedServiceId(graph, serviceName, NO_ENV), serviceName, edgeType: EdgeType.CALLS }
    }
    return {
      targetNodeId: infraId(STRIPE_ACCOUNT_KIND, t.mode),
      serviceName,
      edgeType: EdgeType.CALLS,
      ensureInfraNode: { kind: STRIPE_ACCOUNT_KIND, name: t.mode, provider: 'stripe' },
    }
  }
}
