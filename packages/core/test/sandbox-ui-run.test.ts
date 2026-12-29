import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import { NodeType, type GraphEdge, type GraphNode, type UiSideResult } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { pageKey } from '../src/sandbox/ui-verdict.js'
import { evaluateGateProviders, type GateContext } from '../src/gate-providers.js'
import type { BootedApp } from '../src/sandbox/app.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { DEFAULT_LIMITS } from '../src/sandbox/docker.js'
import {
  dockerUiDriver,
  enginesFor,
  sandboxUiProviders,
  uiApplies,
  uiPlatformsOf,
  uiRunNote,
  uiFlowSteps,
  openForReading,
  electronDockerfile,
  ELECTRON_COMMAND,
  UI_PROVEN_ENGINES,
  runEngineKeys,
  privateShotsDir,
  removeShotsDir,
  walkRedirect,
  compareEntries,
  uiDriverDockerfile,
  uiDriverCacheTag,
  sweepSandboxCache,
  buildUiDriverImage,
  UI_DRIVER_BASE_IMAGE,
  PLAYWRIGHT_VERSION,
  type UiDriver,
  type UiVisitPlan,
} from '../src/sandbox/ui-run.js'

// Recon's ui and visual conditions wired into the gate (recon-ui.md, no-regression-gate.md
// section 5). The browser is a fake UiDriver and Docker a fake exec. A real run is pending the
// Docker go.

const newGraph = (): NeatGraph => new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
function graph(services: Array<[string, Record<string, unknown>]>): NeatGraph {
  const g = newGraph()
  for (const [name, fields] of services) {
    g.addNode(`service:${name}`, { id: `service:${name}`, type: NodeType.ServiceNode, name, language: 'javascript', ...fields } as unknown as GraphNode)
  }
  return g
}
const web = graph([['site', { framework: 'next' }]])
const api = graph([['api', { dependencies: { express: '4' } }]])
const ctxOf = (baseGraph: NeatGraph, headGraph: NeatGraph, dirs = { baseDir: '/b', headDir: '/h' }): GateContext => ({ ...dirs, baseGraph, headGraph, changedPaths: [] })

describe('which platforms a run has: base and head together', () => {
  it('keeps a platform base had when head drops its marker, so the check stays in', async () => {
    const ctx = ctxOf(web, api)
    expect(uiPlatformsOf(ctx).platforms).toEqual(['web'])
    const { evaluated } = await evaluateGateProviders(
      sandboxUiProviders({ checks: {}, driverAvailable: true, driver: unreachableDriver() }).map((p) => ({ ...p, run: async () => ({ name: p.name, status: 'pass' as const, detail: 'stub' }) })),
      ctx,
    )
    expect(evaluated.map((e) => e.condition.name)).toEqual(['ui', 'visual'])
  })

  it('adds a platform head brings', () => {
    expect(uiPlatformsOf(ctxOf(api, web)).platforms).toEqual(['web'])
    expect(uiPlatformsOf(ctxOf(api, api)).platforms).toEqual([])
  })
})

describe('applies and the run note', () => {
  it('is left out with a note when a platform is found and no driver is pinned', async () => {
    const { evaluated, notes } = await evaluateGateProviders(sandboxUiProviders({ checks: {}, driverAvailable: false }), ctxOf(web, web))
    expect(evaluated).toEqual([])
    expect(notes).toEqual(['UI testing: web found; UI driver not available yet'])
  })

  it('is left out with a note when the suite names only reserved platforms', async () => {
    const { evaluated, notes } = await evaluateGateProviders(sandboxUiProviders({ checks: {}, driverAvailable: true, suitePlatforms: ['ios'] }), ctxOf(api, api))
    expect(evaluated).toEqual([])
    expect(notes).toEqual(['UI testing: ios not built yet'])
  })

  it('says nothing for a server with no client platform', async () => {
    const { evaluated, notes } = await evaluateGateProviders(sandboxUiProviders({ checks: {}, driverAvailable: false }), ctxOf(api, api))
    expect(evaluated).toEqual([])
    expect(notes).toEqual([])
  })

  it('applies, and is unknown, when the suite names a platform the run does not know', async () => {
    const { evaluated } = await evaluateGateProviders(sandboxUiProviders({ checks: {}, driverAvailable: false, suitePlatforms: ['tablet'] }), ctxOf(api, api))
    expect(evaluated.map((e) => [e.condition.name, e.condition.status])).toEqual([['ui', 'unknown'], ['visual', 'unknown']])
  })

  it('pieces: the note and applies', () => {
    const plan = { platforms: ['web', 'mobile-web'] as const, picks: [], reserved: ['ios'] as const, unknownNames: [] }
    expect(uiRunNote({ ...plan, platforms: [...plan.platforms], reserved: [...plan.reserved] }, false)).toBe('UI testing: web, mobile-web found; UI driver not available yet; ios not built yet')
    expect(uiRunNote({ ...plan, platforms: [...plan.platforms], reserved: [] }, true)).toBeNull()
    expect(uiApplies({ ...plan, platforms: [...plan.platforms], reserved: [] }, true)).toBe(true)
    expect(uiApplies({ ...plan, platforms: [...plan.platforms], reserved: [] }, false)).toBe(false)
  })

  it('makes ui required unless warned, and leaves visual to its run (static false)', () => {
    const [ui, visual] = sandboxUiProviders({ checks: { visual: 'block' } })
    expect(ui!.required).toBe(true)
    expect(visual!.required).toBe(false)
    expect(visual!.runWeighted).toBe(true)
    expect(sandboxUiProviders({ checks: { ui: 'warn', visual: 'block' } }).map((p) => p.required)).toEqual([false, false])
  })

  it('proves Chromium on the web only, and plans the run engines per scope', () => {
    expect(UI_PROVEN_ENGINES).toEqual(['web chromium'])
    expect(runEngineKeys(['web'], 'blast-radius')).toEqual(['web chromium'])
    expect(runEngineKeys(['web', 'mobile-web'], 'full')).toEqual(['web chromium', 'web webkit', 'web firefox', 'mobile-web chromium', 'mobile-web webkit'])
  })
})

describe('engines per scope (recon-ui.md section 4)', () => {
  it('runs Chromium on a PR and all three on full scope', () => {
    expect(enginesFor('web', 'blast-radius')).toEqual([{ engine: 'chromium' }])
    expect(enginesFor('web', 'full').map((e) => e.engine)).toEqual(['chromium', 'webkit', 'firefox'])
    expect(enginesFor('mobile-web', 'full')).toEqual([{ engine: 'chromium', device: 'Pixel 7' }, { engine: 'webkit', device: 'iPhone 14' }])
    expect(enginesFor('electron', 'blast-radius')).toEqual([{ engine: 'electron' }])
  })
})

function unreachableDriver(): UiDriver {
  return {
    visit: async () => { throw new Error('not reached') },
    compare: async () => { throw new Error('not reached') },
  }
}

// A fake Docker for withSandboxedApp: builds succeed, the app answers, and the request driver
// answers each route with HTML.
const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1, ...over })
function fakeDocker(): Exec {
  return async (_cmd, args) => {
    if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
    if (args[0] === 'run' && !args.includes('--detach')) {
      const requests = JSON.parse(args[args.length - 1]!) as Array<{ path: string }>
      return ok({ stdout: JSON.stringify(requests.map(() => ({ status: 200, type: 'text/html' }))) + '\n' })
    }
    return ok()
  }
}

describe('the shared run with a fake driver', () => {
  let base = ''
  let head = ''
  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-run-base-'))
    head = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-run-head-'))
    for (const d of [base, head]) await fs.writeFile(path.join(d, 'package.json'), JSON.stringify({ scripts: { start: 'node server.js' } }))
  })
  afterEach(async () => {
    for (const d of [base, head]) await fs.rm(d, { recursive: true, force: true })
  })

  it('drives head and base on the same pages, compares them, and gives ui and visual', async () => {
    const visits: Array<{ url: string; plan: UiVisitPlan }> = []
    const driver: UiDriver = {
      async visit(app: BootedApp, plan): Promise<UiSideResult> {
        visits.push({ url: app.url, plan })
        return { runs: plan.engines.map((e) => ({ platform: plan.platform, engine: e.engine, pages: plan.pages.map((p, i) => ({ page: p.page, outcome: 'loaded' as const, statusClass: '2xx' as const, consoleErrors: 0, captured: true, shot: `${plan.platform}-${e.engine}-${String(i).padStart(3, '0')}.png` })) })) }
      },
      async compare(entries) {
        return entries.map((e) => ({ platform: e.platform, engine: e.engine, page: e.page, ratio: 0 }))
      },
    }
    const g = graph([['site', { framework: 'next' }]])
    g.addNode('route:site:GET /', { id: 'route:site:GET /', type: NodeType.RouteNode, name: '/', service: 'site', method: 'GET', pathTemplate: '/' } as unknown as GraphNode)
    g.addNode('route:site:GET /shop/:id', { id: 'route:site:GET /shop/:id', type: NodeType.RouteNode, name: '/shop/:id', service: 'site', method: 'GET', pathTemplate: '/shop/:id' } as unknown as GraphNode)
    const providers = sandboxUiProviders({ checks: {}, driverAvailable: true, driver, exec: fakeDocker(), limits: DEFAULT_LIMITS, scope: 'blast-radius' })
    const { evaluated, notes } = await evaluateGateProviders(providers, ctxOf(g, g, { baseDir: base, headDir: head }))
    expect(notes).toEqual([])
    expect(visits).toHaveLength(2)
    expect(visits[0]!.plan.pages.map((p) => p.path)).toEqual(['/', '/shop/1'])
    expect(visits[1]!.plan.pages).toEqual(visits[0]!.plan.pages)
    const byName = new Map(evaluated.map((e) => [e.condition.name, e]))
    expect(byName.get('ui')!.condition).toMatchObject({ status: 'pass', coverage: { note: 'pages visited', covered: 2, total: 2 } })
    // Chromium on the web is proven, so a blast-radius web run judges visual; warn by default.
    expect(byName.get('visual')!.condition).toMatchObject({ status: 'pass', detail: '2 pages within 0.1% (not required in this run)' })
    expect(byName.get('visual')!.required).toBe(false)
  })

  it("carries the boot's own reason when head's app can't be booted, never no reason (neat#2375)", async () => {
    const driver: UiDriver = {
      async visit() { throw new Error('not reached') },
      async compare() { throw new Error('not reached') },
    }
    const g = graph([['site', { framework: 'next' }]])
    g.addNode('route:site:GET /', { id: 'route:site:GET /', type: NodeType.RouteNode, name: '/', service: 'site', method: 'GET', pathTemplate: '/' } as unknown as GraphNode)
    const failingBuild: Exec = async (cmd, args, o) => (args[0] === 'build' ? ok({ code: 1 }) : fakeDocker()(cmd, args, o))
    const providers = sandboxUiProviders({ checks: {}, driverAvailable: true, driver, exec: failingBuild, limits: DEFAULT_LIMITS, scope: 'blast-radius' })
    const { evaluated } = await evaluateGateProviders(providers, ctxOf(g, g, { baseDir: base, headDir: head }))
    for (const name of ['ui', 'visual']) {
      expect(evaluated.find((e) => e.condition.name === name)!.condition).toMatchObject({ status: 'unknown', reason: 'build-failed' })
    }
  })
})

describe('the Docker-backed driver', () => {
  it('runs from the pinned image on the app network, copies files in and out, and mounts or publishes nothing', async () => {
    const calls: string[][] = []
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args])
      if (args[0] === 'start') return ok({ stdout: JSON.stringify({ runs: [{ platform: 'web', engine: 'chromium', pages: [] }] }) + '\n' })
      return ok()
    }
    const app = { network: 'neat-sandbox-net-1', url: 'http://app:3000' } as BootedApp
    const out = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-out-'))
    try {
      const side = await dockerUiDriver(exec, DEFAULT_LIMITS, 'mcr.microsoft.com/playwright:vX@sha256:abc').visit(
        app,
        { mode: 'visit', baseUrl: app.url, platform: 'web', engines: [{ engine: 'chromium' }], pages: [], loadTimeoutMs: 1, idleTimeoutMs: 1 },
        out,
      )
      expect(side).toEqual({ runs: [{ platform: 'web', engine: 'chromium', pages: [] }] })
    } finally {
      await fs.rm(out, { recursive: true, force: true })
    }
    const flat = calls.flat()
    for (const banned of ['-v', '--volume', '--mount', '-p', '--publish', '--privileged']) expect(flat).not.toContain(banned)
    const create = calls.find((c) => c[1] === 'create')!
    expect(create).toEqual(expect.arrayContaining(['--network', 'neat-sandbox-net-1', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges']))
    // A real PID 1, or xvfb-run hangs as PID 1 in an Electron run.
    expect(create).toContain('--init')
    expect(calls.map((c) => c[1])).toEqual(['create', 'cp', 'start', 'cp', 'rm'])
  })

  it('answers unavailable without touching Docker when no image is pinned', async () => {
    const calls: string[][] = []
    const exec: Exec = async (cmd, args) => { calls.push([cmd, ...args]); return ok() }
    const side = await dockerUiDriver(exec, DEFAULT_LIMITS, null).visit({ network: 'n', url: 'u' } as BootedApp, { mode: 'visit', baseUrl: 'u', platform: 'web', engines: [], pages: [], loadTimeoutMs: 1, idleTimeoutMs: 1 }, '/tmp/x')
    expect(side).toMatchObject({ reason: 'sandbox-unavailable' })
    expect(calls).toEqual([])
  })
})

describe('flow steps and the suite, read the way the steps check reads them', () => {
  const A = 'flow:aaaaaaaaaaaa'
  const step = (n: number, k: number, route: string, p = route) => ({ name: `${A} ${n}/${k} GET ${route}`, request: { path: p } })
  let base = ''
  let head = ''
  const qa = async (dir: string, steps: unknown[]) => {
    await fs.mkdir(path.join(dir, '.neat'), { recursive: true })
    await fs.writeFile(path.join(dir, '.neat', 'qa.json'), JSON.stringify({ steps }))
  }
  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-flow-base-'))
    head = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-flow-head-'))
  })
  afterEach(async () => {
    for (const d of [base, head]) await fs.rm(d, { recursive: true, force: true })
  })

  it("takes base's flow steps when head keeps them", async () => {
    await qa(base, [step(1, 2, '/cart'), step(2, 2, '/checkout')])
    await qa(head, [step(1, 2, '/cart'), step(2, 2, '/checkout')])
    const r = await uiFlowSteps({ baseDir: base, headDir: head }, { accepted: [A] })
    expect(r).toEqual({ ok: true, steps: [step(1, 2, '/cart'), step(2, 2, '/checkout')] })
  })

  it("never lets head repoint a base flow step: the edit repeats its position, and the file is malformed", async () => {
    await qa(base, [step(1, 1, '/checkout')])
    await qa(head, [step(1, 1, '/checkout', '/about')])
    const r = await uiFlowSteps({ baseDir: base, headDir: head }, { accepted: [A] })
    expect(r.ok).toBe(false)
    let visited = false
    const driver: UiDriver = { visit: async () => { visited = true; return { runs: [] } }, compare: async () => [] }
    const { evaluated } = await evaluateGateProviders(
      sandboxUiProviders({ checks: {}, driverAvailable: true, driver, flows: { accepted: [A] } }),
      ctxOf(web, web, { baseDir: base, headDir: head }),
    )
    expect(evaluated.map((e) => [e.condition.name, e.condition.status])).toEqual([['ui', 'unknown'], ['visual', 'unknown']])
    expect(evaluated[0]!.condition.detail).toContain('.neat/qa.json')
    expect(visited).toBe(false)
  })

  it('makes both unknown, never skipped, when the suite is malformed', async () => {
    const { evaluated, notes } = await evaluateGateProviders(
      sandboxUiProviders({ checks: {}, driverAvailable: false, suiteMalformed: '.neat/recon.yml: checks.ui: invalid_enum_value (head)' }),
      ctxOf(api, api),
    )
    expect(evaluated.map((e) => [e.condition.name, e.condition.status, e.condition.detail])).toEqual([
      ['ui', 'unknown', '.neat/recon.yml: checks.ui: invalid_enum_value (head)'],
      ['visual', 'unknown', '.neat/recon.yml: checks.ui: invalid_enum_value (head)'],
    ])
    expect(notes).toEqual([])
  })
})

describe('the UI driver image (recon-ui.md section 2)', () => {
  it('builds FROM the pinned Playwright image, installs the matching npm package in the build, and runs as pwuser', () => {
    expect(UI_DRIVER_BASE_IMAGE).toMatch(new RegExp(`^mcr\\.microsoft\\.com/playwright:v${PLAYWRIGHT_VERSION.replace(/\./g, '\\.')}-noble@sha256:[0-9a-f]{64}$`))
    const d = uiDriverDockerfile()
    expect(d.split('\n')[0]).toBe(`FROM ${UI_DRIVER_BASE_IMAGE}`)
    expect(d).toContain(`npm install --no-audit --no-fund --omit=dev playwright@${PLAYWRIGHT_VERSION}`)
    expect(d).toContain('COPY driver.mjs /driver/driver.mjs')
    expect(d).toContain('USER pwuser')
  })
})

describe('a page broken on head is planned from base (recon-ui.md section 3)', () => {
  let baseDir = ''
  let headDir = ''
  beforeEach(async () => {
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-bh-base-'))
    headDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-bh-head-'))
    for (const [d, side] of [[baseDir, 'base'], [headDir, 'head']] as const) {
      await fs.writeFile(path.join(d, 'package.json'), JSON.stringify({ scripts: { start: 'node server.js' } }))
      await fs.writeFile(path.join(d, 'side'), side)
    }
  })
  afterEach(async () => {
    for (const d of [baseDir, headDir]) await fs.rm(d, { recursive: true, force: true })
  })

  it('fails ui with loaded on base, broke on head, when head 5xxs a page base serves', async () => {
    let side: 'base' | 'head' = 'head'
    const exec: Exec = async (_cmd, args) => {
      if (args[0] === 'build') side = (await fs.readFile(path.join(args[args.length - 1]!, 'side'), 'utf8').catch(() => 'head')) === 'base' ? 'base' : 'head'
      if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
      if (args[0] === 'run' && !args.includes('--detach')) {
        const requests = JSON.parse(args[args.length - 1]!) as Array<{ path: string }>
        return ok({ stdout: JSON.stringify(requests.map((r) => (r.path === '/about' && side === 'head' ? { status: 500, type: 'text/html' } : { status: 200, type: 'text/html' }))) + '\n' })
      }
      return ok()
    }
    const visits: Array<{ side: string; paths: string[] }> = []
    const driver: UiDriver = {
      async visit(_app, plan): Promise<UiSideResult> {
        visits.push({ side, paths: plan.pages.map((p) => p.path) })
        return { runs: plan.engines.map((e) => ({ platform: plan.platform, engine: e.engine, pages: plan.pages.map((p, i) => ({ page: p.page, outcome: 'loaded' as const, statusClass: '2xx' as const, consoleErrors: 0, captured: true, shot: `${plan.platform}-${e.engine}-${String(i).padStart(3, '0')}.png` })) })) }
      },
      async compare(entries) { return entries.map((e) => ({ platform: e.platform, engine: e.engine, page: e.page, ratio: 0 })) },
    }
    const g = graph([['site', { framework: 'next' }]])
    for (const t of ['/', '/about']) g.addNode(`route:site:GET ${t}`, { id: `route:site:GET ${t}`, type: NodeType.RouteNode, name: t, service: 'site', method: 'GET', pathTemplate: t } as unknown as GraphNode)
    const providers = sandboxUiProviders({ checks: {}, driverAvailable: true, driver, exec, limits: DEFAULT_LIMITS, scope: 'blast-radius' })
    const { evaluated } = await evaluateGateProviders(providers, ctxOf(g, g, { baseDir, headDir }))
    // Head plans only / (its /about 500s); base visits /about first, inside the cap, then /.
    expect(visits).toEqual([{ side: 'head', paths: ['/'] }, { side: 'base', paths: ['/about', '/'] }])
    const ui = evaluated.find((e) => e.condition.name === 'ui')!.condition
    expect(ui.status).toBe('fail')
    expect(ui.detail).toContain('route /about')
    expect(ui.coverage).toMatchObject({ total: 2 })
  })

  type Answer = { status: number | null; type: string | null; location?: string }
  const PAGE: Answer = { status: 200, type: 'text/html' }
  const LOOP: Answer = { status: 307, type: null, location: '/about' }
  const ERROR: Answer = { status: 500, type: 'text/html' }

  type BaseApp = 'up' | 'down' | 'silent' | 'no-browser'
  // `then` is how base's second start goes; without it, as the first.
  it.each<[string, Answer, { first: BaseApp; then?: BaseApp; sameOnBase?: true; opened?: 'broke'; deadline?: number }, string, string | undefined, string, number]>([
    ['errors and base cannot start', ERROR, { first: 'down' }, 'unknown', 'sandbox-unavailable', "1 GET route broke on head and base couldn't be checked", 2],
    ['redirects in a loop and base cannot start', LOOP, { first: 'down' }, 'unknown', 'sandbox-unavailable', 'in two tries', 2],
    ['errors and base starts but gives no answer', ERROR, { first: 'silent' }, 'unknown', undefined, 'its pages could not be listed', 2],
    ['errors and base has no browser', ERROR, { first: 'no-browser' }, 'unknown', 'sandbox-unavailable', 'no browser', 2],
    ['redirects in a loop and base serves it', LOOP, { first: 'up' }, 'fail', undefined, 'route /about', 1],
    ['redirects in a loop and base serves it on its second start', LOOP, { first: 'down', then: 'up' }, 'fail', undefined, 'route /about', 2],
    ['redirects in a loop as it does on base, on its second start', LOOP, { first: 'down', then: 'up', sameOnBase: true }, 'pass', undefined, 'none broke on head', 2],
    ['breaks in the browser and base serves it on its second start', PAGE, { first: 'down', then: 'up', opened: 'broke' }, 'fail', undefined, 'loaded on base', 2],
    ['breaks in the browser and base cannot start', PAGE, { first: 'down', opened: 'broke' }, 'unknown', 'sandbox-unavailable', 'Broke on head: web chromium route /', 2],
    ['redirects in a loop and there is no time for a second start', LOOP, { first: 'down', then: 'up', deadline: 20_000 }, 'unknown', 'sandbox-unavailable', 'no time left to start base again', 1],
    ['works and base cannot start', PAGE, { first: 'down' }, 'pass', undefined, 'none broke on head', 1],
  ])('when a page on head %s', async (_name, onHead, app, status, reason, detail, starts) => {
    if (app.deadline) vi.stubEnv('NEAT_GATE_DEADLINE', String(Date.now() + app.deadline))
    let side: 'base' | 'head' = 'head'
    let started = 0
    let base: BaseApp = app.first
    const exec: Exec = async (_cmd, args) => {
      if (args[0] === 'build') side = (await fs.readFile(path.join(args[args.length - 1]!, 'side'), 'utf8').catch(() => 'head')) === 'base' ? 'base' : 'head'
      if (args[0] === 'run' && args.includes('--detach') && side === 'base') base = started++ === 0 ? app.first : (app.then ?? app.first)
      const down = side === 'base' && base === 'down'
      if (args[0] === 'inspect') return ok({ stdout: down ? 'false 137 true\n' : 'true 0 false\n' })
      if (args[0] === 'run' && !args.includes('--detach')) {
        const requests = JSON.parse(args[args.length - 1]!) as Array<{ path: string }>
        if (side === 'base' && base === 'silent' && requests.some((r) => r.path === '/about')) return ok({ code: 1 })
        return ok({ stdout: JSON.stringify(requests.map((r) => (down ? null : r.path === '/about' && (side === 'head' || app.sameOnBase) ? onHead : PAGE))) + '\n' })
      }
      return ok()
    }
    const driver: UiDriver = {
      async visit(_app, plan) {
        if (side === 'base' && base === 'no-browser') return { reason: 'sandbox-unavailable', detail: 'no browser' }
        return { runs: plan.engines.map((e) => ({ platform: plan.platform, engine: e.engine, pages: plan.pages.map((p) => ({ page: p.page, outcome: side === 'head' && app.opened ? app.opened : ('loaded' as const), statusClass: '2xx' as const, consoleErrors: 0, captured: false })) })) }
      },
      async compare() { return [] },
    }
    const g = graph([['site', { framework: 'next' }]])
    for (const t of ['/', '/about']) g.addNode(`route:site:GET ${t}`, { id: `route:site:GET ${t}`, type: NodeType.RouteNode, name: t, service: 'site', method: 'GET', pathTemplate: t } as unknown as GraphNode)
    const providers = sandboxUiProviders({ checks: {}, driverAvailable: true, driver, exec, limits: DEFAULT_LIMITS, scope: 'blast-radius' })
    const { evaluated } = await evaluateGateProviders(providers, ctxOf(g, g, { baseDir, headDir }))
    const ui = evaluated.find((e) => e.condition.name === 'ui')!.condition
    vi.unstubAllEnvs()
    expect(ui.status).toBe(status)
    expect(started).toBe(starts)
    expect(ui.reason).toBe(reason)
    expect(ui.detail).toContain(detail)
  })

  it.each([['new', false], ['on both sides', true]] as const)("never calls a handler that serves every method, so one that takes the app down hides no page: %s (neat#2527)", async (_name, onBase) => {
    let down = false
    const asked: string[] = []
    const exec: Exec = async (_cmd, args) => {
      if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
      if (args[0] === 'run' && args.includes('--detach')) down = false
      else if (args[0] === 'run') {
        const requests = JSON.parse(args[args.length - 1]!) as Array<{ path: string }>
        return ok({ stdout: JSON.stringify(requests.map((r) => {
          asked.push(r.path)
          if (r.path === '/about-hook') down = true
          return down ? { status: null, type: null } : { status: 200, type: 'text/html' }
        })) + '\n' })
      }
      return ok()
    }
    const driver: UiDriver = {
      async visit(_app, plan): Promise<UiSideResult> {
        return { runs: plan.engines.map((e) => ({ platform: plan.platform, engine: e.engine, pages: plan.pages.map((p, i) => ({ page: p.page, outcome: down ? ('broke' as const) : ('loaded' as const), statusClass: down ? null : ('2xx' as const), consoleErrors: 0, captured: true, shot: `${plan.platform}-${e.engine}-${String(i).padStart(3, '0')}.png` })) })) }
      },
      async compare(entries) { return entries.map((e) => ({ platform: e.platform, engine: e.engine, page: e.page, ratio: 0 })) },
    }
    const site = (...routes: Array<[string, string]>) => {
      const g = graph([['site', { framework: 'next' }]])
      for (const [method, t] of routes) g.addNode(`route:site:${method} ${t}`, { id: `route:site:${method} ${t}`, type: NodeType.RouteNode, name: t, service: 'site', method, pathTemplate: t } as unknown as GraphNode)
      return g
    }
    const old: Array<[string, string]> = [['GET', '/zoo']]
    const hook: [string, string] = ['ALL', '/about-hook']
    const providers = sandboxUiProviders({ checks: {}, driverAvailable: true, driver, exec, limits: DEFAULT_LIMITS, scope: 'blast-radius' })
    const { evaluated } = await evaluateGateProviders(providers, ctxOf(site(...old, ...(onBase ? [hook] : [])), site(...old, hook), { baseDir, headDir }))
    expect(evaluated.find((e) => e.condition.name === 'ui')!.condition).toMatchObject({ status: 'pass', coverage: { covered: 1, total: 1 } })
    expect(asked).toContain('/zoo')
    expect(asked).not.toContain('/about-hook')
  })
})

describe('following a head redirect within its origin (recon-ui.md section 3)', () => {
  const origin = 'http://neat-sandbox-app-1:3000'
  const answers = (m: Record<string, { status: number | null; location?: string; contentType?: string }>) => async (p: string) => {
    const a = m[p]
    return a ? { status: a.status, contains: null, ...(a.contentType ? { contentType: a.contentType } : {}), ...(a.location ? { location: a.location } : {}) } : null
  }

  it('is a page when the chain ends on 2xx HTML, relative or absolute', async () => {
    const send = answers({ '/login': { status: 302, location: `${origin}/home` }, '/home': { status: 200, contentType: 'text/html' } })
    expect(await walkRedirect(send, origin, '/account', '/login')).toEqual({ outcome: 'page', status: 200 })
  })

  it('is broke on a loop, a final 4xx or 5xx, or no answer', async () => {
    expect((await walkRedirect(answers({ '/a': { status: 302, location: '/b' }, '/b': { status: 302, location: '/a' } }), origin, '/start', '/a')).outcome).toBe('broke')
    expect(await walkRedirect(answers({ '/x': { status: 404 } }), origin, '/start', '/x')).toEqual({ outcome: 'broke', status: 404 })
    expect((await walkRedirect(answers({}), origin, '/start', '/nowhere')).outcome).toBe('broke')
    // A redirect back to the start is a loop.
    expect((await walkRedirect(answers({}), origin, '/start', '/start')).outcome).toBe('broke')
  })

  it('is broke at the 10-hop bound', async () => {
    const m: Record<string, { status: number; location: string }> = {}
    for (let i = 0; i < 20; i++) m[`/h${i}`] = { status: 302, location: `/h${i + 1}` }
    expect((await walkRedirect(answers(m), origin, '/start', '/h0')).outcome).toBe('broke')
  })

  it('never sends a destructive GET, core words or the suite deny words', async () => {
    const asked: string[] = []
    const send = async (p: string) => { asked.push(p); return null }
    expect((await walkRedirect(send, origin, '/account', '/logout')).outcome).toBe('stands')
    expect((await walkRedirect(send, origin, '/account', '/session/delete?x=1')).outcome).toBe('stands')
    expect((await walkRedirect(send, origin, '/account', '/archive', ['archive'])).outcome).toBe('stands')
    expect(asked).toEqual([])
  })

  it('never follows another origin: the page stands', async () => {
    let asked = 0
    const r = await walkRedirect(async () => { asked++; return null }, origin, '/start', 'https://accounts.example.com/login')
    expect(r.outcome).toBe('stands')
    expect(asked).toBe(0)
  })
})

describe('the UI driver image cache (sandbox-qa.md section 1)', () => {
  it('tags by a digest of every input, so a changed input is a new image', () => {
    const a = uiDriverCacheTag(uiDriverDockerfile(), 'driver v1')
    expect(a).toMatch(/^neat-ui-driver:[0-9a-f]{64}$/)
    expect(uiDriverCacheTag(uiDriverDockerfile(), 'driver v1')).toBe(a)
    expect(uiDriverCacheTag(uiDriverDockerfile(), 'driver v2')).not.toBe(a)
    expect(uiDriverCacheTag(uiDriverDockerfile() + '\n', 'driver v1')).not.toBe(a)
  })

  it('reuses a cached image without building, and builds one into the cache with its label, never a run label', async () => {
    const calls: string[][] = []
    let cached = true
    const exec: Exec = async (_c, args) => {
      calls.push(args)
      if (args[0] === 'image' && args[1] === 'inspect' && args[2] === '--format' && args[3] === '{{.Id}}') return ok({ code: cached ? 0 : 1 })
      return ok()
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-cache-'))
    try {
      const tag = await buildUiDriverImage(exec, 'run1', dir)
      expect(tag).toMatch(/^neat-ui-driver:[0-9a-f]{64}$/)
      expect(calls.some((c) => c[0] === 'build')).toBe(false)
      cached = false
      calls.length = 0
      await buildUiDriverImage(exec, 'run2', dir)
      const build = calls.find((c) => c[0] === 'build')!
      expect(build).toEqual(expect.arrayContaining(['--label', 'neat-sandbox-cache=1', '--tag', tag!]))
      expect(build.join(' ')).not.toContain('neat-sandbox=')
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('sweeps cached images older than 14 days with a plain rmi, never forced', async () => {
    const calls: string[][] = []
    const now = Date.parse('2026-12-31T00:00:00Z')
    const exec: Exec = async (_c, args) => {
      calls.push(args)
      if (args[0] === 'images') return ok({ stdout: 'old1\nnew1\n' })
      if (args[0] === 'image' && args[1] === 'inspect') return ok({ stdout: 'sha256:old1 2026-12-01T10:00:00.123Z\nsha256:new1 2026-12-30T10:00:00Z\n' })
      return ok()
    }
    await sweepSandboxCache(exec, now)
    const rmis = calls.filter((c) => c[0] === 'rmi')
    expect(rmis).toEqual([['rmi', 'sha256:old1']])
    expect(rmis.flat()).not.toContain('--force')
  })
})

describe('a comparison that cannot run never reads as no difference', () => {
  let baseDir = ''
  let headDir = ''
  beforeEach(async () => {
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-cmp-base-'))
    headDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-cmp-head-'))
    for (const d of [baseDir, headDir]) await fs.writeFile(path.join(d, 'package.json'), JSON.stringify({ scripts: { start: 'node server.js' } }))
  })
  afterEach(async () => {
    for (const d of [baseDir, headDir]) await fs.rm(d, { recursive: true, force: true })
  })

  const exec: Exec = async (_cmd, args) => {
    if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
    if (args[0] === 'run' && !args.includes('--detach')) {
      const requests = JSON.parse(args[args.length - 1]!) as unknown[]
      return ok({ stdout: JSON.stringify(requests.map(() => ({ status: 200, type: 'text/html' }))) + '\n' })
    }
    return ok()
  }
  // The driver loads, visits, and then can't compare: what a missing comparator export looks like.
  const driver: UiDriver = {
    async visit(_app, plan): Promise<UiSideResult> {
      return { runs: plan.engines.map((e) => ({ platform: plan.platform, engine: e.engine, pages: plan.pages.map((p, i) => ({ page: p.page, outcome: 'loaded' as const, statusClass: '2xx' as const, consoleErrors: 0, captured: true, shot: `${plan.platform}-${e.engine}-${String(i).padStart(3, '0')}.png` })) })) }
    },
    async compare() { return null },
  }
  const g = graph([['site', { framework: 'next' }]])
  g.addNode('route:site:GET /', { id: 'route:site:GET /', type: NodeType.RouteNode, name: '/', service: 'site', method: 'GET', pathTemplate: '/' } as unknown as GraphNode)

  it('is unknown, sandbox-unavailable, and required with block when every engine in the run is proven', async () => {
    const { evaluated } = await evaluateGateProviders(sandboxUiProviders({ checks: { visual: 'block' }, driverAvailable: true, driver, exec, limits: DEFAULT_LIMITS, scope: 'blast-radius' }), ctxOf(g, g, { baseDir, headDir }))
    const visual = evaluated.find((e) => e.condition.name === 'visual')!
    expect(visual.condition).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect(visual.required).toBe(true)
    expect(visual.condition.detail).toContain('(required in this run)')
    expect(evaluated.find((e) => e.condition.name === 'ui')!.condition.status).toBe('pass')
  })

  it('stays visual-unproven with no engine proven, NEAT side either way', async () => {
    const { evaluated } = await evaluateGateProviders(sandboxUiProviders({ checks: {}, driverAvailable: true, driver, exec, limits: DEFAULT_LIMITS, provenEngines: [] }), ctxOf(g, g, { baseDir, headDir }))
    expect(evaluated.find((e) => e.condition.name === 'visual')!.condition).toMatchObject({ status: 'unknown', reason: 'visual-unproven' })
  })

  it('is non-required in a full-scope run, which has unproven engines', async () => {
    const { evaluated } = await evaluateGateProviders(sandboxUiProviders({ checks: { visual: 'block' }, driverAvailable: true, driver, exec, limits: DEFAULT_LIMITS, scope: 'full' }), ctxOf(g, g, { baseDir, headDir }))
    expect(evaluated.find((e) => e.condition.name === 'visual')!.required).toBe(false)
  })
})

describe('screenshot directories copied into the driver', () => {
  it('removes only a privateShotsDir, never a stray path', async () => {
    const stray = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-other-'))
    const inner = path.join(stray, 'shots')
    await fs.mkdir(inner)
    try {
      await removeShotsDir(inner)
      await removeShotsDir(stray)
      expect((await fs.stat(inner)).isDirectory()).toBe(true)
    } finally {
      await fs.rm(stray, { recursive: true, force: true })
    }
  })

  it('sit under a private 0700 parent, which opening them for reading leaves private', async () => {
    const shots = await privateShotsDir()
    try {
      await fs.writeFile(path.join(shots, 'web-chromium-000.png'), 'x', { mode: 0o600 })
      await openForReading(shots)
      expect((await fs.stat(path.dirname(shots))).mode & 0o777).toBe(0o700)
      expect((await fs.stat(shots)).mode & 0o777).toBe(0o755)
    } finally {
      await removeShotsDir(shots)
    }
    await expect(fs.stat(path.dirname(shots))).rejects.toBeTruthy()
  })

  it('are opened for reading, since mkdtemp makes them 0700 and docker cp keeps the mode', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-shots-'))
    try {
      await fs.writeFile(path.join(dir, 'web-chromium-000.png'), 'x', { mode: 0o600 })
      expect((await fs.stat(dir)).mode & 0o777).toBe(0o700)
      await openForReading(dir)
      expect((await fs.stat(dir)).mode & 0o777).toBe(0o755)
      expect((await fs.stat(path.join(dir, 'web-chromium-000.png'))).mode & 0o777).toBe(0o644)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})

describe('compare entries match pages, not positions (recon-ui.md section 3)', () => {
  const loaded = (template: string, i: number) => ({ page: { kind: 'route' as const, template }, outcome: 'loaded' as const, statusClass: '2xx' as const, consoleErrors: 0, captured: true, shot: `web-chromium-${String(i).padStart(3, '0')}.png` })
  it("pairs head's page with base's screenshot of the same page when base put a broke-on-head page first", () => {
    const head: UiSideResult = { runs: [{ platform: 'web', engine: 'chromium', pages: [loaded('/', 0), loaded('/products', 1)] }] }
    const base: UiSideResult = { runs: [{ platform: 'web', engine: 'chromium', pages: [loaded('/about', 0), loaded('/', 1), loaded('/products', 2)] }] }
    expect(compareEntries(head, base).map((e) => [pageKey(e.page), e.baseFile, e.headFile])).toEqual([
      ['route /', 'web-chromium-001.png', 'web-chromium-000.png'],
      ['route /products', 'web-chromium-002.png', 'web-chromium-001.png'],
    ])
  })

  it('reads the file names the driver returned, never positions, and skips a result without one', () => {
    const head: UiSideResult = { runs: [{ platform: 'web', engine: 'chromium', pages: [{ ...loaded('/', 0), shot: undefined }, loaded('/products', 7)] }] }
    const base: UiSideResult = { runs: [{ platform: 'web', engine: 'chromium', pages: [loaded('/products', 4)] }] }
    expect(compareEntries(head, base).map((e) => [pageKey(e.page), e.baseFile, e.headFile])).toEqual([['route /products', 'web-chromium-004.png', 'web-chromium-007.png']])
  })

  it("gives a page base didn't capture a missing file, so its ratio is null", () => {
    const head: UiSideResult = { runs: [{ platform: 'web', engine: 'chromium', pages: [loaded('/new', 0)] }] }
    const base: UiSideResult = { runs: [{ platform: 'web', engine: 'chromium', pages: [loaded('/', 0)] }] }
    expect(compareEntries(head, base)[0]!.baseFile).toMatch(/^missing-/)
  })
})

describe('Electron runs (recon-ui.md section 3)', () => {
  it('builds each side in two stages: install on the pinned builder, the app copied into the driver image', () => {
    const d = electronDockerfile('neat-ui-driver:abc')
    expect(d).toMatch(/^FROM node:20-slim@sha256:[0-9a-f]{64} AS install$/m)
    expect(d).toMatch(/npm ci --no-audit --no-fund; else npm install --no-audit --no-fund/)
    expect(d).toMatch(/^FROM neat-ui-driver:abc$/m)
    expect(d).toMatch(/^COPY --from=install --chown=pwuser:pwuser \/app \/app$/m)
    expect(d).not.toMatch(/VOLUME|--mount/)
    expect(ELECTRON_COMMAND.slice(0, 2)).toEqual(['xvfb-run', '-a'])
  })

  it('runs an Electron-only app without booting a server, and judges its windows', async () => {
    const calls: string[][] = []
    const exec: Exec = async (_cmd, args) => {
      calls.push(args)
      return ok()
    }
    const win = (n: number) => ({ page: { kind: 'window' as const, n }, outcome: 'loaded' as const, statusClass: null, consoleErrors: 0, captured: true, shot: `electron-electron-${String(n - 1).padStart(3, '0')}.png` })
    const seen: string[] = []
    const driver: UiDriver = {
      visit: async () => { throw new Error('not reached: Electron never boots a server') },
      visitElectron: async (dir) => {
        seen.push(dir)
        return { runs: [{ platform: 'electron', engine: 'electron', pages: [win(1), win(2)] }] }
      },
      compare: async (entries) => entries.map((e) => ({ platform: e.platform, engine: e.engine, page: e.page, ratio: 0 })),
    }
    const desk = graph([['desk', { dependencies: { electron: '33.2.1' } }]])
    const { evaluated } = await evaluateGateProviders(sandboxUiProviders({ checks: {}, driverAvailable: true, driver, exec, limits: DEFAULT_LIMITS, scope: 'blast-radius' }), ctxOf(desk, desk))
    expect(seen).toEqual(['/h', '/b'])
    expect(calls.some((a) => a[0] === 'build')).toBe(false)
    const ui = evaluated.find((e) => e.condition.name === 'ui')!.condition
    expect(ui).toMatchObject({ status: 'pass', coverage: { covered: 2, total: 2 } })
    // Electron isn't proven, so visual is judged unproven, never blocking.
    expect(evaluated.find((e) => e.condition.name === 'visual')!.condition).toMatchObject({ status: 'unknown', reason: 'visual-unproven' })
  })

  it('reports Electron unavailable, never skipped, on a driver that cannot run it', async () => {
    const desk = graph([['desk', { dependencies: { electron: '33.2.1' } }]])
    const { evaluated } = await evaluateGateProviders(sandboxUiProviders({ checks: {}, driverAvailable: true, driver: unreachableDriver(), exec: async () => ok(), limits: DEFAULT_LIMITS }), ctxOf(desk, desk))
    expect(evaluated.find((e) => e.condition.name === 'ui')!.condition).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
  })
})

