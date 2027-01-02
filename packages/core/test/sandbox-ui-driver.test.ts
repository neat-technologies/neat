import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
// The driver is a static asset; tests import its functions directly and never load Playwright.
// @ts-expect-error: a plain .mjs file with no types, by design (recon-ui.md section 2)
import * as driver from '../ui-driver/driver.mjs'
import { parseUiDriverOutput, uiDriverPath } from '../src/sandbox/ui-driver.js'
import { UiPageResultSchema } from '@neat.is/types'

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

describe('collecting Electron windows', () => {
  it('keeps every window in open order, a late one included, each once', async () => {
    const handlers: Array<(w: unknown) => void> = []
    const first = { id: 1 }
    const late = { id: 2 }
    const app = { on: (_ev: string, h: (w: unknown) => void) => handlers.push(h), windows: () => [first] }
    const got = await driver.collectWindows(app, 10, async () => {
      for (const h of handlers) h(first) // the first window's event, after windows() already had it
      for (const h of handlers) h(late)
    })
    expect(got.windows()).toEqual([first, late])
  })

  it('breaks a window that threw while it loaded, before the visit, and counts its console errors once', async () => {
    type H = (x: unknown) => void
    const mk = () => {
      const hs = new Map<string, H[]>()
      return {
        emit: (ev: string, x: unknown) => (hs.get(ev) ?? []).forEach((h) => h(x)),
        on(ev: string, h: H) { hs.set(ev, [...(hs.get(ev) ?? []), h]) },
        off() {},
        waitForLoadState: async () => {},
        screenshot: async () => {},
        reloads: 0,
        async reload() { this.reloads++ },
      }
    }
    const early = mk()
    const late = mk()
    const handlers: H[] = []
    const app = { on: (_ev: string, h: H) => handlers.push(h), windows: () => [early] }
    const got = await driver.collectWindows(app, 10, async () => {
      // Both happen during the load bound, long before visitWindows runs.
      early.emit('console', { type: () => 'error' })
      for (const h of handlers) h(late)
      late.emit('pageerror', new Error('boom on head'))
    })
    const run = await driver.visitWindows(got, { loadTimeoutMs: 1 }, '/out', path.posix.join)
    expect(run.pages.map((p: { outcome: string; consoleErrors: number; captured: boolean }) => [p.outcome, p.consoleErrors, p.captured])).toEqual([
      ['loaded', 1, true],
      ['broke', 0, false],
    ])
    // The window already open when watching began is loaded again, watched; the late one isn't.
    expect([early.reloads, late.reloads]).toEqual([1, 0])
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

  it('leaves a page that will not close behind, keeps what it has, and opens the next in a fresh context', async () => {
    const never = () => new Promise<void>(() => {})
    const made: string[] = []
    const guarded: string[] = []
    const browser = {
      async newContext() {
        const id = `context ${made.length + 1}`
        made.push(id)
        // The first context's page never closes, and neither does the context.
        const stuck = made.length === 1
        const page = () => Object.assign(fakePage({ status: 200 }), { url: () => 'http://app:3000/shop/1', close: stuck ? never : async () => {} })
        return { route: async () => void guarded.push(id), newPage: async () => page(), close: stuck ? never : async () => {} }
      },
    }
    const plan = { platform: 'web', baseUrl: 'http://app:3000', loadTimeoutMs: 1000, idleTimeoutMs: 500, closeTimeoutMs: 20, pages: [route, route, route], report: { budgetMs: 60_000, deny: [] } }
    const run = await driver.visitAll(browser, plan, { engine: 'chromium' }, '/out', path.posix.join)
    expect(run.pages.map((p: { outcome: string }) => p.outcome)).toEqual(['loaded', 'loaded', 'loaded'])
    // One fresh context, guarded like the first, and not one per page after it.
    expect(made).toEqual(['context 1', 'context 2'])
    expect(guarded).toEqual(made)
    // A judged run's last context may not close either.
    const judged = { newContext: async () => ({ newPage: async () => fakePage({ status: 200 }), close: never }) }
    expect((await driver.visitAll(judged, { ...plan, report: undefined }, { engine: 'chromium' }, '/out', path.posix.join)).pages).toHaveLength(3)
  }, 5000)

  it('says a page kept going back and forth, and only when it did', async () => {
    const visit = async (trips: string[]) => {
      let at = ''
      const main = { url: () => `http://app:3000${at}` }
      const seen: Handler[] = []
      const page = Object.assign(fakePage({ status: 200 }), { url: main.url, mainFrame: () => main, close: async () => {}, on: (ev: string, h: Handler) => void (ev === 'framenavigated' && seen.push(h)) })
      page.waitForLoadState = async () => { for (at of trips) for (const h of seen) h(main) }
      const browser = { newContext: async () => ({ route: async () => {}, newPage: async () => page, close: async () => {} }) }
      const plan = { platform: 'web', baseUrl: 'http://app:3000', loadTimeoutMs: 1, idleTimeoutMs: 1, pages: [route], report: { budgetMs: 60_000, deny: [] } }
      return (await driver.visitAll(browser, plan, { engine: 'chromium' }, '/out', path.posix.join)).pages[0].landed
    }
    expect(await visit(['/shop/1', '/b', '/shop/1', '/b', '/shop/1'])).toBe('loop')
    expect(await visit(['/shop/1', '/b', '/shop/1', '/b', '/shop/1', '/b'])).toBe('loop')
    expect(await visit(['/shop/1', '/b', '/shop/1', '/b', '/shop/1', '/login'])).toBe('sign-in')
    // Once there and back, or a page that only changes its own query, isn't a loop.
    expect(await visit(['/shop/1', '/b', '/shop/1'])).toBeUndefined()
    expect(await visit(['/shop/1', '/shop/1?a=1', '/shop/1', '/shop/1?a=2', '/shop/1'])).toBeUndefined()
  })

  it('uses the device descriptor for mobile-web and names the device', async () => {
    let contextOpts: Record<string, unknown> = {}
    const browser = { async newContext(o: Record<string, unknown>) { contextOpts = o; return { newPage: async () => fakePage({}), close: async () => {} } } }
    const plan = { platform: 'mobile-web', baseUrl: 'http://app', loadTimeoutMs: 1, idleTimeoutMs: 1, pages: [] }
    const run = await driver.visitAll(browser, plan, { engine: 'webkit', device: 'iPhone 14', deviceDescriptor: { viewport: { width: 390, height: 664 }, isMobile: true } }, '/out', path.posix.join)
    expect(contextOpts).toMatchObject({ viewport: { width: 390, height: 664 }, isMobile: true, timezoneId: 'UTC' })
    expect(run).toMatchObject({ platform: 'mobile-web', engine: 'webkit', device: 'iPhone 14' })
  })

  it('names Electron windows window:N by open order, never by title, and breaks one that throws', async () => {
    const win = (opts: { fails?: boolean; throws?: boolean; consoleErrors?: number }) => {
      const handlers = new Map<string, Handler[]>()
      return {
        title: async () => 'Secret Window',
        url: () => 'file:///home/runner/app/index.html',
        on(ev: string, h: Handler) { handlers.set(ev, [...(handlers.get(ev) ?? []), h]) },
        off() {},
        waitForLoadState: async () => {
          for (let i = 0; i < (opts.consoleErrors ?? 0); i++) for (const h of handlers.get('console') ?? []) h({ type: () => 'error' })
          if (opts.throws) for (const h of handlers.get('pageerror') ?? []) h(new Error('at file:///home/runner'))
          if (opts.fails) throw new Error('x')
        },
        screenshot: async () => {},
      }
    }
    const run = await driver.visitWindows({ windows: () => [win({ consoleErrors: 1 }), win({ fails: true }), win({ throws: true })] }, { loadTimeoutMs: 1 }, '/out', path.posix.join)
    expect(run.pages.map((p: { page: unknown; outcome: string; consoleErrors: number; captured: boolean }) => [p.page, p.outcome, p.consoleErrors, p.captured])).toEqual([
      [{ kind: 'window', n: 1 }, 'loaded', 1, true],
      [{ kind: 'window', n: 2 }, 'broke', 0, false],
      [{ kind: 'window', n: 3 }, 'broke', 0, false],
    ])
    // Only a captured window names its screenshot.
    expect(run.pages.map((p: { shot?: string }) => p.shot)).toEqual(['electron-electron-000.png', undefined, undefined])
    expect(JSON.stringify(run)).not.toMatch(/Secret|file:/)
  })
})

describe('compareAll and the comparator ratio', () => {
  const plan = {
    baseDir: '/b', headDir: '/h', threshold: 0.2,
    entries: [
      { platform: 'web', engine: 'chromium', page: { kind: 'route', template: '/' }, baseFile: 'web-chromium-000.png', headFile: 'web-chromium-000.png' },
      { platform: 'web', engine: 'chromium', page: { kind: 'route', template: '/x' }, baseFile: 'web-chromium-001.png', headFile: 'web-chromium-001.png' },
    ],
  }

  it('accepts a bare screenshot name on a result, and rejects a path', () => {
    const base = { page: { kind: 'route', template: '/' }, outcome: 'loaded', statusClass: '2xx', consoleErrors: 0, captured: true }
    expect(UiPageResultSchema.safeParse({ ...base, shot: 'web-chromium-000.png' }).success).toBe(true)
    expect(UiPageResultSchema.safeParse({ ...base, shot: 'mobile-web-chromium-012.png' }).success).toBe(true)
    for (const shot of ['../x-000.png', '/tmp/web-chromium-000.png', 'web-chromium-000.png/..', 'web chromium-000.png']) {
      expect(UiPageResultSchema.safeParse({ ...base, shot }).success).toBe(false)
    }
  })

  it("reads each side's own file", async () => {
    const read = async (f: string) => Buffer.from(f)
    const seen: string[] = []
    await driver.compareAll({ ...plan, entries: [{ ...plan.entries[0], baseFile: 'web-chromium-002.png' }] }, async (f: string) => { seen.push(f); return read(f) }, () => 0)
    expect(seen.sort()).toEqual(['/b/web-chromium-002.png', '/h/web-chromium-000.png'])
  })

  it('gives each entry a ratio, and null when a side has no screenshot', async () => {
    const files = new Set(['/b/web-chromium-000.png', '/h/web-chromium-000.png', '/h/web-chromium-001.png'])
    const read = async (f: string) => { if (!files.has(f)) throw new Error('ENOENT'); return Buffer.from(f) }
    const out = await driver.compareAll(plan, read, () => 0.0005)
    expect(out.comparisons.map((c: { ratio: number | null }) => c.ratio)).toEqual([0.0005, null])
  })

  // A PNG header with a given size: the signature and an IHDR chunk, enough for pngSize.
  const png = (width: number, height: number) => {
    const b = Buffer.alloc(33)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0)
    b.writeUInt32BE(13, 8)
    b.write('IHDR', 12, 'ascii')
    b.writeUInt32BE(width, 16)
    b.writeUInt32BE(height, 20)
    return b
  }

  it('reads the size from a PNG header, and null from anything else', () => {
    expect(driver.pngSize(png(1280, 720))).toEqual({ width: 1280, height: 720 })
    expect(driver.pngSize(Buffer.from('not a png at all, really not'))).toBeNull()
  })

  it('computes the ratio from the pixel count, not the rounded printed ratio', () => {
    // 1280x720 = 921600 pixels; 3686 changed is 0.4%, which Playwright prints as "ratio 0.00".
    const ratio = driver.ratioFromComparator((_a: unknown, _b: unknown, o: { maxDiffPixels: number; threshold: number }) => {
      expect(o).toEqual({ threshold: 0.2, maxDiffPixels: 0 })
      return { errorMessage: '3686 pixels (ratio 0.00 of all image pixels) are different.' }
    })
    expect(ratio(png(1280, 720), png(1280, 720), 0.2)).toBeCloseTo(3686 / 921600, 10)
    expect(ratio(png(1280, 720), png(1280, 720), 0.2)).toBeGreaterThan(0.001)
    expect(driver.ratioFromComparator(() => null)(png(10, 10), png(10, 10), 0.2)).toBe(0)
  })

  it('calls two screenshots of different sizes entirely different, without asking the comparator', () => {
    let asked = false
    const ratio = driver.ratioFromComparator(() => { asked = true; return null })
    expect(ratio(png(1280, 2000), png(1280, 2400), 0.2)).toBe(1)
    expect(asked).toBe(false)
  })

  it('throws, so the entry is null, when the message has no count or a side is not a PNG', () => {
    expect(() => driver.ratioFromComparator(() => ({ errorMessage: 'something else' }))(png(1, 1), png(1, 1), 0.2)).toThrow()
    expect(() => driver.ratioFromComparator(() => null)(Buffer.from('x'), png(1, 1), 0.2)).toThrow()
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

describe('loading the comparator across Playwright versions', () => {
  it('takes utils.getComparator from lib/coreBundle (1.66) and falls back to lib/utils', async () => {
    const fromCore = () => 'core'
    expect(await driver.loadComparator(async (s: string) => (s.endsWith('coreBundle') ? { utils: { getComparator: fromCore } } : {}))).toBe(fromCore)
    const fromUtils = () => 'utils'
    const loaded = await driver.loadComparator(async (s: string) => {
      if (s.endsWith('coreBundle')) throw Object.assign(new Error('x'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' })
      return { getComparator: fromUtils }
    })
    expect(loaded).toBe(fromUtils)
  })

  it('throws when neither path loads, so the driver fails loudly instead of comparing nothing', async () => {
    await expect(driver.loadComparator(async () => { throw Object.assign(new Error('x'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }) })).rejects.toBeTruthy()
  })
})
