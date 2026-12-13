import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import type { GraphEdge, GraphNode, SessionStep } from '@neat.is/types'
import { extractFromDirectory } from '../src/extract.js'
import { handleSpan, type IngestContext } from '../src/ingest.js'
import { parseOtlpRequest, type OtlpTracesRequest } from '../src/otel.js'
import type { NeatGraph } from '../src/graph.js'
import { MAX_NEW_SESSIONS_PER_MINUTE, droppedSessions, recordSessionStep, resetSessionLedgerState } from '../src/ingest/session-sequence.js'
import { flowId, mineFlows, readSessionSteps } from '../src/recon-flows.js'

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
    const ledger = path.join(dir, 'sessions.ndjson')
    // The capture's clock (the spans are from 2026-12-12), so the 7-day cap never ages them out.
    const captured = 1_797_040_917_986 + 60 * 60 * 1000
    const ctx: IngestContext = { graph, errorsPath: path.join(dir, 'e.ndjson'), sessionsPath: ledger, scanPath: shop, now: () => captured }
    const traces = new Map<string, number>()
    const lines = (await fs.readFile(path.join(FIXTURE, 'healthy.otlp.ndjson'), 'utf8')).trim().split('\n').sort()
    for (const line of lines) {
      for (const span of parseOtlpRequest(JSON.parse(line.replaceAll('__SHOP__', shop)) as OtlpTracesRequest)) {
        if (!traces.has(span.traceId)) traces.set(span.traceId, traces.size)
        const session = `user-session-${traces.get(span.traceId)! % 3}`
        await handleSpan(ctx, span.kind === 2 ? { ...span, attributes: { ...span.attributes, 'session.id': session, 'enduser.id': 'alice' } } : span)
      }
    }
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
    const salt = await fs.stat(`${ledger}.salt`)
    expect(salt.mode & 0o777).toBe(0o600)

    // Mined from the real ledger: every session walked /data then /query.
    const flows = mineFlows(await readSessionSteps(ledger, rows[0]!.env, captured))
    expect(flows[0]).toMatchObject({ steps: [{ method: 'GET', route: 'route:service-a:GET /data' }, { method: 'GET', route: 'route:service-b:GET /query' }], sessions: 3 })
  })

  it('adds nothing without a session.id, a route, or a ledger', async () => {
    const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    const span = { kind: 2, attributes: { 'session.id': 's' }, httpMethod: 'GET' } as never
    const ctx: IngestContext = { graph, errorsPath: path.join(dir, 'x.ndjson'), sessionsPath: path.join(dir, 'none.ndjson') }
    expect(await recordSessionStep(ctx, { kind: 2, attributes: {}, httpMethod: 'GET' } as never, 'route:a:GET /x', '2026-12-13T00:00:00.000Z', 'production')).toBe(false)
    expect(await recordSessionStep(ctx, span, undefined, '2026-12-13T00:00:00.000Z', 'production')).toBe(false)
    expect(await recordSessionStep({ graph, errorsPath: '' }, span, 'route:a:GET /x', '2026-12-13T00:00:00.000Z', 'production')).toBe(false)
  })
})

describe('the ledger caps', () => {
  it('admits at most 60 new sessions a minute per environment, and keeps the ones it holds', async () => {
    const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    const ledger = path.join(dir, 'flood.ndjson')
    const ctx: IngestContext = { graph, errorsPath: path.join(dir, 'f.ndjson'), sessionsPath: ledger, now: () => 1_000_000 }
    const req = (s: string) => ({ kind: 2, attributes: { 'session.id': s }, httpMethod: 'GET' }) as never
    for (let i = 0; i < MAX_NEW_SESSIONS_PER_MINUTE + 15; i++) await recordSessionStep(ctx, req(`flood-${i}`), 'route:a:GET /x', '2026-12-13T00:00:00.000Z', 'production')
    expect(droppedSessions(ledger, 'production')).toBe(15)
    // A session already held still records in the same minute.
    expect(await recordSessionStep(ctx, req('flood-0'), 'route:a:GET /y', '2026-12-13T00:00:01.000Z', 'production')).toBe(true)
    // The next minute admits new sessions again.
    const later: IngestContext = { ...ctx, now: () => 1_000_000 + 60_000 }
    expect(await recordSessionStep(later, req('fresh'), 'route:a:GET /x', '2026-12-13T00:01:00.000Z', 'production')).toBe(true)
  })
})

describe('the ledger on disk', () => {
  it('is rewritten within the caps on the first append: age, rows per session', async () => {
    const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    const ledger = path.join(dir, 'trim.ndjson')
    const now = Date.parse('2026-12-13T12:00:00Z')
    const old = { ...step('gone', 1, 'route:a:GET /x'), time: '2026-11-01T00:00:00.000Z' }
    const long = Array.from({ length: 205 }, (_, i) => step('long', i, 'route:a:GET /x'))
    await fs.writeFile(ledger, [old, ...long].map((r) => JSON.stringify(r)).join('\n') + '\n')
    const ctx: IngestContext = { graph, errorsPath: path.join(dir, 't.ndjson'), sessionsPath: ledger, now: () => now }
    expect(await recordSessionStep(ctx, { kind: 2, attributes: { 'session.id': 'new' }, httpMethod: 'GET' } as never, 'route:a:GET /y', '2026-12-13T11:00:00.000Z', 'production')).toBe(true)
    const rows = (await fs.readFile(ledger, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as SessionStep)
    expect(rows.filter((r) => r.session === 'gone')).toEqual([])
    expect(rows.filter((r) => r.session === 'long')).toHaveLength(200)
    expect(rows.filter((r) => r.route === 'route:a:GET /y')).toHaveLength(1)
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
