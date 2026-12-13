import type { QaStep, StatusClass } from '@neat.is/types'
import { isDestructiveGet } from './destructive-get.js'
import { SAFE_METHODS, fillPathTemplate } from './routes-provider.js'

// A mined flow as sandbox steps (recon-flows.md section 4, neat#1984). Each step is the route's
// method and its template with the routes check's stand-in path values. A flow is cut at its
// first unsafe step, and what's left is a flow only with two or more steps.

export interface FlowStepInput {
  method: string
  pathTemplate: string
  // The class production most often saw at this step.
  statusClass: StatusClass
}

export type FlowCutReason = 'method' | 'destructive-get'

export type FlowSteps =
  | { steps: QaStep[]; cut?: { at: number; reason: FlowCutReason } }
  | { steps: null; cut?: { at: number; reason: FlowCutReason } }

/** Without seeded test data a mined step expects what the routes check accepts: any answer that isn't 5xx. */
export const UNSEEDED_CLASSES: readonly StatusClass[] = ['2xx', '3xx', '4xx']

/**
 * The steps for one flow. `seeded` (`.neat/recon.yml` `testData.database: seeded`) makes each
 * step expect production's class; otherwise every step expects `UNSEEDED_CLASSES`. A step is
 * safe when its method is GET or HEAD and its template is not a destructive GET (core's words
 * plus `denyWords`). Fewer than two steps left, the flow is dropped (`steps: null`). A cut says
 * where and why, so the proposal can count it.
 */
export function flowToSteps(
  flow: readonly FlowStepInput[],
  opts: { seeded?: boolean; denyWords?: readonly string[] } = {},
): FlowSteps {
  const safe = new Set<string>(SAFE_METHODS)
  let cut: { at: number; reason: FlowCutReason } | undefined
  const kept: FlowStepInput[] = []
  for (const [i, s] of flow.entries()) {
    const method = s.method.toUpperCase()
    if (!safe.has(method)) cut = { at: i, reason: 'method' }
    else if (isDestructiveGet(s.pathTemplate, opts.denyWords)) cut = { at: i, reason: 'destructive-get' }
    if (cut) break
    kept.push({ ...s, method })
  }
  if (kept.length < 2) return cut ? { steps: null, cut } : { steps: null }
  const steps: QaStep[] = kept.map((s) => ({
    name: `${s.method} ${s.pathTemplate}`.slice(0, 100),
    request: { method: s.method, path: fillPathTemplate(s.pathTemplate) },
    expect: { class: opts.seeded ? [s.statusClass] : [...UNSEEDED_CLASSES] },
  }))
  return cut ? { steps, cut } : { steps }
}
