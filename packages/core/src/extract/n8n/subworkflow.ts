import type { N8nStep } from '@neat.is/types'
import type { N8nWorkflow } from './parse.js'

// Sub-workflow references of n8n steps (static-extraction.md, "n8n workflow extraction",
// "Sub-workflow calls"; ADR-293 decisions 6 and 8). Pure: the producer resolves a
// reference against its index of the pass's exports and draws the edge.

export const EXECUTE_WORKFLOW = 'n8n-nodes-base.executeWorkflow'
export const TOOL_WORKFLOW = '@n8n/n8n-nodes-langchain.toolWorkflow'
export const EXECUTE_WORKFLOW_TRIGGER = 'n8n-nodes-base.executeWorkflowTrigger'

// The one expression resolved (ADR-293 decision 8): its value is fixed by the file it sits in.
export const SELF_CALL = '={{ $workflow.id }}'

export type SubWorkflowUnknown = 'expression' | 'source' | 'no-id' | 'ambiguous' | 'not-in-scan'

/** What a step's reference names: the calling workflow, a literal id, or nothing resolvable and why. */
export type SubWorkflowRef =
  | { kind: 'self' }
  | { kind: 'id'; id: string }
  | { kind: 'unknown'; reason: Exclude<SubWorkflowUnknown, 'ambiguous' | 'not-in-scan'> }

// The last version of each node type that stores `workflowId` as a plain string. Later
// versions store a resource locator and n8n reads its `value` (n8n-nodes-base 3.4.4,
// ExecuteWorkflow/GenericFunctions.js; @n8n/n8n-nodes-langchain 3.4.4,
// ToolWorkflow/v1/ToolWorkflowV1.node.js and v2/utils/WorkflowToolService.js).
const LAST_STRING_VERSION: Readonly<Record<string, number>> = {
  [EXECUTE_WORKFLOW]: 1,
  [TOOL_WORKFLOW]: 1.1,
}

/**
 * A step's sub-workflow reference, read the way n8n reads it for the step's type and
 * version. Null when the step doesn't call a sub-workflow. Never carries a value that
 * isn't a literal id, and never reads the locator's cached display name or URL.
 */
export function subWorkflowRef(step: N8nStep): SubWorkflowRef | null {
  const lastString = LAST_STRING_VERSION[step.type]
  if (lastString === undefined) return null
  const source = step.parameters?.source
  if (source !== undefined && source !== 'database') {
    return { kind: 'unknown', reason: source.startsWith('=') ? 'expression' : 'source' }
  }
  const ref = step.parameters?.workflowId
  let value: string | undefined
  if (step.typeVersion <= lastString) {
    if (typeof ref === 'string') value = ref
  } else if (ref !== undefined && typeof ref === 'object' && (ref.mode === 'id' || ref.mode === 'list')) {
    value = ref.value
  }
  if (value === undefined || value === '') return { kind: 'unknown', reason: 'no-id' }
  if (value === SELF_CALL) return { kind: 'self' }
  if (value.startsWith('=')) return { kind: 'unknown', reason: 'expression' }
  return { kind: 'id', id: value }
}

/** The step n8n starts a sub-workflow at: the first Execute Workflow Trigger in node order, by name. */
export function subWorkflowTrigger(workflow: N8nWorkflow): string | null {
  return workflow.nodes.find((n) => n.type === EXECUTE_WORKFLOW_TRIGGER)?.name ?? null
}
