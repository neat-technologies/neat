import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import { FlowProposalSchema, type GraphEdge, type GraphNode, type MinedFlow, type ResolvedReconSuite, type SessionStep } from '@neat.is/types'
import { extractFromDirectory } from '../src/extract.js'
import { handleSpan, type IngestContext } from '../src/ingest.js'
import { parseOtlpRequest, type OtlpTracesRequest } from '../src/otel.js'
import type { NeatGraph } from '../src/graph.js'
import {
  MAX_NEW_SESSIONS_PER_MINUTE,
  MAX_SESSIONS_PER_ENV,
  flushSessionLedger,
  readSessionLedger,
  recordSessionStep,
  refusedSessions,
  resetSessionLedgerState,
  sessionSaltPath,
  trimSessionLedger,
} from '../src/ingest/session-sequence.js'
import { flowId, mineFlows, proposeFlows, readSessionSteps } from '../src/recon-flows.js'
import { flowStepName } from '../src/sandbox/flow-steps.js'
import { QaConfigSchema } from '../src/sandbox/qa-config.js'

// The sequence ledger and the miner (recon-flows.md sections 1 to 3, neat#1984). The ledger
// test runs the #1961 shop's real captured spans (fixtures/otel-node-shop, neat#2008), with
// a session.id put on each served request the way otel-node's baggage copy (or an app's own
// SDK) would: one session per group of requests, carried across both services.
const FIXTURE = path.join(__dirname, 'fixtures', 'otel-node-shop')
let dir: string
let shop: string

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-recon-flows-'))
  shop = path.join(dir, 'shop')
  await fs.cp(path.join(FIXTURE, 'shop'), shop, { recursive: true })
})
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})
beforeEach(() => resetSessionLedgerState())

describe('the sequence ledger on real spans', () => {
  it('records method, route, status class, time and env per served request, under a salted hash', async () => {
    const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    await extractFromDirectory(graph, shop)
    const ledger = path.join(dir, 'neat-out', 'sessions.ndjson')
    const saltFile = sessionSaltPath(path.join(dir, 'home'), 'shop')
    // The capture's clock (the spans are from 2026-12-12), so the 7-day cap never ages them out.
    const captured = 1_797_040_917_986 + 60 * 60 * 1000
    const ctx: IngestContext = { graph, errorsPath: path.join(dir, 'e.ndjson'), sessionsPath: ledger, sessionSaltPath: saltFile, scanPath: shop, now: () => captured }
    const traces = new Map<string, number>()
    const lines = (await fs.readFile(path.join(FIXTURE, 'healthy.otlp.ndjson'), 'utf8')).trim().split('\n').sort()
    for (const line of lines) {
      for (const span of parseOtlpRequest(JSON.parse(line.replaceAll('__SHOP__', shop)) as OtlpTracesRequest)) {
        if (!traces.has(span.traceId)) traces.set(span.traceId, traces.size)
        const session = `user-session-${traces.get(span.traceId)! % 3}`
        await handleSpan(ctx, span.kind === 2 ? { ...span, attributes: { ...span.attributes, 'session.id': session, 'enduser.id': 'alice' } } : span)
      }
    }
    await flushSessionLedger(ledger)
    const text = await fs.readFile(ledger, 'utf8')
    const rows = text.trim().split('\n').map((l) => JSON.parse(l) as SessionStep)
    expect(rows.length).toBeGreaterThan(0)
    for (const r of rows) {
      expect(Object.keys(r).sort()).toEqual(['env', 'method', 'route', 'session', 'statusClass', 'time'])
      expect(r.session).toMatch(/^[0-9a-f]{32}$/)
      expect(['route:service-a:GET /data', 'route:service-b:GET /query']).toContain(r.route)
      expect(r.statusClass).toBe('2xx')
    }
    expect(text).not.toMatch(/user-session|alice|\/data\?|localhost/)
    expect(new Set(rows.map((r) => r.session)).size).toBe(3)
    // The salt is in NEAT home, owner-only, and nothing sits beside the ledger.
    expect(saltFile.startsWith(path.join(dir, 'home', 'salts'))).toBe(true)
    expect((await fs.stat(saltFile)).mode & 0o777).toBe(0o600)
    expect(await fs.readdir(path.dirname(ledger))).toEqual(['sessions.ndjson'])

    // Mined from the real ledger: every session walked /data then /query.
    const flows = mineFlows(await readSessionSteps(ledger, rows[0]!.env, captured))
    expect(flows[0]).toMatchObject({ steps: [{ method: 'GET', route: 'route:service-a:GET /data' }, { method: 'GET', route: 'route:service-b:GET /query' }], sessions: 3 })

    // And proposed: templates, not route ids or paths, and nothing from the session.
    const proposal = proposeFlows({ env: rows[0]!.env, flows, suite: suite(), refused: { rate: 0, cap: 0 }, qaStepCount: 0, sessions: 5, reconFileHash: EMPTY_HASH })
    expect(FlowProposalSchema.safeParse(proposal).success).toBe(true)
    expect(proposal.add[0]).toMatchObject({ ref: flows[0]!.id, steps: [{ method: 'GET', template: '/data' }, { method: 'GET', template: '/query' }], sessions: 3 })
    expect(proposal.patch.recon.flows.add).toContain(flows[0]!.id)
    expect(JSON.stringify(proposal)).not.toMatch(new RegExp(rows.map((r) => r.session).join('|')))
  })

  it('adds nothing without a session.id, a route, a ledger, or a salt path', async () => {
    const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    const span = { kind: 2, attributes: { 'session.id': 's' }, httpMethod: 'GET' } as never
    const ledger = path.join(dir, 'none.ndjson')
    const ctx: IngestContext = { graph, errorsPath: path.join(dir, 'x.ndjson'), sessionsPath: ledger, sessionSaltPath: path.join(dir, 'none.salt') }
    expect(await recordSessionStep(ctx, { kind: 2, attributes: {}, httpMethod: 'GET' } as never, 'route:a:GET /x', T0, 'production')).toBe(false)
    expect(await recordSessionStep(ctx, span, undefined, T0, 'production')).toBe(false)
    expect(await recordSessionStep({ graph, errorsPath: '' }, span, 'route:a:GET /x', T0, 'production')).toBe(false)
    expect(await recordSessionStep({ graph, errorsPath: '', sessionsPath: ledger }, span, 'route:a:GET /x', T0, 'production')).toBe(false)
    await expect(fs.stat(ledger)).rejects.toThrow()
  })
})

const T0 = '2026-12-13T00:00:00.000Z'
const req = (s: string) => ({ kind: 2, attributes: { 'session.id': s }, httpMethod: 'GET' }) as never
const ledgerCtx = (name: string, now: number): IngestContext => ({
  graph: new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph,
  errorsPath: path.join(dir, `${name}.errors.ndjson`),
  sessionsPath: path.join(dir, `${name}.ndjson`),
  sessionSaltPath: path.join(dir, `${name}.salt`),
  now: () => now,
})

describe('the ledger caps', () => {
  it('admits at most 60 new sessions a minute per environment, and keeps the ones it holds', async () => {
    const ctx = ledgerCtx('flood', 1_000_000)
    for (let i = 0; i < MAX_NEW_SESSIONS_PER_MINUTE + 15; i++) await recordSessionStep(ctx, req(`flood-${i}`), 'route:a:GET /x', T0, 'production')
    expect(await refusedSessions(ctx.sessionsPath!, 'production')).toEqual({ rate: 15, cap: 0 })
    // A session already held still records in the same minute.
    expect(await recordSessionStep(ctx, req('flood-0'), 'route:a:GET /y', '2026-12-13T00:00:01.000Z', 'production')).toBe(true)
    // The next minute admits new sessions again.
    expect(await recordSessionStep({ ...ctx, now: () => 1_000_000 + 60_000 }, req('fresh'), 'route:a:GET /x', '2026-12-13T00:01:00.000Z', 'production')).toBe(true)
  })

  it('at 10,000 held sessions refuses new ones, never evicting a held session, and counts the refusals', async () => {
    const now = Date.parse('2026-12-13T12:00:00Z')
    const ctx = ledgerCtx('cap', now)
    // 10,000 sessions already held, as a restart finds them in the ledger.
    const held = Array.from({ length: MAX_SESSIONS_PER_ENV }, (_, i) => JSON.stringify(step(`held-${i}`, 0, 'route:a:GET /x')))
    await fs.writeFile(ctx.sessionsPath!, held.join('\n') + '\n')
    // A burst of new sessions, minute after minute.
    for (let m = 0; m < 3; m++) {
      for (let i = 0; i < 30; i++) await recordSessionStep({ ...ctx, now: () => now + m * 60_000 }, req(`burst-${m}-${i}`), 'route:a:GET /y', T0, 'production')
    }
    expect(await refusedSessions(ctx.sessionsPath!, 'production')).toEqual({ rate: 0, cap: 90 })
    // A held session still records, and every held session is still in the ledger after the trim.
    const heldId = step('held-7', 0, 'route:a:GET /x').session
    await fs.appendFile(ctx.sessionsPath!, JSON.stringify({ ...step(heldId, 5, 'route:a:GET /z') }) + '\n')
    await trimSessionLedger(ctx.sessionsPath!, now)
    const rows = await readSessionLedger(ctx.sessionsPath!)
    expect(new Set(rows.map((r) => r.session)).size).toBe(MAX_SESSIONS_PER_ENV)
    expect(rows.some((r) => r.session.startsWith('burst'))).toBe(false)
  })

  it('frees a place only by age: a session past seven days makes room for a new one', async () => {
    const now = Date.parse('2026-12-13T12:00:00Z')
    const ctx = ledgerCtx('aged', now)
    const rows = Array.from({ length: MAX_SESSIONS_PER_ENV }, (_, i) => step(`s-${i}`, 0, 'route:a:GET /x'))
    rows[0] = { ...rows[0]!, time: '2026-11-01T00:00:00.000Z' }
    await fs.writeFile(ctx.sessionsPath!, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
    expect(await recordSessionStep(ctx, req('new-1'), 'route:a:GET /y', '2026-12-13T11:00:00.000Z', 'production')).toBe(true)
    expect(await recordSessionStep(ctx, req('new-2'), 'route:a:GET /y', '2026-12-13T11:00:01.000Z', 'production')).toBe(false)
    expect(await refusedSessions(ctx.sessionsPath!, 'production')).toEqual({ rate: 0, cap: 1 })
  })
})

describe('the ledger on disk', () => {
  it('the sweep rewrites it within the caps: age, rows per session; ingest never does', async () => {
    const now = Date.parse('2026-12-13T12:00:00Z')
    const ctx = ledgerCtx('trim', now)
    const old = { ...step('gone', 1, 'route:a:GET /x'), time: '2026-11-01T00:00:00.000Z' }
    const long = Array.from({ length: 205 }, (_, i) => step('long', i, 'route:a:GET /x'))
    await fs.writeFile(ctx.sessionsPath!, [old, ...long].map((r) => JSON.stringify(r)).join('\n') + '\n')
    expect(await recordSessionStep(ctx, req('new'), 'route:a:GET /y', '2026-12-13T11:00:00.000Z', 'production')).toBe(true)
    // An append leaves the file as it was, plus the row.
    expect(await readSessionLedger(ctx.sessionsPath!)).toHaveLength(207)
    await trimSessionLedger(ctx.sessionsPath!, now)
    const rows = await readSessionLedger(ctx.sessionsPath!)
    expect(rows.filter((r) => r.session === 'gone')).toEqual([])
    expect(rows.filter((r) => r.session === 'long')).toHaveLength(200)
    expect(rows.filter((r) => r.route === 'route:a:GET /y')).toHaveLength(1)
  })

  it('a row queued while the trim runs is kept', async () => {
    const now = Date.parse('2026-12-13T12:00:00Z')
    const ctx = ledgerCtx('race', now)
    await fs.writeFile(ctx.sessionsPath!, JSON.stringify({ ...step('gone', 1, 'route:a:GET /x'), time: '2026-11-01T00:00:00.000Z' }) + '\n')
    const trim = trimSessionLedger(ctx.sessionsPath!, now)
    const write = recordSessionStep(ctx, req('during'), 'route:a:GET /y', '2026-12-13T11:00:00.000Z', 'production')
    await Promise.all([trim, write])
    expect((await readSessionLedger(ctx.sessionsPath!)).map((r) => r.route)).toEqual(['route:a:GET /y'])
  })
})

const step = (session: string, i: number, route: string, statusClass: SessionStep['statusClass'] = '2xx', env = 'production'): SessionStep => ({
  session, method: 'GET', route, statusClass, time: new Date(Date.parse('2026-12-13T00:00:00Z') + i * 1000).toISOString(), env,
})

describe('the miner', () => {
  const journey = (s: string) => [step(s, 1, 'route:a:GET /login'), step(s, 2, 'route:a:GET /cart'), step(s, 3, 'route:a:GET /cart'), step(s, 4, 'route:a:GET /checkout')]

  it('finds the journey three sessions walked, collapsing repeats, with a stable id', () => {
    const rows = [...journey('s1'), ...journey('s2'), ...journey('s3'), step('s4', 1, 'route:a:GET /login')]
    const flows = mineFlows(rows)
    expect(flows[0]).toEqual({
      id: flowId([{ method: 'GET', route: 'route:a:GET /login' }, { method: 'GET', route: 'route:a:GET /cart' }, { method: 'GET', route: 'route:a:GET /checkout' }]),
      steps: [
        { method: 'GET', route: 'route:a:GET /login', statusClass: '2xx' },
        { method: 'GET', route: 'route:a:GET /cart', statusClass: '2xx' },
        { method: 'GET', route: 'route:a:GET /checkout', statusClass: '2xx' },
      ],
      sessions: 3,
    })
    expect(flows[0]!.id).toMatch(/^flow:[0-9a-f]{12}$/)
    expect(mineFlows([...rows].reverse())).toEqual(flows)
  })

  it('the pruned count finds exactly the flows a full count of every run does', () => {
    // A brute-force count of every contiguous run, for comparison.
    const brute = (rows: SessionStep[]) => {
      const by = new Map<string, SessionStep[]>()
      for (const r of rows) by.set(r.session, [...(by.get(r.session) ?? []), r])
      const counts = new Map<string, Set<string>>()
      for (const [sid, list] of by) {
        const seq: string[] = []
        for (const r of list.sort((a, b) => a.time.localeCompare(b.time))) if (seq.at(-1) !== `${r.method} ${r.route}`) seq.push(`${r.method} ${r.route}`)
        for (let len = 2; len <= 8; len++) for (let i = 0; i + len <= seq.length; i++) {
          const k = seq.slice(i, i + len).join('\n')
          counts.set(k, (counts.get(k) ?? new Set()).add(sid))
        }
      }
      // Ranked as section 3 ranks: sessions, then length, then the steps as text.
      return [...counts]
        .filter(([, v]) => v.size >= Math.max(3, Math.ceil(0.01 * by.size)))
        .sort(([ka, a], [kb, b]) => b.size - a.size || kb.split('\n').length - ka.split('\n').length || ka.localeCompare(kb))
        .map(([k, v]) => `${v.size} ${k}`)
    }
    // A deterministic spread of journeys over five routes, some looping.
    const routes = ['/a', '/b', '/c', '/d', '/e']
    const rows: SessionStep[] = []
    let x = 7
    for (let s = 0; s < 60; s++) {
      for (let i = 0; i < 6 + (s % 5); i++) {
        x = (x * 1103515245 + 12345) % 2147483648
        rows.push(step(`s${s}`, i, `route:a:GET ${routes[(s % 3 === 0 ? i : x >> 16) % routes.length]}`))
      }
    }
    const all = brute(rows)
    expect(all.length).toBeGreaterThan(20)
    const mined = mineFlows(rows).map((f) => `${f.sessions} ${f.steps.map((st) => `${st.method} ${st.route}`).join('\n')}`)
    expect(mined).toEqual(all.slice(0, 20))
  })

  it('needs at least three sessions', () => {
    expect(mineFlows([...journey('s1'), ...journey('s2')])).toEqual([])
  })

  it('keeps the class each step most often saw', () => {
    const rows = [...journey('s1'), ...journey('s2'), ...journey('s3').map((r, i) => (i === 3 ? { ...r, statusClass: '5xx' as const } : r))]
    expect(mineFlows(rows)[0]!.steps.at(-1)!.statusClass).toBe('2xx')
  })

  it('reads one environment from the last seven days', async () => {
    const ledger = path.join(dir, 'read.ndjson')
    const now = Date.parse('2026-12-13T12:00:00Z')
    const rows = [step('s1', 1, 'route:a:GET /x'), step('s2', 1, 'route:a:GET /x', '2xx', 'staging'), { ...step('s3', 1, 'route:a:GET /x'), time: '2026-11-01T00:00:00.000Z' }]
    await fs.writeFile(ledger, rows.map((r) => JSON.stringify(r)).join('\n') + '\nnot json\n')
    expect((await readSessionSteps(ledger, 'production', now)).map((r) => r.session)).toEqual(['s1'])
  })
})

function suite(over: Partial<{ add: string[]; skip: string[]; deny: string[]; database: 'seeded' | 'branch' }> = {}): ResolvedReconSuite {
  return {
    budgets: { minutes: 30, fixAttempts: 3 },
    personas: [],
    platforms: [],
    flows: { add: over.add ?? [], skip: over.skip ?? [], deny: over.deny ?? [] },
    checks: {},
    testData: { accounts: [], seeds: [], ...(over.database ? { database: over.database } : {}) },
    autoMerge: { classes: [] },
  }
}

// sha256 of the empty string: the basis of a project with no recon.yml.
const EMPTY_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

describe('proposeFlows', () => {
  const r = (method: string, template: string, statusClass: SessionStep['statusClass'] = '2xx') => ({ method, route: `route:shop:${method} ${template}`, statusClass })
  const mined = (steps: ReturnType<typeof r>[], sessions = 5): MinedFlow => ({ id: flowId(steps), steps, sessions })
  const refused = { rate: 4, cap: 2 }

  it('proposes a safe flow with its template steps, its QA steps, and a patch for flows.add', () => {
    const f = mined([r('GET', '/login'), r('GET', '/users/:id', '4xx')])
    const p = proposeFlows({ env: 'production', flows: [f], suite: suite(), refused, qaStepCount: 0, sessions: 5, reconFileHash: EMPTY_HASH })
    expect(FlowProposalSchema.safeParse(p).success).toBe(true)
    expect(p).toEqual({
      env: 'production',
      add: [{
        ref: f.id,
        steps: [{ method: 'GET', template: '/login', statusClass: '2xx' }, { method: 'GET', template: '/users/:id', statusClass: '4xx' }],
        sessions: 5,
        qaSteps: [
          { name: `${f.id} 1/2 GET /login`, request: { method: 'GET', path: '/login' }, expect: { class: ['2xx', '3xx', '4xx'] } },
          { name: `${f.id} 2/2 GET /users/:id`, request: { method: 'GET', path: '/users/1' }, expect: { class: ['2xx', '3xx', '4xx'] } },
        ],
      }],
      patch: {
        qa: {
          steps: [
            { name: `${f.id} 1/2 GET /login`, request: { method: 'GET', path: '/login' }, expect: { class: ['2xx', '3xx', '4xx'] } },
            { name: `${f.id} 2/2 GET /users/:id`, request: { method: 'GET', path: '/users/1' }, expect: { class: ['2xx', '3xx', '4xx'] } },
          ],
        },
        recon: { flows: { add: [f.id] } },
      },
      listed: [],
      deferred: [],
      cut: [],
      cutCounts: { method: 0, 'destructive-get': 0 },
      refusedSessions: { rate: 4, cap: 2 },
      sessions: 5,
      basis: { qaSteps: 0, reconFileHash: EMPTY_HASH },
    })
  })

  it('names each committed step by flow id and position, and keeps both when a long template is cut', () => {
    const long = `/${'segment/'.repeat(15)}end`
    const f = mined([r('GET', '/a'), r('GET', long)])
    const p = proposeFlows({ env: 'production', flows: [f], suite: suite(), refused, qaStepCount: 0, sessions: 5, reconFileHash: EMPTY_HASH })
    const names = p.patch.qa.steps.map((q) => q.name)
    expect(names[0]).toBe(`${f.id} 1/2 GET /a`)
    expect(names[1]!.length).toBe(100)
    expect(names[1]!.startsWith(`${f.id} 2/2 GET /segment/`)).toBe(true)
    expect(flowStepName(f.id, 1, 2, 'x')).toBe(`${f.id} 2/2 x`)
    // Every committed step is a valid qa.json step.
    expect(QaConfigSchema.safeParse({ steps: p.patch.qa.steps }).success).toBe(true)
  })

  it('fills what qa.json has left of its 100 steps in rank order, never splitting a flow', () => {
    const three = mined([r('GET', '/a'), r('GET', '/b'), r('GET', '/c')], 9)
    const four = mined([r('GET', '/d'), r('GET', '/e'), r('GET', '/f'), r('GET', '/g')], 8)
    const two = mined([r('GET', '/h'), r('GET', '/i')], 7)
    // 95 steps already: room for 5. The three-step flow fits, the four-step one doesn't, the two-step one does.
    const p = proposeFlows({ env: 'production', flows: [three, four, two], suite: suite(), refused, qaStepCount: 95, sessions: 5, reconFileHash: EMPTY_HASH })
    expect(p.patch.recon.flows.add).toEqual([three.id, two.id])
    expect(p.patch.qa.steps).toHaveLength(5)
    expect(p.deferred).toEqual([{ ref: four.id, reason: 'qa-steps-cap' }])
    // A full qa.json defers everything; one already past the cap does too.
    expect(proposeFlows({ env: 'production', flows: [three], suite: suite(), refused, qaStepCount: 100, sessions: 5, reconFileHash: EMPTY_HASH }).deferred.map((d) => d.ref)).toEqual([three.id])
    expect(proposeFlows({ env: 'production', flows: [three], suite: suite(), refused, qaStepCount: 120, sessions: 5, reconFileHash: EMPTY_HASH }).add).toEqual([])
    // What's appended keeps qa.json valid.
    const existing = Array.from({ length: 95 }, (_, i) => ({ name: `s${i}`, request: { path: '/' } }))
    expect(QaConfigSchema.safeParse({ steps: [...existing, ...p.patch.qa.steps] }).success).toBe(true)
  })

  it('on seeded data each QA step expects production\'s class', () => {
    const p = proposeFlows({ env: 'production', flows: [mined([r('GET', '/a'), r('GET', '/b', '3xx')])], suite: suite({ database: 'seeded' }), refused, qaStepCount: 0, sessions: 5, reconFileHash: EMPTY_HASH })
    expect(p.add[0]!.qaSteps.map((q) => q.expect)).toEqual([{ class: ['2xx'] }, { class: ['3xx'] }])
  })

  it('proposes a cut flow\'s safe prefix under the prefix\'s own id, and records the cut', () => {
    const f = mined([r('GET', '/a'), r('GET', '/b'), r('POST', '/checkout'), r('GET', '/c')])
    const p = proposeFlows({ env: 'production', flows: [f], suite: suite(), refused, qaStepCount: 0, sessions: 5, reconFileHash: EMPTY_HASH })
    const prefix = flowId([r('GET', '/a'), r('GET', '/b')])
    expect(p.add.map((a) => a.ref)).toEqual([prefix])
    expect(prefix).not.toBe(f.id)
    expect(p.cut).toEqual([{ ref: f.id, at: 2, reason: 'method', kept: true }])
    expect(p.cutCounts).toEqual({ method: 1, 'destructive-get': 0 })
  })

  it('drops a flow cut below two steps, by core\'s words or the suite\'s, and counts it', () => {
    const logout = mined([r('GET', '/a'), r('GET', '/logout'), r('GET', '/b')])
    const exported = mined([r('GET', '/export'), r('GET', '/b')])
    const p = proposeFlows({ env: 'production', flows: [logout, exported], suite: suite({ deny: ['export'] }), refused, qaStepCount: 0, sessions: 5, reconFileHash: EMPTY_HASH })
    expect(p.add).toEqual([])
    expect(p.patch.recon.flows.add).toEqual([])
    expect(p.cut).toEqual([
      { ref: logout.id, at: 1, reason: 'destructive-get', kept: false },
      { ref: exported.id, at: 0, reason: 'destructive-get', kept: false },
    ])
    expect(p.cutCounts).toEqual({ method: 0, 'destructive-get': 2 })
  })

  it('lists, and never proposes again, a flow the suite already adds or skips', () => {
    const accepted = mined([r('GET', '/a'), r('GET', '/b')])
    const declined = mined([r('GET', '/c'), r('GET', '/d')])
    const fresh = mined([r('GET', '/e'), r('GET', '/f')])
    const p = proposeFlows({ env: 'production', flows: [accepted, declined, fresh], suite: suite({ add: [accepted.id], skip: [declined.id] }), refused, qaStepCount: 0, sessions: 5, reconFileHash: EMPTY_HASH })
    expect(p.patch.recon.flows.add).toEqual([fresh.id])
    expect(p.listed).toEqual([accepted.id, declined.id])
  })

  it('proposes once when two mined flows cut to the same safe flow, in mined rank', () => {
    const one = mined([r('GET', '/a'), r('GET', '/b'), r('POST', '/x')], 9)
    const two = mined([r('GET', '/a'), r('GET', '/b'), r('DELETE', '/y')], 7)
    const p = proposeFlows({ env: 'production', flows: [one, two], suite: suite(), refused, qaStepCount: 0, sessions: 5, reconFileHash: EMPTY_HASH })
    expect(p.add).toHaveLength(1)
    expect(p.add[0]!.sessions).toBe(9)
    expect(p.cut.map((c) => c.ref)).toEqual([one.id, two.id])
  })
})
