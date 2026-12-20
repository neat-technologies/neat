// Target resolution — the EAS-specific half of the pull/map/fuse split
// (connectors.md §Authority): turning a build failure's `(serviceName,
// buildPhase)` into the NEAT node the incident lands on (ADR-185, connectors.md
// §10). `buildPhase` is a strict enum, so the mapping is deterministic:
//
//   READ_EAS_JSON                            -> eas.json ConfigNode
//   READ_APP_CONFIG / CONFIGURE_EXPO_UPDATES  -> app.json / app.config.json ConfigNode
//     / CALCULATE_EXPO_UPDATES_RUNTIME_VERSION
//   READ_PACKAGE_JSON / INSTALL_DEPENDENCIES  -> the app's ServiceNode
//   everything else (native compile, unknown) -> the app's ServiceNode + logs
//
// A config phase lands on the ConfigNode the extractor mints for that file
// (ADR-185 added JSON build-config extraction), scoped to the emitting service so
// a monorepo doesn't cross-attribute. Everything else lands on the app's
// ServiceNode, resolved through the SAME fused-service lookup the OTLP incident
// path uses (`resolveFusedServiceId`, #988/#992) so a build incident fuses onto
// the extracted service, never a connector twin. The build logs ride in the
// incident's own attributes (map.ts), so the ServiceNode anchor still hands the
// agent what it needs to root-cause a native failure.
//
// This module never mutates the graph (ADR-030) — it reads ConfigNode /
// ServiceNode attributes already there and hands the id back for the shared
// pipeline to write the incident against, matching every other connectors/**
// resolveTarget. When neither a ConfigNode nor an extracted ServiceNode resolves,
// it returns the (possibly not-yet-materialised) service id and the pipeline
// drops the incident honestly rather than fabricating a node.

import { EdgeType, NodeType, parseFileId, type GraphEdge } from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import { resolveFusedServiceId } from '../../ingest.js'
import type { ResolveConnectorTarget, ResolvedConnectorTarget } from '../index.js'
import { EAS_TARGET_KIND, parseEasTargetName } from './types.js'

// The connectors plane's env-unscoped sentinel (identity.ts's ENV_UNKNOWN) — a
// build failure carries no `deployment.environment`, so it fuses onto the
// env-less `service:<name>` the extractor mints.
const NO_ENV = 'unknown'

// Which config-file basenames a phase implicates. package.json phases are absent
// on purpose — package.json is a ServiceNode, not a ConfigNode (ADR-185), so
// those fall through to the service anchor below.
const EAS_JSON_PHASES = new Set<string>(['READ_EAS_JSON'])
const APP_CONFIG_PHASES = new Set<string>([
  'READ_APP_CONFIG',
  'CONFIGURE_EXPO_UPDATES',
  'CALCULATE_EXPO_UPDATES_RUNTIME_VERSION',
])

function configBasenamesForPhase(phase: string): string[] {
  if (EAS_JSON_PHASES.has(phase)) return ['eas.json']
  if (APP_CONFIG_PHASES.has(phase)) return ['app.json', 'app.config.json']
  return []
}

// The service a ConfigNode belongs to, read off its inbound CONFIGURED_BY edge
// (source `file:<service>:<relPath>`, minted by extract/configs.ts). Null when
// the node has no such edge (it always does when the extractor made it).
function configNodeService(graph: NeatGraph, configNodeId: string): string | null {
  for (const edgeId of graph.inboundEdges(configNodeId)) {
    const edge = graph.getEdgeAttributes(edgeId) as GraphEdge
    if (edge.type !== EdgeType.CONFIGURED_BY) continue
    const parsed = parseFileId(edge.source)
    if (parsed) return parsed.service
  }
  return null
}

// Find the ConfigNode for one of `basenames`, preferring one owned by
// `serviceName` (so a monorepo's other app.json isn't cross-attributed), then
// any with the basename (a single-app repo, or an unmapped connector whose
// serviceName is the app id rather than the package name). Null when the
// extractor minted no such ConfigNode — the caller then falls back to the
// service anchor rather than inventing one.
// The service's own config file, else the only one of its kind in the graph. With several and none of them the
// service's, there is no answer: a failure never lands on another app's file (connectors.md §3b).
function findConfigNode(graph: NeatGraph, basenames: string[], serviceName: string): string | null {
  let scoped: string | null = null
  const matches: string[] = []
  graph.forEachNode((id, attrs) => {
    const node = attrs as { type?: string; name?: string }
    if (node.type !== NodeType.ConfigNode) return
    if (typeof node.name !== 'string' || !basenames.includes(node.name)) return
    matches.push(id)
    if (scoped === null && configNodeService(graph, id) === serviceName) scoped = id
  })
  return scoped ?? (matches.length === 1 ? matches[0]! : null)
}

/**
 * The Expo app's service, read from the graph when no service is configured (the hosted profile, which knows
 * only the picked Expo app): the one service whose files are configured by an `eas.json`, else by an
 * `app.json` / `app.config.json`. Several, or none, is no answer (connectors.md §3b).
 */
export function inferExpoService(graph: NeatGraph): string | undefined {
  for (const basenames of [['eas.json'], ['app.json', 'app.config.json']]) {
    const owners = new Set<string>()
    graph.forEachNode((id, attrs) => {
      const node = attrs as { type?: string; name?: string }
      if (node.type !== NodeType.ConfigNode || typeof node.name !== 'string' || !basenames.includes(node.name)) return
      const owner = configNodeService(graph, id)
      if (owner) owners.add(owner)
    })
    if (owners.size === 1) return [...owners][0]
    if (owners.size > 1) return undefined
  }
  return undefined
}

/**
 * Builds the resolveTarget callback runConnectorPoll (connectors/index.ts) calls
 * once per signal. Closes over `graph` because ResolveConnectorTarget's own
 * signature doesn't carry it — the same closure pattern every connector's
 * resolveTarget uses. `edgeType` is required by ResolvedConnectorTarget but
 * unused on the incident path (the pipeline writes an ErrorEvent, not an edge);
 * it's set to a stable placeholder.
 */
export function createEasResolveTarget(graph: NeatGraph): ResolveConnectorTarget {
  return (signal): ResolvedConnectorTarget | null => {
    if (signal.targetKind !== EAS_TARGET_KIND) return null
    const identity = parseEasTargetName(signal.targetName)
    if (!identity) return null
    const { serviceName, phase } = identity

    // Config/dependency-of-config phase → the ConfigNode the extractor minted for
    // that file, when it exists. The fusion assertion: the incident lands on a
    // node the EXTRACTOR produced for the same repo, not a connector twin.
    const basenames = configBasenamesForPhase(phase)
    if (basenames.length > 0) {
      const configNodeId = findConfigNode(graph, basenames, serviceName)
      if (configNodeId) {
        return { targetNodeId: configNodeId, serviceName, edgeType: EdgeType.CALLS }
      }
      // No ConfigNode for the file (the repo uses app.config.js, say) — fall
      // through to the service anchor rather than dropping the failure.
    }

    // Everything else — package.json phases, native compile, unknown — anchors to
    // the app's ServiceNode through the shared fused-service lookup, so the
    // incident fuses onto the extracted node. The pipeline drops it honestly if
    // this id names no node yet (an unmapped app id, an un-extracted service).
    // Only an extracted service: the pipeline would otherwise create `service:<appId>` for an unmapped app and land
    // the incident on that phantom (connectors.md §3b).
    const targetNodeId = resolveFusedServiceId(graph, serviceName, NO_ENV)
    if (!graph.hasNode(targetNodeId)) return null
    return { targetNodeId, serviceName, edgeType: EdgeType.CALLS }
  }
}
