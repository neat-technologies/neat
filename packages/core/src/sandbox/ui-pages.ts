import { UI_PAGE_CAP, type QaStep, type UiPage, type UiPagePlan } from '@neat.is/types'
import { isDestructiveGet } from './destructive-get.js'
import { isDeniedStep, parseFlowStepName } from './flow-steps.js'

// Which pages a Recon UI run visits on web and mobile-web (recon-ui.md section 3, Recon J4).
// Pure and deterministic. Routes are those the run's `routes` check called that answered 2xx
// with an HTML body. Flows are the accepted flows' steps the run selected. Electron visits
// windows, not pages, so it has no page plan. A flow with a step base's deny list matches is
// skipped whole through `isDeniedStep`, the same test the `steps` check uses, so the two
// readers can't disagree (recon-flows.md section 5).

/** One answer the `routes` check got: the template it called, the status, and the content type. */
export interface RouteAnswer {
  template: string
  status: number | null
  contentType?: string
}

/** True for a 2xx answer whose content type is HTML, parameters ignored. */
export function servesPage(answer: RouteAnswer): boolean {
  if (answer.status === null || answer.status < 200 || answer.status > 299) return false
  const media = (answer.contentType ?? '').split(';')[0]!.trim().toLowerCase()
  return media === 'text/html'
}

/**
 * The page plan. Routes come first, sorted by template, then flows in the order given (the
 * suite's). A route on the destructive-GET list is never planned. Flows go in whole or not
 * at all, so a walk is never cut mid-flow. A flow that doesn't fit in what's left of the cap
 * is skipped, and later, shorter ones can still fit. A flow with a step `isDeniedStep`
 * matches under base's deny words is skipped whole and listed in `denied`. `total` counts every
 * page planned before the cap and every denied flow's steps, for the coverage note.
 */
export function planUiPages(input: {
  routes: readonly RouteAnswer[]
  flowSteps: readonly QaStep[]
  denyWords?: readonly string[]
  cap?: number
}): UiPagePlan {
  const cap = input.cap ?? UI_PAGE_CAP
  const templates = [
    ...new Set(
      input.routes.filter((r) => servesPage(r) && !isDestructiveGet(r.template, input.denyWords ?? [])).map((r) => r.template),
    ),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  const flows = new Map<string, Array<{ n: number; step: QaStep }>>()
  for (const step of input.flowSteps) {
    const parsed = parseFlowStepName(step.name)
    if (!parsed) continue
    const list = flows.get(parsed.ref) ?? []
    if (!list.some((s) => s.n === parsed.n)) list.push({ n: parsed.n, step })
    flows.set(parsed.ref, list)
  }

  const pages: UiPage[] = []
  const denied: UiPagePlan['denied'] = []
  let total = 0
  for (const template of templates) {
    total++
    if (pages.length < cap) pages.push({ kind: 'route', template })
  }
  for (const [flow, steps] of flows) {
    steps.sort((a, b) => a.n - b.n)
    total += steps.length
    if (steps.some((s) => isDeniedStep(s.step, input.denyWords ?? []))) {
      denied.push({ flow, reason: 'destructive-get' })
      continue
    }
    if (pages.length + steps.length > cap) continue
    for (const s of steps) pages.push({ kind: 'flow', flow, step: s.step.name })
  }
  return { pages, total, denied }
}
