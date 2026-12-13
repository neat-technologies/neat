import path from 'node:path'
import type { GraphEdge } from '@neat.is/types'
import { EdgeType, Provenance, confidenceForExtracted } from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import { findComposeFile, makeEdgeId, readYaml, type DiscoveredService } from '../shared.js'
import { recordExtractionError } from '../errors.js'
import { classifyImage, makeInfraNode } from './shared.js'
import { declared, liveGraphOf } from '../declare.js'
import { composeServiceDbConfig, type ComposeService as DbComposeService } from '../databases/docker-compose.js'
import { toDatabaseNode } from '../databases/index.js'
import { retireSupersededNode } from '../retire.js'
import { extractionSource } from '../calls/shared.js'

interface ComposeService {
  image?: string
  build?: string | { context?: string }
  depends_on?: string[] | Record<string, unknown>
}

interface ComposeFile {
  services?: Record<string, ComposeService>
}

function dependsOnList(value: ComposeService['depends_on']): string[] {
  if (!value) return []
  if (Array.isArray(value)) return value
  return Object.keys(value)
}

function serviceNameToServiceNode(
  name: string,
  services: DiscoveredService[],
): string | null {
  for (const s of services) {
    if (s.node.name === name || path.basename(s.dir) === name) return s.node.id
  }
  return null
}

// Project-level docker-compose.yml describes deployment topology. Each compose
// service that is *not* one of the discovered ServiceNodes becomes an
// InfraNode (databases, brokers, caches). depends_on lists become DEPENDS_ON
// edges from the dependent to its dependency, regardless of whether the
// endpoint is a ServiceNode or InfraNode — the edge itself is the deployment
// fact, not the role.
export async function addComposeInfra(
  graph: NeatGraph,
  scanPath: string,
  services: DiscoveredService[],
): Promise<{ nodesAdded: number; edgesAdded: number }> {
  let nodesAdded = 0
  let edgesAdded = 0

  const composePath = await findComposeFile(scanPath)
  if (!composePath) return { nodesAdded, edgesAdded }

  let compose: ComposeFile
  try {
    compose = await readYaml<ComposeFile>(composePath)
  } catch (err) {
    recordExtractionError(
      'infra docker-compose',
      path.relative(scanPath, composePath),
      err,
    )
    return { nodesAdded, edgesAdded }
  }
  if (!compose?.services) return { nodesAdded, edgesAdded }
  const evidenceFile = path.relative(scanPath, composePath).split(path.sep).join('/')

  const composeNameToNodeId = new Map<string, string>()
  for (const [composeName, svc] of Object.entries(compose.services)) {
    const matchedServiceId = serviceNameToServiceNode(composeName, services)
    if (matchedServiceId) {
      composeNameToNodeId.set(composeName, matchedServiceId)
      continue
    }
    // A compose service whose image is a database engine NEAT recognises is that
    // database's one DatabaseNode, the node the database extractors and OTel
    // ingest key on, never a second InfraNode for the same store (#2017).
    const db = composeServiceDbConfig(composeName, svc as DbComposeService, composePath)
    if (db) {
      // A graph saved before #2017 holds this store as `infra:<kind>:<name>`.
      // Retire that id for this pass's source, so an upgraded install keeps one node.
      // On the live graph, not the pass's declaring handle, so the lowered
      // declarer list isn't restored and re-stamped by finish().
      retireSupersededNode(liveGraphOf(graph), makeInfraNode(classifyImage(svc.image!), composeName).id, extractionSource())
      const dbNode = toDatabaseNode(db)
      declared(graph, 'node', dbNode.id)
      if (!graph.hasNode(dbNode.id)) {
        graph.addNode(dbNode.id, { ...dbNode, discoveredVia: 'static' })
        nodesAdded++
      }
      composeNameToNodeId.set(composeName, dbNode.id)
      continue
    }
    const kind = svc.image ? classifyImage(svc.image) : 'container'
    const node = makeInfraNode(kind, composeName)
    declared(graph, 'node', node.id)
    if (!graph.hasNode(node.id)) {
      graph.addNode(node.id, node)
      nodesAdded++
    }
    composeNameToNodeId.set(composeName, node.id)
  }

  for (const [composeName, svc] of Object.entries(compose.services)) {
    const sourceId = composeNameToNodeId.get(composeName)
    if (!sourceId) continue
    for (const dep of dependsOnList(svc.depends_on)) {
      const targetId = composeNameToNodeId.get(dep)
      if (!targetId) continue
      const edgeId = makeEdgeId(sourceId, targetId, EdgeType.DEPENDS_ON)
      declared(graph, 'edge', edgeId)
      if (graph.hasEdge(edgeId)) continue
      // depends_on declaration from docker-compose.yml — structural deployment
      // fact, structural tier per ADR-066.
      const edge: GraphEdge = {
        id: edgeId,
        source: sourceId,
        target: targetId,
        type: EdgeType.DEPENDS_ON,
        provenance: Provenance.EXTRACTED,
        confidence: confidenceForExtracted('structural'),
        evidence: { file: evidenceFile },
      }
      graph.addEdgeWithKey(edgeId, edge.source, edge.target, edge)
      edgesAdded++
    }
  }

  return { nodesAdded, edgesAdded }
}
