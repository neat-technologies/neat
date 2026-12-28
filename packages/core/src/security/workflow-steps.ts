import type { DependencyNode, GraphEdge, SecurityCard, SymbolNode, WorkflowNode } from '@neat.is/types'
import { EdgeType, NodeType, Provenance } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import type { Advisory } from '../advisories/index.js'
import { coversStep, n8nAdvisoryNodes } from '../extract/n8n/advisory-node-types.js'

// The workflow steps an n8n advisory reaches (security-card.md §2f, ADR-293 decision 10):
// the steps of the node types the curated map lists for it. A pure read of the graph.

type WorkflowSteps = NonNullable<SecurityCard['reachability']['workflowSteps']>
type PathHop = NonNullable<SecurityCard['reachability']['path']>[number]

export const MAX_WORKFLOW_STEPS = 20
const MAX_NAMED_DISABLED = 3

export interface WorkflowStepUse {
  // Absent when no step, enabled or disabled, has an affected type.
  use?: WorkflowSteps
  // From the first enabled step to the dependency. Null when nothing enabled uses the node.
  hop: PathHop | null
  limits: string[]
}

/** The steps of this service an advisory in the map is about, or null when it isn't in the map. */
export function workflowStepUse(graph: NeatGraph, advisory: Advisory, dep: DependencyNode, serviceName: string): WorkflowStepUse | null {
  if (dep.ecosystem !== 'npm') return null
  const entries = n8nAdvisoryNodes([advisory.id, ...advisory.aliases])
  if (entries.length === 0) return null

  const enabled: WorkflowSteps['steps'] = []
  const disabled: WorkflowSteps['steps'] = []
  graph.forEachNode((id, attrs) => {
    if (attrs.type !== NodeType.SymbolNode) return
    const step = attrs as SymbolNode
    if (step.kind !== 'workflow-step' || step.service !== serviceName) return
    if (!entries.some((e) => coversStep(e, step.stepType, step.typeVersion))) return
    ;(step.disabled ? disabled : enabled).push({
      workflow: workflowName(graph, id) ?? step.relPath.slice(step.relPath.lastIndexOf('/') + 1),
      step: step.qualname,
      symbol: id,
      file: step.relPath,
      line: step.span.startLine,
      type: step.stepType!,
      ...(step.typeVersion !== undefined ? { typeVersion: step.typeVersion } : {}),
      provenance: Provenance.EXTRACTED,
    })
  })
  enabled.sort(byPlace)
  disabled.sort(byPlace)

  const limits: string[] = []
  const nodes = [
    ...new Set(
      entries.flatMap((e) =>
        e.types.map((t) => (e.typeVersions?.[t] ? `${t} (typeVersion ${e.typeVersions[t]!.join(', ')})` : t)),
      ),
    ),
  ].join(', ')
  const needs = [...new Set(entries.flatMap((e) => (e.needs ? [e.needs] : [])))].join('; and ')
  if (enabled.length > 0) {
    limits.push(
      needs
        ? `The advisory is about ${needs}. A step's mode, operation and options are not checked, so a step listed here may not use that.`
        : "A step's mode, operation and options are not checked, only that its node is one the advisory names.",
    )
  } else if (disabled.length > 0) {
    const named = disabled.slice(0, MAX_NAMED_DISABLED).map((s) => `${JSON.stringify(s.step)} in workflow ${JSON.stringify(s.workflow)} (${s.file}:${s.line})`)
    const rest = disabled.length - named.length
    limits.push(
      `The advisory is about ${nodes}. The only use of it in ${serviceName}'s workflow exports is disabled, and n8n does not run a disabled step, so it is not counted as reached: ${named.join(', ')}${rest > 0 ? `, and ${rest} more` : ''}. Enabling it would reach the affected node.`,
    )
  } else {
    limits.push(
      `The advisory is about ${nodes}. No workflow export in ${serviceName} outside its tests has a step of that type. A workflow kept only in the n8n instance is not read, so this does not show the node is unused.`,
    )
  }
  for (const n of new Set(entries.flatMap((e) => (e.notCovered ? [e.notCovered] : [])))) limits.push(`Not matched: ${n}.`)

  const first = enabled[0]
  return {
    ...(enabled.length + disabled.length > 0
      ? {
          use: {
            steps: enabled.slice(0, MAX_WORKFLOW_STEPS),
            more: Math.max(0, enabled.length - MAX_WORKFLOW_STEPS),
            disabled: disabled.length,
          },
        }
      : {}),
    hop: first ? { from: first.symbol, to: dep.id, provenance: Provenance.EXTRACTED, callee: first.type } : null,
    limits,
  }
}

function byPlace(a: WorkflowSteps['steps'][number], b: WorkflowSteps['steps'][number]): number {
  return (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || a.line - b.line || (a.symbol < b.symbol ? -1 : 1)
}

// The name of the workflow that holds the step.
function workflowName(graph: NeatGraph, stepId: string): string | null {
  const names: string[] = []
  graph.forEachInEdge(stepId, (_e, attrs, source) => {
    if ((attrs as GraphEdge).type !== EdgeType.CONTAINS) return
    const from = graph.getNodeAttributes(source)
    if (from.type === NodeType.WorkflowNode) names.push((from as WorkflowNode).name)
  })
  return names.sort()[0] ?? null
}
