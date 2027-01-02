import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { NodeType, gateCoverageEmptyText, type GraphNode, type UiSideResult } from '@neat.is/types'
// @ts-expect-error: a plain .mjs file with no types, by design (recon-ui.md section 2)
import * as driver from '../ui-driver/driver.mjs'
import { evaluateGateProviders, type GateContext } from '../src/gate-providers.js'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { coverageOf } from '../src/recon-worker.js'
import type { AppRequest, AppResponse } from '../src/sandbox/app.js'
import { isDestructiveGet } from '../src/sandbox/destructive-get.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { buildScratchGraph } from '../src/sandbox/recon-scratch.js'
import { oracleTraffic } from '../src/sandbox/recon-oracle-run.js'
import {
  declaredPages,
  openPages,
  pageBudgetMs,
  pagesForBase,
  pagesNotWalked,
  PAGE_BUDGET_MS,
  redirectKind,
  withDeclaredPages,
  type DeclaredPage,
  type PageOutcome,
} from '../src/sandbox/ui-app-pages.js'
import { sandboxUiProviders, type UiDriver, type UiVisitPlan } from '../src/sandbox/ui-run.js'

// Declared pages in a UI run (recon-ui.md section 3, neat#2452): opened and reported, never judged.

function graph(pages: Array<[template: string, file: string]>, routes: string[] = []): NeatGraph {
  const g = makeGraph()
  g.addNode('service:web', { id: 'service:web', type: NodeType.ServiceNode, name: 'web', language: 'javascript', framework: 'next', repoPath: 'apps/web' } as unknown as GraphNode)
  const add = (t: string, over: object) => g.addNode(`route:web:GET ${t}`, { id: `route:web:GET ${t}`, type: NodeType.RouteNode, name: t, service: 'web', method: 'GET', pathTemplate: t, ...over } as unknown as GraphNode)
  for (const [t, file] of pages) add(t, { path: file, page: true })
  for (const t of routes) add(t, {})
  return g
}
const page = (template: string, over: Partial<DeclaredPage> = {}): DeclaredPage => ({ template, path: template, needs: [], changed: false, ...over })
const html = (over: Partial<AppResponse> = {}): AppResponse => ({ status: 200, contentType: 'text/html; charset=utf-8', ...over }) as AppResponse

describe('which pages, in which order', () => {
  it('puts the changed pages first, then sorts by template, and says which need a value', () => {
    const g = graph([['/about', 'app/about/page.tsx'], ['/zoo', 'app/(z)/zoo/page.tsx'], ['/orders/:id', 'app/orders/[id]/page.tsx'], ['/help/:slug', 'app/help/[[...slug]]/page.tsx'], ['/docs/:slug', 'app/docs/[...slug]/page.tsx']])
    expect(declaredPages(g, ['apps/web/app/(z)/zoo/page.tsx', 'apps/admin/app/about/page.tsx'])).toEqual([
      page('/zoo', { changed: true }),
      page('/about'),
      { template: '/docs/:slug', path: null, needs: [':slug'], changed: false },
      { template: '/help/:slug', path: '/help', needs: [], changed: false },
      { template: '/orders/:id', path: null, needs: [':id'], changed: false },
    ])
  })

  it('leaves a parameter page to the flow that walks it', () => {
    const pages = [page('/about'), page('/orders/:id', { path: null, needs: [':id'] })]
    expect(pagesNotWalked(pages, ['/orders/42?x=1', '/about']).map((p) => p.template)).toEqual(['/about'])
  })
})

describe('opening them', () => {
  const run = async (pages: DeclaredPage[], answer: (p: string) => AppResponse, over: Partial<Parameters<typeof openPages>[2]> = {}, seen?: Map<string, 'opened' | 'broke' | 'sign-in' | 'redirect'> | null) => {
    const asked: string[] = []
    const browsed: string[] = []
    const out = await openPages(
      {
        origin: 'http://app:3000',
        send: async (rs: AppRequest[]) => rs.map((r) => (asked.push(r.path), answer(r.path))),
        browse: async (plan) => {
          browsed.push(...plan.pages.map((p) => p.path))
          return seen === undefined ? new Map(plan.pages.map((p) => [p.template, 'opened' as const])) : seen
        },
      },
      pages,
      { cap: 25, budgetMs: () => 1000, ...over },
    )
    return { asked, browsed, out: Object.fromEntries(out) }
  }

  it('opens what answers with a page, and names why each other one was not', async () => {
    const answers: Record<string, AppResponse> = {
      '/': html(), '/boom': html({ status: 500 }), '/hang': html({ status: null }), '/json': html({ contentType: 'application/json' }), '/gone': html({ status: 404 }),
      '/account': html({ status: 307, location: '/login?next=%2Faccount' }), '/moved': html({ status: 308, location: '/' }), '/idp': html({ status: 302, location: 'https://id.example.test/oauth2/start' }),
    }
    const r = await run([...Object.keys(answers).map((t) => page(t)), page('/logout'), page('/o/:id', { path: null, needs: [':id'] })], (p) => answers[p]!)
    expect(r.out).toEqual({ '/': 'opened', '/boom': 'broke', '/hang': 'broke', '/json': 'not-html', '/gone': 'client-error', '/account': 'sign-in', '/moved': 'redirect', '/idp': 'sign-in', '/logout': 'denied', '/o/:id': 'needs-value' })
    expect(r.browsed).toEqual(['/'])
    // A denied page is never requested, and no redirect is followed.
    expect(r.asked).toEqual(Object.keys(answers))
  })

  it('asks once more for a page the app sends to itself with a slash, and never a third time', async () => {
    const r = await run([page('/a'), page('/b')], (p) => (p === '/a/' ? html() : p === '/a' ? html({ status: 308, location: '/a/' }) : html({ status: 308, location: p === '/b' ? '/b/' : '/b' })))
    expect(r.out).toEqual({ '/a': 'opened', '/b': 'redirect' })
    expect(r.browsed).toEqual(['/a/'])
    expect(r.asked).toEqual(['/a', '/b', '/a/', '/b/'])
  })

  it('stops at the cap, and a page that redirects does not use a place', async () => {
    const pages = ['/a', '/b', '/c', '/d', '/e'].map((t) => page(t))
    const r = await run(pages, (p) => (p === '/a' ? html({ status: 307, location: '/login' }) : html()), { cap: 2 })
    expect(r.out).toEqual({ '/a': 'sign-in', '/b': 'opened', '/c': 'opened', '/d': 'past-cap', '/e': 'past-cap' })
  })

  it('takes the browser at its word: a late redirect, a page that threw, one it had no time for, no answer', async () => {
    const pages = ['/a', '/b', '/c'].map((t) => page(t))
    expect((await run(pages, () => html(), {}, new Map([['/a', 'sign-in'], ['/b', 'broke']]))).out).toEqual({ '/a': 'sign-in', '/b': 'broke', '/c': 'no-time' })
    expect((await run(pages, () => html(), {}, null)).out).toEqual({ '/a': 'unavailable', '/b': 'unavailable', '/c': 'unavailable' })
    expect((await run(pages, () => { throw new Error('gone') })).out).toEqual({ '/a': 'unavailable', '/b': 'unavailable', '/c': 'unavailable' })
  })

  it('gives pages up first when the run is short of time', async () => {
    expect(pageBudgetMs(undefined)).toBe(PAGE_BUDGET_MS)
    expect(pageBudgetMs(60 * 60_000, 0)).toBe(PAGE_BUDGET_MS)
    expect(pageBudgetMs(14 * 60_000, 0)).toBe(60_000)
    expect(pageBudgetMs(10 * 60_000, 0)).toBe(0)
    const r = await run([page('/a')], () => html(), { budgetMs: () => 0 })
    expect(r).toMatchObject({ asked: [], out: { '/a': 'no-time' } })
  })

  it('base is asked for what head opened or broke on, in the same order, then for what refused head', () => {
    const pages = ['/a', '/b', '/c', '/d'].map((t) => page(t))
    expect(pagesForBase(pages, new Map<string, PageOutcome>([['/a', 'opened'], ['/b', 'sign-in'], ['/c', 'broke'], ['/d', 'past-cap']])).map((p) => p.template)).toEqual(['/a', '/c', '/b'])
  })
})

describe('the driver and core read a path the same way', () => {
  it('on where a page ended', () => {
    for (const to of ['/login', '/auth/sign-in?x=1', '/authors', '/a/', '/a?tab=1', '/b', 'https://id.example.test/oauth2/start', 'https://example.test/x']) {
      const core = redirectKind('http://app:3000', '/a', to)
      expect(driver.landedAt('http://app:3000', '/a', new URL(to, 'http://app:3000/a').href) ?? 'same', to).toBe(core)
    }
  })
  it('on what is denied', () => {
    for (const p of ['/logout', '/LOGOUT', '/re%73et', '/re%2573et', '/%zz', '/resetting', '/deleted-items', '/users/1/delete', '/x', '/wipe', '/re\tset', '/RE%09SET', '/log%250Aout', '/x%0Adelete', '/x\tdelete', '/a%0Ab']) {
      expect(driver.deniedUrl(`http://app:3000${p}`, ['logout', 'reset', 'delete', 'wipe']), p).toBe(isDestructiveGet(p, ['wipe']))
    }
  })
  it('stops a navigation to a denied path, and leaves the rest to the proxy', async () => {
    let handler: (r: unknown) => unknown = () => undefined
    await driver.guardRequests({ route: async (_glob: string, h: typeof handler) => { handler = h } }, ['reset'])
    const verdict = (url: string, type: string) => handler({ request: () => ({ url: () => url, resourceType: () => type }), abort: () => 'abort', continue: () => 'continue' })
    expect([verdict('http://a/reset', 'document'), verdict('http://a/reset', 'fetch'), verdict('http://a/reset.css', 'stylesheet'), verdict('http://a/x', 'document')]).toEqual(['abort', 'continue', 'continue', 'continue'])
  })

  it('never sends a denied request through the proxy, a redirect hop included, and passes the rest', async () => {
    const hits: string[] = []
    const app = http.createServer((q, r) => {
      hits.push(q.url!)
      if (q.url === '/go') return void r.writeHead(302, { location: '/reset' }).end()
      r.setHeader('set-cookie', ['a=1', 'b=2'])
      r.end('ok')
    })
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', r))
    const origin = `http://127.0.0.1:${(app.address() as { port: number }).port}`
    const guard = await driver.guardProxy(['reset'], http)
    const via = (p: string) => new Promise<http.IncomingMessage>((res) => http.get({ host: '127.0.0.1', port: new URL(guard.url).port, path: origin + p }, (m) => { m.resume(); res(m) }))
    expect((await via('/ok')).headers['set-cookie']).toEqual(['a=1', 'b=2'])
    expect((await via('/go')).statusCode).toBe(302)
    for (const p of ['/reset', '/ReSet?x=1', '/re%73et', '/re%2573et']) expect((await via(p)).statusCode).toBe(204)
    expect(hits).toEqual(['/ok', '/go'])
    guard.close()
    app.close()
  })
})

describe('what ui says', () => {
  const pages = [page('/'), page('/about'), page('/account'), page('/orders/:id', { path: null, needs: [':id'] }), page('/pricing')]
  const none = { name: 'ui', status: 'pass' as const, detail: 'no pages to visit', coverage: { note: 'pages visited', covered: 0, total: 0 } }
  const outcomes = (o: Record<string, PageOutcome>) => new Map(Object.entries(o))
  const head = { '/': 'opened', '/about': 'opened', '/account': 'sign-in', '/orders/:id': 'needs-value', '/pricing': 'opened' } as const

  it('counts what was opened and what was not, with the reason', () => {
    expect(withDeclaredPages(none, pages, outcomes(head), null)).toEqual({
      ...none,
      judged: true,
      detail: '5 pages found: 3 opened, 1 needs a value for :id, 1 redirects to sign-in',
      coverage: { note: '5 pages found: 3 opened, 1 needs a value for :id, 1 redirects to sign-in', covered: 3, total: 5 },
    })
  })

  it('carries no nothing-to-check flag from the judged pages when the app has pages (neat-infra#757)', () => {
    const flagged = { ...none, coverage: { ...none.coverage, empty: 'nothing-to-check' } }
    const r = withDeclaredPages(flagged, pages, outcomes({ '/': 'sign-in' }), null)
    expect(r.coverage).not.toHaveProperty('empty')
    expect(r.coverage).toMatchObject({ covered: 0, total: 5 })
  })

  it('reports a page that broke on head and opened on base, and still passes', () => {
    const r = withDeclaredPages(none, pages, outcomes({ ...head, '/about': 'broke' }), outcomes({ '/': 'opened', '/about': 'opened', '/pricing': 'opened' }))
    expect(r.status).toBe('pass')
    expect(r.coverage).toEqual({ note: '5 pages found: 2 opened, 1 broke on head, opened on base (reported, not blocking): /about, 1 needs a value for :id, 1 redirects to sign-in', covered: 2, total: 5 })
  })

  const said = (h: Array<[string, PageOutcome]>, b: Array<[string, PageOutcome]> | null) => withDeclaredPages(none, h.map(([t]) => page(t)), new Map(h), b && new Map(b))

  it('gives no tick when both versions refuse every page, and still does not block', () => {
    const r = said([['/a', 'sign-in'], ['/b', 'client-error'], ['/c', 'redirect']], [['/a', 'sign-in'], ['/b', 'client-error'], ['/c', 'redirect']])
    expect(r).toMatchObject({ status: 'pass', coverage: { empty: 'nothing-to-check', covered: 0, total: 3 } })
    expect(r.judged).toBeUndefined()
    expect(r.detail).toBe('3 pages found: 0 opened, 3 could not be checked: both versions refuse these pages (1 redirects to sign-in, 1 redirects to another page, 1 answered 4xx)')
    expect(gateCoverageEmptyText('ui', r.coverage!.empty!)).toBe('no pages were opened')
    expect(said([['/a', 'sign-in']], [['/a', 'sign-in']]).detail).toBe('1 page found: 0 opened, 1 could not be checked: both versions refuse this page (redirects to sign-in)')
    // A page NEAT never asks for doesn't make it a tick.
    expect(said([['/a', 'sign-in'], ['/x/:id', 'needs-value']], [['/a', 'sign-in']]).coverage?.empty).toBe('nothing-to-check')
  })

  it('stays a pass when a page opened, and names what could not be checked', () => {
    const r = said([['/a', 'opened'], ['/b', 'client-error']], [['/a', 'opened'], ['/b', 'client-error']])
    expect(r).toMatchObject({ status: 'pass', judged: true, coverage: { covered: 1, total: 2 } })
    expect(r.coverage!.empty).toBeUndefined()
    expect(r.detail).toBe('2 pages found: 1 opened, 1 could not be checked: both versions refuse this page (answered 4xx)')
  })

  it('names a page base opened and head refuses, without blocking, and never calls that unchecked', () => {
    const r = said([['/a', 'client-error'], ['/b', 'sign-in']], [['/a', 'opened'], ['/b', 'opened']])
    expect(r).toMatchObject({ status: 'pass', judged: true })
    expect(r.detail).toBe('2 pages found: 0 opened, 2 refused on head, opened on base (reported, not blocking): /a, /b')
  })

  it("claims nothing about base when base gave no answer, or NEAT ran out of time", () => {
    for (const b of [null, [['/a', 'unavailable']] as Array<[string, PageOutcome]>, [['/a', 'broke']] as Array<[string, PageOutcome]>]) {
      const r = said([['/a', 'sign-in']], b)
      expect(r.detail).toBe('1 page found: 0 opened, 1 redirects to sign-in')
      expect(r.coverage!.empty).toBeUndefined()
    }
    expect(said([['/a', 'sign-in'], ['/b', 'no-time']], [['/a', 'sign-in']]).coverage!.empty).toBeUndefined()
  })

  it('leaves the judged pages\' own pass alone when every declared page is refused', () => {
    const judged = { name: 'ui', status: 'pass' as const, judged: true as const, detail: 'ok', coverage: { note: 'pages visited', covered: 2, total: 2 } }
    expect(withDeclaredPages(judged, [page('/a')], new Map([['/a', 'sign-in' as const]]), new Map([['/a', 'sign-in' as const]]))).toMatchObject({ status: 'pass', judged: true, coverage: { covered: 2, total: 3 } })
  })

  it('keeps what broke in a note the control plane takes, however many pages there are', () => {
    const many = Array.from({ length: 90 }, (_, i) => page(`/a-rather-long-section-name/page-number-${i}`))
    const all: PageOutcome[] = ['broke', 'opened', 'sign-in', 'redirect', 'client-error', 'not-html', 'denied', 'past-cap', 'no-time']
    const h = new Map(many.map((p, i) => [p.template, all[i % all.length]!]))
    const r = withDeclaredPages(none, many, h, new Map(many.map((p) => [p.template, 'opened' as const])))
    expect(r.coverage!.note.length).toBeLessThanOrEqual(200)
    expect(r.coverage!.note).toContain('10 broke on head, opened on base (reported, not blocking)')
    expect(coverageOf(r.coverage)).toEqual(r.coverage)
    expect(r.detail).toContain('/a-rather-long-section-name/page-number-0')
  })

  it("never touches a status the judged pages gave, and leaves an app with no pages as it was", () => {
    const failed = { name: 'ui', status: 'fail' as const, detail: '1 page visits broke', coverage: { note: 'pages visited', covered: 2, total: 2 } }
    expect(withDeclaredPages(failed, pages, outcomes(head), null)).toMatchObject({ status: 'fail', coverage: { covered: 5, total: 7 } })
    const unknown = { name: 'ui', status: 'unknown' as const, reason: 'budget' as const, detail: 'x' }
    expect(withDeclaredPages(unknown, pages, null, null)).toBe(unknown)
    expect(withDeclaredPages(none, [], new Map(), null)).toBe(none)
  })
})

describe('the shared run', () => {
  const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1, ...over })
  let base = ''
  let head = ''
  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-pages-base-'))
    head = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-pages-head-'))
    for (const [d, side] of [[base, 'base'], [head, 'head']] as const) {
      await fs.writeFile(path.join(d, 'package.json'), JSON.stringify({ scripts: { start: 'node server.js' } }))
      await fs.writeFile(path.join(d, 'side'), side)
    }
  })
  afterEach(async () => {
    for (const d of [base, head]) await fs.rm(d, { recursive: true, force: true })
  })

  const judge = async (g: NeatGraph, over: { breaks?: string[]; driverDies?: boolean; checks?: Record<string, 'block' | 'warn'> } = {}) => {
    let side = 'head'
    const visits: Array<{ side: string; plan: UiVisitPlan }> = []
    let compared = 0
    const exec: Exec = async (_cmd, args) => {
      if (args[0] === 'build') side = await fs.readFile(path.join(args[args.length - 1]!, 'side'), 'utf8').catch(() => side)
      if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
      if (args[0] === 'run' && !args.includes('--detach')) {
        const requests = JSON.parse(args[args.length - 1]!) as Array<{ path: string }>
        return ok({ stdout: JSON.stringify(requests.map((r) => (r.path === '/account' ? { status: 307, type: null, location: '/login' } : { status: 200, type: 'text/html' }))) + '\n' })
      }
      return ok()
    }
    const fake: UiDriver = {
      async visit(_app, plan): Promise<UiSideResult> {
        visits.push({ side, plan })
        if (over.driverDies && plan.report) throw new Error('the browser went away')
        return { runs: plan.engines.map((e) => ({ platform: plan.platform, engine: e.engine, pages: plan.pages.map((p, i) => ({ page: p.page, outcome: side === 'head' && over.breaks?.includes(p.path) ? ('broke' as const) : ('loaded' as const), statusClass: '2xx' as const, consoleErrors: 0, captured: !plan.report, ...(plan.report ? {} : { shot: `web-chromium-${String(i).padStart(3, '0')}.png` }) })) })) }
      },
      async compare(entries) {
        compared += entries.length
        return entries.map((e) => ({ platform: e.platform, engine: e.engine, page: e.page, ratio: 0 }))
      },
    }
    const ctx = { baseDir: base, headDir: head, baseGraph: g, headGraph: g, changedPaths: [] } as GateContext
    const { evaluated } = await evaluateGateProviders(sandboxUiProviders({ checks: over.checks ?? {}, driverAvailable: true, driver: fake, exec, scope: 'full' }), ctx)
    return { visits, compared, ui: evaluated[0]!, visual: evaluated[1]! }
  }
  const PAGES: Array<[string, string]> = [['/', 'app/page.tsx'], ['/about', 'app/about/page.tsx'], ['/account', 'app/account/page.tsx'], ['/orders/:id', 'app/orders/[id]/page.tsx']]

  it('opens the same declared pages on head and base, on one engine, after nothing else', async () => {
    const r = await judge(graph(PAGES))
    expect(r.visits.map((v) => [v.side, v.plan.engines, v.plan.pages.map((p) => p.path), v.plan.report?.deny.includes('logout')])).toEqual([
      ['head', [{ engine: 'chromium' }], ['/', '/about'], true],
      ['base', [{ engine: 'chromium' }], ['/', '/about'], true],
    ])
    expect(r.ui.condition).toMatchObject({ status: 'pass', coverage: { note: '4 pages found: 2 opened, 1 could not be checked: both versions refuse this page (redirects to sign-in), 1 needs a value for :id', covered: 2, total: 4 } })
  })

  it('passes, with visual on block too, when a declared page breaks or the browser dies on them', async () => {
    const broke = await judge(graph(PAGES), { breaks: ['/about'], checks: { visual: 'block' } })
    expect(broke.ui).toMatchObject({ required: true, condition: { status: 'pass' } })
    expect(broke.ui.condition.detail).toContain('1 broke on head, opened on base (reported, not blocking): /about')
    expect(broke.visual.condition.detail).toContain('no pages to compare')
    expect(broke.compared).toBe(0)
    const died = await judge(graph(PAGES), { driverDies: true })
    expect(died.ui.condition).toMatchObject({ status: 'pass', coverage: { covered: 0, total: 4 } })
    expect(died.ui.condition.detail).toContain("2 couldn't be tried")
  })

  it('judges the pages it judged before exactly as before', async () => {
    const r = await judge(graph(PAGES, ['/legacy']), { breaks: ['/legacy'] })
    expect(r.visits.filter((v) => !v.plan.report).map((v) => v.plan.pages.map((p) => p.path))).toEqual([['/legacy'], ['/legacy']])
    expect(r.ui.condition).toMatchObject({ status: 'fail', coverage: { covered: 3, total: 5 } })
    expect(r.ui.condition.detail).toMatch(/^\d page visits broke on head that loaded on base: web chromium route \/legacy/)
  })

  it('starts no browser for an app with no pages, and says so', async () => {
    const r = await judge(graph([]))
    expect(r.visits).toEqual([])
    expect(r.ui.condition).toMatchObject({ status: 'pass', detail: 'no pages to visit', coverage: { covered: 0, total: 0 } })
  })

  it("adds no page to the oracles' traffic, nor to what counts as a routed service", async () => {
    const g = graph(PAGES, ['/api/ping'])
    expect(await oracleTraffic({ baseDir: base, headDir: head, baseGraph: g, headGraph: g, changedPaths: [] } as GateContext, {})).toMatchObject([{ path: '/api/ping' }])
    const scratch = (x: NeatGraph) => buildScratchGraph({ extracted: x, bodies: [], scanPath: head, errorsPath: path.join(head, 'errors.ndjson') })
    expect((await scratch(graph(PAGES))).routedServices).toEqual([])
    expect((await scratch(g)).routedServices).toEqual(['web'])
  })
})
