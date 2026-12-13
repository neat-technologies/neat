import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
// The driver is a static asset; tests import its functions directly and never load Playwright.
// @ts-expect-error: a plain .mjs file with no types, by design (recon-ui.md section 2)
import * as driver from '../ui-driver/driver.mjs'
import { parseUiDriverOutput, uiDriverPath } from '../src/sandbox/ui-driver.js'

// Recon's UI driver (recon-ui.md sections 2 to 5, neat-infra#508), against fake page objects.
// A real browser run is pending the Docker go.

type Handler = (arg: unknown) => void
function fakePage(script: { status?: number | null; throwsOnGoto?: boolean; pageError?: boolean; consoleErrors?: number; shotFails?: boolean }) {
  const handlers = new Map<string, Handler[]>()
  const calls: Array<{ op: string; arg?: unknown; opts?: unknown }> = []
  return {
    calls,
    on(ev: string, h: Handler) { handlers.set(ev, [...(handlers.get(ev) ?? []), h]) },
    off(ev: string, h: Handler) { handlers.set(ev, (handlers.get(ev) ?? []).filter((x) => x !== h)) },
    async goto(url: string, opts: unknown) {
      calls.push({ op: 'goto', arg: url, opts })
      for (let i = 0; i < (script.consoleErrors ?? 0); i++) for (const h of handlers.get('console') ?? []) h({ type: () => 'error' })
      for (const h of handlers.get('console') ?? []) h({ type: () => 'log' })
      if (script.pageError) for (const h of handlers.get('pageerror') ?? []) h(new Error('boom at /secret/path'))
      if (script.throwsOnGoto) throw new Error('net::ERR_CONNECTION_REFUSED http://app/secret')
      return script.status === null ? null : { status: () => script.status ?? 200 }
    },
    async waitForLoadState(state: string, opts: unknown) { calls.push({ op: 'idle', arg: state, opts }) },
    async screenshot(opts: unknown) {
      calls.push({ op: 'shot', opts })
      if (script.shotFails) throw new Error('no')
    },
  }
}

const opts = { baseUrl: 'http://app:3000', loadTimeoutMs: 1000, idleTimeoutMs: 500, shotPath: '/out/web-chromium-000.png' }
const route = { page: { kind: 'route', template: '/shop/:id' }, path: '/shop/1' }

describe('visitPage', () => {
  it('loads a page, captures it with the repeatable settings, and counts console errors only', async () => {
    const page = fakePage({ status: 200, consoleErrors: 2 })
    const r = await driver.visitPage(page, route, opts)
    expect(r).toEqual({ page: route.page, outcome: 'loaded', statusClass: '2xx', consoleErrors: 2, captured: true })
    expect(page.calls[0]).toMatchObject({ op: 'goto', arg: 'http://app:3000/shop/1', opts: { waitUntil: 'load', timeout: 1000 } })
    expect(page.calls[1]).toMatchObject({ op: 'idle', arg: 'networkidle' })
    expect(page.calls[2]).toEqual({ op: 'shot', opts: { fullPage: true, animations: 'disabled', caret: 'hide', path: '/out/web-chromium-000.png' } })
  })

  it('breaks on a 5xx, no answer, a navigation error or an uncaught page error, and takes no screenshot', async () => {
    for (const script of [{ status: 503 }, { status: null }, { throwsOnGoto: true }, { status: 200, pageError: true }]) {
      const page = fakePage(script)
      const r = await driver.visitPage(page, route, opts)
      expect(r.outcome).toBe('broke')
      expect(r.captured).toBe(false)
      expect(page.calls.some((c) => c.op === 'shot')).toBe(false)
    }
  })

  it('keeps a 4xx as loaded, and a failed screenshot as not captured', async () => {
    expect(await driver.visitPage(fakePage({ status: 404 }), route, opts)).toMatchObject({ outcome: 'loaded', statusClass: '4xx', captured: true })
    expect(await driver.visitPage(fakePage({ status: 200, shotFails: true }), route, opts)).toMatchObject({ outcome: 'loaded', captured: false })
  })

  it('never puts a URL, a path or an error message in the result', async () => {
    const r = await driver.visitPage(fakePage({ throwsOnGoto: true, pageError: true }), route, opts)
    const text = JSON.stringify(r)
    expect(text).not.toContain('/shop/1')
    expect(text).not.toContain('secret')
    expect(text).not.toContain('http')
  })
})

describe('visitAll and visitWindows', () => {
  it('opens one fresh context per engine with the repeatable options, and names shots by index', async () => {
    const pages = [fakePage({ status: 200 }), fakePage({ status: 200 })]
    let contextOpts: unknown
    let closed = false
    const browser = {
      async newContext(o: unknown) {
        contextOpts = o
        return { newPage: async () => pages[0], close: async () => { closed = true } }
      },
    }
    const plan = { platform: 'web', baseUrl: 'http://app:3000', loadTimeoutMs: 1000, idleTimeoutMs: 500, pages: [route, { page: { kind: 'route', template: '/' }, path: '/' }] }
    const run = await driver.visitAll(browser, plan, { engine: 'chromium' }, '/out', path.posix.join)
    expect(contextOpts).toEqual({ viewport: { width: 1280, height: 720 }, reducedMotion: 'reduce', timezoneId: 'UTC', locale: 'en-US' })
    expect(closed).toBe(true)
    expect(run.engine).toBe('chromium')
    expect(run.pages.map((p: { page: unknown }) => p.page)).toEqual([route.page, { kind: 'route', template: '/' }])
    const shots = pages[0]!.calls.filter((c) => c.op === 'shot').map((c) => (c.opts as { path: string }).path)
    expect(shots).toEqual(['/out/web-chromium-000.png', '/out/web-chromium-001.png'])
  })

  it('uses the device descriptor for mobile-web and names the device', async () => {
    let contextOpts: Record<string, unknown> = {}
    const browser = { async newContext(o: Record<string, unknown>) { contextOpts = o; return { newPage: async () => fakePage({}), close: async () => {} } } }
    const plan = { platform: 'mobile-web', baseUrl: 'http://app', loadTimeoutMs: 1, idleTimeoutMs: 1, pages: [] }
    const run = await driver.visitAll(browser, plan, { engine: 'webkit', device: 'iPhone 14', deviceDescriptor: { viewport: { width: 390, height: 664 }, isMobile: true } }, '/out', path.posix.join)
    expect(contextOpts).toMatchObject({ viewport: { width: 390, height: 664 }, isMobile: true, timezoneId: 'UTC' })
    expect(run).toMatchObject({ platform: 'mobile-web', engine: 'webkit', device: 'iPhone 14' })
  })

  it('names Electron windows window:N by open order, never by title', async () => {
    const win = (fails: boolean) => ({
      title: async () => 'Secret Window',
      url: () => 'file:///home/runner/app/index.html',
      waitForLoadState: async () => { if (fails) throw new Error('x') },
      screenshot: async () => {},
    })
    const run = await driver.visitWindows({ windows: () => [win(false), win(true)] }, { loadTimeoutMs: 1 }, '/out', path.posix.join)
    expect(run.pages.map((p: { page: unknown; outcome: string }) => [p.page, p.outcome])).toEqual([
      [{ kind: 'window', n: 1 }, 'loaded'],
      [{ kind: 'window', n: 2 }, 'broke'],
    ])
    expect(JSON.stringify(run)).not.toMatch(/Secret|file:/)
  })
})

describe('compareAll and the comparator ratio', () => {
  const plan = {
    baseDir: '/b', headDir: '/h', threshold: 0.2,
    entries: [
      { platform: 'web', engine: 'chromium', page: { kind: 'route', template: '/' }, file: 'web-chromium-000.png' },
      { platform: 'web', engine: 'chromium', page: { kind: 'route', template: '/x' }, file: 'web-chromium-001.png' },
    ],
  }

  it('gives each entry a ratio, and null when a side has no screenshot', async () => {
    const files = new Set(['/b/web-chromium-000.png', '/h/web-chromium-000.png', '/h/web-chromium-001.png'])
    const read = async (f: string) => { if (!files.has(f)) throw new Error('ENOENT'); return Buffer.from(f) }
    const out = await driver.compareAll(plan, read, () => 0.0005)
    expect(out.comparisons.map((c: { ratio: number | null }) => c.ratio)).toEqual([0.0005, null])
  })

  it('reads the ratio from a Playwright-style comparator message, 0 for a match', () => {
    const ratio = driver.ratioFromComparator((_a: unknown, _b: unknown, o: { maxDiffPixels: number; threshold: number }) => {
      expect(o).toEqual({ threshold: 0.2, maxDiffPixels: 0 })
      return { errorMessage: '120 pixels (ratio 0.01 of all image pixels) are different.' }
    })
    expect(ratio(Buffer.from(''), Buffer.from(''), 0.2)).toBe(0.01)
    expect(driver.ratioFromComparator(() => null)(Buffer.from(''), Buffer.from(''), 0.2)).toBe(0)
    expect(() => driver.ratioFromComparator(() => ({ errorMessage: 'sizes differ' }))(Buffer.from(''), Buffer.from(''), 0.2)).toThrow()
  })
})

describe('core side', () => {
  it('finds the asset and never imports playwright statically in it', () => {
    const p = uiDriverPath()
    expect(p).not.toBeNull()
    const text = readFileSync(p!, 'utf8')
    expect(text).not.toMatch(/^import .*playwright/m)
    expect(text).toMatch(/await import\('playwright'\)/)
  })

  it('reads a visit or compare answer, and refuses anything else', () => {
    const visit = { runs: [{ platform: 'web', engine: 'chromium', pages: [{ page: { kind: 'route', template: '/' }, outcome: 'loaded', statusClass: '2xx', consoleErrors: 0, captured: true, title: 'leak' }] }] }
    const parsed = parseUiDriverOutput('log line\n' + JSON.stringify(visit))
    expect(parsed?.kind).toBe('visit')
    expect(JSON.stringify(parsed)).not.toContain('leak')
    expect(parseUiDriverOutput(JSON.stringify({ comparisons: [{ platform: 'web', engine: 'chromium', page: { kind: 'window', n: 1 }, ratio: 0.2 }] }))?.kind).toBe('compare')
    expect(parseUiDriverOutput(JSON.stringify({ runs: [], extra: 1 }))).toBeNull()
    expect(parseUiDriverOutput(JSON.stringify({ runs: [{ platform: 'ios', engine: 'chromium', pages: [] }] }))).toBeNull()
    expect(parseUiDriverOutput('nope')).toBeNull()
  })
})
