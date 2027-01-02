// Recon's UI driver (recon-ui.md sections 2 to 5, neat-infra#508).
//
// A static asset: core copies this file, as text, into the UI driver image's build context and
// runs it there with `node driver.mjs <plan.json> <out-dir>`. It is never compiled, bundled or
// type-checked against Playwright, so no NEAT package depends on Playwright (the confinement
// audit, packages/core/test/audits/playwright-confinement.test.ts). Playwright is imported only
// inside `main`, from the pinned image.
//
// Input: a plan (below) with concrete paths. They stay in the container. Output: one JSON line
// on stdout, `{ runs: UiEngineRun[] }` or `{ comparisons: UiComparison[] }` (@neat.is/types
// recon-ui.ts), naming pages by route template, flow step name or `window:N` only. Screenshots
// are written to <out-dir> by index, never by path or title.
//
// Plan, visit mode:
//   { mode: 'visit', baseUrl, platform, engines: [{ engine, device? }],
//     pages: [{ page: UiPage, path }], loadTimeoutMs, idleTimeoutMs,
//     electron?: { args: string[] }, report?: { budgetMs, deny: string[] } }
//   `report` is for declared pages, reported and never judged (section 3): no screenshot, each page
//   says when it ended on another path, and no page is started past the budget.
// Plan, compare mode:
//   { mode: 'compare', baseDir, headDir, threshold, entries: [{ platform, engine, page, baseFile, headFile }] }
// Plan, replay mode (recon-ui-flows.md section 3):
//   { mode: 'replay', baseUrl, engine, device?, stepTimeoutMs, flows: [{ name, path, inputs, steps, anchors }] }
//   Output: { replays: [{ name, result }] }, each result passed / step-missing / anchor-failed / not-run.

import { fileURLToPath } from 'node:url'

export const VIEWPORT = { width: 1280, height: 720 }

/** The browser context options that make a screenshot repeatable (recon-ui.md section 5). */
export function contextOptions(device) {
  return {
    ...(device ?? { viewport: VIEWPORT }),
    reducedMotion: 'reduce',
    timezoneId: 'UTC',
    locale: 'en-US',
  }
}

/** The screenshot options (recon-ui.md section 5). */
export const SCREENSHOT_OPTIONS = { fullPage: true, animations: 'disabled', caret: 'hide' }

/** A status class, or null for no answer. */
export function statusClass(status) {
  if (typeof status !== 'number' || status < 200 || status > 599) return null
  return `${Math.floor(status / 100)}xx`
}

/** The screenshot file for one page: by platform, engine and index, never by path or title. */
export function shotName(platform, engine, index) {
  return `${platform}-${engine}-${String(index).padStart(3, '0')}.png`
}

// The same sign-in words and deny rule core reads (sandbox/ui-app-pages.ts, destructive-get.ts). This
// file imports nothing of core's, so a test holds the two to the same answers.
const SIGN_IN = /(^|[^a-z0-9])(log-?in|sign-?in|log_in|sign_in|auth|authorize|oauth2?|sso|saml)([^a-z0-9]|$)/i

/** Where a page ended up, when that isn't the path it was opened at: `sign-in` or `redirect`, never the path. */
export function landedAt(baseUrl, wanted, url) {
  let to
  try {
    to = new URL(url)
  } catch {
    return 'redirect'
  }
  const bare = (p) => p.replace(/\/+$/, '') || '/'
  const from = new URL(wanted, baseUrl)
  const home = to.origin === from.origin
  if (home && bare(to.pathname) === bare(from.pathname)) return null
  return SIGN_IN.test(home ? to.pathname : to.hostname + to.pathname) ? 'sign-in' : 'redirect'
}

/** True when a request to `url` holds a denied word as a whole word in its path; one that won't decode counts. */
export function deniedUrl(url, words) {
  let path
  try {
    path = new URL(url).pathname
    for (let i = 0; i < 4 && path.includes('%'); i++) path = decodeURIComponent(path)
  } catch {
    return true
  }
  // In the same forms core judges (destructive-get.ts).
  const forms = [path, path.replace(/[\t\r\n]/g, '')].map((f) => f.toLowerCase())
  return words.some((w) => {
    const match = new RegExp(`(^|[^a-z0-9])${w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`)
    return forms.some((f) => match.test(f))
  })
}

/** Stop a declared page's own navigations to a denied path at once. Everything else is `guardProxy`'s. */
export async function guardRequests(context, deny) {
  await context.route('**/*', (route) => {
    const request = route.request()
    return request.resourceType() === 'document' && deniedUrl(request.url(), deny) ? route.abort() : route.continue()
  })
}

/**
 * A proxy inside the driver's container that every request of a declared page's browser goes through.
 * One to a denied path is answered 204 and never sent: a redirect's next hop, a beacon, a prefetch and
 * an image included, none of which Playwright's `route` sees. 204 leaves a navigation where it was and
 * throws nothing in the page, so NEAT's own guard never makes a page read as broken.
 */
export async function guardProxy(deny, http) {
  const server = http.createServer((req, res) => {
    if (deniedUrl(req.url, deny)) return void res.writeHead(204).end()
    const up = http.request(req.url, { method: req.method, headers: req.headers }, (from) => {
      res.writeHead(from.statusCode, from.headers)
      from.pipe(res)
    })
    // No answer upstream is no answer here, as it is without the proxy.
    up.on('error', () => res.destroy())
    res.on('close', () => up.destroy())
    req.pipe(up)
  })
  // TLS and web sockets: the sandbox network has no route out, and a path in a tunnel can't be read.
  server.on('connect', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'))
  server.on('clientError', (_err, socket) => socket.destroy())
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => (server.closeAllConnections(), server.close()) }
}

/**
 * Visit one page on an open browser page object and report what happened, with no concrete
 * path, text or title in the result. `page` is Playwright's Page, or a fake with the same
 * methods in tests: on, off, goto, waitForLoadState, screenshot.
 */
export async function visitPage(page, entry, opts) {
  let consoleErrors = 0
  let threw = false
  const onConsole = (msg) => {
    if (msg.type() === 'error') consoleErrors++
  }
  const onPageError = () => {
    threw = true
  }
  page.on('console', onConsole)
  page.on('pageerror', onPageError)
  let status = null
  let navigated = false
  try {
    const response = await page.goto(opts.baseUrl + entry.path, { waitUntil: 'load', timeout: opts.loadTimeoutMs })
    status = response ? response.status() : null
    navigated = true
    await page.waitForLoadState('networkidle', { timeout: opts.idleTimeoutMs }).catch(() => {})
  } catch {
    navigated = false
  }
  const broke = !navigated || status === null || status >= 500 || threw
  let captured = false
  const landed = opts.report && !broke ? landedAt(opts.baseUrl, entry.path, page.url()) : null
  if (!broke && !opts.report) {
    try {
      await page.screenshot({ ...SCREENSHOT_OPTIONS, path: opts.shotPath })
      captured = true
    } catch {
      captured = false
    }
  }
  page.off('console', onConsole)
  page.off('pageerror', onPageError)
  return { page: entry.page, outcome: broke ? 'broke' : 'loaded', statusClass: statusClass(status), consoleErrors, captured, ...(landed ? { landed } : {}) }
}

/** How long a page, its context or the browser gets to close. Playwright puts no limit on it, and a page that keeps navigating can hold it open for good (neat#2760). */
const CLOSE_TIMEOUT_MS = 5_000

/** Close it, or leave it behind after the limit. Says whether it closed; never throws. */
export async function closeWithin(target, ms = CLOSE_TIMEOUT_MS) {
  let timer
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
  })
  const closed = Promise.resolve()
    .then(() => target.close())
    .then(() => true, () => true)
  return Promise.race([closed, late]).finally(() => clearTimeout(timer))
}

/** Watch where a page's main frame goes. `looping()` is true once it has left the first address and come back twice. */
function watchLoop(page) {
  let first = null
  let last = null
  let returns = 0
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) return
    const at = frame.url().split(/[?#]/)[0]
    if (first === null) first = at
    else if (at === first && last !== first) returns++
    last = at
  })
  return { looping: () => returns >= 2 }
}

/**
 * Visit every planned page on one engine, in plan order, on one fresh browser context.
 * `browser` is Playwright's Browser or a fake with newContext().
 */
export async function visitAll(browser, plan, run, outDir, join) {
  const closeMs = plan.closeTimeoutMs ?? CLOSE_TIMEOUT_MS
  let context = await browser.newContext(contextOptions(run.deviceDescriptor))
  const results = []
  const until = plan.report ? Date.now() + plan.report.budgetMs : Infinity
  try {
    if (plan.report) await guardRequests(context, plan.report.deny)
    let page = await context.newPage()
    for (let i = 0; i < plan.pages.length; i++) {
      if (Date.now() >= until) break
      // A page of its own per declared page, so one that redirects late can't move the next.
      if (plan.report && i > 0) {
        // One that won't close is left behind with its context, so it can't hold up the next.
        if (!(await closeWithin(page, closeMs))) {
          await closeWithin(context, closeMs)
          context = await browser.newContext(contextOptions(run.deviceDescriptor))
          await guardRequests(context, plan.report.deny)
        }
        page = await context.newPage()
      }
      const loop = plan.report ? watchLoop(page) : null
      const shot = shotName(plan.platform, run.engine, i)
      const result = await visitPage(page, plan.pages[i], {
        baseUrl: plan.baseUrl,
        loadTimeoutMs: plan.loadTimeoutMs,
        idleTimeoutMs: plan.idleTimeoutMs,
        shotPath: join(outDir, shot),
        report: plan.report !== undefined,
      })
      if (loop?.looping() && result.outcome === 'loaded' && result.landed !== 'sign-in') result.landed = 'loop'
      // Each captured result names its own screenshot, so pairing never depends on position.
      results.push(result.captured ? { ...result, shot } : result)
    }
  } finally {
    await closeWithin(context, closeMs)
  }
  return { platform: plan.platform, engine: run.engine, ...(run.device ? { device: run.device } : {}), pages: results }
}

/**
 * An Electron app's windows in the order they opened, from Playwright's `window` event over the
 * whole load bound (recon-ui.md section 3): a window that opens late still counts, which reading
 * `windows()` once would miss. `app` is Playwright's ElectronApplication or a fake with on/windows.
 */
export async function collectWindows(app, boundMs, wait = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const seen = []
  const health = new Map()
  // Each window is watched from the moment it appears: an error it throws while loading happens long before the
  // visit below, so listening only then would miss it (seen on a real run, #2181).
  const add = (w) => {
    if (seen.includes(w)) return
    seen.push(w)
    const h = { threw: false, consoleErrors: 0 }
    health.set(w, h)
    w.on?.('pageerror', () => {
      h.threw = true
    })
    w.on?.('console', (msg) => {
      if (msg.type() === 'error') h.consoleErrors++
    })
  }
  app.on('window', add)
  const open = app.windows()
  for (const w of open) add(w)
  // A window already open when watching began may have loaded, and thrown, before anyone listened: the app's first
  // window does, as it opens while Electron starts (seen on a real run, #2181). Load it again, now watched. Base and
  // head are reloaded the same way, so the comparison stays like for like.
  for (const w of open) await w.reload?.({ timeout: boundMs }).catch(() => undefined)
  await wait(boundMs)
  return { windows: () => [...seen], health: (w) => health.get(w) }
}

/**
 * Report an Electron app's windows by open order (recon-ui.md section 3). `app` is Playwright's
 * ElectronApplication or a fake with windows().
 */
export async function visitWindows(app, plan, outDir, join) {
  const results = []
  const windows = app.windows()
  for (let i = 0; i < windows.length; i++) {
    const win = windows[i]
    // The health collectWindows has kept since the window appeared; a window from elsewhere is watched from now.
    let h = app.health?.(win)
    const onPageError = () => {
      h.threw = true
    }
    const onConsole = (msg) => {
      if (msg.type() === 'error') h.consoleErrors++
    }
    const own = !h
    if (own) {
      h = { threw: false, consoleErrors: 0 }
      win.on?.('pageerror', onPageError)
      win.on?.('console', onConsole)
    }
    let captured = false
    let loaded = false
    try {
      await win.waitForLoadState('load', { timeout: plan.loadTimeoutMs })
      loaded = true
      if (!h.threw) {
        await win.screenshot({ ...SCREENSHOT_OPTIONS, path: join(outDir, shotName('electron', 'electron', i)) })
        captured = true
      }
    } catch {
      captured = false
    }
    if (own) {
      win.off?.('pageerror', onPageError)
      win.off?.('console', onConsole)
    }
    const broke = !loaded || h.threw
    const consoleErrors = h.consoleErrors
    results.push({ page: { kind: 'window', n: i + 1 }, outcome: broke ? 'broke' : 'loaded', statusClass: null, consoleErrors, captured, ...(captured ? { shot: shotName('electron', 'electron', i) } : {}) })
  }
  return { platform: 'electron', engine: 'electron', pages: results }
}

/**
 * Compare each entry's base and head screenshot. `compare(a, b)` gives the changed-pixel ratio,
 * or throws; a missing file on either side is a null ratio.
 */
export async function compareAll(plan, readFile, compare) {
  const comparisons = []
  for (const e of plan.entries) {
    let ratio = null
    try {
      const [a, b] = await Promise.all([readFile(`${plan.baseDir}/${e.baseFile}`), readFile(`${plan.headDir}/${e.headFile}`)])
      ratio = compare(a, b, plan.threshold)
    } catch {
      ratio = null
    }
    comparisons.push({ platform: e.platform, engine: e.engine, page: e.page, ratio: typeof ratio === 'number' && ratio >= 0 && ratio <= 1 ? ratio : null })
  }
  return { comparisons }
}

/** A PNG's width and height from its IHDR chunk, or null when the bytes aren't a PNG. */
export function pngSize(buf) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (!buf || buf.length < 24 || sig.some((b, i) => buf[i] !== b)) return null
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

/**
 * The changed-pixel ratio from Playwright's own comparator, in the pinned image. Two
 * screenshots of different sizes (a full-page height change) differ entirely: ratio 1. Same
 * size: a null result is a match, otherwise the message's changed-pixel count over the image's
 * pixels. The printed ratio is rounded, so it's never read. No count in the message throws,
 * and the entry's ratio is null.
 */
export function ratioFromComparator(comparator) {
  return (a, b, threshold) => {
    const sa = pngSize(a)
    const sb = pngSize(b)
    if (!sa || !sb) throw new Error('not a PNG')
    if (sa.width !== sb.width || sa.height !== sb.height) return 1
    const result = comparator(a, b, { threshold, maxDiffPixels: 0 })
    if (result === null) return 0
    const m = /([0-9]+) pixels? \(ratio/.exec(result.errorMessage ?? '')
    if (!m) throw new Error('comparator gave no pixel count')
    const pixels = sa.width * sa.height
    return pixels === 0 ? 1 : Math.min(1, Number(m[1]) / pixels)
  }
}

/**
 * Playwright's own screenshot comparator. Playwright 1.66 exports it from `lib/coreBundle` as
 * `utils.getComparator` and no longer exports `lib/utils`; older versions did the reverse.
 */
export async function loadComparator(load = (s) => import(s)) {
  try {
    const core = await load('playwright-core/lib/coreBundle')
    const get = core?.utils?.getComparator ?? core?.default?.utils?.getComparator
    if (typeof get === 'function') return get
  } catch {}
  const utils = await load('playwright-core/lib/utils')
  return utils.getComparator
}

/**
 * Replay one recorded flow on an open page (recon-ui-flows.md section 3), with no model. Elements are
 * found by exact role and name; a step whose element doesn't show within the bound is step-missing at
 * its 1-based number. At the end every present anchor must show and every absent one must not.
 * `page` is Playwright's Page, or a fake with getByRole, goto, goBack, keyboard, mouse,
 * waitForLoadState and waitForTimeout.
 */
export async function replayFlow(page, flow, opts) {
  const timeout = opts.stepTimeoutMs
  const settle = async () => {
    await page.waitForLoadState('networkidle', { timeout: 2_000 }).catch(() => {})
  }
  const find = async (role, label) => {
    const loc = page.getByRole(role, { name: label, exact: true }).first()
    try {
      await loc.waitFor({ state: 'visible', timeout })
      return loc
    } catch {
      return null
    }
  }
  try {
    await page.goto(opts.baseUrl + flow.path, { waitUntil: 'load', timeout: opts.loadTimeoutMs ?? 30_000 })
  } catch {
    // The app booted but its start page didn't load: the app's, not the driver's (neat-c7's review of #2279).
    return { status: 'not-run', reason: 'repo-timeout' }
  }
  await settle()
  for (let i = 0; i < flow.steps.length; i++) {
    const step = flow.steps[i]
    if (step.op === 'press' || step.op === 'fill') {
      const loc = await find(step.role, step.label)
      if (!loc) return { status: 'step-missing', step: i + 1 }
      try {
        if (step.op === 'press') await loc.click({ timeout })
        else await loc.fill(String(flow.inputs[step.input] ?? ''), { timeout })
      } catch {
        // Found but couldn't be acted on (covered, disabled, not editable): that step doesn't work.
        return { status: 'step-missing', step: i + 1 }
      }
    } else if (step.op === 'type') await page.keyboard.type(String(flow.inputs[step.input] ?? ''))
    else if (step.op === 'enter') await page.keyboard.press('Enter')
    else if (step.op === 'back') await page.goBack({ timeout }).catch(() => {})
    else if (step.op === 'scroll-down') await page.mouse.wheel(0, 600)
    else if (step.op === 'scroll-up') await page.mouse.wheel(0, -600)
    else if (step.op === 'wait') await page.waitForTimeout(500)
    // hide-keyboard has nothing to do in a browser.
    await settle()
  }
  const failed = []
  for (let i = 0; i < flow.anchors.present.length; i++) {
    const a = flow.anchors.present[i]
    if (!(await find(a.role, a.label))) failed.push({ index: i, kind: 'present' })
  }
  for (let i = 0; i < flow.anchors.absent.length; i++) {
    const a = flow.anchors.absent[i]
    const count = await page.getByRole(a.role, { name: a.label, exact: true }).count()
    if (count > 0) failed.push({ index: i, kind: 'absent' })
  }
  return failed.length > 0 ? { status: 'anchor-failed', anchors: failed } : { status: 'passed' }
}

/** Replay every flow of a plan, each in a fresh context, so one flow's state never leaks into the next. */
export async function replayAll(browser, plan, deviceDescriptor) {
  const replays = []
  for (const flow of plan.flows) {
    const context = await browser.newContext(contextOptions(deviceDescriptor))
    try {
      const page = await context.newPage()
      let result
      try {
        result = await replayFlow(page, flow, plan)
      } catch (err) {
        result = { status: 'not-run', reason: `driver: ${String(err?.name ?? 'error').slice(0, 40)}` }
      }
      replays.push({ name: flow.name, result })
    } finally {
      await closeWithin(context)
    }
  }
  return { replays }
}

async function main() {
  const [planPath, outDir] = process.argv.slice(2)
  const fs = await import('node:fs/promises')
  const path = await import('node:path')
  const plan = JSON.parse(await fs.readFile(planPath, 'utf8'))
  if (outDir) await fs.mkdir(outDir, { recursive: true })
  let out
  if (plan.mode === 'replay') {
    const pw = await import('playwright')
    const browser = await pw[plan.engine ?? 'chromium'].launch()
    try {
      out = await replayAll(browser, plan, plan.device ? pw.devices[plan.device] : undefined)
    } finally {
      await closeWithin(browser)
    }
  } else if (plan.mode === 'compare') {
    out = await compareAll(plan, (f) => fs.readFile(f), ratioFromComparator((await loadComparator())('image/png')))
  } else if (plan.platform === 'electron') {
    const { _electron } = await import('playwright')
    // The app's own Electron, from its install (recon-ui.md section 3). The container is the
    // sandbox, so Electron's Chromium sandbox is off, as Playwright's Chromium has it in a container.
    const appDir = plan.electron?.appDir ?? '/app'
    const rel = (await fs.readFile(`${appDir}/node_modules/electron/path.txt`, 'utf8').catch(() => '')).trim()
    const app = await _electron.launch({
      ...(rel ? { executablePath: `${appDir}/node_modules/electron/dist/${rel}` } : {}),
      args: ['--no-sandbox', appDir],
      cwd: appDir,
      timeout: plan.loadTimeoutMs,
    })
    try {
      out = { runs: [await visitWindows(await collectWindows(app, plan.loadTimeoutMs), plan, outDir, path.join)] }
    } finally {
      await closeWithin(app)
    }
  } else {
    const pw = await import('playwright')
    const runs = []
    const guard = plan.report ? await guardProxy(plan.report.deny, await import('node:http')) : null
    for (const e of plan.engines) {
      // `<-loopback>`: the browser's own loopback goes through the guard too.
      const browser = await pw[e.engine].launch(guard ? { proxy: { server: guard.url, bypass: '<-loopback>' } } : {})
      try {
        const deviceDescriptor = e.device ? pw.devices[e.device] : undefined
        runs.push(await visitAll(browser, plan, { ...e, deviceDescriptor }, outDir, path.join))
      } finally {
        await closeWithin(browser)
      }
    }
    guard?.close()
    out = { runs }
  }
  await new Promise((resolve) => process.stdout.write(JSON.stringify(out) + '\n', resolve))
  // A browser left behind would keep this process, and so the container, running.
  process.exit(0)
}

// Run only as `node driver.mjs ...`, never on import (tests import the functions above).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // A failure says what kind it was (an error name or code, never a message, which can quote a path).
  main().catch((err) => {
    process.stderr.write(`driver failed: ${String(err?.code ?? err?.name ?? 'error').slice(0, 64)}\n`)
    process.exitCode = 1
  })
}
