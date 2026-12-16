import { describe, expect, it } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { NodeType, workflowId as workflowNodeId, type GraphEdge, type GraphNode, type WorkflowNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { createN8nResolveTarget } from '../src/connectors/n8n/resolve.js'
import { N8N_EXECUTION_ERROR, N8N_PROVIDER, packN8nTarget } from '../src/connectors/n8n/types.js'

// The n8n resolver (neat#2157): a workflow node with no owning service resolves to nothing,
// never to a target whose serviceName is undefined.

function graphWith(service?: string): { graph: NeatGraph; id: string } {
  const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  const id = workflowNodeId(N8N_PROVIDER, 'wf-1')
  const node = {
    id,
    type: NodeType.WorkflowNode,
    platform: N8N_PROVIDER,
    keyKind: 'platform-id',
    key: 'wf-1',
    name: 'Orders',
    ...(service ? { service, file: 'workflows/orders.json' } : {}),
  } as unknown as WorkflowNode
  graph.addNode(id, node)
  return { graph, id }
}

const signal = (targetName: string) => ({ targetKind: N8N_EXECUTION_ERROR, targetName }) as never

describe('createN8nResolveTarget', () => {
  it('resolves an execution error to the workflow with its service', () => {
    const { graph, id } = graphWith('automation')
    expect(createN8nResolveTarget(graph)(signal(packN8nTarget(['wf-1'])))).toMatchObject({ targetNodeId: id, serviceName: 'automation' })
  })

  it('leaves the signal unresolved when the workflow has no service, never undefined', () => {
    const { graph } = graphWith()
    expect(createN8nResolveTarget(graph)(signal(packN8nTarget(['wf-1'])))).toBeNull()
  })
})
