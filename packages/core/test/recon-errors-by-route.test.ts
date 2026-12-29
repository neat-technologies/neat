import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType } from '@neat.is/types'
import { evaluateGateProviders } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { reconOracleProviders } from '../src/sandbox/recon-oracle-run.js'
import { coverageOf } from '../src/recon-worker.js'
import { withholdUnnamedSkips } from '../src/sandbox/recon-suite.js'

// `recon-errors` knows an error by its route too, and asks head and base a second time before an error
// only the route tells apart is a fail (neat#2543). Docker is a stand-in: each start of a side sends the
// spans that start would send, through the real sink reader, scratch graph and oracles.

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true })
})

/** What a route does on the nth start: answers, or raises an error, in the file named or in none. */
type Behaviour = 'ok' | 'error' | 'gone' | ((start: number) => 'ok' | 'error')
interface Side {
  routes: Record<string, Behaviour>
  /** The start that can't be made. */
  refuse?: number
}
interface Below {
  system: 'postgresql' | 'http'
  says: string
  port?: (route: string) => number
  connects?: (route: string) => boolean
  /** Where the connection was made, when it isn't the name the call used. */
  connectedTo?: string
  /** `/old` then calls the same address again: it succeeds, or fails with this HTTP status. */
  thenAnswers?: 'ok' | number
}
interface Options {
  /** The file every error names. Absent, an error is known by its service only. */
  file?: string
  leftMs?: number
  withheld?: boolean
  /** The call names no address. */
  host?: null
  /** The error is a call's below the request, which answers 200: what it says, the port it calls, and whether a connection was made. */
  below?: Below
  /** The file the errors of one route name, in place of `file`. */
  fileOf?: Record<string, string>
}

let traces = 1
function spans(side: Side, start: number, opts: Options): string {
  const out = Object.entries(side.routes).flatMap(([route, set]) => {
    if (set === 'gone') return []
    const failed = (typeof set === 'function' ? set(start) : set) === 'error'
    const traceId = String(traces++).padStart(32, '0')
    const at = { startTimeUnixNano: '1767225600000000000', endTimeUnixNano: '1767225600001000000' }
    const text = (key: string, value: string) => ({ key, value: { stringValue: value } })
    const threw = { status: { code: 2 }, events: [{ name: 'exception', timeUnixNano: at.startTimeUnixNano, attributes: [text('exception.type', 'Error'), text('exception.message', `broke at ${start}`)] }] }
    const file = opts.fileOf?.[route] ?? opts.file
    const where = file ? [text('code.file.path', `/app/${file}`), text('code.function.name', 'handler')] : []
    const server = {
      traceId, spanId: '00000000000000a1', name: `GET ${route}`, kind: 2, ...at,
      attributes: [text('http.request.method', 'GET'), text('http.route', route), ...where],
      ...(failed && !opts.below ? threw : { status: { code: 0 } }),
    }
    if (!failed || !opts.below) return [server]
    // As the instrumentations send it: the call's reason in its status, and each raw connection as a span below it.
    const { system, says, port, connects, connectedTo, thenAnswers } = opts.below
    const to = opts.host === null ? [] : [text('net.peer.name', 'other.internal'), { key: 'net.peer.port', value: { intValue: port?.(route) ?? 5432 } }]
    const call = {
      traceId, spanId: '00000000000000b2', parentSpanId: server.spanId, name: 'call', kind: 3, ...at,
      status: { code: 2, message: says },
      attributes: [system === 'http' ? text('http.request.method', 'GET') : text('db.system.name', system), ...to, ...where],
    }
    const connection = { traceId, spanId: '00000000000000c3', parentSpanId: call.spanId, name: 'tcp.connect', kind: 1, ...at, status: { code: connects?.(route) ? 0 : 2 }, attributes: [text('net.transport', 'ip_tcp'), ...to] }
    const byIp = { ...connection, spanId: '00000000000000d4', status: { code: 0 }, attributes: [text('net.peer.name', connectedTo ?? ''), ...to.slice(1)] }
    const again = { ...call, spanId: '00000000000000e5', status: { code: thenAnswers === 'ok' ? 0 : 2 }, attributes: [...to, ...(typeof thenAnswers === 'number' ? [{ key: 'http.response.status_code', value: { intValue: thenAnswers } }] : [])] }
    return [server, call, ...(connects ? [connection] : []), ...(connectedTo ? [byIp] : []), ...(thenAnswers && route === '/old' ? [again] : [])]
  })
  return `${JSON.stringify({ resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'web' } }] }, scopeSpans: [{ spans: out }] }] })}\n`
}

async function run(sides: { base: Side; head: Side }, opts: Options = {}) {
  const at = { base: '', head: '' }
  for (const side of ['base', 'head'] as const) {
    at[side] = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-errors-by-route-'))
    dirs.push(at[side])
    await fs.writeFile(path.join(at[side], 'side'), side)
    await fs.writeFile(path.join(at[side], 'package.json'), JSON.stringify({ name: 'web', scripts: { start: 'node server.js' } }))
    for (const f of [opts.file, ...Object.values(opts.fileOf ?? {})]) if (f) await fs.writeFile(path.join(at[side], f), '')
  }
  const images = new Map<string, 'base' | 'head'>()
  const starts = { base: 0, head: 0 }
  const order: string[] = []
  let now: 'base' | 'head' = 'base'
  const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1, ...over })
  const exec: Exec = async (_cmd, args) => {
    const last = args[args.length - 1]!
    if (args[0] === 'build') {
      const from = readFileSync(args[args.indexOf('--file') + 1]!, 'utf8').match(/^FROM (\S+)/m)?.[1]
      const side = images.get(from ?? '') ?? (readFileSync(path.join(last, 'side'), 'utf8') as 'base' | 'head')
      images.set(args[args.indexOf('--tag') + 1]!, side)
      return ok()
    }
    if (args[0] === 'inspect') return ok({ stdout: 'true false\n' })
    if (args[0] === 'cp') {
      writeFileSync(last, args[1]!.endsWith('truncated') ? '0' : spans(sides[now], starts[now], opts))
      return ok()
    }
    if (args[0] === 'run' && args.includes('--detach') && !args.some((a) => a.startsWith('neat-sink-'))) {
      now = images.get(args.find((a) => images.has(a))!)!
      order.push(`${now}${++starts[now]}`)
      return sides[now].refuse === starts[now] ? ok({ code: 1 }) : ok()
    }
    if (args[0] === 'run' && args.some((a) => a.startsWith('http://'))) return ok({ stdout: `${JSON.stringify((JSON.parse(last) as unknown[]).map(() => 200))}\n` })
    return ok()
  }
  const graphs = { base: makeGraph(), head: makeGraph() }
  for (const side of ['base', 'head'] as const) {
    const g = graphs[side]
    g.addNode('service:web', { id: 'service:web', type: NodeType.ServiceNode, name: 'web', language: 'javascript' } as never)
    for (const p of Object.keys(sides[side].routes)) g.addNode(p, { id: p, type: NodeType.RouteNode, name: `GET ${p}`, service: 'web', method: 'GET', pathTemplate: p, declaredBy: 'code' } as never)
  }
  let providers = reconOracleProviders({ exec, sleep: async () => {} })
  if (opts.withheld) providers = withholdUnnamedSkips(providers, { ok: true, suite: { flows: { skip: ['x'] } } } as never)
  // The first run may end inside a minute here; the second is given what `leftMs` says.
  const deadline = opts.leftMs === undefined ? undefined : 1_000_000 + 20_000 + opts.leftMs
  const { evaluated } = await evaluateGateProviders(providers, { baseDir: at.base, headDir: at.head, baseGraph: graphs.base, headGraph: graphs.head, changedPaths: [] }, { ...(deadline !== undefined ? { deadline, now: () => 1_000_000, minStartMs: 0 } : {}) })
  const errors = evaluated.find((e) => e.condition.name === 'recon-errors')!
  return { r: errors.condition, evidence: errors.evidence as { newErrors?: { route?: string }[]; unconfirmed?: { route?: string }[]; unreached?: { route?: string }[] }, order, evaluated }
}

const once: Behaviour = (start) => (start === 1 ? 'error' : 'ok')
const later: Behaviour = (start) => (start === 2 ? 'error' : 'ok')
const BAD_QUERY = 'column "total" does not exist'
const NO_HOST = 'getaddrinfo ENOTFOUND other.internal'
const OLD = { '/old': 'error' } as const

describe('an error on one route that base raises on another (neat#2543)', () => {
  it.each<[string, Options]>([
    ['known by its service only', {}],
    ['named by a file that holds both routes', { file: 'server.js' }],
    ['a failed query below a request that answers 200', { file: 'server.js', below: { system: 'postgresql', says: BAD_QUERY } }],
    ['a failed query on a database that answers', { file: 'server.js', below: { system: 'postgresql', says: BAD_QUERY, connects: () => true } }],
    ['a failed query on a database base raised one on too, one connection lost', { file: 'server.js', below: { system: 'postgresql', says: BAD_QUERY, connects: (route) => route === '/orders' } }],
    ['no way to reach a port base never tried', { file: 'server.js', below: { system: 'http', says: NO_HOST, port: (route) => (route === '/old' ? 80 : 81) } }],
  ])('fails once head raised it twice and base never did: %s', async (_name, opts) => {
    const { r, evidence, order } = await run({ base: { routes: { '/orders': 'ok', ...OLD } }, head: { routes: { '/orders': 'error', ...OLD } } }, opts)
    expect(r.status, r.detail).toBe('fail')
    expect(r.detail).toContain('(GET /orders)')
    expect(r.detail).not.toContain('broke at')
    expect(evidence.newErrors).toEqual([expect.objectContaining({ route: 'GET /orders' })])
    expect(order).toEqual(['base1', 'head1', 'head2', 'base2'])
  })

  it('passes a change that does nothing, and runs nothing twice', async () => {
    const same = { routes: { '/orders': 'ok', ...OLD } } as const
    const { r, order } = await run({ base: same, head: same })
    expect(r).toMatchObject({ status: 'pass' })
    expect(r.coverage).toBeUndefined()
    expect(order).toEqual(['base1', 'head1'])
  })

  it.each<[string, Behaviour, Behaviour, string[]]>([
    ['once on head', 'ok', once, ['base1', 'head1', 'head2']],
    ['on head both times and on base the second', later, 'error', ['base1', 'head1', 'head2', 'base2']],
  ])("passes one that didn't come both times, and says it was seen: %s", async (_name, base, head, order) => {
    const ran = await run({ base: { routes: { '/orders': base, ...OLD } }, head: { routes: { '/orders': head, ...OLD } } })
    expect(ran.r.status, ran.r.detail).toBe('pass')
    expect(ran.r.coverage?.note).toBe('head raised an error on GET /orders that base raised only elsewhere, not confirmed')
    expect(ran.evidence.unconfirmed).toEqual([expect.objectContaining({ route: 'GET /orders' })])
    expect(ran.order).toEqual(order)
  })

  it.each<[string, Side, Options]>([
    ['no time is left', { routes: { '/orders': 'error', ...OLD } }, { leftMs: 0 }],
    ["head can't be started again", { routes: { '/orders': 'error', ...OLD }, refuse: 2 }, {}],
  ])('never blocks when it could not be confirmed: %s', async (_name, head, opts) => {
    const { r } = await run({ base: { routes: { '/orders': 'ok', ...OLD } }, head }, opts)
    expect(r.status, r.detail).toBe('pass')
    expect(r.coverage?.note).toContain('not confirmed')
  })

  it.each<[string, NonNullable<Options['below']>]>([
    ['a database', { system: 'postgresql', says: 'connect ECONNREFUSED 10.0.0.9:5432', connects: () => false }],
    ['a vendor', { system: 'http', says: NO_HOST }],
  ])('only says that head failed to reach what base failed to reach too: %s', async (_name, below) => {
    const { r, evidence, order } = await run({ base: { routes: { '/orders': 'ok', ...OLD } }, head: { routes: { '/orders': 'error', ...OLD } } }, { file: 'server.js', below })
    expect(r.status, r.detail).toBe('pass')
    expect(r.coverage?.note).toBe('head failed to reach on GET /orders what base failed to reach too')
    expect(new Set(evidence.unreached?.map((e) => e.route))).toEqual(new Set(['GET /orders']))
    expect(order).toEqual(['base1', 'head1'])
  })

  it('passes one that came both times when the same error comes and goes on another route', async () => {
    const { r } = await run({ base: { routes: { '/orders': 'ok', '/list': once, ...OLD } }, head: { routes: { '/orders': 'error', '/list': 'ok', ...OLD } } })
    expect(r.status, r.detail).toBe('pass')
    expect(r.coverage?.note).toContain('GET /orders')
  })

  it('keeps its note whole in a hosted run, however long the routes', async () => {
    const long = ['projects/:projectId', 'members/:memberId', 'invoices/:invoiceId'].map((r) => `/api/v1/organizations/:organizationId/${r}`)
    const all = (b: Behaviour) => Object.fromEntries(long.map((r) => [r, b]))
    const { r, evidence } = await run({ base: { routes: { ...all('ok'), ...OLD } }, head: { routes: { ...all(once), ...OLD } } })
    expect(r.status, r.detail).toBe('pass')
    expect(r.coverage?.note).toContain('and 2 more that base raised only elsewhere, not confirmed')
    expect(coverageOf(r.coverage, r.status)).toMatchObject({ note: r.coverage?.note })
    expect(evidence.unconfirmed).toHaveLength(3)
  })

  it('runs nothing a second time when nothing ran a first', async () => {
    const errors = reconOracleProviders({ exec: async () => { throw new Error('started') } }).find((p) => p.name === 'recon-errors')!
    const ctx = { baseDir: '/none', headDir: '/none', baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] }
    expect(await errors.last!(ctx, { name: 'recon-errors', status: 'unknown', reason: 'capacity', detail: 'too large' }, 60_000)).toBeNull()
  })

  it('takes a renamed parameter for the same route', async () => {
    const { r } = await run({ base: { routes: { '/orders/:id': 'error' } }, head: { routes: { '/orders/:orderId': 'error' } } })
    expect(r.status, r.detail).toBe('pass')
    expect(r.coverage).toBeUndefined()
  })

  it("doesn't take an old error for new on a route base doesn't have", async () => {
    const { r, order } = await run({ base: { routes: OLD }, head: { routes: { ...OLD, '/new': 'error' } } })
    expect(r.status, r.detail).toBe('pass')
    expect(order).toEqual(['base1', 'head1'])
  })
})

describe('an error base raises nowhere is asked again too', () => {
  const base = { routes: { '/orders': 'ok' } } as const

  it('still fails when head raises it twice', async () => {
    const { r, order } = await run({ base, head: { routes: { '/orders': 'error' } } })
    expect(r).toMatchObject({ status: 'fail' })
    expect(order).toEqual(['base1', 'head1', 'head2', 'base2'])
  })

  it.each<[string, Side, Side, Options, string]>([
    ['raised once', base, { routes: { '/orders': once } }, {}, 'quarantined'],
    ['raised by base the second time', { routes: { '/orders': later } }, { routes: { '/orders': 'error' } }, {}, 'quarantined'],
    ['no time to ask again', base, { routes: { '/orders': 'error' } }, { leftMs: 0 }, 'budget'],
    ["a second start that can't be made", base, { routes: { '/orders': 'error' }, refuse: 2 }, {}, 'sandbox-unavailable'],
  ])('is unknown, never a pass: %s', async (_name, b, head, opts, reason) => {
    const { r } = await run({ base: b, head }, opts)
    expect(r).toMatchObject({ status: 'unknown', reason })
    expect(r.detail).toContain('1 new error on ')
  })

  it("never turns an answer withheld for its base's skips into a pass", async () => {
    const { r } = await run({ base: { routes: { '/orders': 'ok', ...OLD } }, head: { routes: { '/orders': once, ...OLD } } }, { withheld: true })
    expect(r.status).toBe('unknown')
  })
})

// The key is new when the call comes from another file: base raised none like it (neat#2623).
describe('a new error that is a failure to reach what base failed to reach', () => {
  const REFUSED: Below = { system: 'postgresql', says: 'query failed', connects: () => false }
  const elsewhere = { file: 'server.js', fileOf: { '/orders': 'orders.js' } }
  const sides = { base: { routes: { '/orders': 'ok', ...OLD } }, head: { routes: { '/orders': 'error', ...OLD } } } as const

  it.each<[string, Below]>([
    ['a database', REFUSED],
    ['a vendor', { system: 'http', says: NO_HOST }],
    ['a database whose client ends its connect span clean over a refused connection', { ...REFUSED, thenAnswers: 'ok' }],
  ])('is only said: %s', async (_name, below) => {
    const { r, evidence, order } = await run(sides, { ...elsewhere, below })
    expect(r.status, r.detail).toBe('pass')
    expect(r.coverage?.note).toBe('head failed to reach on GET /orders what base failed to reach too')
    expect(new Set(evidence.unreached?.map((e) => e.route))).toEqual(new Set(['GET /orders']))
    expect(order).toEqual(['base1', 'head1'])
  })
  it("is only said on a route base doesn't have", async () => {
    const { r } = await run({ base: { routes: OLD }, head: { routes: { ...OLD, '/orders': 'error' } } }, { ...elsewhere, below: REFUSED })
    expect(r.status, r.detail).toBe('pass')
    expect(r.coverage?.note).toContain('GET /orders')
  })
  it.each<[string, Below]>([
    ['an address base never tried', { ...REFUSED, port: (route) => (route === '/old' ? 5432 : 5433) }],
    ['a failure that names no address', { system: 'http', says: 'connection refused' }],
    ['a query that failed on a database that answers', { system: 'postgresql', says: BAD_QUERY, connects: () => true }],
    ['a refusal, then a call that succeeded, with no connection traced', { system: 'http', says: 'connect ECONNREFUSED', thenAnswers: 'ok' }],
    ['a refusal, then an HTTP 500, with no connection traced', { system: 'http', says: 'connect ECONNREFUSED', thenAnswers: 500 }],
    ['a database base reached and head did not', { ...REFUSED, connects: (route) => route === '/old' }],
  ])('still fails: %s', async (name, below) => {
    const none = name.includes('no address')
    const { r, order } = await run(sides, { ...elsewhere, below, ...(none ? { host: null } : {}) })
    expect(r.status, r.detail).toBe('fail')
    expect(order).toEqual(['base1', 'head1', 'head2', 'base2'])
  })
  it('still fails when base never called anything', async () => {
    const { r } = await run({ base: { routes: { '/orders': 'ok' } }, head: { routes: { '/orders': 'error' } } }, { file: 'orders.js', below: REFUSED })
    expect(r.status, r.detail).toBe('fail')
  })
  it('still fails when the same error also came another way', async () => {
    const mixed: Below = { ...REFUSED, port: (route) => (route === '/list' ? 5433 : 5432) }
    const { r, evidence } = await run({ base: { routes: { '/orders': 'ok', '/list': 'ok', ...OLD } }, head: { routes: { '/orders': 'error', '/list': 'error', ...OLD } } }, { file: 'server.js', fileOf: { '/orders': 'orders.js', '/list': 'orders.js' }, below: mixed })
    expect(r.status, r.detail).toBe('fail')
    expect(evidence.newErrors).toEqual(expect.arrayContaining([expect.objectContaining({ route: 'GET /list' })]))
  })
  // What the contract says this costs: both read as not reached.
  it.each<[string, Below]>([
    ['a host refused by name and connected to by IP', { ...REFUSED, connectedTo: '10.0.0.9' }],
    ['an answer that says "connection timeout", with no status and no connection traced', { system: 'http', says: 'connection timeout' }],
  ])('is only said, though it was reached: %s', async (_name, below) => {
    const { r } = await run(sides, { ...elsewhere, below })
    expect(r.status, r.detail).toBe('pass')
    expect(r.coverage?.note).toContain('what base failed to reach too')
  })
})
