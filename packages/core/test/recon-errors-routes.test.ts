import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { extractFromDirectory } from '../src/extract.js'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { buildScratchGraph, readSinkBodies, type ScratchSide } from '../src/sandbox/recon-scratch.js'
import { needsSecondAttempt, reconErrors } from '../src/sandbox/recon-oracles.js'
import { reconOracleProviders, runReconOracles, unattachedNote } from '../src/sandbox/recon-oracle-run.js'
import { evaluateGateProviders } from '../src/gate-providers.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'

// recon-errors by route (recon-oracles.md section 3, "An error on a route that worked on base",
// neat#2543), on spans @neat.is/otel-node sent for fixtures/recon-routes. Both handlers sit in one
// file, so by key alone `/old` failing hides `/orders/:id`.
const FIXTURE = path.join(__dirname, 'fixtures', 'recon-routes')

interface Span {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind: number
  status: { code: number }
  attributes: { key: string; value: Record<string, unknown> }[]
  [k: string]: unknown
}
interface Body {
  resourceSpans: { resource: { attributes: Span['attributes'] }; scopeSpans: { spans: Span[] }[] }[]
}

let dir: string
let app: string
let extracted: NeatGraph
let n = 0
const captured: Record<string, string> = {}

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-errors-routes-'))
  app = path.join(dir, 'app')
  await fs.cp(path.join(FIXTURE, 'app'), app, { recursive: true })
  extracted = makeGraph()
  await extractFromDirectory(extracted, app)
  for (const f of ['old', 'both', 'orders']) captured[f] = (await fs.readFile(path.join(FIXTURE, `${f}.otlp.ndjson`), 'utf8')).replaceAll('__APP__', app)
})
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

const attr = (s: Span, key: string) => s.attributes.find((a) => a.key === key)?.value
const drop = (s: Span, ...keys: string[]) => (s.attributes = s.attributes.filter((a) => !keys.includes(a.key)))
const spansOf = (b: Body) => b.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((x) => x.spans))
const server = (b: Body, name: string) => spansOf(b).find((s) => s.kind === 2 && s.name === name)!

async function side(which: string, edit: (b: Body) => void = () => {}, graph = extracted): Promise<ScratchSide> {
  const bodies = readSinkBodies(captured[which]!).bodies
  for (const b of bodies) edit(b as unknown as Body)
  return buildScratchGraph({ extracted: graph, bodies, scanPath: app, errorsPath: path.join(dir, `errors-${n++}.ndjson`) })
}

/** A query the route's handler made, inside its request. */
function call(b: Body, route: string, failed: boolean, id: string, db = 'orders-db') {
  const at = server(b, route)
  const spans = b.resourceSpans[0]!.scopeSpans[0]!.spans
  spans.push({
    ...at, spanId: id, parentSpanId: at.spanId, name: 'pg.query', kind: 3, status: { code: failed ? 2 : 0 },
    attributes: [
      { key: 'db.system', value: { stringValue: 'postgresql' } },
      { key: 'server.address', value: { stringValue: db } },
    ],
  })
}

const twice = (base: ScratchSide, head: ScratchSide) => reconErrors(base, head, { base, head })

describe('an old error on one route and a new one on another', () => {
  it('the capture is what the issue describes: one key, two routes', async () => {
    const both = await side('both')
    expect(both.incidents).toHaveLength(2)
    expect(new Set(both.incidents.map((e) => e.affectedNode)).size).toBe(1)
  })

  it('fails when it is there on both runs, and names the route the checkout declares', async () => {
    const [base, head] = [await side('old'), await side('both')]
    expect(needsSecondAttempt(base, head)).toBe(true)
    const r = twice(base, head)
    expect(r.status).toBe('fail')
    const { newErrors } = r.evidence as { newErrors: { route?: string }[] }
    expect(newErrors).toHaveLength(1)
    expect(extracted.getNodeAttributes(newErrors[0]!.route!)).toMatchObject({ method: 'GET', pathTemplate: '/orders/:id' })
    // Never the message or the path that was asked for.
    expect(JSON.stringify(r)).not.toMatch(/no order|\/orders\/97/)
  })

  it('needs no second run for an error base never raised at all', async () => {
    const base = await side('old', (b) => spansOf(b).forEach((s) => { if (s.kind === 2) { s.status = { code: 0 }; attr(s, 'http.response.status_code')!.intValue = 200 } }))
    const head = await side('orders')
    expect(needsSecondAttempt(base, head)).toBe(false)
    expect(reconErrors(base, head).status).toBe('fail')
  })

  it('works when the error is keyed by its service', async () => {
    const unlocated = (b: Body) => spansOf(b).forEach((s) => drop(s, 'code.file.path', 'code.line.number', 'code.function.name'))
    const [base, head] = [await side('old', unlocated), await side('both', unlocated)]
    expect(head.incidents.every((e) => e.affectedNode.startsWith('service:'))).toBe(true)
    expect(twice(base, head).status).toBe('fail')
  })

  it('does not name a route only the spans know', async () => {
    const g = extracted.copy() as NeatGraph
    g.filterNodes((_id, a) => a.type === 'RouteNode').forEach((id) => g.dropNode(id))
    const r = twice(await side('old', undefined, g), await side('both', undefined, g))
    expect(r.status).toBe('fail')
    expect(JSON.stringify(r)).not.toContain('/orders')
  })
})

describe('what keeps the answer it had by key alone', () => {
  it('the same errors on both sides, with nothing to note', async () => {
    const [base, head] = [await side('both'), await side('both')]
    expect(needsSecondAttempt(base, head)).toBe(false)
    const r = twice(base, head)
    expect(r).toMatchObject({ status: 'pass', detail: expect.not.stringContaining('per service') })
    expect(r.coverage).toBeUndefined()
  })

  it('an error the head fixed', async () => {
    expect(twice(await side('both'), await side('old')).status).toBe('pass')
  })

  it('one more request to a route that already failed', async () => {
    const more = (b: Body) => {
      const s = server(b, 'GET /old')
      b.resourceSpans[0]!.scopeSpans[0]!.spans.push({ ...s, traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) })
    }
    const [base, head] = [await side('old'), await side('old', more)]
    expect(head.incidents).toHaveLength(2)
    expect(twice(base, head).status).toBe('pass')
    expect(twice(head, base).status).toBe('pass')
  })

  it('a renamed parameter', async () => {
    const renamed = (b: Body) => spansOf(b).forEach((s) => { const r = attr(s, 'http.route'); if (r?.stringValue === '/orders/:id') r.stringValue = '/orders/{orderId}' })
    const g = extracted.copy() as NeatGraph
    g.filterNodes((_id, a) => a.type === 'RouteNode').forEach((id) => g.dropNode(id))
    expect(twice(await side('both', undefined, g), await side('both', renamed, g)).status).toBe('pass')
    // It is the same route, so what base showed working there still counts.
    expect(twice(await side('old', undefined, g), await side('both', renamed, g)).status).toBe('fail')
  })

  it('a route base never served', async () => {
    const without = (b: Body) => b.resourceSpans.forEach((r) => r.scopeSpans.forEach((x) => (x.spans = x.spans.filter((s) => !s.name.includes('/orders')))))
    const r = twice(await side('old', without), await side('both'))
    expect(r).toMatchObject({ status: 'pass', detail: expect.stringContaining('1 that base has too counted per service, not by route'), coverage: { note: 'errors: 1 that base has too counted per service, not by route' } })
  })

  it('a route base cut off before it answered', async () => {
    const r = twice(await side('old', (b) => drop(server(b, 'GET /orders/:id'), 'http.response.status_code')), await side('both'))
    expect(r).toMatchObject({ status: 'pass', detail: expect.stringContaining('counted per service') })
  })

  it('a base error without a route: it could be this one', async () => {
    const stray = (b: Body) => {
      const s = server(b, 'GET /old')
      b.resourceSpans[0]!.scopeSpans[0]!.spans.push({ ...s, traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), parentSpanId: 'e'.repeat(16), kind: 1, name: 'job' })
    }
    const base = await side('old', stray)
    // The same key as the routes' errors, or this shows nothing.
    base.incidents.find((e) => e.traceId === 'c'.repeat(32))!.errorType = base.incidents[0]!.errorType
    expect(twice(base, await side('both')).status).toBe('pass')
  })

  describe('a route that already failed, and fails in another way now', () => {
    // `/orders` fails on its own on both sides. Head's also fails at a database another route could not reach on base.
    const other = (b: Body) => call(b, 'GET /old', true, '1'.repeat(16))
    const changed = (b: Body) => { other(b); call(b, 'GET /orders/:id', true, '2'.repeat(16)) }
    it('passes, and the note names it', async () => {
      const [base, head] = [await side('both', other), await side('both', changed)]
      expect(needsSecondAttempt(base, head)).toBe(false)
      const r = twice(base, head)
      expect(r).toMatchObject({ status: 'pass', coverage: { note: 'errors: GET /orders/:id already failed, and fails differently now' } })
      expect(r.detail).toContain('GET /orders/:id already failed, and fails differently now')
      expect(twice(base, base).coverage).toBeUndefined()
    })
    it('is only counted when the checkout does not declare it', async () => {
      const g = extracted.copy() as NeatGraph
      g.filterNodes((_id, a) => a.type === 'RouteNode').forEach((id) => g.dropNode(id))
      const r = twice(await side('both', other, g), await side('both', changed, g))
      expect(r.coverage?.note).toBe('errors: 1 route already failed, and fails differently now')
      expect(JSON.stringify(r)).not.toContain('/orders')
    })
    it('is counted instead of named when its name is too long for the note', async () => {
      const head = await side('both', changed)
      head.graph.forEachNode((id, a) => { if (a.type === 'RouteNode') head.graph.setNodeAttribute(id, 'pathTemplate' as never, `/${'x'.repeat(200)}` as never) })
      expect(twice(await side('both', other), head).coverage?.note).toBe('errors: 1 route already failed, and fails differently now')
    })
  })

  it('a head error outside a request', async () => {
    const orphan = (b: Body) => {
      const s = server(b, 'GET /old')
      b.resourceSpans[0]!.scopeSpans[0]!.spans.push({ ...s, traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), parentSpanId: 'e'.repeat(16), kind: 1, name: 'job' })
    }
    const r = twice(await side('old', orphan), await side('old', orphan))
    expect(r).toMatchObject({ status: 'pass', detail: expect.stringContaining('counted per service') })
  })
})

describe('the second run decides', () => {
  let base: ScratchSide
  let head: ScratchSide
  beforeEach(async () => {
    base = await side('old')
    head = await side('both')
  })
  it('an error that did not come back passes, and says so', async () => {
    const r = reconErrors(base, head, { base, head: await side('old') })
    expect(r).toMatchObject({ status: 'pass', detail: expect.stringContaining('1 on a route that worked on base not counted: not seen again on a second run') })
  })
  it('an error base raised too the second time passes: the route fails now and then', async () => {
    expect(reconErrors(base, head, { base: await side('both'), head }).status).toBe('pass')
  })
  it('a second run that could not be made passes, with the reason', () => {
    expect(reconErrors(base, head, { why: 'no time for a second run' })).toMatchObject({ status: 'pass', detail: expect.stringContaining('no time for a second run') })
    expect(reconErrors(base, head, { base, head: { ...head, spans: 0 } }).status).toBe('pass')
  })
})

describe('a call the route makes', () => {
  const old = (b: Body) => call(b, 'GET /old', true, '1'.repeat(16))
  // The call's own error only: the request around it answers as in the capture.
  it('fails when the same call worked on that route on base', async () => {
    const base = await side('old', (b) => { old(b); call(b, 'GET /orders/:id', false, '2'.repeat(16)) })
    const head = await side('old', (b) => { old(b); call(b, 'GET /orders/:id', true, '2'.repeat(16)) })
    expect(base.incidents.filter((e) => e.dependencyNode === 'database:postgresql:orders-db')).toHaveLength(1)
    expect(head.incidents.filter((e) => e.dependencyNode === 'database:postgresql:orders-db')).toHaveLength(2)
    expect(twice(base, head)).toMatchObject({ status: 'fail', evidence: { newErrors: [{ dependencyNode: 'database:postgresql:orders-db' }] } })
  })
  it('passes when base made no such call there: it cannot tell a new call from a dead dependency', async () => {
    const base = await side('old', old)
    const head = await side('old', (b) => { old(b); call(b, 'GET /orders/:id', true, '2'.repeat(16)) })
    expect(twice(base, head)).toMatchObject({ status: 'pass', detail: expect.stringContaining('counted per service') })
  })
  it('passes when base only had another dependency answer there', async () => {
    const base = await side('old', (b) => { old(b); call(b, 'GET /orders/:id', false, '2'.repeat(16), 'mail-db') })
    const head = await side('old', (b) => { old(b); call(b, 'GET /orders/:id', true, '2'.repeat(16)) })
    expect(twice(base, head)).toMatchObject({ status: 'pass', detail: expect.stringContaining('counted per service') })
  })
})

describe('the run makes the second attempt', () => {
  const ok = (stdout = '', code = 0): ExecResult => ({ code, timedOut: false, stdout, stderr: '', durationMs: 1 })
  /** Docker as a script: each side's sink holds the next capture; a missing one is a sink that can't be read. */
  const script = async (sinks: string[]) => {
    let read = 0
    const booted: string[] = []
    const heads = path.join(dir, `head-${n++}`)
    await fs.cp(app, heads, { recursive: true })
    for (const [d, SIDE] of [[app, 'base'], [heads, 'head']] as const) {
      await fs.mkdir(path.join(d, '.neat'), { recursive: true })
      await fs.writeFile(path.join(d, '.neat', 'qa.json'), JSON.stringify({ app: { env: { SIDE } } }))
    }
    const exec: Exec = async (_cmd, args) => {
      if (args[0] === 'inspect') return ok(args[args.length - 1]!.startsWith('neat-sink-') ? 'true false' : 'true 0')
      if (args[0] === 'run' && args.some((a) => a.startsWith('neat-sandbox-driver-'))) {
        const asked = JSON.parse(args[args.length - 1]!) as unknown[]
        return ok(JSON.stringify(asked.map(() => ({ status: 200 }))))
      }
      const which = args[0] === 'run' ? /SIDE=(\w+)/.exec(args.join(' '))?.[1] : undefined
      if (which) booted.push(which)
      if (args[0] === 'cp') {
        if (args[1]!.endsWith('/truncated')) await fs.writeFile(args[2]!, '0')
        else {
          const text = captured[sinks[read++] ?? '']
          if (text === undefined) return ok('', 1)
          await fs.writeFile(args[2]!, text)
        }
      }
      return ok()
    }
    const ctx = { baseDir: app, headDir: heads, baseGraph: extracted, headGraph: extracted, changedPaths: [] } as never
    return { ctx, exec, booted, sides: () => read }
  }
  const run = async (sinks: string[], deadline?: number) => {
    const { ctx, exec, booted, sides } = await script(sinks)
    const r = await runReconOracles(ctx, { exec, sleep: async () => {}, ...(deadline !== undefined ? { deadline } : {}) })
    return { r: r['recon-errors'], sides: sides(), booted }
  }
  /** The three checks as the gate runs them, with a second run whose `hangs` commands end only when they are stopped. */
  const gate = async (hangs: (args: string[]) => boolean) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const { ctx, exec: docker } = await script(['old', 'both'])
      let networks = 0
      let hanging = 0
      const alive = new Set<string>()
      const exec: Exec = async (cmd, args, opts) => {
        if (args[0] === 'network' && args[1] === 'create') networks++
        // The third network is the second run's first side.
        if (networks > 2 && hangs(args)) {
          hanging++
          await new Promise((r) => setTimeout(r, opts.timeoutMs))
          hanging--
          return { ...ok('', 0), code: null, timedOut: true }
        }
        const r = await docker(cmd, args, opts)
        if (args[0] === 'run' && args.includes('--detach')) alive.add(args[args.indexOf('--name') + 1]!)
        if (args[0] === 'rm') for (const a of args) alive.delete(a)
        return r
      }
      const deadline = Date.now() + 600_000
      let done: Awaited<ReturnType<typeof evaluateGateProviders>> | undefined
      const work = evaluateGateProviders(reconOracleProviders({ exec, sleep: async () => {}, deadline }), ctx, { deadline }).then((r) => (done = r))
      while (!done) {
        // The clock moves only during the second run, and fast only while a command hangs: the files the run really reads take almost none of it.
        await vi.advanceTimersByTimeAsync(networks < 3 || deadline - Date.now() <= 70_000 ? 0 : hanging > 0 ? 1_000 : 50)
        await new Promise((r) => setImmediate(r))
      }
      await work
      return { conditions: done.evaluated.map((e) => e.condition), leftMs: deadline - Date.now(), alive }
    } finally {
      vi.useRealTimers()
    }
  }
  it.each<[string, (args: string[]) => boolean, number, string]>([
    ['its app never answers', (a) => a[0] === 'run' && a.some((x) => x.startsWith('neat-sandbox-driver-')), 100_000, 'a second run could not be made'],
    ['its build never ends', (a) => a[0] === 'build', 100_000, 'the second run was cut short'],
    ['its containers are never removed either', (a) => a[0] === 'build' || a[0] === 'rm' || a[0] === 'rmi', 60_000, 'the second run was cut short'],
  ])('keeps all three first answers when %s', async (_what, hangs, atLeast, why) => {
    const { conditions, leftMs, alive } = await gate(hangs)
    expect(conditions.map((c) => [c.name, c.status])).toEqual([['recon-errors', 'pass'], ['recon-divergences', 'pass'], ['recon-observed-breaks', 'pass']])
    expect(conditions[0]!.coverage?.note).toBe(`errors: 1 on a route that worked on base not counted: ${why}`)
    expect(leftMs).toBeGreaterThanOrEqual(atLeast)
    if (atLeast > 60_000) expect([...alive]).toEqual([])
  })

  it('starts both sides again and fails on what comes back', async () => {
    const { r, booted } = await run(['old', 'both', 'old', 'both'])
    expect(r.status).toBe('fail')
    expect(booted).toEqual(['base', 'head', 'base', 'head'])
  })
  it('compares the second head with the second base', async () => {
    expect((await run(['old', 'both', 'old', 'old'])).r.status).toBe('pass')
    expect((await run(['old', 'both', 'both', 'both'])).r.status).toBe('pass')
  })
  it('runs once when there is nothing to ask twice', async () => {
    expect(await run(['old', 'old'])).toMatchObject({ r: { status: 'pass' }, sides: 2 })
  })
  it('is not started when it would not end in time', async () => {
    expect(await run(['old', 'both'], Date.now() + 1000)).toMatchObject({ r: { status: 'pass', detail: expect.stringContaining('no time for a second run'), coverage: { note: 'errors: 1 on a route that worked on base not counted: no time for a second run' } }, sides: 2 })
  })
  it('notes a side it could not attach to beside that', async () => {
    // A repo's own Dockerfile is never attached to.
    const image = path.join(app, 'Dockerfile')
    const start = path.join(app, 'package.json')
    const pkg = await fs.readFile(start, 'utf8')
    await fs.writeFile(image, 'FROM node:20\nCMD ["node", "server.js"]\n')
    await fs.writeFile(start, JSON.stringify({ ...JSON.parse(pkg), scripts: {} }))
    try {
      const { r } = await run(['old', 'both'], Date.now() + 1000)
      expect(r.coverage?.note).toMatch(/no time for a second run; unattached, so its calls are missing/)
    } finally {
      await fs.rm(image)
      await fs.writeFile(start, pkg)
    }
  })
  it('counts the unattached services when their names do not fit beside that', () => {
    // The longest `errors` part reconErrors writes.
    const errors = `errors: ${'x'.repeat(162)}; `
    const names = Array.from({ length: 12 }, (_, i) => `service-${i}`)
    expect(unattachedNote(names.slice(0, 2), 200)).toBe('unattached, so its calls are missing from the run graph: service-0, service-1')
    expect(unattachedNote(names.slice(0, 2), 200 - errors.length)).toBe('2 services not traced')
    expect(unattachedNote(names.slice(0, 2), 40)).toBe('not traced: service-0, service-1')
    expect(unattachedNote(names, 200 - errors.length)).toBe('12 services not traced')
    expect((errors + unattachedNote(names, 200 - errors.length)).length).toBeLessThanOrEqual(200)
  })
  it('keeps the first answer when it cannot be made', async () => {
    expect((await run(['old', 'both', 'old'])).r).toMatchObject({ status: 'pass', detail: expect.stringContaining('a second run could not be made') })
  })
})
