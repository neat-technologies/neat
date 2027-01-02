import { createHash, randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  UI_PAGE_CAP,
  UI_PLATFORMS,
  type GateUnknownReason,
  type QaStep,
  type UiComparison,
  type UiEngine,
  type UiPage,
  type UiPlatform,
  type UiPlatformPlan,
  type UiSideResult,
  type UiDriverReplayOutput,
  type UiFlowRecording,
} from '@neat.is/types'
import type { AppAnswer, GateConditionProvider, GateContext, GateProviderResult } from '../gate-providers.js'
import { gateDeadlineFromEnv } from '../gate-progress.js'
import { databaseBeside } from './database-beside.js'
import { readSeededDatabase } from './seeded-postgres.js'
import { bootFailureReason, DRIVER_IMAGE, withSandboxedApp, type AppResponse, type BootedApp } from './app.js'
import { buildImage, DEFAULT_LIMITS, removeBuild, removeContainer, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { copyBuildContext } from './context.js'
import { parseFlowStepName, planQaSteps } from './flow-steps.js'
import { readQaConfig } from './qa-config.js'
import { fillPathTemplate, routePlan } from './routes-provider.js'
import { declaredPages, openPages, pageBudgetMs, pageCapLeft, pagePlatform, pagesForBase, pagesNotWalked, withDeclaredPages, type DeclaredPage, type PageOutcome } from './ui-app-pages.js'
import { parseUiDriverOutput, uiDriverPath } from './ui-driver.js'
import { planUiPages } from './ui-pages.js'
import { isDestructiveGet } from './destructive-get.js'
import { servesPage } from './page-answer.js'
import { planUiPlatforms } from './ui-platforms.js'
import { pageKey, uiConditions, type UiUnavailable } from './ui-verdict.js'

// The `ui` and `visual` conditions as gate providers (recon-ui.md sections 2 to 6, Recon J4).
// One shared run per gate context feeds both: boot head, find its HTML pages, drive them on
// each platform and engine, boot base for the same pages, compare. The browser work goes
// through a UiDriver, so the orchestration here is tested with a fake one. The Docker-backed
// driver runs the static driver asset in the pinned UI driver image.

/**
 * The UI driver's base: Playwright's own image, pinned by version and digest (recon-ui.md section 2),
 * with the browsers it ships. The matching `playwright` npm package is installed in the driver
 * image's build, the only step with network. No NEAT package depends on Playwright.
 */
export const PLAYWRIGHT_VERSION = '1.66.0'
export const UI_DRIVER_BASE_IMAGE = `mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe`

/** The UI driver image's Dockerfile: the pinned base, the matching npm package, the static driver asset. */
export function uiDriverDockerfile(): string {
  return [
    `FROM ${UI_DRIVER_BASE_IMAGE}`,
    'WORKDIR /driver',
    `RUN echo '{"type":"module","private":true}' > package.json && npm install --no-audit --no-fund --omit=dev playwright@${PLAYWRIGHT_VERSION}`,
    'COPY driver.mjs /driver/driver.mjs',
    'USER pwuser',
    '',
  ].join('\n')
}

/** The label NEAT's kept images carry (sandbox-qa.md section 1): never a run's own label. */
export const SANDBOX_CACHE_LABEL = 'neat-sandbox-cache'
/** Cached images created longer ago than this are swept by the next run that uses the cache. */
export const SANDBOX_CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000

/** The cached tag: a sha256 of every build input, so a changed input is a new image, never a stale one. */
export function uiDriverCacheTag(dockerfile: string, driverSource: Buffer | string): string {
  const h = createHash('sha256')
  for (const part of [UI_DRIVER_BASE_IMAGE, dockerfile, driverSource]) {
    h.update(String(Buffer.byteLength(part)))
    h.update('\0')
    h.update(part)
  }
  return `neat-ui-driver:${h.digest('hex')}`
}

/**
 * Remove cached images created more than 14 days ago, with a plain `docker rmi`, never forced, so
 * an image another run is using is refused rather than untagged (sandbox-qa.md section 1).
 */
export async function sweepSandboxCache(exec: Exec, now = Date.now()): Promise<void> {
  const listed = await exec('docker', ['images', '--quiet', '--filter', `label=${SANDBOX_CACHE_LABEL}`], { timeoutMs: 30_000 })
  const ids = [...new Set(listed.stdout.split('\n').map((l) => l.trim()).filter(Boolean))]
  if (listed.code !== 0 || ids.length === 0) return
  // `Created` is RFC 3339, which Date.parse reads as it is.
  const inspected = await exec('docker', ['image', 'inspect', '--format', '{{.Id}} {{.Created}}', ...ids], { timeoutMs: 30_000 })
  if (inspected.code !== 0) return
  for (const line of inspected.stdout.split('\n')) {
    const [id, created] = line.trim().split(' ')
    if (!id || !created) continue
    const at = Date.parse(created)
    if (Number.isFinite(at) && now - at > SANDBOX_CACHE_MAX_AGE_MS) await exec('docker', ['rmi', id], { timeoutMs: 60_000 })
  }
}

/**
 * The UI driver image, from the cache or built into it (sandbox-qa.md section 1): it holds no
 * checkout content, so it is kept between runs under a tag that digests its inputs and the
 * `neat-sandbox-cache` label. Old cached images are swept first. Null when it couldn't be built.
 */
export async function buildUiDriverImage(exec: Exec, _id: string, scratch: string, timeoutMs = 900_000): Promise<string | null> {
  const asset = uiDriverPath()
  if (!asset) return null
  const dockerfile = uiDriverDockerfile()
  const source = await fs.readFile(asset)
  const tag = uiDriverCacheTag(dockerfile, source)
  await sweepSandboxCache(exec).catch(() => undefined)
  if ((await exec('docker', ['image', 'inspect', '--format', '{{.Id}}', tag], { timeoutMs: 30_000 })).code === 0) return tag
  const ctx = path.join(scratch, 'ui-driver')
  await fs.mkdir(ctx, { recursive: true })
  await fs.writeFile(path.join(ctx, 'driver.mjs'), source)
  await fs.writeFile(path.join(ctx, 'Dockerfile'), dockerfile)
  const r = await exec('docker', ['build', '--quiet', '--label', `${SANDBOX_CACHE_LABEL}=1`, '--file', path.join(ctx, 'Dockerfile'), '--tag', tag, ctx], { timeoutMs })
  return r.code === 0 ? tag : null
}

/**
 * The `platform engine` pairs whose determinism is proven (recon-ui.md section 5): Chromium on the
 * web, by the runs on neat-infra#508. WebKit, Firefox, the mobile-web devices and Electron stay
 * unproven until neat-is-stg or K3's runner measures them.
 */
export const UI_PROVEN_ENGINES: readonly string[] = ['web chromium']

/** The `platform engine` pairs a run plans, whether or not they get to run. */
export function runEngineKeys(platforms: readonly UiPlatform[], scope: 'blast-radius' | 'full'): string[] {
  return [...new Set(platforms.flatMap((p) => enginesFor(p, scope).map((e) => `${p} ${e.engine}`)))]
}

/** The engines and devices per platform and scope (recon-ui.md section 4). */
export function enginesFor(platform: UiPlatform, scope: 'blast-radius' | 'full'): Array<{ engine: UiEngine; device?: string }> {
  if (platform === 'electron') return [{ engine: 'electron' }]
  if (platform === 'mobile-web') {
    return scope === 'full' ? [{ engine: 'chromium', device: 'Pixel 7' }, { engine: 'webkit', device: 'iPhone 14' }] : [{ engine: 'chromium', device: 'Pixel 7' }]
  }
  return scope === 'full' ? [{ engine: 'chromium' }, { engine: 'webkit' }, { engine: 'firefox' }] : [{ engine: 'chromium' }]
}

/** One page with the concrete path the driver opens. The path stays in the container. */
export interface PlannedPage {
  page: UiPage
  path: string
}

export interface UiVisitPlan {
  mode: 'visit'
  baseUrl: string
  platform: UiPlatform
  engines: Array<{ engine: UiEngine; device?: string }>
  pages: PlannedPage[]
  loadTimeoutMs: number
  idleTimeoutMs: number
  /**
   * Set only for declared pages, which are reported and never judged (recon-ui.md section 3): no
   * screenshot, where each page ended up, no navigation to a denied word, and no page started past
   * the budget.
   */
  report?: { budgetMs: number; deny: string[] }
}

export interface UiCompareEntry {
  platform: UiPlatform
  engine: UiEngine
  page: UiPage
  /** Each side's screenshot of the page. The sides can plan pages in different orders (base puts broke-on-head pages first), so they're named per side. */
  baseFile: string
  headFile: string
}

/** Drives a booted app's pages, and compares two sides' screenshots. */
export interface UiDriver {
  visit(app: BootedApp, plan: UiVisitPlan, shotsDir: string): Promise<UiSideResult | UiUnavailable>
  /** An Electron app's windows, launched from the side's checkout in its own image (recon-ui.md section 3). Absent: Electron isn't runnable. */
  visitElectron?(appDir: string, plan: UiVisitPlan, shotsDir: string): Promise<UiSideResult | UiUnavailable>
  compare(entries: UiCompareEntry[], baseShots: string, headShots: string): Promise<UiComparison[] | null>
  /** Replay recorded UI flows against a booted app (recon-ui-flows.md section 3). Absent: replays aren't runnable. */
  replay?(app: BootedApp, plan: UiReplayDriverPlan): Promise<UiDriverReplayOutput['replays'] | UiUnavailable>
}

/** A replay plan for the driver: the flows of one platform, one engine, against the booted app. */
export interface UiReplayDriverPlan {
  mode: 'replay'
  baseUrl: string
  engine: UiEngine
  device?: string
  stepTimeoutMs: number
  loadTimeoutMs: number
  flows: Array<{ name: string; path: string; inputs: Record<string, string>; steps: UiFlowRecording['steps']; anchors: UiFlowRecording['anchors'] }>
}

export interface UiRunOptions {
  exec?: Exec
  limits?: SandboxLimits
  driver?: UiDriver
  /** The suite's `platforms`, base's and head's together (recon-suite.md section 5: head adds). */
  suitePlatforms?: readonly string[]
  /** Whether a UI driver can run. Defaults to a pinned image and the asset being present. */
  driverAvailable?: boolean
  checks: Readonly<Record<string, 'block' | 'warn'>>
  denyWords?: readonly string[]
  methods?: readonly string[]
  /** The accepted flows, and the run's selection; no selection walks every accepted flow (recon-flows.md section 5). */
  flows?: { accepted: readonly string[]; selected?: readonly string[]; skip?: readonly string[] }
  /** Why the resolved suite is malformed, when it is: Recon's conditions are unknown, never skipped (recon-suite.md section 7). */
  suiteMalformed?: string
  scope?: 'blast-radius' | 'full'
  /** The proven `platform engine` pairs; defaults to UI_PROVEN_ENGINES. */
  provenEngines?: readonly string[]
  installScripts?: boolean
}

interface SideRun {
  side: UiSideResult | UiUnavailable
  shotsDir: string | null
  planned: Partial<Record<UiPlatform, number>>
  pagesByPlatform: Partial<Record<UiPlatform, PlannedPage[]>>
  /** Head: GET templates that answered 5xx or nothing. */
  broken?: Array<{ template: string; status: number | null }>
  /** Base: the head-broken templates base served as a page, visited on base only. */
  brokeOnHeadOnly?: Array<{ template: string; status: number | null }>
  /** The declared pages and what became of each on this side (recon-ui.md section 3). Never judged. */
  declared?: { pages: DeclaredPage[]; outcomes: Map<string, PageOutcome> }
}

/** What head's pages answered, judged and reported: one that opened ran its own code, one that sent the browser elsewhere didn't. */
export function pageAnswers(head: Pick<SideRun, 'side' | 'declared'>): AppAnswer[] {
  const visited = 'runs' in head.side ? head.side.runs.flatMap((r) => r.pages).filter((p) => p.outcome === 'loaded') : []
  const declared = [...(head.declared?.outcomes ?? [])].filter(([, o]) => o === 'opened' || o === 'sign-in' || o === 'redirect')
  return [
    ...visited.map((p): AppAnswer => (p.page.kind === 'route' ? { ran: p.landed === undefined && p.statusClass !== '4xx', method: 'GET', path: p.page.template, ...(p.landed === 'sign-in' ? { signIn: true } : {}) } : { ran: true })),
    ...declared.map(([path, o]): AppAnswer => ({ ran: o === 'opened', method: 'GET', path, ...(o === 'sign-in' ? { signIn: true } : {}) })),
  ]
}

/** The pages for one side, from its route answers and the selected accepted flow steps. */
/**
 * The selected accepted flows' steps, read the way the `steps` check reads them: base's QA file
 * then head's, through planQaSteps, so a change can't repoint a base flow step (an edited step
 * repeats its position, and the file is malformed). The deny list is left to planUiPages, which
 * reports a denied flow. A malformed QA file comes back with its reason.
 */
export async function uiFlowSteps(ctx: Pick<GateContext, 'baseDir' | 'headDir'>, flows: UiRunOptions['flows']): Promise<{ ok: true; steps: QaStep[] } | { ok: false; reason: string }> {
  const sourced: Array<{ step: QaStep; from: 'base' | 'head' }> = []
  const seen = new Set<string>()
  for (const from of ['base', 'head'] as const) {
    const qa = await readQaConfig(from === 'base' ? ctx.baseDir : ctx.headDir)
    if (!qa.ok) return { ok: false, reason: `${qa.reason} (${from})` }
    for (const step of qa.config.steps ?? []) {
      const key = JSON.stringify(step)
      if (seen.has(key)) continue
      seen.add(key)
      sourced.push({ step, from })
    }
  }
  const plan = planQaSteps(sourced, flows ?? { accepted: [] })
  if (!plan.ok) return { ok: false, reason: `.neat/qa.json: ${plan.reason}` }
  return { ok: true, steps: plan.run.map((s) => s.step).filter((s) => parseFlowStepName(s.name) !== null) }
}

/** The head graph's GET route templates, called on a booted side: status and content type each. */
async function routeAnswers(app: BootedApp, ctx: GateContext, options: UiRunOptions): Promise<Array<{ template: string; path: string; status: number | null; contentType?: string; location?: string }> | null> {
  // Not a handler that serves every method: if NEAT's GET takes the app down, no page after it can be judged.
  const calls = routePlan(ctx.headGraph, options.methods, options.denyWords).calls.filter((c) => c.method === 'GET' && !c.everyMethod)
  const responses = calls.length > 0 ? await app.send(calls.map(({ method, path: p }) => ({ method, path: p }))) : []
  if (responses === null) return null
  return calls.map((c, i) => ({
    template: c.pathTemplate,
    path: c.path,
    status: responses[i]?.status ?? null,
    ...(responses[i]?.contentType ? { contentType: responses[i]!.contentType! } : {}),
    ...(responses[i]?.location ? { location: responses[i]!.location! } : {}),
  }))
}

/** How far a head redirect is followed (recon-ui.md section 3). */
export const REDIRECT_HOPS = 10

/**
 * Follow a head redirect within the app's origin only (recon-ui.md section 3). `broke`: a URL
 * visited twice, the hop bound reached, or a final 4xx, 5xx or no answer. `page`: a final 2xx
 * HTML. `stands`: a Location on another origin or a destructive GET, never sent, or anything else.
 */
export async function walkRedirect(
  send: (path: string) => Promise<AppResponse | null>,
  origin: string,
  start: string,
  location: string,
  denyWords: readonly string[] = [],
): Promise<{ outcome: 'broke' | 'page' | 'stands'; status: number | null }> {
  const seen = new Set<string>([start])
  let loc: string | null = location
  let from = start
  for (let hop = 0; hop < REDIRECT_HOPS; hop++) {
    let next: URL
    try {
      next = new URL(loc!, origin + from)
    } catch {
      return { outcome: 'stands', status: null }
    }
    if (next.origin !== new URL(origin).origin) return { outcome: 'stands', status: null }
    const p = next.pathname + next.search
    if (seen.has(p)) return { outcome: 'broke', status: null }
    // Never send a destructive GET, as the routes check never does (recon-flows.md section 5).
    if (isDestructiveGet(next.pathname, denyWords)) return { outcome: 'stands', status: null }
    seen.add(p)
    const r = await send(p)
    if (!r || r.status === null) return { outcome: 'broke', status: null }
    if (r.status >= 300 && r.status < 400) {
      if (!r.location) return { outcome: 'stands', status: r.status }
      loc = r.location
      from = p
      continue
    }
    if (r.status >= 400) return { outcome: 'broke', status: r.status }
    return { outcome: servesPage({ template: '', status: r.status, contentType: r.contentType ?? undefined }) ? 'page' : 'stands', status: r.status }
  }
  return { outcome: 'broke', status: null }
}

async function pagesFor(app: BootedApp, ctx: GateContext, options: UiRunOptions, flowSteps: QaStep[]): Promise<{ pages: PlannedPage[]; total: number; broken: Array<{ template: string; status: number | null }> } | null> {
  const routes = await routeAnswers(app, ctx, options)
  if (routes === null) return null
  const plan = planUiPages({ routes, flowSteps, denyWords: options.denyWords ?? [] })
  const byName = new Map(flowSteps.map((s) => [s.name, s.request.path]))
  const pages = plan.pages.map((page): PlannedPage => ({
    page,
    path: page.kind === 'route' ? fillPathTemplate(page.template) : page.kind === 'flow' ? (byName.get(page.step) ?? '/') : '/',
  }))
  // Templates that broke on head (5xx or no answer, or a redirect that loops or ends broken):
  // planned too, if base serves them as a page (recon-ui.md section 3), so a change can't hide a
  // page from ui by breaking it. A redirect ending on a working page is planned as a page.
  const broken = routes.filter((r) => r.status === null || r.status >= 500).map((r) => ({ template: r.template, status: r.status }))
  for (const r of routes) {
    if (r.status === null || r.status < 300 || r.status >= 400 || !r.location) continue
    const walked = await walkRedirect(async (p) => (await app.send([{ method: 'GET', path: p }]))?.[0] ?? null, app.url, r.path, r.location, options.denyWords ?? [])
    if (walked.outcome === 'broke') broken.push({ template: r.template, status: walked.status })
    else if (walked.outcome === 'page' && !pages.some((x) => x.page.kind === 'route' && x.page.template === r.template) && pages.length < UI_PAGE_CAP) {
      pages.push({ page: { kind: 'route', template: r.template }, path: fillPathTemplate(r.template) })
    }
  }
  return { pages, total: plan.total, broken }
}

/**
 * Open a side's declared pages, after its judged ones and in a browser run of their own (recon-ui.md
 * section 3). Head works the list out; base opens what head opened or broke on.
 */
async function openDeclared(app: BootedApp, ctx: GateContext, options: UiRunOptions, plan: UiPlatformPlan, driver: UiDriver, judged: readonly PlannedPage[], head?: SideRun): Promise<SideRun['declared']> {
  const platform = pagePlatform(plan.platforms)
  if (platform === null) return undefined
  const flowPaths = judged.filter((p) => p.page.kind === 'flow').map((p) => p.path)
  const pages = head
    ? pagesForBase(head.declared?.pages ?? [], head.declared?.outcomes ?? new Map())
    : pagesNotWalked(declaredPages(ctx.headGraph, ctx.changedPaths), flowPaths)
  if (pages.length === 0) return undefined
  const outcomes = await openPages(
    {
      origin: app.url,
      send: (requests) => app.send(requests),
      browse: async ({ pages: open, budgetMs, deny }) => {
        const side = await driver.visit(
          app,
          {
            mode: 'visit',
            baseUrl: app.url,
            platform,
            engines: enginesFor(platform, 'blast-radius'),
            pages: open.map((p) => ({ page: { kind: 'route', template: p.template }, path: p.path })),
            loadTimeoutMs: 15_000,
            idleTimeoutMs: 3_000,
            report: { budgetMs, deny },
          },
          '',
        )
        if (!('runs' in side)) return null
        return new Map(
          side.runs.flatMap((r) => r.pages).flatMap((p) => (p.page.kind === 'route' ? [[p.page.template, p.outcome === 'broke' ? 'broke' : p.statusClass === '4xx' ? 'client-error' : (p.landed ?? 'opened')] as const] : [])),
        )
      },
    },
    pages,
    { cap: pageCapLeft(judged.length), budgetMs: () => pageBudgetMs(gateDeadlineFromEnv()), denyWords: options.denyWords ?? [] },
  )
  return { pages, outcomes }
}

async function runSide(dir: string, ctx: GateContext, options: UiRunOptions, plan: UiPlatformPlan, driver: UiDriver, flowSteps: QaStep[], pagesFrom?: SideRun): Promise<SideRun> {
  const exec = options.exec ?? spawnExec
  const limits = options.limits ?? DEFAULT_LIMITS
  const shotsDir = await privateShotsDir()
  // Electron launches from the checkout in its own image, never against a booted server
  // (recon-ui.md section 3), so it runs before, and without, the web boot.
  const electronRuns: UiSideResult['runs'] = []
  const electronPlanned: Partial<Record<UiPlatform, number>> = {}
  if (plan.platforms.includes('electron')) {
    const result = driver.visitElectron
      ? await driver.visitElectron(dir, { mode: 'visit', baseUrl: '', platform: 'electron', engines: enginesFor('electron', options.scope ?? 'full'), pages: [], loadTimeoutMs: 30_000, idleTimeoutMs: 5_000 }, shotsDir)
      : ({ reason: 'sandbox-unavailable', detail: 'Electron runs are not available on this driver' } satisfies UiUnavailable)
    if (!('runs' in result)) return { side: result, shotsDir, planned: {}, pagesByPlatform: pagesFrom?.pagesByPlatform ?? {} }
    electronRuns.push(...result.runs)
    electronPlanned.electron = result.runs.reduce((n, r) => n + r.pages.length, 0)
    if (plan.platforms.every((p) => p === 'electron')) {
      return { side: { runs: electronRuns }, shotsDir, planned: electronPlanned, pagesByPlatform: pagesFrom?.pagesByPlatform ?? {} }
    }
  }
  // Beside the app when base's suite asks for a seeded one (sandbox-qa.md section 10).
  const beside = databaseBeside(await readSeededDatabase(ctx.baseDir), dir)
  const ran = await withSandboxedApp(dir, { exec, limits, installScripts: options.installScripts, configDir: ctx.baseDir, ...(beside ? { beforeStart: beside.beforeStart } : {}) }, async (app): Promise<SideRun> => {
    // Base visits head's pages, so the two sides compare like for like.
    const planned: Partial<Record<UiPlatform, number>> = { ...electronPlanned }
    const pagesByPlatform: Partial<Record<UiPlatform, PlannedPage[]>> = { ...(pagesFrom?.pagesByPlatform ?? {}) }
    let broken: SideRun['broken']
    let brokeOnHeadOnly: SideRun['brokeOnHeadOnly']
    if (!pagesFrom) {
      const web = await pagesFor(app, ctx, options, flowSteps)
      if (web === null) return { side: { detail: 'the app booted, but its pages could not be listed' }, shotsDir, planned, pagesByPlatform }
      broken = web.broken
      for (const platform of plan.platforms) {
        if (platform === 'electron') continue
        pagesByPlatform[platform] = web.pages
        planned[platform] = web.total
      }
    } else if ((pagesFrom.broken ?? []).length > 0) {
      // Base: which of head's broken templates base serves as a page, from the call this boot makes.
      const answers = await routeAnswers(app, ctx, options)
      const htmlOnBase = new Set((answers ?? []).filter((r) => servesPage(r)).map((r) => r.template))
      brokeOnHeadOnly = pagesFrom.broken!.filter((b) => htmlOnBase.has(b.template))
      for (const platform of plan.platforms) {
        if (platform === 'electron') continue
        // Broke-on-head pages first, inside the cap (recon-ui.md section 3).
        pagesByPlatform[platform] = [
          ...brokeOnHeadOnly.map((b) => ({ page: { kind: 'route' as const, template: b.template }, path: fillPathTemplate(b.template) })),
          ...(pagesByPlatform[platform] ?? []),
        ].slice(0, UI_PAGE_CAP)
      }
    }
    const runs: UiSideResult['runs'] = [...electronRuns]
    for (const platform of plan.platforms) {
      if (platform === 'electron') continue
      // No page to open, no browser started (recon-ui.md section 6).
      if ((pagesByPlatform[platform] ?? []).length === 0) continue
      const result = await driver.visit(
        app,
        {
          mode: 'visit',
          baseUrl: app.url,
          platform,
          engines: enginesFor(platform, options.scope ?? 'full'),
          pages: pagesByPlatform[platform] ?? [],
          loadTimeoutMs: 30_000,
          idleTimeoutMs: 5_000,
        },
        shotsDir,
      )
      if (!('runs' in result)) return { side: result, shotsDir, planned, pagesByPlatform }
      runs.push(...result.runs)
    }
    const judged = plan.platforms.flatMap((p) => (p === 'electron' ? [] : [pagesByPlatform[p] ?? []])).reduce((a, b) => (b.length > a.length ? b : a), [])
    const declared = await openDeclared(app, ctx, options, plan, driver, judged, pagesFrom).catch(() => undefined)
    return { side: { runs }, shotsDir, planned, pagesByPlatform, ...(declared ? { declared } : {}), ...(broken ? { broken } : {}), ...(brokeOnHeadOnly ? { brokeOnHeadOnly } : {}) }
  })
  if (!ran.ok) {
    await removeShotsDir(shotsDir)
    return { side: { reason: beside?.failed() ? 'test-data-unavailable' : bootFailureReason(ran.failure), detail: `the app could not be booted in the sandbox: ${ran.detail}` }, shotsDir: null, planned: pagesFrom?.planned ?? {}, pagesByPlatform: pagesFrom?.pagesByPlatform ?? {} }
  }
  return ran.value
}

/**
 * The compare entries: every page head captured, matched to base's screenshot of the same page by
 * platform, engine and page, never by position, since base plans broke-on-head pages first
 * (recon-ui.md section 3). A page base didn't capture gets a file that isn't there: a null ratio.
 */
export function compareEntries(head: UiSideResult, base: UiSideResult): UiCompareEntry[] {
  // Each side's file is the name its driver returned with the result, never derived from the
  // result's position, so nothing about the list's order or length can pair the wrong files.
  const baseShot = new Map<string, string>()
  for (const run of base.runs) for (const p of run.pages) if (p.captured && p.shot) baseShot.set(`${run.platform} ${run.engine} ${pageKey(p.page)}`, p.shot)
  const entries: UiCompareEntry[] = []
  for (const run of head.runs) {
    run.pages.forEach((p, i) => {
      const key = `${run.platform} ${run.engine} ${pageKey(p.page)}`
      if (p.captured && p.shot) entries.push({ platform: run.platform, engine: run.engine, page: p.page, baseFile: baseShot.get(key) ?? `missing-${i}`, headFile: p.shot })
    })
  }
  return entries
}

/**
 * The run's platforms from base and head together (no-regression-gate.md section 5, `applies`;
 * recon-ui.md section 1): a change can't drop a platform base had by removing its marker.
 */
export function uiPlatformsOf(ctx: Pick<GateContext, 'baseGraph' | 'headGraph'>, suitePlatforms: readonly string[] = []): UiPlatformPlan {
  const head = planUiPlatforms(ctx.headGraph, suitePlatforms)
  const base = planUiPlatforms(ctx.baseGraph, [])
  const platforms = new Set<UiPlatform>([...head.platforms, ...base.platforms])
  const seen = new Set(head.picks.map((p) => `${p.platform} ${p.service}`))
  return {
    platforms: UI_PLATFORMS.filter((p) => platforms.has(p)),
    picks: [...head.picks, ...base.picks.filter((p) => !seen.has(`${p.platform} ${p.service}`))],
    reserved: head.reserved,
    unknownNames: head.unknownNames,
  }
}

/** Whether the pinned UI driver can run here. */
export function uiDriverAvailable(): boolean {
  return uiDriverPath() !== null
}

/**
 * The run note for UI testing, or null when there's nothing to say (recon-ui.md section 1): the
 * platforms found that can't be driven yet, and the reserved ones the suite named.
 */
export function uiRunNote(plan: UiPlatformPlan, driverAvailable: boolean): string | null {
  const parts: string[] = []
  if (plan.platforms.length > 0 && !driverAvailable) parts.push(`${plan.platforms.join(', ')} found; UI driver not available yet`)
  if (plan.reserved.length > 0) parts.push(`${plan.reserved.join(', ')} not built yet`)
  return parts.length > 0 ? `UI testing: ${parts.join('; ')}` : null
}

/** Whether ui and visual are in the run: a platform to drive and a driver, or a suite naming a platform the run doesn't know. */
export function uiApplies(plan: UiPlatformPlan, driverAvailable: boolean): boolean {
  return plan.unknownNames.length > 0 || (plan.platforms.length > 0 && driverAvailable)
}

/** One shared run per gate context, giving both conditions. */
export async function runUi(ctx: GateContext, options: UiRunOptions): Promise<{ ui: GateProviderResult; visual: GateProviderResult } | null> {
  const plan = uiPlatformsOf(ctx, options.suitePlatforms)
  const unknownBoth = (detail: string, reason?: GateUnknownReason) => ({
    ui: { name: 'ui', status: 'unknown' as const, detail, ...(reason ? { reason } : {}) },
    visual: { name: 'visual', status: 'unknown' as const, detail, ...(reason ? { reason } : {}) },
  })
  if (options.suiteMalformed) return unknownBoth(options.suiteMalformed)
  // A platform name the run doesn't know makes its plan unknown, never a skip (recon-suite.md section 3).
  if (plan.unknownNames.length > 0) {
    return unknownBoth(`.neat/recon.yml: platforms names one the run doesn't know: ${plan.unknownNames.join(', ')}`)
  }
  if (plan.platforms.length === 0) return null
  const flowSteps = await uiFlowSteps(ctx, options.flows)
  if (!flowSteps.ok) return unknownBoth(flowSteps.reason)
  // The driver image is built in the build phase, for this run, and removed with it.
  const exec = options.exec ?? spawnExec
  const runId = randomBytes(6).toString('hex')
  const buildDir = options.driver ? null : await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-build-'))
  let driverTag: string | null = null
  if (!options.driver) {
    driverTag = await buildUiDriverImage(exec, runId, buildDir!)
    if (!driverTag) {
      await fs.rm(buildDir!, { recursive: true, force: true })
      return unknownBoth("the UI driver image didn't build", 'sandbox-unavailable')
    }
  }
  const driver = options.driver ?? dockerUiDriver(exec, options.limits ?? DEFAULT_LIMITS, driverTag)
  let head: SideRun | undefined
  let base: SideRun | undefined
  let comparisons: UiComparison[] | undefined
  // The comparison itself couldn't run (the comparator didn't load, the driver failed): visual is
  // NEAT's gap, never zero comparisons read as no difference.
  let compareFailed = false
  try {
    head = await runSide(ctx.headDir, ctx, options, plan, driver, flowSteps.steps)
    if ('runs' in head.side) {
      base = await runSide(ctx.baseDir, ctx, options, plan, driver, flowSteps.steps, head)
      // Pages base served and head broke: head counts them broke without visiting (recon-ui.md section 3).
      const only = base.brokeOnHeadOnly ?? []
      if (only.length > 0 && 'runs' in head.side) {
        const statusClass = (st: number | null) => (st === null ? null : (`${Math.floor(st / 100)}xx` as '5xx'))
        for (const run of head.side.runs) {
          if (run.platform === 'electron') continue
          for (const b of only) run.pages.push({ page: { kind: 'route', template: b.template }, outcome: 'broke', statusClass: statusClass(b.status), consoleErrors: 0, captured: false })
        }
        for (const platform of plan.platforms) if (platform !== 'electron') head.planned[platform] = (head.planned[platform] ?? 0) + only.length
      }
      if ('runs' in base.side && head.shotsDir && base.shotsDir) {
        const entries = compareEntries(head.side, base.side)
        const compared = entries.length === 0 ? [] : await driver.compare(entries, base.shotsDir, head.shotsDir)
        if (compared === null) compareFailed = true
        else comparisons = compared
      }
    }
  } finally {
    for (const dir of [head?.shotsDir, base?.shotsDir]) if (dir) await removeShotsDir(dir)
    // The driver image is NEAT's own and cached (sandbox-qa.md section 1); only this run's containers go.
    if (buildDir) await fs.rm(buildDir, { recursive: true, force: true })
  }
  const out = uiConditions({
    platforms: plan.platforms,
    reserved: plan.reserved,
    planned: head.planned,
    head: head.side,
    ...(base ? { base: base.side } : {}),
    ...(comparisons ? { comparisons } : base && 'runs' in base.side ? { comparisons: [] } : {}),
    checks: options.checks,
    runEngines: runEngineKeys(plan.platforms, options.scope ?? 'full'),
    provenEngines: options.provenEngines ?? UI_PROVEN_ENGINES,
  })
  if (!out) return null
  // The declared pages are said in ui's result and never change its status (recon-ui.md section 6).
  out.ui.result = withDeclaredPages(out.ui.result, head.declared?.pages ?? [], head.declared?.outcomes ?? null, base?.declared?.outcomes ?? null)
  if (out.ui.result.status === 'pass') out.ui.result = { ...out.ui.result, answers: pageAnswers(head) }
  if (compareFailed && out.visual.result.reason !== 'visual-unproven') {
    return { ui: out.ui.result, visual: { name: 'visual', status: 'unknown', reason: 'sandbox-unavailable', detail: "the screenshot comparison couldn't run", ...(out.visual.result.coverage ? { coverage: out.visual.result.coverage } : {}), required: out.visual.required } }
  }
  // visual's weight depends on the engines this run had (no-regression-gate.md section 5).
  return { ui: out.ui.result, visual: { ...out.visual.result, required: out.visual.required } }
}

/**
 * The two providers, sharing one run per gate context. `ui` is required unless the suite says
 * warn; `visual` only with block and determinism proven (recon-ui.md section 6).
 */
export function sandboxUiProviders(options: UiRunOptions): GateConditionProvider[] {
  const runs = new WeakMap<GateContext, ReturnType<typeof runUi>>()
  const shared = (ctx: GateContext) => {
    let r = runs.get(ctx)
    if (!r) {
      r = runUi(ctx, options)
      runs.set(ctx, r)
    }
    return r
  }
  const available = () => options.driverAvailable ?? uiDriverAvailable()
  // A malformed suite makes Recon's conditions unknown, never a skip (recon-suite.md section 7).
  const applies = (ctx: GateContext) => options.suiteMalformed !== undefined || uiApplies(uiPlatformsOf(ctx, options.suitePlatforms), available())
  const result = async (ctx: GateContext, name: 'ui' | 'visual'): Promise<GateProviderResult> => {
    const r = await shared(ctx)
    // applies said yes, so a run with nothing to drive can't happen; if it does, it isn't a pass.
    return r?.[name] ?? { name, status: 'unknown', detail: 'no client platform to drive' }
  }
  return [
    {
      name: 'ui',
      required: options.checks['ui'] !== 'warn',
      applies,
      // One note for both conditions, on `ui`.
      note: (ctx) => uiRunNote(uiPlatformsOf(ctx, options.suitePlatforms), available()),
      run: (ctx) => result(ctx, 'ui'),
    },
    // Required only when block is on and every engine in the run is proven, which only the run
    // knows: it says so in its result (recon-ui.md section 5). Static false, so a crash never blocks.
    { name: 'visual', required: false, runWeighted: true, applies, run: (ctx) => result(ctx, 'visual') },
  ]
}

/** Where an Electron app sits in its image, and how its run is started: under an X server (recon-ui.md section 3). */
export const ELECTRON_APP_DIR = '/app'
export const ELECTRON_COMMAND = ['xvfb-run', '-a', 'node', '/driver/driver.mjs', '/tmp/plan.json', '/tmp/out']

/**
 * An Electron side's image (recon-ui.md section 3): a first stage on the pinned builder installs
 * the app's dependencies, so its install scripts run (the driver image's npm holds them back), and
 * the app is copied, never mounted, into a stage on the UI driver image.
 */
export function electronDockerfile(driverImage: string): string {
  return [
    `FROM ${DRIVER_IMAGE} AS install`,
    `WORKDIR ${ELECTRON_APP_DIR}`,
    `COPY app ${ELECTRON_APP_DIR}`,
    'RUN if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi',
    `FROM ${driverImage}`,
    `COPY --from=install --chown=pwuser:pwuser ${ELECTRON_APP_DIR} ${ELECTRON_APP_DIR}`,
    'USER pwuser',
    '',
  ].join('\n')
}

/**
 * The Docker-backed driver. Each run is a container from the pinned UI driver image on the
 * app's internal network, with the plan copied in and the screenshots copied out with
 * `docker cp`: nothing is mounted or published (sandbox-qa.md section 1). Pending the Docker
 * go: the image build and real engines.
 */
/**
 * A run's screenshot directory: `shots` inside a private (0700) parent made by mkdtemp. Only
 * `shots` is opened for reading before it is copied into the driver, so on a shared /tmp no
 * other local user can reach the screenshots through the parent (recon-ui.md section 7).
 */
export async function privateShotsDir(): Promise<string> {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-shots-'))
  await fs.chmod(parent, 0o700)
  const shots = path.join(parent, 'shots')
  await fs.mkdir(shots)
  return shots
}

/** Remove a shot directory made by privateShotsDir, its private parent with it. */
export async function removeShotsDir(shots: string): Promise<void> {
  // Only ever a privateShotsDir: a stray path must never take a temp directory with it.
  const parent = path.dirname(shots)
  if (path.basename(shots) !== 'shots' || !path.basename(parent).startsWith('neat-ui-shots-')) return
  await fs.rm(parent, { recursive: true, force: true })
}

/** Make a shot directory and its files readable by any user, so a container's user can read a copy. Its parent stays private. */
export async function openForReading(dir: string): Promise<void> {
  await fs.chmod(dir, 0o755).catch(() => undefined)
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) await fs.chmod(path.join(dir, name), 0o644).catch(() => undefined)
}

export function dockerUiDriver(exec: Exec, limits: SandboxLimits, image: string | null): UiDriver {
  let runs = 0
  const runDriver = async (network: string | null, plan: unknown, copyIn: Array<[string, string]>, copyOut: string | null, runImage: string | null = image, command: string[] = ['node', '/driver/driver.mjs', '/tmp/plan.json', '/tmp/out']): Promise<string | null> => {
    if (runImage === null || uiDriverPath() === null) return null
    const name = `neat-ui-driver-${process.pid}-${runs++}`
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-plan-'))
    try {
      await fs.writeFile(path.join(scratch, 'plan.json'), JSON.stringify(plan))
      const created = await exec(
        'docker',
        [
          // --init: a real PID 1 (tini) forwards signals and reaps children. Without it xvfb-run, as PID 1, never sees
          // Xvfb's ready signal and the Electron run hangs until its timeout (seen on a real run, #2181).
          'create', '--init', '--name', name,
          ...(network ? ['--network', network] : ['--network', 'none']),
          '--memory', `${limits.memoryMb}m`, '--memory-swap', `${limits.memoryMb}m`,
          '--cpus', String(limits.cpus), '--pids-limit', String(limits.pids),
          '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', 'pwuser',
          runImage, ...command,
        ],
        { timeoutMs: 30_000 },
      )
      if (created.code !== 0) return null
      for (const [from, to] of [[path.join(scratch, 'plan.json'), '/tmp/plan.json'] as [string, string], ...copyIn]) {
        if ((await exec('docker', ['cp', from, `${name}:${to}`], { timeoutMs: 60_000 })).code !== 0) return null
      }
      const started = await exec('docker', ['start', '--attach', name], { timeoutMs: limits.runTimeoutMs })
      if (started.code !== 0 || started.timedOut) return null
      if (copyOut && (await exec('docker', ['cp', `${name}:/tmp/out/.`, copyOut], { timeoutMs: 60_000 })).code !== 0) return null
      return started.stdout
    } finally {
      await removeContainer(exec, name)
      await fs.rm(scratch, { recursive: true, force: true })
    }
  }
  return {
    async visit(app, plan, shotsDir) {
      const stdout = await runDriver(app.network, plan, [], plan.report ? null : shotsDir)
      const parsed = stdout === null ? null : parseUiDriverOutput(stdout)
      if (!parsed || parsed.kind !== 'visit') return { reason: 'sandbox-unavailable', detail: 'the UI driver did not answer' }
      return parsed.side
    },
    async visitElectron(appDir, plan, shotsDir) {
      if (image === null) return { reason: 'sandbox-unavailable', detail: 'the UI driver image is not available' }
      // The side's own image: dependencies installed on the pinned builder, where install scripts
      // run (Electron's binary download among them), the app copied into the driver image's stage.
      const id = randomBytes(6).toString('hex')
      const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-electron-'))
      const tag = `neat-ui-electron-${id}`
      let built = false
      try {
        await copyBuildContext(appDir, path.join(scratch, 'app'))
        await fs.writeFile(path.join(scratch, 'Dockerfile'), electronDockerfile(image))
        built = (await buildImage(exec, { contextDir: scratch, dockerfile: path.join(scratch, 'Dockerfile'), tag, id, timeoutMs: 900_000 })).code === 0
        if (!built) return { reason: 'build-failed', detail: "the Electron app's image did not build" }
        const stdout = await runDriver(null, { ...plan, electron: { appDir: ELECTRON_APP_DIR } }, [], shotsDir, tag, ELECTRON_COMMAND)
        const parsed = stdout === null ? null : parseUiDriverOutput(stdout)
        if (!parsed || parsed.kind !== 'visit') return { reason: 'sandbox-unavailable', detail: 'the Electron app could not be driven' }
        return parsed.side
      } finally {
        if (built) await removeBuild(exec, tag, id)
        await fs.rm(scratch, { recursive: true, force: true })
      }
    },
    async replay(app, plan) {
      const stdout = await runDriver(app.network, plan, [], null)
      const parsed = stdout === null ? null : parseUiDriverOutput(stdout)
      if (!parsed || parsed.kind !== 'replay') return { reason: 'sandbox-unavailable', detail: 'the UI driver did not answer the replay' }
      return parsed.replays
    },
    async compare(entries, baseShots, headShots) {
      // The shot directories are mkdtemp's 0700, and docker cp keeps the mode, so the driver's
      // unprivileged user couldn't read them (found by the determinism experiment). Open them up
      // for reading: they hold only this run's screenshots, removed with it.
      for (const dir of [baseShots, headShots]) await openForReading(dir)
      const plan = { mode: 'compare', baseDir: '/tmp/base', headDir: '/tmp/head', threshold: 0.2, entries }
      const stdout = await runDriver(null, plan, [[`${baseShots}/.`, '/tmp/base'], [`${headShots}/.`, '/tmp/head']], null)
      const parsed = stdout === null ? null : parseUiDriverOutput(stdout)
      return parsed && parsed.kind === 'compare' ? parsed.comparisons : null
    },
  }
}
