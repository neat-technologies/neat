// The n8n Cloud connector's shapes (ADR-299, connectors.md section 13). The API
// shapes mirror what n8n's public API returns, as recorded on #1910; only the fields
// this connector reads are declared, and every one is optional where the API can
// leave it out.

export const N8N_PROVIDER = 'n8n'

export interface N8nConnectorConfig {
  // The instance URL with no `/api/v1` (`https://acme.app.n8n.cloud`). On hosted this
  // is the connection's `projectRef`. A self-hosted path prefix is kept.
  baseUrl: string
  // Executions per page. n8n caps it at 250.
  pageSize?: number
  // Defensive cap on cursor paging per poll.
  maxPages?: number
  // How far back a poll reads with no watermark, or an old one.
  maxLookbackMs?: number
  // How long before the watermark an execution may have started and still be read,
  // so a long run that finished after the watermark isn't missed.
  startGraceMs?: number
}

export interface N8nCredentials {
  apiKey: string
}

/** The `{ apiKey }` record poll() reads. Throws a secret-free error when it's missing. */
export function readN8nCredentials(credentials: Record<string, unknown>): N8nCredentials {
  const apiKey = credentials.apiKey
  if (typeof apiKey !== 'string' || apiKey.length === 0) {
    throw new Error('n8n connector: credentials.apiKey is required')
  }
  return { apiKey }
}

/** `<baseUrl>/api/v1`, from a base URL with or without a trailing slash. */
export function n8nApiBase(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '').replace(/\/api\/v1$/, '')}/api/v1`
}

/** The only header the n8n API key travels in. */
export function n8nAuthHeader(apiKey: string): Record<string, string> {
  return { 'X-N8N-API-KEY': apiKey }
}

/** The write target for one workflow. An identifier, never a value. */
export function n8nWorkflowTarget(workflowId: string): string {
  return `n8n:workflow:${workflowId}`
}

export interface N8nRunSource {
  previousNode?: string
  previousNodeOutput?: number
  previousNodeRun?: number
}

export interface N8nNodeError {
  name?: string
  message?: string
  description?: string | null
  httpCode?: string | number | null
}

// One run of one node inside an execution (`data.resultData.runData[<name>][]`).
export interface N8nTaskRun {
  startTime?: number
  executionTime?: number
  executionStatus?: string
  source?: Array<N8nRunSource | null> | null
  error?: N8nNodeError
  // Item data. Read on the wire, never kept (ADR-299 decision 6).
  data?: unknown
}

export interface N8nExecution {
  id: string | number
  workflowId?: string | number
  mode?: string
  status?: string
  finished?: boolean
  startedAt?: string | null
  stoppedAt?: string | null
  data?: {
    resultData?: {
      runData?: Record<string, N8nTaskRun[] | undefined>
      error?: N8nNodeError
      lastNodeExecuted?: string
    }
  }
}

export interface N8nExecutionPage {
  data?: N8nExecution[]
  nextCursor?: string | null
}

export interface N8nWorkflow {
  id?: string
  name?: string
  active?: boolean
  nodes?: Array<{ name?: string; [k: string]: unknown }>
  connections?: Record<string, unknown>
  settings?: Record<string, unknown>
  staticData?: unknown
  [k: string]: unknown
}

export interface N8nWorkflowPage {
  data?: N8nWorkflow[]
  nextCursor?: string | null
}

// Signal kinds. The packed target name is a JSON array of the workflow id and step
// names: read by resolve.ts, never stored.
export const N8N_STEP_RUN = 'n8n-step-run'
export const N8N_STEP_CALL = 'n8n-step-call'
export const N8N_STEP_ERROR = 'n8n-step-error'
export const N8N_EXECUTION_ERROR = 'n8n-execution-error'
// A run of a step that reads or writes a CRM object: `[workflowId, step, objectType]` (ADR-304).
export const N8N_STEP_CRM = 'n8n-step-crm'

export function packN8nTarget(parts: string[]): string {
  return JSON.stringify(parts)
}

export function unpackN8nTarget(name: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(name)
    if (!Array.isArray(parsed) || parsed.some((p) => typeof p !== 'string')) return null
    return parsed as string[]
  } catch {
    return null
  }
}

// What `PUT /api/v1/workflows/{id}` takes. Anything else on a workflow is refused
// by the API, so the writer sends only these.
export const N8N_WRITABLE_WORKFLOW_FIELDS = ['name', 'nodes', 'connections', 'settings', 'staticData'] as const

/** The payload of an `update-workflow` write. */
export interface N8nWorkflowUpdatePayload {
  workflowId: string
  workflow: {
    name: string
    nodes: unknown[]
    connections: Record<string, unknown>
    settings: Record<string, unknown>
    staticData?: unknown
  }
}

/** The writable part of a workflow, with `settings` defaulted as the API requires. */
export function writableWorkflow(workflow: N8nWorkflow): N8nWorkflowUpdatePayload['workflow'] {
  return {
    name: typeof workflow.name === 'string' ? workflow.name : '',
    nodes: Array.isArray(workflow.nodes) ? workflow.nodes : [],
    connections: workflow.connections && typeof workflow.connections === 'object' ? workflow.connections : {},
    settings: workflow.settings && typeof workflow.settings === 'object' ? workflow.settings : {},
    ...(workflow.staticData !== undefined && workflow.staticData !== null ? { staticData: workflow.staticData } : {}),
  }
}
