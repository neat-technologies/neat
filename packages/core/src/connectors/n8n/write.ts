// The n8n writer (ADR-299 decision 8, connectors.md sections 11 and 13). It turns one
// `update-workflow` request into one PUT and sends it through the transport the
// write seam hands it. It holds no API key and no HTTP client of its own: the
// transport adds the key, reaches only the instance's origin, and is revoked once
// `send` settles. A request it doesn't understand throws before anything is sent.

import type { ConnectorWriteRequest, ConnectorWriter, ConnectorWriteTransport } from '../write.js'
import {
  n8nApiBase,
  n8nWorkflowTarget,
  N8N_PROVIDER,
  N8N_WRITABLE_WORKFLOW_FIELDS,
  type N8nWorkflowUpdatePayload,
} from './types.js'

export const N8N_UPDATE_WORKFLOW = 'update-workflow'

function readPayload(request: ConnectorWriteRequest): N8nWorkflowUpdatePayload {
  const payload = request.payload as Partial<N8nWorkflowUpdatePayload> | null | undefined
  if (!payload || typeof payload !== 'object') throw new Error('n8n write: the payload is not an object')
  const { workflowId, workflow } = payload
  if (typeof workflowId !== 'string' || workflowId.length === 0) throw new Error('n8n write: workflowId is required')
  if (request.target !== n8nWorkflowTarget(workflowId)) {
    throw new Error('n8n write: the target does not name the workflow in the payload')
  }
  if (!workflow || typeof workflow !== 'object') throw new Error('n8n write: workflow is required')
  if (typeof workflow.name !== 'string' || !Array.isArray(workflow.nodes)) {
    throw new Error('n8n write: workflow needs a name and a nodes array')
  }
  if (!workflow.connections || typeof workflow.connections !== 'object') throw new Error('n8n write: workflow needs connections')
  if (!workflow.settings || typeof workflow.settings !== 'object') throw new Error('n8n write: workflow needs settings')
  return payload as N8nWorkflowUpdatePayload
}

/** A writer for one n8n instance, addressed by its base URL. */
export function createN8nWorkflowWriter(baseUrl: string): ConnectorWriter {
  return {
    provider: N8N_PROVIDER,
    async send(request: ConnectorWriteRequest, transport: ConnectorWriteTransport): Promise<void> {
      if (request.operation !== N8N_UPDATE_WORKFLOW) {
        throw new Error(`n8n write: unknown operation ${request.operation}`)
      }
      const { workflowId, workflow } = readPayload(request)
      // Only what the API takes on a PUT; anything else on the object is left behind.
      const body: Record<string, unknown> = {}
      for (const field of N8N_WRITABLE_WORKFLOW_FIELDS) {
        if (workflow[field] !== undefined) body[field] = workflow[field]
      }
      const res = await transport(`${n8nApiBase(baseUrl)}/workflows/${encodeURIComponent(workflowId)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
      })
      if (!res.ok) throw new Error(`n8n answered ${res.status}`)
    },
  }
}
