import { describe, expect, it } from 'vitest'
import { GateConditionSchema, type UiPage, type UiPageResult, type UiSideResult } from '@neat.is/types'
import { uiConditions, type UiVerdictInput } from '../src/sandbox/ui-verdict.js'

// The `ui` and `visual` conditions (recon-ui.md section 6, neat-infra#508).

const home: UiPage = { kind: 'route', template: '/' }
const shop: UiPage = { kind: 'route', template: '/shop/:id' }
const res = (page: UiPage, outcome: 'loaded' | 'broke'): UiPageResult => ({
  page, outcome, statusClass: outcome === 'loaded' ? '2xx' : '5xx', consoleErrors: 0, captured: outcome === 'loaded',
})
const side = (...pages: UiPageResult[]): UiSideResult => ({ runs: [{ platform: 'web', engine: 'chromium', pages }] })

function input(over: Partial<UiVerdictInput>): UiVerdictInput {
  return {
    platforms: ['web'],
    reserved: [],
    planned: { web: 2 },
    head: side(res(home, 'loaded'), res(shop, 'loaded')),
    checks: {},
    runEngines: ['web chromium'],
    provenEngines: ['web chromium'],
    ...over,
  }
}

function valid(out: ReturnType<typeof uiConditions>) {
  for (const c of [out!.ui.result, out!.visual.result]) expect(GateConditionSchema.safeParse(c).success).toBe(true)
  return out!
}

describe('uiConditions', () => {
  it('leaves both out when no platform is built', () => {
    expect(uiConditions(input({ platforms: [], reserved: ['ios'] }))).toBeNull()
  })

  it('passes ui when nothing broke on head, with the page coverage', () => {
    const out = valid(uiConditions(input({ base: side(res(home, 'loaded'), res(shop, 'loaded')), comparisons: [] })))
    expect(out.ui.result.status).toBe('pass')
    expect(out.ui.result.coverage).toEqual({ note: 'pages visited', covered: 2, total: 2 })
    expect(out.ui.required).toBe(true)
  })

  it('fails ui on a page that loaded on base and broke on head, naming the template only', () => {
    const out = valid(uiConditions(input({
      head: side(res(home, 'loaded'), res(shop, 'broke')),
      base: side(res(shop, 'loaded')),
    })))
    expect(out.ui.result.status).toBe('fail')
    expect(out.ui.result.detail).toContain('web chromium route /shop/:id')
    expect(out.ui.result.detail).not.toContain('|')
  })

  it('passes ui when a page broke on both sides, and is unknown when base was not asked', () => {
    const both = valid(uiConditions(input({ head: side(res(shop, 'broke')), base: side(res(shop, 'broke')) })))
    expect(both.ui.result.status).toBe('pass')
    const unasked = valid(uiConditions(input({ head: side(res(shop, 'broke')), base: side() })))
    expect(unasked.ui.result.status).toBe('unknown')
  })

  it('makes both unknown with the reason when head could not run', () => {
    const out = valid(uiConditions(input({ head: { reason: 'sandbox-unavailable', detail: 'no Docker' } })))
    expect(out.ui.result).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect(out.visual.result).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect(out.ui.result.coverage).toEqual({ note: 'pages visited', covered: 0, total: 2 })
  })

  it('names reserved platforms in the coverage note', () => {
    const out = valid(uiConditions(input({ reserved: ['android', 'ios'], base: side(), comparisons: [] })))
    expect(out.ui.result.coverage?.note).toBe('pages visited; android, ios not built yet')
  })

  it('counts a page as covered only when every engine of its platform visited it', () => {
    const head: UiSideResult = {
      runs: [
        { platform: 'web', engine: 'chromium', pages: [res(home, 'loaded'), res(shop, 'loaded')] },
        { platform: 'web', engine: 'webkit', pages: [res(home, 'loaded')] },
      ],
    }
    const out = valid(uiConditions(input({ head, base: side(), comparisons: [] })))
    expect(out.ui.result.coverage).toEqual({ note: 'pages visited', covered: 1, total: 2 })
  })

  it('is unknown, never a pass, when pages were planned and none was visited', () => {
    const out = valid(uiConditions(input({ head: side(), base: side(), comparisons: [] })))
    expect(out.ui.result.status).toBe('unknown')
    expect(out.visual.result.status).toBe('unknown')
    expect(out.ui.required).toBe(true)
  })

  it('passes both, saying so, when no page was planned', () => {
    const out = valid(uiConditions(input({ planned: { web: 0 }, head: side(), base: side(), comparisons: [] })))
    expect(out.ui.result).toMatchObject({ status: 'pass', detail: 'no pages to visit' })
    expect(out.visual.result).toMatchObject({ status: 'pass', detail: 'no pages to compare' })
    // A pass that checked nothing says so in the closed field (neat-infra#757).
    expect(out.ui.result.coverage).toMatchObject({ covered: 0, total: 0, empty: 'nothing-to-check' })
    expect(out.visual.result.coverage).toMatchObject({ total: 0, empty: 'nothing-to-check' })
  })

  it('lets checks.ui warn make ui non-required', () => {
    expect(uiConditions(input({ checks: { ui: 'warn' } }))!.ui.required).toBe(false)
  })
})

describe('visual', () => {
  const base = side(res(home, 'loaded'), res(shop, 'loaded'))
  const comp = (page: UiPage, ratio: number | null) => ({ platform: 'web' as const, engine: 'chromium' as const, page, ratio })

  it('warns by default: non-required even when it fails', () => {
    const out = valid(uiConditions(input({ base, comparisons: [comp(home, 0.5)] })))
    expect(out.visual.result.status).toBe('fail')
    expect(out.visual.required).toBe(false)
  })

  it('blocks with checks.visual block once determinism is proven', () => {
    const out = valid(uiConditions(input({ base, comparisons: [comp(home, 0.5)], checks: { visual: 'block' } })))
    expect(out.visual.required).toBe(true)
  })

  it('stays unknown and non-required until determinism is proven, even with block', () => {
    const out = valid(uiConditions(input({ base, comparisons: [comp(home, 0.5)], checks: { visual: 'block' }, provenEngines: [] })))
    expect(out.visual.result).toMatchObject({ status: 'unknown', reason: 'visual-unproven' })
    expect(out.visual.required).toBe(false)
  })

  it('is proven per engine: an unproven engine in the run keeps visual unknown and non-required', () => {
    const wk = { platform: 'web' as const, engine: 'webkit' as const, page: home, ratio: 0.5 }
    const out = valid(uiConditions(input({ base, comparisons: [comp(home, 0), wk], checks: { visual: 'block' }, runEngines: ['web chromium', 'web webkit'] })))
    expect(out.visual.result).toMatchObject({ status: 'unknown', reason: 'visual-unproven' })
    expect(out.visual.result.detail).toContain('web webkit')
    expect(out.visual.required).toBe(false)
  })

  it('still fails on a proven engine when another engine is unproven, non-required', () => {
    const out = valid(uiConditions(input({ base, comparisons: [comp(home, 0.5)], checks: { visual: 'block' }, runEngines: ['web chromium', 'web firefox'] })))
    expect(out.visual.result.status).toBe('fail')
    expect(out.visual.required).toBe(false)
  })

  it('treats the mobile-web device and Electron as unproven, even on Chromium', () => {
    for (const runEngines of [['mobile-web chromium'], ['electron electron']]) {
      const out = valid(uiConditions(input({ base, comparisons: [comp(home, 0.5)], checks: { visual: 'block' }, runEngines })))
      expect(out.visual.result).toMatchObject({ status: 'unknown', reason: 'visual-unproven' })
      expect(out.visual.required).toBe(false)
    }
  })

  it('passes at or under 0.1% and fails over it', () => {
    expect(valid(uiConditions(input({ base, comparisons: [comp(home, 0.001), comp(shop, 0)] }))).visual.result.status).toBe('pass')
    expect(valid(uiConditions(input({ base, comparisons: [comp(home, 0.0011)] }))).visual.result.status).toBe('fail')
  })

  it('is unknown when base was booted but nothing was compared', () => {
    expect(valid(uiConditions(input({ base, comparisons: [] }))).visual.result.status).toBe('unknown')
  })

  it('is unknown when a page could not be captured, and when base was not booted', () => {
    expect(valid(uiConditions(input({ base, comparisons: [comp(home, null)] }))).visual.result.status).toBe('unknown')
    expect(valid(uiConditions(input({}))).visual.result.status).toBe('unknown')
  })

  it('names an Electron window by its open order', () => {
    const out = valid(uiConditions(input({
      platforms: ['electron'], planned: { electron: 1 },
      head: { runs: [{ platform: 'electron', engine: 'electron', pages: [res({ kind: 'window', n: 1 }, 'loaded')] }] },
      base: { runs: [] },
      comparisons: [{ platform: 'electron', engine: 'electron', page: { kind: 'window', n: 1 }, ratio: 0.2 }],
      runEngines: ['electron electron'], provenEngines: ['electron electron'],
    })))
    expect(out.visual.result.detail).toContain('electron electron window:1')
  })
})
