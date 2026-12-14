// n8n signal -> NEAT node ids (ADR-299 decision 3). Reads the graph ADR-293's
// extractor built, and never guesses: an execution's workflow id resolves only to a
// platform-id-keyed WorkflowNode, and a run's node name only to the step that
// workflow CONTAINS with that exact name. Anything else returns null and is counted
// unresolved by the shared pipeline.

import {
  EdgeType,
  NodeType,
  Provenance,
  workflowId as workflowNodeId,
  type GraphEdge,
  type SymbolNode,
  type WorkflowNode,
} from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import { crmObjectNodeFor, soleCrmPortal } from '../../extract/n8n/crm.js'
import type { ResolveConnectorTarget } from '../index.js'
import {
  N8N_EXECUTION_ERROR,
  N8N_PROVIDER,
  N8N_STEP_CALL,
  N8N_STEP_CRM,
  N8N_STEP_ERROR,
  N8N_STEP_RUN,
  unpackN8nTarget,
} from './types.js'

/** The WorkflowNode an n8n workflow id fuses onto, or null. */
export function findN8nWorkflow(graph: NeatGraph, n8nWorkflowId: string): WorkflowNode | null {
  const id = workflowNodeId(N8N_PROVIDER, n8nWorkflowId)
  if (!graph.hasNode(id)) return null
  const node = graph.getNodeAttributes(id) as WorkflowNode
  if (node.type !== NodeType.WorkflowNode || node.platform !== N8N_PROVIDER || node.keyKind !== 'platform-id') return null
  return node
}

/** Every step a workflow CONTAINS, by its n8n node name. */
export function n8nStepsByName(graph: NeatGraph, workflow: WorkflowNode): Map<string, string> {
  const out = new Map<string, string>()
  for (const edgeId of graph.outboundEdges(workflow.id)) {
    const edge = graph.getEdgeAttributes(edgeId) as GraphEdge
    if (edge.type !== EdgeType.CONTAINS || edge.provenance !== Provenance.EXTRACTED) continue
    const step = graph.getNodeAttributes(edge.target) as SymbolNode
    if (step.type !== NodeType.SymbolNode || step.kind !== 'workflow-step') continue
    if (!out.has(step.qualname)) out.set(step.qualname, step.id)
  }
  return out
}

export function createN8nResolveTarget(graph: NeatGraph): ResolveConnectorTarget {
  return (signal) => {
    const parts = unpackN8nTarget(signal.targetName)
    if (!parts || parts.length === 0) return null
    const workflow = findN8nWorkflow(graph, parts[0]!)
    if (!workflow) return null
    // A workflow node with no owning service has nowhere to hang a service hop: leave the signal
    // unresolved rather than mint a service keyed on nothing (neat#2157).
    const serviceName = workflow.service
    if (!serviceName) return null

    if (signal.targetKind === N8N_EXECUTION_ERROR && parts.length === 1) {
      return { targetNodeId: workflow.id, serviceName, edgeType: EdgeType.CONTAINS }
    }
    const steps = n8nStepsByName(graph, workflow)
    if ((signal.targetKind === N8N_STEP_RUN || signal.targetKind === N8N_STEP_ERROR) && parts.length === 2) {
      const step = steps.get(parts[1]!)
      if (!step) return null
      if (signal.targetKind === N8N_STEP_ERROR) {
        return { targetNodeId: step, serviceName, edgeType: EdgeType.CALLS }
      }
      return { targetNodeId: step, serviceName, edgeType: EdgeType.CONTAINS, sourceNodeId: workflow.id }
    }
    if (signal.targetKind === N8N_STEP_CRM && parts.length === 3) {
      // A HubSpot step's run onto the object it reads or writes (ADR-304): only an
      // object type the step's export names, in the project's one portal, on a node
      // a HubSpot read already made.
      const step = steps.get(parts[1]!)
      if (!step) return null
      const attrs = graph.getNodeAttributes(step) as SymbolNode
      if (!attrs.crmAccess?.objectTypes.includes(parts[2]!)) return null
      const object = crmObjectNodeFor(graph, soleCrmPortal(graph), parts[2]!)
      if (!object) return null
      return { targetNodeId: object, serviceName, edgeType: EdgeType.CALLS, sourceNodeId: step }
    }
    if (signal.targetKind === N8N_STEP_CALL && parts.length === 3) {
      const from = steps.get(parts[1]!)
      const to = steps.get(parts[2]!)
      // A step feeding itself is a self-loop the graph doesn't hold.
      if (!from || !to || from === to) return null
      return { targetNodeId: to, serviceName, edgeType: EdgeType.CALLS, sourceNodeId: from }
    }
    return null
  }
}
