// The n8n public API client, the fetch half of the n8n connector (ADR-299). Every
// call is a GET through the junction (ADR-131) with the key in `X-N8N-API-KEY`.
// Passive only (connectors.md section 2): it lists executions and reads workflows,
// and never asks the instance to run, change or redact anything. Writes go through
// the gated seam (write.ts beside this file, connectors/write.ts), never here.

import { junctionFetch } from '../junction.js'
import {
  n8nApiBase,
  n8nAuthHeader,
  N8N_PROVIDER,
  type N8nConnectorConfig,
  type N8nExecution,
  type N8nExecutionPage,
  type N8nWorkflow,
  type N8nWorkflowPage,
} from './types.js'

export const DEFAULT_N8N_PAGE_SIZE = 50
export const N8N_MAX_PAGE_SIZE = 250
export const DEFAULT_N8N_MAX_PAGES = 20
// n8n Cloud Starter keeps 2,500 executions or 7 days (#1910).
export const DEFAULT_N8N_MAX_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_N8N_START_GRACE_MS = 60 * 60 * 1000

/** The junction's per-account key: the instance host. An identifier, never a secret. */
export function n8nAccountKey(baseUrl: string): string {
  try {
    return new URL(baseUrl).host
  } catch {
    return 'n8n'
  }
}

async function n8nGet<T>(url: URL, apiKey: string, baseUrl: string, fetchImpl?: typeof fetch): Promise<T> {
  const res = await junctionFetch(
    url,
    { method: 'GET', headers: { accept: 'application/json', ...n8nAuthHeader(apiKey) } },
    { provider: N8N_PROVIDER, accountKey: n8nAccountKey(baseUrl), ...(fetchImpl ? { fetchImpl } : {}) },
  )
  if (!res.ok) throw new Error(`n8n API ${url.pathname} answered ${res.status} ${res.statusText}`)
  return (await res.json()) as T
}

function finishedAt(execution: N8nExecution): number {
  return typeof execution.stoppedAt === 'string' ? Date.parse(execution.stoppedAt) : Number.NaN
}

const UNFINISHED = new Set(['new', 'running', 'waiting'])

/** Whether an execution has finished: it has a stop time and isn't still going. */
export function isFinishedExecution(execution: N8nExecution): boolean {
  if (typeof execution.status === 'string' && UNFINISHED.has(execution.status)) return false
  return Number.isFinite(finishedAt(execution))
}

/**
 * Executions that finished after `sinceIso`, with their run data, newest first.
 * Paging follows `nextCursor` and stops at the end of the list, at the page cap, or
 * at the first execution that started more than `startGraceMs` before `sinceIso`
 * (the list is newest first, so nothing older can have finished inside the window).
 */
export async function fetchExecutionsSince(
  apiKey: string,
  config: N8nConnectorConfig,
  sinceIso: string,
  fetchImpl?: typeof fetch,
): Promise<N8nExecution[]> {
  const pageSize = Math.min(Math.max(1, config.pageSize ?? DEFAULT_N8N_PAGE_SIZE), N8N_MAX_PAGE_SIZE)
  const maxPages = config.maxPages ?? DEFAULT_N8N_MAX_PAGES
  const sinceMs = Date.parse(sinceIso)
  const startFloor = sinceMs - (config.startGraceMs ?? DEFAULT_N8N_START_GRACE_MS)
  const out: N8nExecution[] = []
  const seen = new Set<string>()
  let cursor: string | null | undefined
  for (let page = 0; page < maxPages; page++) {
    const url = new URL(`${n8nApiBase(config.baseUrl)}/executions`)
    url.searchParams.set('includeData', 'true')
    url.searchParams.set('limit', String(pageSize))
    if (cursor) url.searchParams.set('cursor', cursor)
    const body = await n8nGet<N8nExecutionPage>(url, apiKey, config.baseUrl, fetchImpl)
    const rows = Array.isArray(body.data) ? body.data : []
    let older = false
    for (const execution of rows) {
      if (!execution || (typeof execution.id !== 'string' && typeof execution.id !== 'number')) continue
      const started = typeof execution.startedAt === 'string' ? Date.parse(execution.startedAt) : Number.NaN
      if (Number.isFinite(started) && started < startFloor) {
        older = true
        continue
      }
      const id = String(execution.id)
      if (seen.has(id)) continue
      seen.add(id)
      if (!isFinishedExecution(execution)) continue
      if (!(finishedAt(execution) > sinceMs)) continue
      out.push(execution)
    }
    cursor = body.nextCursor
    if (older || !cursor || rows.length === 0) break
  }
  return out
}

/** One page of workflows: the cheapest read the key authenticates against. */
export async function fetchWorkflowPage(
  apiKey: string,
  config: Pick<N8nConnectorConfig, 'baseUrl'>,
  limit = 1,
  fetchImpl?: typeof fetch,
): Promise<N8nWorkflowPage> {
  const url = new URL(`${n8nApiBase(config.baseUrl)}/workflows`)
  url.searchParams.set('limit', String(limit))
  return n8nGet<N8nWorkflowPage>(url, apiKey, config.baseUrl, fetchImpl)
}

/** Every workflow on the instance, following `nextCursor` up to a page cap. */
export async function fetchWorkflows(
  apiKey: string,
  config: Pick<N8nConnectorConfig, 'baseUrl' | 'maxPages'>,
  fetchImpl?: typeof fetch,
): Promise<N8nWorkflow[]> {
  const out: N8nWorkflow[] = []
  let cursor: string | null | undefined
  for (let page = 0; page < (config.maxPages ?? DEFAULT_N8N_MAX_PAGES); page++) {
    const url = new URL(`${n8nApiBase(config.baseUrl)}/workflows`)
    url.searchParams.set('limit', '100')
    if (cursor) url.searchParams.set('cursor', cursor)
    const body = await n8nGet<N8nWorkflowPage>(url, apiKey, config.baseUrl, fetchImpl)
    if (Array.isArray(body.data)) out.push(...body.data)
    cursor = body.nextCursor
    if (!cursor) break
  }
  return out
}

/** One workflow by id: the base a workflow update is judged against. */
export async function fetchWorkflow(
  apiKey: string,
  config: Pick<N8nConnectorConfig, 'baseUrl'>,
  workflowId: string,
  fetchImpl?: typeof fetch,
): Promise<N8nWorkflow> {
  const url = new URL(`${n8nApiBase(config.baseUrl)}/workflows/${encodeURIComponent(workflowId)}`)
  return n8nGet<N8nWorkflow>(url, apiKey, config.baseUrl, fetchImpl)
}
