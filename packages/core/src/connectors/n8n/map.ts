// n8n executions -> ObservedSignal (ADR-299 decisions 3, 5 and 6). Runs are counted
// across the whole batch: one signal per (workflow, step) for the runs of a step, one
// per (workflow, previous step, step) for each recorded hand-off, and one incident
// signal per failure. Item data is read on the wire and never kept; every string an
// incident carries comes through scrubN8nText.

import type { SpanAttributes } from '@neat.is/types'
import type { ObservedSignal } from '../types.js'
import { scrubN8nText } from './scrub.js'
import {
  N8N_EXECUTION_ERROR,
  N8N_STEP_CALL,
  N8N_STEP_CRM,
  N8N_STEP_ERROR,
  N8N_STEP_RUN,
  packN8nTarget,
  type N8nExecution,
  type N8nNodeError,
  type N8nTaskRun,
} from './types.js'

// The workflow's owning NEAT service, for an incident's `service`. Read from the
// graph by the caller; undefined when the workflow isn't in the scan (the incident
// then resolves to nothing and drops).
export type N8nServiceLookup = (workflowId: string) => string | undefined

// The CRM object types a step reads or writes, from the step's `crmAccess` in the
// graph (ADR-304). Empty for any other step.
export type N8nCrmLookup = (workflowId: string, stepName: string) => readonly string[]

interface Tally {
  parts: string[]
  kind: string
  calls: number
  errors: number
  lastMs: number
}

function runFailed(run: N8nTaskRun): boolean {
  return run.executionStatus === 'error' || (run.error !== undefined && run.error !== null)
}

// When a run ended: its start plus its duration, else the execution's stop time.
function runEndMs(run: N8nTaskRun, execution: N8nExecution): number {
  if (typeof run.startTime === 'number' && Number.isFinite(run.startTime)) {
    const took = typeof run.executionTime === 'number' && Number.isFinite(run.executionTime) ? run.executionTime : 0
    return run.startTime + took
  }
  const stopped = typeof execution.stoppedAt === 'string' ? Date.parse(execution.stoppedAt) : Number.NaN
  return Number.isFinite(stopped) ? stopped : Date.now()
}

function errorAttributes(error: N8nNodeError | undefined, attrs: SpanAttributes): void {
  if (!error) return
  if (error.name) attrs['n8n.error.name'] = scrubN8nText(error.name, 200)
  if (error.description) attrs['n8n.error.description'] = scrubN8nText(error.description)
  if (error.httpCode !== undefined && error.httpCode !== null && String(error.httpCode).length > 0) {
    attrs['n8n.error.httpCode'] = scrubN8nText(String(error.httpCode), 16)
  }
}

/** The status the call got and what the API answered, or nothing when n8n's message already says it. */
function errorDetail(error: N8nNodeError | undefined): { errorDetail?: string } {
  if (!error) return {}
  const message = String(error.message ?? '')
  const code = String(error.httpCode ?? '').trim()
  const status = /^[1-5]\d\d$/.test(code) && !message.includes(code) ? `HTTP ${code}` : ''
  const said = typeof error.description === 'string' ? error.description.trim() : ''
  const parts = [status, message.includes(said) ? '' : said].filter((p) => p !== '')
  return parts.length > 0 ? { errorDetail: scrubN8nText(parts.join(': ')) } : {}
}

function baseAttributes(execution: N8nExecution, workflowId: string): SpanAttributes {
  const attrs: SpanAttributes = {
    'n8n.workflowId': scrubN8nText(workflowId, 200),
    'n8n.executionId': scrubN8nText(String(execution.id), 200),
  }
  if (execution.mode) attrs['n8n.mode'] = scrubN8nText(execution.mode, 64)
  if (execution.status) attrs['n8n.status'] = scrubN8nText(execution.status, 64)
  if (execution.startedAt) attrs['n8n.startedAt'] = scrubN8nText(execution.startedAt, 64)
  if (execution.stoppedAt) attrs['n8n.stoppedAt'] = scrubN8nText(execution.stoppedAt, 64)
  return attrs
}

/** Map a batch of finished executions onto signals. */
export function mapExecutionsToSignals(
  executions: N8nExecution[],
  serviceOf: N8nServiceLookup,
  crmObjectTypesOf: N8nCrmLookup = () => [],
): ObservedSignal[] {
  const tallies = new Map<string, Tally>()
  const incidents: ObservedSignal[] = []

  const count = (kind: string, parts: string[], failed: boolean, endMs: number): void => {
    const key = `${kind}\u0000${parts.join('\u0000')}`
    const t = tallies.get(key) ?? { parts, kind, calls: 0, errors: 0, lastMs: 0 }
    t.calls++
    if (failed) t.errors++
    if (endMs > t.lastMs) t.lastMs = endMs
    tallies.set(key, t)
  }

  for (const execution of executions) {
    if (execution.workflowId === undefined || execution.workflowId === null) continue
    const workflowId = String(execution.workflowId)
    if (workflowId.length === 0) continue
    const runData = execution.data?.resultData?.runData ?? {}
    let stepFailed = false

    for (const [stepName, runs] of Object.entries(runData)) {
      if (!Array.isArray(runs)) continue
      runs.forEach((run, runIndex) => {
        if (!run || typeof run !== 'object') return
        const failed = runFailed(run)
        const endMs = runEndMs(run, execution)
        count(N8N_STEP_RUN, [workflowId, stepName], failed, endMs)
        // A HubSpot step's run is a call to each object type it reads or writes.
        for (const objectType of crmObjectTypesOf(workflowId, stepName)) {
          count(N8N_STEP_CRM, [workflowId, stepName, objectType], failed, endMs)
        }
        for (const source of Array.isArray(run.source) ? run.source : []) {
          const previous = source?.previousNode
          if (typeof previous === 'string' && previous.length > 0) {
            count(N8N_STEP_CALL, [workflowId, previous, stepName], failed, endMs)
          }
        }
        if (!failed) return
        stepFailed = true
        const service = serviceOf(workflowId) ?? workflowId
        const at = new Date(endMs).toISOString()
        const attributes = baseAttributes(execution, workflowId)
        attributes['n8n.step'] = scrubN8nText(stepName, 200)
        if (runIndex > 0) attributes['n8n.run'] = runIndex
        errorAttributes(run.error, attributes)
        const detail = run.error?.message ? `: ${run.error.message}` : ''
        incidents.push({
          targetKind: N8N_STEP_ERROR,
          targetName: packN8nTarget([workflowId, stepName]),
          callCount: 0,
          errorCount: 0,
          lastObservedIso: at,
          incident: {
            id: `n8n:execution:${scrubN8nText(String(execution.id), 200)}:${scrubN8nText(stepName, 200)}${runIndex > 0 ? `#${runIndex}` : ''}`,
            timestamp: at,
            service: scrubN8nText(service, 200),
            errorType: 'n8n-step-failure',
            errorMessage: scrubN8nText(`n8n step "${stepName}" failed${detail}`),
            ...errorDetail(run.error),
            attributes,
          },
        })
      })
    }

    if (!stepFailed && (execution.status === 'error' || execution.status === 'crashed')) {
      const service = serviceOf(workflowId) ?? workflowId
      const stopped = typeof execution.stoppedAt === 'string' ? Date.parse(execution.stoppedAt) : Number.NaN
      const at = new Date(Number.isFinite(stopped) ? stopped : Date.now()).toISOString()
      const error = execution.data?.resultData?.error
      const attributes = baseAttributes(execution, workflowId)
      errorAttributes(error, attributes)
      const detail = error?.message ? `: ${error.message}` : ''
      incidents.push({
        targetKind: N8N_EXECUTION_ERROR,
        targetName: packN8nTarget([workflowId]),
        callCount: 0,
        errorCount: 0,
        lastObservedIso: at,
        incident: {
          id: `n8n:execution:${scrubN8nText(String(execution.id), 200)}`,
          timestamp: at,
          service: scrubN8nText(service, 200),
          errorType: 'n8n-execution-failure',
          errorMessage: scrubN8nText(`n8n execution ended ${execution.status}${detail}`),
          ...errorDetail(error),
          attributes,
        },
      })
    }
  }

  const signals: ObservedSignal[] = []
  for (const t of tallies.values()) {
    signals.push({
      targetKind: t.kind,
      targetName: packN8nTarget(t.parts),
      callCount: t.calls,
      errorCount: t.errors,
      lastObservedIso: new Date(t.lastMs).toISOString(),
    })
  }
  return [...signals, ...incidents]
}
