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

export const DEFAULT_N8N_PAGE_SIZE = 100
export const N8N_MAX_PAGE_SIZE = 250
// 30 pages of 100 covers Cloud Starter's whole retention (2,500 executions) in one
// backfill. Past it a tick stops paging and says so (ADR-299 decision 2).
export const DEFAULT_N8N_MAX_PAGES = 30
// n8n Cloud Starter keeps 2,500 executions or 7 days (#1910).
export const DEFAULT_N8N_MAX_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_N8N_START_GRACE_MS = 60 * 60 * 1000
// Unfinished executions tracked across ticks, at most.
export const N8N_MAX_PENDING = 500
// Executions already counted as lost for not fitting under N8N_MAX_PENDING, kept so
// one is counted once however many ticks see it. Oldest forgotten first past this.
export const N8N_MAX_UNTRACKED_REMEMBERED = 5000

/**
 * The follow state a poll carries between ticks: executions being followed by id,
 * and those that didn't fit and were already counted as lost. A read never changes
 * the state it is given; it returns the next one, and the caller keeps it only once
 * the tick that read it has succeeded.
 */
export interface N8nFollowState {
  pending: ReadonlySet<string>
  untracked: ReadonlySet<string>
}

export function emptyN8nFollowState(): N8nFollowState {
  return { pending: new Set(), untracked: new Set() }
}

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

// A GET where 404 means the resource is gone (a pruned execution), not a failure.
async function n8nGetOrNull<T>(url: URL, apiKey: string, baseUrl: string, fetchImpl?: typeof fetch): Promise<T | null> {
  const res = await junctionFetch(
    url,
    { method: 'GET', headers: { accept: 'application/json', ...n8nAuthHeader(apiKey) } },
    { provider: N8N_PROVIDER, accountKey: n8nAccountKey(baseUrl), ...(fetchImpl ? { fetchImpl } : {}) },
  )
  if (res.status === 404) return null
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

/** What one read of the window found besides the executions themselves. */
export interface N8nPollReport {
  pagesRead: number
  // The page cap ended paging while the list went on inside the window. Executions
  // further down were not read this tick (ADR-299 decision 2).
  truncated: boolean
  // Executions not finished inside the window, tracked to be read by id later.
  pending: number
  // Executions this tick found it can't follow: tracked ones the instance no longer
  // has (pruned), and ones that didn't fit under the tracking cap. Each execution is
  // counted once, on the tick that first finds it lost.
  lost: number
}

export interface N8nExecutionWindow {
  sinceIso: string
  untilIso: string
}

/**
 * Executions to count for the window `(since, until]`, with their run data.
 *
 * The list is newest first and judged on `stoppedAt`, so each finished execution
 * falls in exactly one window. Paging follows `nextCursor` and stops after the page
 * that reaches an execution started more than `startGraceMs` before `since`, at the
 * end of the list, or at the page cap (reported as `truncated`).
 *
 * An execution seen unfinished, or finished after `until`, is followed: put in the
 * returned state's `pending` and read by id on later ticks until it has finished
 * inside a window, however long it runs. It is counted once, then dropped from
 * `pending`. One the instance no longer has is dropped and counted lost. The state
 * passed in is never changed, so a tick that fails after this read leaves every
 * followed execution in place for the retry.
 */
export async function readExecutionWindow(
  apiKey: string,
  config: N8nConnectorConfig,
  window: N8nExecutionWindow,
  state: N8nFollowState,
  fetchImpl?: typeof fetch,
): Promise<{ executions: N8nExecution[]; report: N8nPollReport; next: N8nFollowState }> {
  const pending = new Set(state.pending)
  const untracked = new Set(state.untracked)
  const pageSize = Math.min(Math.max(1, config.pageSize ?? DEFAULT_N8N_PAGE_SIZE), N8N_MAX_PAGE_SIZE)
  const maxPages = config.maxPages ?? DEFAULT_N8N_MAX_PAGES
  const sinceMs = Date.parse(window.sinceIso)
  const untilMs = Date.parse(window.untilIso)
  const startFloor = sinceMs - (config.startGraceMs ?? DEFAULT_N8N_START_GRACE_MS)
  const out: N8nExecution[] = []
  const seen = new Set<string>()
  const report: N8nPollReport = { pagesRead: 0, truncated: false, pending: 0, lost: 0 }

  const track = (id: string): void => {
    if (pending.has(id)) return
    if (pending.size >= N8N_MAX_PENDING) {
      // Counted once: a later tick that sees it again knows it is already lost.
      if (untracked.has(id)) return
      untracked.add(id)
      if (untracked.size > N8N_MAX_UNTRACKED_REMEMBERED) untracked.delete(untracked.values().next().value as string)
      report.lost++
      return
    }
    untracked.delete(id)
    pending.add(id)
  }

  const consider = (execution: N8nExecution): void => {
    const id = String(execution.id)
    if (!isFinishedExecution(execution) || finishedAt(execution) > untilMs) {
      track(id)
      return
    }
    untracked.delete(id)
    const wasPending = pending.delete(id)
    // A tracked execution was never counted, so it counts whenever it finishes.
    if (wasPending || finishedAt(execution) > sinceMs) out.push(execution)
  }

  let cursor: string | null | undefined
  for (let page = 0; page < maxPages; page++) {
    const url = new URL(`${n8nApiBase(config.baseUrl)}/executions`)
    url.searchParams.set('includeData', 'true')
    url.searchParams.set('limit', String(pageSize))
    if (cursor) url.searchParams.set('cursor', cursor)
    const body = await n8nGet<N8nExecutionPage>(url, apiKey, config.baseUrl, fetchImpl)
    report.pagesRead++
    const rows = Array.isArray(body.data) ? body.data : []
    let older = false
    for (const execution of rows) {
      if (!execution || (typeof execution.id !== 'string' && typeof execution.id !== 'number')) continue
      const id = String(execution.id)
      if (seen.has(id)) continue
      seen.add(id)
      const started = typeof execution.startedAt === 'string' ? Date.parse(execution.startedAt) : Number.NaN
      if (Number.isFinite(started) && started < startFloor) older = true
      consider(execution)
    }
    cursor = body.nextCursor
    if (older || !cursor || rows.length === 0) break
    if (page === maxPages - 1) report.truncated = true
  }

  // Tracked executions the pages didn't reach: read each by id.
  for (const id of [...pending]) {
    if (seen.has(id)) continue
    const url = new URL(`${n8nApiBase(config.baseUrl)}/executions/${encodeURIComponent(id)}`)
    url.searchParams.set('includeData', 'true')
    const execution = await n8nGetOrNull<N8nExecution>(url, apiKey, config.baseUrl, fetchImpl)
    if (!execution) {
      pending.delete(id)
      report.lost++
      continue
    }
    consider({ ...execution, id })
  }
  report.pending = pending.size
  return { executions: out, report, next: { pending, untracked } }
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
