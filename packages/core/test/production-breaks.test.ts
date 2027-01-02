import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType, ProductionComparisonSchema, type ComparedWithProduction, type ProductionInput, type ProductionRoute } from '@neat.is/types'
import { evaluateGateProviders } from '../src/gate-providers.js'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { COULD_NOT_READ, NOT_COMPARED, productionBreaksProvider } from '../src/sandbox/production-breaks.js'
import type { RoutesHeard } from '../src/sandbox/routes-both-sides.js'
import { sandboxRoutesProvider } from '../src/sandbox/routes-provider.js'

// A change compared with what production uses (production-comparison.md section 3, ADR-349). The real `routes`
// check calls the app, with a stand-in for Docker, and the comparison reads what it heard.

type Routes = Array<[method: string, template: string, service?: string]>
interface Side {
  routes: Routes
  /** What the app answers, by path. A path it isn't given is a 404. */
  serves?: Record<string, number | null>
  /** The app exits as it starts. */
  down?: true
}
const READ = '2027-01-02T12:00:00.000Z'
const ago = (hours: number): string => new Date(Date.parse(READ) - hours * 3_600_000).toISOString()
const use = (method: string, pathTemplate: string, over: Partial<ProductionRoute> = {}): ProductionRoute => ({ service: 'shop', method, pathTemplate, calls: 41_357, lastSeenAt: ago(2), ...over })
const list = (routes: ProductionRoute[], over: { watchedSince?: string; lastSeenAt?: string } = {}): ProductionInput => ({ state: 'routes', environment: 'production', readAt: READ, watchedSince: ago(24 * 90), lastSeenAt: ago(2), routes, leftOut: 0, ...over })
const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1, ...over })

function graphOf(routes: Routes): NeatGraph {
  const g = makeGraph()
  for (const [method, pathTemplate, service = 'shop'] of routes) {
    const page = method === 'PAGE'
    const id = `route:${service}:${method} ${pathTemplate}`
    g.addNode(id, { id, type: NodeType.RouteNode, name: pathTemplate, service, method: page ? 'GET' : method, pathTemplate, declaredBy: 'code', ...(page ? { page: true } : {}) } as never)
  }
  return g
}

let root: string
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-production-breaks-'))
})
afterEach(() => fs.rm(root, { recursive: true, force: true }))

async function run(production: ProductionInput, base: Side, head: Side, visibility: 'private' | 'public' | 'unknown' = 'private') {
  const sides = { base, head }
  const dirs = { base: path.join(root, 'base'), head: path.join(root, 'head') }
  for (const side of ['base', 'head'] as const) {
    await fs.mkdir(path.join(dirs[side], '.neat'), { recursive: true })
    await fs.writeFile(path.join(dirs[side], 'side'), side)
    await fs.writeFile(path.join(dirs[side], 'package.json'), JSON.stringify({ scripts: { start: 'node server.js' } }))
    await fs.writeFile(path.join(dirs[side], '.neat', 'qa.json'), JSON.stringify({ version: 1, app: { port: 3000, ready: { timeoutSeconds: 1 } } }))
  }
  const images = new Map<string, 'base' | 'head'>()
  let up: 'base' | 'head' = 'head'
  const exec: Exec = async (_cmd, args) => {
    if (args[0] === 'build') images.set(args[args.indexOf('--tag') + 1]!, readFileSync(path.join(args[args.length - 1]!, 'side'), 'utf8') as 'base' | 'head')
    if (args[0] === 'inspect') return ok({ stdout: sides[up].down ? 'false 1 false\n' : 'true 0 false\n' })
    if (args[0] === 'run' && args.includes('--detach')) up = images.get(args.find((a) => images.has(a))!)!
    else if (args[0] === 'run') {
      const serves = sides[up].serves ?? {}
      return ok({ stdout: JSON.stringify((JSON.parse(args[args.length - 1]!) as Array<{ path: string }>).map((r) => (r.path in serves ? serves[r.path] : r.path === '/' ? 200 : 404))) + '\n' })
    }
    return ok()
  }
  let heard: RoutesHeard | undefined
  const { evaluated, notes } = await evaluateGateProviders(
    [sandboxRoutesProvider({ exec, staysUpMs: 1, onHeard: (h) => void (heard = h) }), productionBreaksProvider({ production, heard: () => heard, ...(visibility === 'unknown' ? {} : { privateRepository: visibility === 'private' }) })],
    { baseDir: dirs.base, headDir: dirs.head, baseGraph: graphOf(base.routes), headGraph: graphOf(head.routes), changedPaths: [] },
  )
  const by = (name: string) => evaluated.find((e) => e.condition.name === name)
  const mine = by('recon-observed-breaks')
  const evidence = mine?.evidence as ComparedWithProduction | undefined
  if (evidence) {
    expect(ProductionComparisonSchema.parse(evidence)).toEqual(evidence)
    // How often production calls a route never leaves the gate.
    expect(JSON.stringify(evidence) + mine!.condition.detail).not.toContain('41357')
  }
  return { routes: by('routes')!.condition, condition: mine?.condition, evidence, notes }
}

const SHOP: Routes = [['GET', '/orders'], ['GET', '/old-export'], ['GET', '/health']]
const up = { '/orders': 200, '/old-export': 200, '/health': 200 }
const without = (template: string): Side => ({ routes: SHOP.filter(([, t]) => t !== template), serves: Object.fromEntries(Object.entries(up).filter(([t]) => t !== template)) })

describe('a change that removes a route', () => {
  it('is caught when production used it in the last 30 days', async () => {
    const r = await run(list([use('GET', '/orders')]), { routes: SHOP, serves: up }, without('/orders'))
    // `routes` still says a removal alone is no break, so there is one answer and not two.
    expect(r.routes.status).toBe('pass')
    expect(r.condition).toMatchObject({ status: 'fail' })
    expect(r.condition!.detail).toContain('This change removes GET /orders. It was last used in production 2 hours ago. An owner or admin can let it through. NEAT checked')
    expect(r.evidence).toMatchObject({ used: 1, checked: 1, removed: 1, broken: 0, working: 0, removedUnused: 0 })
  })

  it('only mentions the same change to a route nobody used', async () => {
    const r = await run(list([use('GET', '/orders')]), { routes: SHOP, serves: up }, without('/old-export'))
    expect(r.condition).toMatchObject({ status: 'pass' })
    expect(r.condition!.detail).toContain('This change also removes GET /old-export. NEAT saw no one use it in production in the last 30 days.')
    expect(r.evidence).toMatchObject({ used: 1, checked: 1, working: 1, removed: 0, removedUnused: 1 })
    expect(r.evidence!.items[0]).toEqual({ method: 'GET', pathTemplate: '/old-export', used: false, result: 'removed' })
  })

  it('says how long it has really watched when that is less', async () => {
    const r = await run(list([use('GET', '/orders')], { watchedSince: ago(72) }), { routes: SHOP, serves: up }, without('/old-export'))
    expect(r.condition!.detail).toContain('in the last 3 days, which is as long as it has watched.')
    // 29 days and 20 hours is not 30 days.
    const nearly = await run(list([use('GET', '/orders')], { watchedSince: ago(24 * 30 - 4) }), { routes: SHOP, serves: up }, without('/old-export'))
    expect(nearly.condition!.detail).toContain('in the last 29 days, which is as long as it has watched.')
    const full = await run(list([use('GET', '/orders')], { watchedSince: ago(24 * 30) }), { routes: SHOP, serves: up }, without('/old-export'))
    expect(full.condition!.detail).toContain('in the last 30 days.')
  })

  it('claims no time when the list does not say how long it watched', async () => {
    const l = list([use('GET', '/orders')]) as { watchedSince?: string }
    delete l.watchedSince
    const r = await run(l as never, { routes: SHOP, serves: up }, without('/old-export'))
    expect(r.condition!.detail).toContain('NEAT saw no one use it in production. NEAT checked')
  })

  it('passes a move: the app still answers there', async () => {
    const r = await run(list([use('GET', '/orders')]), { routes: SHOP, serves: up }, { ...without('/orders'), serves: up })
    expect(r.condition).toMatchObject({ status: 'pass' })
    expect(r.evidence).toMatchObject({ working: 1, removed: 0 })
  })

  it('catches a used write from the code alone, and a used page', async () => {
    const base: Side = { routes: [...SHOP, ['POST', '/orders'], ['PAGE', '/cart']], serves: { ...up, '/cart': 200 } }
    const r = await run(list([use('POST', '/orders'), use('GET', '/cart', { page: true })]), base, { routes: SHOP, serves: up })
    expect(r.condition).toMatchObject({ status: 'fail' })
    expect(r.evidence!.items.map((i) => `${i.method} ${i.pathTemplate} ${i.result}`)).toEqual(['GET /cart removed', 'POST /orders removed'])
    expect(r.condition!.detail).toContain('This change removes the page /cart. It was last used')
    expect(r.condition!.detail).toContain("This change removes POST /orders. NEAT found this in the code and didn't call it. It was last used in production 2 hours ago.")
    expect(r.evidence!.items.map((i) => i.notCalled)).toEqual([undefined, true])
    expect(r.condition!.detail!.match(/let it through/g)).toHaveLength(1)
  })

  it.each<[string, Routes[number]]>([
    ['a catch-all', ['ALL', '/api/*']],
    ['a Next catch-all', ['POST', '/api/[...path]']],
    ['a parameter', ['POST', '/api/:kind']],
  ])('does not call a write removed when %s could answer there', async (_name, route) => {
    const r = await run(list([use('POST', '/api/orders')]), { routes: [...SHOP, ['POST', '/api/orders']], serves: up }, { routes: [...SHOP, route], serves: up })
    expect(r.evidence!.items[0]).toMatchObject({ pathTemplate: '/api/orders', result: 'not-checked', why: 'not-certain' })
    expect(r.condition!.status).toBe('pass')
  })

  it('fails on a used one even when the change removes every route, and the app then does not start', async () => {
    for (const head of [{ routes: [], serves: {} }, { routes: [], down: true as const }]) {
      const r = await run(list([use('GET', '/orders')]), { routes: SHOP, serves: up }, head)
      expect(r.routes.status).not.toBe('pass')
      expect(r.condition).toMatchObject({ status: 'fail' })
      expect(r.evidence).toMatchObject({ removed: 1, removedUnused: 2 })
    }
  })
})

describe('a route the change keeps', () => {
  it('breaks when it errors twice and did not on base', async () => {
    const r = await run(list([use('GET', '/orders')]), { routes: SHOP, serves: up }, { routes: SHOP, serves: { ...up, '/orders': 500 } })
    expect(r.condition).toMatchObject({ status: 'fail' })
    expect(r.condition!.detail).toContain('This change breaks GET /orders.')
    expect(r.evidence).toMatchObject({ broken: 1, removed: 0 })
  })

  it('says why it checked nothing of the rest, and never passes as if it had', async () => {
    const routes: Routes = [['GET', '/orders/:id'], ['GET', '/me'], ['POST', '/orders'], ['PAGE', '/cart'], ['GET', '/broken'], ['GET', '/delete-all'], ['GET', '/health']]
    const side: Side = { routes, serves: { '/me': 401, '/broken': 500, '/health': 200 } }
    const r = await run(list([use('GET', '/orders/{id}'), use('GET', '/me'), use('POST', '/orders'), use('GET', '/cart', { page: true }), use('GET', '/broken'), use('GET', '/delete-all')]), side, side)
    expect(Object.fromEntries(r.evidence!.items.map((i) => [`${i.method} ${i.pathTemplate}`, i.why]))).toEqual({
      'GET /orders/{id}': 'no-record',
      'GET /me': 'needs-sign-in',
      'POST /orders': 'changes-data',
      'GET /cart': 'page',
      'GET /broken': 'fails-already',
      'GET /delete-all': 'deletes-data',
    })
    expect(r.condition).toMatchObject({ status: 'pass', coverage: { empty: 'nothing-to-check' } })
    for (const said of ['NEAT checked 0 of the 6 routes used in production. Not checked: ', '1 that would change data', '1 that could delete data', '1 behind a sign-in', '1 opened as pages by the ui check', '1 with no record NEAT could open', '1 failing without this change too']) expect(r.condition!.detail).toContain(said)
  })

  it('counts the unchecked routes past the 50 it names', async () => {
    const routes: Routes = Array.from({ length: 53 }, (_, i) => ['POST', `/w${i}`])
    const r = await run(list(routes.map(([m, t]) => use(m, t))), { routes, serves: {} }, { routes, serves: {} })
    expect(r.evidence).toMatchObject({ used: 53, checked: 0, itemsLeftOut: 3 })
    expect(r.condition!.detail).toContain('Not checked: 50 that would change data, 3 more.')
  })

  it('is not compared when the app did not start', async () => {
    const r = await run(list([use('GET', '/orders')]), { routes: SHOP, down: true }, { routes: SHOP, down: true })
    expect(r.condition).toMatchObject({ status: 'unknown', reason: r.routes.reason })
    expect(r.evidence).toBeUndefined()
  })
})

describe('what counts as the same route', () => {
  it('takes a service name only production knows when one service declares the route, and never guesses between two', async () => {
    const two: Routes = [['GET', '/orders', 'shop'], ['GET', '/health', 'shop'], ['GET', '/health', 'admin']]
    const r = await run(list([use('GET', '/orders', { service: 'shop-prod', seenOnly: true }), use('GET', '/health', { service: 'shop-prod', seenOnly: true }), use('GET', '/gone-long-ago')]), { routes: two, serves: up }, { routes: two, serves: up })
    expect(r.evidence).toMatchObject({ used: 1, working: 1, notMatched: 2 })
    expect(JSON.stringify(r.evidence)).not.toContain('gone-long-ago')
  })

  it("never takes another repository's route for this one's", async () => {
    const r = await run(list([use('GET', '/health', { service: 'billing' }), use('GET', '/orders')]), { routes: SHOP, serves: up }, without('/health'))
    expect(r.condition).toMatchObject({ status: 'pass' })
    expect(r.evidence).toMatchObject({ used: 1, notMatched: 1, removed: 0, removedUnused: 1 })
  })

  it('reads a HEAD as the GET it stands for, and a method of a handler for every method', async () => {
    const routes: Routes = [['GET', '/orders'], ['ALL', '/hook']]
    const serves = { '/orders': 200, '/hook': 200 }
    const r = await run(list([use('GET', '/orders'), use('HEAD', '/orders'), use('POST', '/hook')]), { routes, serves }, { routes: [['GET', '/orders']], serves: { '/orders': 200 } })
    expect(r.evidence).toMatchObject({ used: 2, working: 1, removed: 1, removedUnused: 0 })
  })
})

// Section 6: what production uses is never said where anyone can read it.
describe('what a public repository shows', () => {
  const base: Side = { routes: [...SHOP, ['POST', '/orders']], serves: up }
  const wrote = (head: Side): Side => ({ ...head, routes: [...head.routes, ['POST', '/orders']] })
  const LET = 'An owner or admin can let it through.'
  const cases: Array<[string, ProductionRoute[], Side, string, string]> = [
    ['a used route is removed', [use('GET', '/orders')], wrote(without('/orders')), 'fail', `This change removes a route your app needs. ${LET} See NEAT for details.`],
    ['a used write is removed', [use('POST', '/orders')], { routes: SHOP, serves: up }, 'fail', `This change removes a route your app needs. NEAT found this in the code and didn't call it. ${LET} See NEAT for details.`],
    ['a used route breaks', [use('GET', '/orders')], { ...base, serves: { ...up, '/orders': 500 } }, 'fail', 'This change breaks a route your app needs. See NEAT for details.'],
    ['an unused route is removed', [use('GET', '/orders')], wrote(without('/old-export')), 'pass', 'NEAT found nothing here that blocks this change. See NEAT for details.'],
    ['no used route could be checked', [use('POST', '/orders')], base, 'pass', 'NEAT found nothing here that blocks this change. See NEAT for details.'],
  ]
  const old = { lastSeenAt: ago(24 * 12), watchedSince: ago(72) }

  it.each(cases)('keeps the full sentences for a private one when %s', async (_name, routes, head, status) => {
    const r = await run(list(routes), base, head, 'private')
    expect(r.condition!.status).toBe(status)
    expect(r.condition!.detail).toMatch(/NEAT checked \d of the \d routes? used in production/)
    expect(r.condition!.detail).not.toContain('See NEAT for details')
  })

  it.each(['public', 'unknown'] as const)('says nothing of production when the repository is %s', async (visibility) => {
    const passes = new Set<string>()
    for (const [name, routes, head, status, words] of cases) {
      const r = await run(list(routes, old), base, head, visibility)
      expect(r.condition, name).toMatchObject({ status, detail: words })
      // Everything the run says of this check: its words and its coverage note, which hosted puts on GitHub.
      expect(JSON.stringify(r.condition), name).not.toMatch(/production|used|last|ago|\d|\/orders|old-export/)
      if (status === 'pass') passes.add(JSON.stringify(r.condition))
      // The full answer still reaches NEAT.
      expect(r.evidence!.used, name).toBe(1)
    }
    expect(passes.size).toBe(1)
  })
})

describe('with nothing to compare', () => {
  it.each<[string, ProductionInput, string]>([
    ['no production data', { state: 'none', reason: 'quiet', readAt: READ }, NOT_COMPARED],
    ['data NEAT could not read', { state: 'unreadable' }, COULD_NOT_READ],
  ])('has no result of its own for %s, and blocks nothing', async (_name, production, note) => {
    const r = await run(production, { routes: SHOP, serves: up }, without('/orders'))
    expect(r.condition).toBeUndefined()
    expect(r.routes.status).toBe('pass')
    expect(r.notes).toEqual([note])
  })

  it('says when the newest data is old', async () => {
    const old = ago(24 * 12)
    const r = await run(list([use('GET', '/orders', { lastSeenAt: old })], { lastSeenAt: old }), { routes: SHOP, serves: up }, { routes: SHOP, serves: up })
    expect(r.evidence!.old).toBe(true)
    expect(r.condition!.detail).toContain('The newest production data NEAT has is 12 days old, so this comparison can miss recent use.')
  })
})
