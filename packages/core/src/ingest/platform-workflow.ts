import { ENV_UNKNOWN, EdgeType, NodeType, Provenance, normalizeEnv, observedEdgeId, workflowId, type GraphEdge, type WorkflowNode } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { upsertObservedEdge } from './edges.js'

// Platform-sourced workflows (ADR-301, file-awareness.md, identity.md). A workflow
// read from its platform's API with no export file (a HubSpot workflow) is a
// WorkflowNode with no `service` or `file`, keyed by the platform's own address for
// it, and owned by its account node through an OBSERVED `account CONTAINS workflow`
// renewed on every read. It depends on the objects it acts on through an OBSERVED
// `workflow DEPENDS_ON object`.
//
// The connector hands over the account's full workflow list from one read. This
// primitive mints and renews those nodes and edges, and drops the account's
// platform-sourced workflows the read no longer returned. A node that carries a
// `file` came from an export (ADR-293) and is never written or dropped here.
// Mutation lives in ingest under ADR-030; the connector only builds the list.

export interface PlatformWorkflowRead {
  // The platform's own address for the workflow (HubSpot: `<portalId>/<flowId>`).
  key: string
  name: string
  active?: boolean
  // The platform's own fields, already scrubbed by the connector.
  observedSpec?: Record<string, unknown>
  // Node ids the workflow acts on. One not in the graph is skipped.
  dependsOn?: string[]
}

export interface PlatformWorkflowSync {
  platform: string
  // The account node that owns these workflows (`infra:hubspot-portal:<portalId>`).
  ownerNodeId: string
  workflows: readonly PlatformWorkflowRead[]
  // The read's time, ISO8601.
  at: string
  // The environment of the connection that read them. The platform doesn't say which one a workflow is for.
  env?: string
  // Leave links that name no environment alone: another connection to this account writes them.
  keepUnlabelled?: boolean
}

export interface PlatformWorkflowSyncResult {
  upserted: number
  retired: number
  skipped: number
}

function isPlatformSourced(node: Partial<WorkflowNode> | undefined, platform: string): boolean {
  return node?.type === NodeType.WorkflowNode && node.platform === platform && node.file === undefined
}

/** Make the graph hold exactly the account's platform-sourced workflows this read returned. */
export function syncPlatformWorkflows(graph: NeatGraph, input: PlatformWorkflowSync): PlatformWorkflowSyncResult {
  const result: PlatformWorkflowSyncResult = { upserted: 0, retired: 0, skipped: 0 }
  if (!graph.hasNode(input.ownerNodeId)) {
    result.skipped = input.workflows.length
    return result
  }
  const present = new Set<string>()
  const env = input.env === undefined || normalizeEnv(input.env) === ENV_UNKNOWN ? undefined : normalizeEnv(input.env)
  for (const w of input.workflows) {
    const id = workflowId(input.platform, w.key)
    const existing = graph.hasNode(id) ? (graph.getNodeAttributes(id) as Partial<WorkflowNode>) : undefined
    // An export-derived node with the same id is left to its extractor.
    if (existing && !isPlatformSourced(existing, input.platform)) {
      result.skipped++
      continue
    }
    present.add(id)
    const node: WorkflowNode = {
      id,
      type: NodeType.WorkflowNode,
      platform: input.platform,
      name: w.name,
      key: w.key,
      keyKind: 'platform-id',
      ...(w.active !== undefined ? { active: w.active } : {}),
      ...(w.observedSpec ? { observedSpec: w.observedSpec } : {}),
      // NEAT's own last write to it survives a re-read (ADR-295 decision 9).
      ...(existing?.neatWrite ? { neatWrite: existing.neatWrite } : {}),
    }
    if (existing) graph.replaceNodeAttributes(id, node)
    else graph.addNode(id, node)
    const via = `connector:${input.platform}` as const
    const unlabelled = observedEdgeId(input.ownerNodeId, id, EdgeType.CONTAINS)
    // The link an earlier read wrote, before the connection had an environment.
    if (env && !input.keepUnlabelled && graph.hasEdge(unlabelled)) graph.dropEdge(unlabelled)
    upsertObservedEdge(graph, EdgeType.CONTAINS, input.ownerNodeId, id, input.at, false, { via, ...(env ? { env } : {}) })

    // Dependencies: renew the ones named, drop OBSERVED ones the read no longer names.
    const wanted = new Set((w.dependsOn ?? []).filter((t) => t !== id && graph.hasNode(t)))
    for (const edgeId of graph.outboundEdges(id)) {
      const e = graph.getEdgeAttributes(edgeId) as GraphEdge
      if (e.type !== EdgeType.DEPENDS_ON || e.provenance === Provenance.EXTRACTED) continue
      if (e.env !== env && (e.env !== undefined || input.keepUnlabelled)) continue
      if (!wanted.has(e.target) || e.env !== env) graph.dropEdge(edgeId)
    }
    for (const target of wanted) upsertObservedEdge(graph, EdgeType.DEPENDS_ON, id, target, input.at, false, { via, ...(env ? { env } : {}) })
    result.upserted++
  }

  // Retire the account's platform-sourced workflows of this platform that the read
  // didn't return.
  const gone: string[] = []
  for (const edgeId of graph.outboundEdges(input.ownerNodeId)) {
    const e = graph.getEdgeAttributes(edgeId) as GraphEdge
    if (e.type !== EdgeType.CONTAINS || present.has(e.target) || !graph.hasNode(e.target)) continue
    if (isPlatformSourced(graph.getNodeAttributes(e.target) as Partial<WorkflowNode>, input.platform)) gone.push(e.target)
  }
  for (const id of new Set(gone)) {
    graph.dropNode(id)
    result.retired++
  }
  return result
}
