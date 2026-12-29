import {
  UI_VISUAL_MAX_DIFF_RATIO,
  type GateUnknownReason,
  type ReservedUiPlatform,
  type UiComparison,
  type UiPage,
  type UiPlatform,
  type UiSideResult,
} from '@neat.is/types'
import { emptyPass, type GateProviderResult } from '../gate-providers.js'

// The `ui` and `visual` conditions from a UI run's results (recon-ui.md section 6, Recon J4).
// Pure. Booting, driving the browser and comparing screenshots happen in the driver image;
// this only reads the JSON it returns.

/** A side that couldn't run at all: no Docker, no image, no boot, no browser, out of budget. */
export interface UiUnavailable {
  reason?: GateUnknownReason
  detail: string
}

export interface UiVerdictInput {
  /** The platforms judged, from planUiPlatforms. Empty means `ui` and `visual` aren't in the run. */
  platforms: readonly UiPlatform[]
  /** Reserved platforms the suite named, for the coverage note. */
  reserved: readonly ReservedUiPlatform[]
  /** Pages planned per platform before the cap (planUiPages' `total`; an Electron app's windows). */
  planned: Readonly<Partial<Record<UiPlatform, number>>>
  head: UiSideResult | UiUnavailable
  /** Base's result for the pages it was asked: all of them when `visual` is in the run, else only head's broken ones. Absent when base wasn't booted. */
  base?: UiSideResult | UiUnavailable
  /** GET routes that broke on head and count only if base serves them as a page (recon-ui.md section 3). */
  brokenOnHead?: number
  comparisons?: readonly UiComparison[]
  /** The resolved suite's `checks` (recon-suite.md section 3). */
  checks: Readonly<Record<string, 'block' | 'warn'>>
  /** The `platform engine` pairs in this run, from the plan (enginesFor), whether or not they ran. */
  runEngines: readonly string[]
  /** The `platform engine` pairs whose determinism is proven (recon-ui.md section 5). */
  provenEngines: readonly string[]
}

export interface UiConditionOut {
  result: GateProviderResult
  required: boolean
}

export function pageKey(page: UiPage): string {
  if (page.kind === 'route') return `route ${page.template}`
  if (page.kind === 'flow') return page.step
  return `window:${page.n}`
}

const isUnavailable = (side: UiSideResult | UiUnavailable | undefined): side is UiUnavailable =>
  side !== undefined && !('runs' in side)

function outcomes(side: UiSideResult): Map<string, 'loaded' | 'broke'> {
  const out = new Map<string, 'loaded' | 'broke'>()
  for (const run of side.runs) for (const p of run.pages) out.set(`${run.platform} ${run.engine} ${pageKey(p.page)}`, p.outcome)
  return out
}

/** `{ note, covered, total }`: pages visited on every engine a platform ran, of those planned. */
function coverage(input: UiVerdictInput, head: UiSideResult | null): { note: string; covered: number; total: number } {
  const note = input.reserved.length > 0 ? `pages visited; ${input.reserved.join(', ')} not built yet` : 'pages visited'
  let total = 0
  let covered = 0
  for (const platform of input.platforms) {
    total += input.planned[platform] ?? 0
    if (!head) continue
    const runs = head.runs.filter((r) => r.platform === platform)
    if (runs.length === 0) continue
    const seen = runs.map((r) => new Set(r.pages.map((p) => pageKey(p.page))))
    covered += [...seen[0]!].filter((k) => seen.every((s) => s.has(k))).length
  }
  return { note, covered: Math.min(covered, total), total }
}

/**
 * The run's `ui` and `visual` conditions, with whether each is required, or null when the run
 * has no built platform (both are left out, recon-ui.md section 1). `ui` is required unless
 * `checks.ui` is `warn`. `visual` is required only when `checks.visual` is `block` and the
 * determinism experiment has passed; until then it's unknown (`visual-unproven`) and never
 * affects `passed`.
 */
export function uiConditions(input: UiVerdictInput): { ui: UiConditionOut; visual: UiConditionOut } | null {
  if (input.platforms.length === 0) return null
  const head = isUnavailable(input.head) ? null : input.head
  const cov = coverage(input, head)
  const uiRequired = input.checks['ui'] !== 'warn'
  // Proven per engine (recon-ui.md section 5): visual is required, with block, only when every
  // engine in the run is proven; pages on an unproven engine are never judged.
  const proven = new Set(input.provenEngines)
  const allProven = input.runEngines.length > 0 && input.runEngines.every((e) => proven.has(e))
  const anyProven = input.runEngines.some((e) => proven.has(e))
  const unprovenEngines = input.runEngines.filter((e) => !proven.has(e))
  const visualRequired = input.checks['visual'] === 'block' && allProven

  const unknown = (name: string, detail: string, reason?: GateUnknownReason): GateProviderResult => ({
    name, status: 'unknown', detail, ...(reason ? { reason } : {}), coverage: cov,
  })

  // Head couldn't run: both unknown, with its reason.
  if (isUnavailable(input.head)) {
    const { reason, detail } = input.head
    return {
      ui: { result: unknown('ui', detail, reason), required: uiRequired },
      visual: { result: unknown('visual', detail, reason), required: visualRequired },
    }
  }

  // ui: a page that loaded on base and breaks on head.
  const headOut = outcomes(input.head)
  const brokeOnHead = [...headOut].filter(([, o]) => o === 'broke').map(([k]) => k)
  let ui: GateProviderResult
  const brokenOnHead = input.brokenOnHead ?? 0
  if (brokenOnHead > 0 && brokeOnHead.length === 0 && isUnavailable(input.base)) {
    // Only base could say whether these were pages, so nothing can say the change broke none.
    ui = unknown('ui', `${brokenOnHead} GET ${brokenOnHead === 1 ? 'route' : 'routes'} broke on head and base couldn't be checked: ${input.base.detail}`, input.base.reason)
  } else if (headOut.size === 0) {
    // Nothing visited is never a pass when pages were planned. With none planned there was
    // nothing to visit, the way `routes` passes with no route to call.
    ui = cov.total! > 0
      ? unknown('ui', `no page was visited of ${cov.total} planned`)
      : emptyPass('ui', 'no pages to visit', { ...cov, empty: 'nothing-to-check' })
  } else if (brokeOnHead.length === 0) {
    ui = { name: 'ui', status: 'pass', judged: true, detail: `${headOut.size} page visits, none broke on head`, coverage: cov }
  } else if (input.base === undefined || isUnavailable(input.base)) {
    const why = isUnavailable(input.base) ? input.base.detail : 'base was not booted'
    ui = unknown('ui', `${brokeOnHead.length} page visits broke on head and base couldn't be checked: ${why}. Broke on head: ${brokeOnHead.slice(0, 5).join('; ')}${brokeOnHead.length > 5 ? '; ...' : ''}`, isUnavailable(input.base) ? input.base.reason : undefined)
  } else {
    const baseOut = outcomes(input.base)
    const regressed = brokeOnHead.filter((k) => baseOut.get(k) === 'loaded')
    const unasked = brokeOnHead.filter((k) => !baseOut.has(k))
    const both = brokeOnHead.length - regressed.length - unasked.length
    if (regressed.length > 0) {
      ui = { name: 'ui', status: 'fail', detail: `${regressed.length} page visits broke on head that loaded on base: ${regressed.slice(0, 5).join('; ')}${regressed.length > 5 ? '; ...' : ''}`, coverage: cov }
    } else if (unasked.length > 0) {
      ui = unknown('ui', `${unasked.length} page visits broke on head and weren't checked on base`)
    } else {
      ui = { name: 'ui', status: 'pass', judged: true, detail: `${headOut.size} page visits; ${both} broke on base and head alike`, coverage: cov }
    }
  }

  // visual: a page's screenshot changed past the threshold.
  let visual: GateProviderResult
  const all = input.comparisons ?? []
  const comps = all.filter((c) => proven.has(`${c.platform} ${c.engine}`))
  const unjudged = all.length - comps.length
  if (!anyProven) {
    visual = unknown('visual', 'visual is not judged until the determinism experiment passes', 'visual-unproven')
  } else if (isUnavailable(input.base)) {
    visual = unknown('visual', input.base.detail, input.base.reason)
  } else if (input.base === undefined) {
    visual = unknown('visual', 'base was not booted, so there is nothing to compare')
  } else if (comps.length === 0) {
    visual = cov.total! > 0
      ? unknown('visual', `no page was compared of ${cov.total} planned`)
      : emptyPass('visual', 'no pages to compare', { ...cov, empty: 'nothing-to-check' })
  } else {
    const over = comps.filter((c) => c.ratio !== null && c.ratio > UI_VISUAL_MAX_DIFF_RATIO)
    const missing = comps.filter((c) => c.ratio === null)
    const label = (c: UiComparison) => `${c.platform} ${c.engine} ${pageKey(c.page)}`
    if (over.length > 0) {
      visual = { name: 'visual', status: 'fail', detail: `${over.length} of ${comps.length} pages changed past ${UI_VISUAL_MAX_DIFF_RATIO * 100}%: ${over.slice(0, 5).map(label).join('; ')}${over.length > 5 ? '; ...' : ''}`, coverage: cov }
    } else if (missing.length > 0) {
      visual = unknown('visual', `${missing.length} of ${comps.length} pages couldn't be captured on base or head`)
    } else {
      visual = { name: 'visual', status: 'pass', judged: true, detail: `${comps.length} pages within ${UI_VISUAL_MAX_DIFF_RATIO * 100}%`, coverage: cov }
    }
  }
  // A pass on the proven engines says nothing about the others: their pages stay unproven.
  if (anyProven && unprovenEngines.length > 0 && visual.status === 'pass') {
    visual = unknown('visual', `${visual.detail} on proven engines; ${unjudged} pages on ${unprovenEngines.join(', ')} not judged until their determinism is proven`, 'visual-unproven')
  }

  return { ui: { result: ui, required: uiRequired }, visual: { result: visual, required: visualRequired } }
}
