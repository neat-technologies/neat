// Staging and running an n8n workflow update (ADR-299 decision 8). Staging reads the
// live workflow as the base, keeps the head to the fields the API takes, and names
// the graph nodes the change touches: the WorkflowNode and each step whose
// definition differs. The graph is only read here. Running goes through
// `runGatedConnectorWrite`, the one door to the provider (connectors.md section 11),
// and returns the write's record; marking the graph is the plane's job
// (`markConnectorWrite` in connectors/index.ts), since a provider module has no
// mutation authority (section 4a, ADR-030). The gate is the caller's: this module
// ships none, and an n8n write with no gate that passes is refused.

import type { NeatGraph } from '../../graph.js'
import {
  runGatedConnectorWrite,
  type ConnectorWriteGate,
  type ConnectorWriteRecorder,
  type ConnectorWriteRequest,
  type ConnectorWriteResult,
} from '../write.js'
import { fetchWorkflow, n8nAccountKey } from './client.js'
import { findN8nWorkflow, n8nStepsByName } from './resolve.js'
import {
  n8nAuthHeader,
  n8nWorkflowTarget,
  N8N_PROVIDER,
  writableWorkflow,
  type N8nWorkflow,
  type N8nWorkflowUpdatePayload,
} from './types.js'
import { createN8nWorkflowWriter, N8N_UPDATE_WORKFLOW } from './write.js'

export interface StageN8nWorkflowUpdateInput {
  connectorId: string
  baseUrl: string
  apiKey: string
  workflowId: string
  // The proposed workflow. Only its writable fields are sent.
  head: N8nWorkflow
  // One line for the write log. An identifier-grade sentence, never a value.
  summary: string
  graph?: NeatGraph
  fetchImpl?: typeof fetch
}

export interface StagedN8nWorkflowUpdate {
  request: ConnectorWriteRequest
  // The live workflow the head is judged against.
  base: N8nWorkflow
}

// A value with its object keys sorted, so two definitions that differ only in key
// order compare equal.
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(value as Record<string, unknown>).sort()) out[k] = stable((value as Record<string, unknown>)[k])
    return out
  }
  return value
}

function stepsByName(workflow: N8nWorkflow): Map<string, string> {
  const out = new Map<string, string>()
  for (const node of Array.isArray(workflow.nodes) ? workflow.nodes : []) {
    if (node && typeof node.name === 'string' && !out.has(node.name)) out.set(node.name, JSON.stringify(stable(node)))
  }
  return out
}

/** Names of steps added, removed or changed between two workflows. */
export function changedN8nSteps(base: N8nWorkflow, head: N8nWorkflow): string[] {
  const a = stepsByName(base)
  const b = stepsByName(head)
  const names = new Set([...a.keys(), ...b.keys()])
  return [...names].filter((name) => a.get(name) !== b.get(name)).sort()
}

/** Read the base, build the request. Sends nothing to the provider but one GET. */
export async function stageN8nWorkflowUpdate(input: StageN8nWorkflowUpdateInput): Promise<StagedN8nWorkflowUpdate> {
  const base = await fetchWorkflow(input.apiKey, { baseUrl: input.baseUrl }, input.workflowId, input.fetchImpl)
  const payload: N8nWorkflowUpdatePayload = { workflowId: input.workflowId, workflow: writableWorkflow(input.head) }
  const nodes: string[] = []
  const workflow = input.graph ? findN8nWorkflow(input.graph, input.workflowId) : null
  if (input.graph && workflow) {
    nodes.push(workflow.id)
    const steps = n8nStepsByName(input.graph, workflow)
    for (const name of changedN8nSteps(base, input.head)) {
      const step = steps.get(name)
      if (step) nodes.push(step)
    }
  }
  return {
    base,
    request: {
      provider: N8N_PROVIDER,
      connectorId: input.connectorId,
      operation: N8N_UPDATE_WORKFLOW,
      target: n8nWorkflowTarget(input.workflowId),
      summary: input.summary,
      payload,
      nodes,
    },
  }
}

export interface RunN8nWorkflowUpdateInput {
  request: ConnectorWriteRequest
  gate: ConnectorWriteGate
  baseUrl: string
  apiKey: string
  recorder: ConnectorWriteRecorder
  fetchImpl?: typeof fetch
  timeoutMs?: number
  // The connection's writes setting on a hosted daemon (connectors.md §3c); absent locally.
  writes?: boolean
}

/** Propose to the gate and, only on a pass for this exact request, send it. */
export async function runN8nWorkflowUpdate(input: RunN8nWorkflowUpdateInput): Promise<ConnectorWriteResult> {
  return runGatedConnectorWrite({
    request: input.request,
    gate: input.gate,
    writer: createN8nWorkflowWriter(input.baseUrl),
    authHeaders: n8nAuthHeader(input.apiKey),
    accountKey: n8nAccountKey(input.baseUrl),
    origin: input.baseUrl,
    recorder: input.recorder,
    ...(input.writes !== undefined ? { writes: input.writes } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  })
}
