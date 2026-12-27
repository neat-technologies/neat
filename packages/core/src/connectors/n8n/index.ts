// The n8n Cloud connector (ADR-299, connectors.md section 13). poll() lists the
// instance's finished executions since the watermark, unredacted (client.ts), and
// maps them to step-grain signals with every kept value scrubbed (map.ts, scrub.ts).
// resolve.ts fuses them onto the WorkflowNode and step symbols ADR-293's extractor
// built. The shared pipeline (connectors/index.ts) mints the OBSERVED edges and
// incidents; this module never mutates the graph (ADR-030).

import type { SymbolNode } from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import type { ResolveConnectorTarget } from '../index.js'
import type { ConnectorContext, ObservedConnector, ObservedSignal } from '../types.js'
import {
  DEFAULT_N8N_MAX_LOOKBACK_MS,
  emptyN8nFollowState,
  readExecutionWindow,
  type N8nFollowState,
  type N8nPollReport,
} from './client.js'
import { mapExecutionsToSignals, type N8nCrmLookup, type N8nServiceLookup } from './map.js'
import { createN8nResolveTarget, findN8nWorkflow, n8nStepsByName } from './resolve.js'
import { N8N_PROVIDER, readN8nCredentials, type N8nConnectorConfig } from './types.js'

export * from './client.js'
export * from './map.js'
export * from './resolve.js'
export * from './scrub.js'
export * from './stage.js'
export * from './types.js'
export * from './write.js'

/** The watermark, floored at the lookback window. */
export function n8nWindowStart(since: string | undefined, now: Date, maxLookbackMs: number): string {
  const floor = now.getTime() - maxLookbackMs
  const sinceMs = since ? Date.parse(since) : Number.NaN
  return new Date(Number.isFinite(sinceMs) && sinceMs > floor ? sinceMs : floor).toISOString()
}

export class N8nConnector implements ObservedConnector {
  readonly provider = N8N_PROVIDER
  // Executions seen unfinished (or finished after the window), read by id on later
  // ticks until they finish inside one (ADR-299 decision 2). In memory: a restarted
  // daemon starts with none. `followed` is the state of the last tick known to have
  // succeeded. A windowed tick's result waits in `staged` until the next tick starts
  // where it ended, which the poll loop does only after the tick succeeded; a failed
  // tick's result is dropped, so a run it removed is still followed on the retry.
  private followed: N8nFollowState = emptyN8nFollowState()
  private staged: { until: string; state: N8nFollowState } | null = null
  // What the last poll found besides its executions: pages, truncation, tracked and
  // lost executions. Secret-free counts.
  lastReport: N8nPollReport | null = null

  constructor(
    private readonly config: N8nConnectorConfig,
    private readonly serviceOf: N8nServiceLookup = () => undefined,
    // Test seam for the junction's fetch. Production leaves it undefined.
    private readonly fetchImpl?: typeof fetch,
    private readonly warn: (line: string) => void = (line) => console.warn(line),
    private readonly crmObjectTypesOf: N8nCrmLookup = () => [],
  ) {}

  async poll(ctx: ConnectorContext): Promise<ObservedSignal[]> {
    const { apiKey } = readN8nCredentials(ctx.credentials)
    const now = new Date()
    const sinceIso = n8nWindowStart(ctx.since, now, this.config.maxLookbackMs ?? DEFAULT_N8N_MAX_LOOKBACK_MS)
    const untilIso = ctx.until && Number.isFinite(Date.parse(ctx.until)) ? ctx.until : now.toISOString()
    if (this.staged && ctx.since === this.staged.until) this.followed = this.staged.state
    this.staged = null
    const { executions, report, next } = await readExecutionWindow(
      apiKey,
      this.config,
      { sinceIso, untilIso },
      this.followed,
      this.fetchImpl,
    )
    // A one-shot caller (no `until`) has no next tick to confirm it, so its result
    // stands at once.
    if (ctx.until) this.staged = { until: untilIso, state: next }
    else this.followed = next
    this.lastReport = report
    if (report.truncated) {
      this.warn(`[neatd] n8n poll read ${report.pagesRead} pages and stopped at the page cap; older executions in the window were not read`)
    }
    if (report.lost > 0) {
      this.warn(`[neatd] n8n poll lost ${report.lost} tracked execution(s): pruned by the instance or over the tracking cap`)
    }
    return mapExecutionsToSignals(executions, this.serviceOf, this.crmObjectTypesOf)
  }

  pollWarning(): string | undefined {
    const r = this.lastReport
    const unread = [
      ...(r?.truncated ? [`older executions not read: the poll stopped at its page limit`] : []),
      ...(r && r.lost > 0 ? [`some executions not read: ${r.lost} it was following can no longer be followed`] : []),
    ]
    return unread.length > 0 ? unread.join('; ') : undefined
  }
}

/** The connector and its resolver, built together because both read the graph. */
export function createN8nConnector(
  graph: NeatGraph,
  config: N8nConnectorConfig,
  fetchImpl?: typeof fetch,
): { connector: ObservedConnector; resolveTarget: ResolveConnectorTarget } {
  if (typeof config.baseUrl !== 'string' || config.baseUrl.length === 0) {
    throw new Error('n8n connector: options.baseUrl is required')
  }
  const serviceOf: N8nServiceLookup = (workflowId) => findN8nWorkflow(graph, workflowId)?.service
  // A step's CRM object types, read off the step the extractor wrote (ADR-304).
  const crmObjectTypesOf: N8nCrmLookup = (workflowId, stepName) => {
    const workflow = findN8nWorkflow(graph, workflowId)
    const step = workflow ? n8nStepsByName(graph, workflow).get(stepName) : undefined
    if (!step) return []
    return (graph.getNodeAttributes(step) as SymbolNode).crmAccess?.objectTypes ?? []
  }
  return {
    connector: new N8nConnector(config, serviceOf, fetchImpl, undefined, crmObjectTypesOf),
    resolveTarget: createN8nResolveTarget(graph),
  }
}
