import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { IncidentCardSchema, NodeType, externalLinkProblem, type ExternalQaRunRow, type GraphEdge, type GraphNode } from '@neat.is/types'
import { buildApi } from '../src/api.js'
import { composeNodeCard } from '../src/goodybag.js'
import type { NeatGraph } from '../src/graph.js'
import { EXTERNAL_QA_MAX_ROWS, parseExternalQaRun, placeExternalChecks, readExternalQaRuns, storeExternalQaRun, viewExternalQaRuns } from '../src/recon-external.js'

// QA runs made outside NEAT (recon-external-runs.md, neat#2336): what is refused, what is stored, where a check
// lands on the graph, and what reaches the incident card.

const SVC = 'service:shop'
const BOOK = 'file:shop:src/screens/Book.tsx'
const ROUTE = 'route:shop:POST /bookings/:id/confirm'

function graph(): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  const add = (n: Record<string, unknown>) => g.addNode(n.id as string, n as unknown as GraphNode)
  add({ id: SVC, type: NodeType.ServiceNode, name: 'shop', language: 'javascript', repoPath: 'apps/shop' })
  add({ id: 'service:admin', type: NodeType.ServiceNode, name: 'admin', language: 'javascript', repoPath: 'apps/admin' })
  add({ id: BOOK, type: NodeType.FileNode, service: 'shop', path: 'src/screens/Book.tsx' })
  add({ id: 'file:shop:src/Home.tsx', type: NodeType.FileNode, service: 'shop', path: 'src/Home.tsx' })
  add({ id: 'file:admin:src/Home.tsx', type: NodeType.FileNode, service: 'admin', path: 'src/Home.tsx' })
  add({ id: 'file:shop:src/planner.ts', type: NodeType.FileNode, service: 'shop', path: 'src/planner.ts' })
  add({ id: 'symbol:shop:src/screens/Book.tsx#Planner', type: NodeType.SymbolNode, kind: 'function', qualname: 'Planner', service: 'shop', relPath: 'src/screens/Book.tsx', span: { startLine: 3, endLine: 9 } })
  add({ id: ROUTE, type: NodeType.RouteNode, name: 'POST /bookings/:id/confirm', service: 'shop', method: 'POST', pathTemplate: '/bookings/:id/confirm' })
  add({ id: 'route:shop:GET /slots', type: NodeType.RouteNode, name: 'GET /slots', service: 'shop', method: 'GET', pathTemplate: '/slots' })
  add({ id: 'route:shop:POST /slots', type: NodeType.RouteNode, name: 'POST /slots', service: 'shop', method: 'POST', pathTemplate: '/slots' })
  return g
}

const body = (extra: Record<string, unknown> = {}) => ({
  runId: 'sim-1',
  source: 'mobile runner',
  build: { id: '1.4.0 (212)', app: 'com.example.app', platform: 'ios' },
  ranAt: '2026-12-20T10:00:00Z',
  checks: [
    { name: 'book a lesson', status: 'FAIL', note: 'the planner\nnever opened', on: { screen: 'Book' }, log: 'https://qa.example.com/r/1/log', screenshot: 'https://qa.example.com/r/1/shot.png' },
    { name: 'sign in', status: 'PASS' },
  ],
  ...extra,
})
const check = (extra: Record<string, unknown>) => body({ checks: [{ name: 'c', status: 'pass', ...extra }] })
const refused = (b: unknown): string => {
  const p = parseExternalQaRun(b)
  if (!('refused' in p)) throw new Error('was accepted')
  return p.refused
}
const run = (extra: Record<string, unknown> = {}) => {
  const p = parseExternalQaRun(body(extra))
  if ('refused' in p) throw new Error(p.refused)
  return p.run
}

describe('checking a posted run', () => {
  it('refuses a run with no build id or no checks, each in its own words', () => {
    for (const build of [undefined, {}, { id: '' }, { id: '  ' }]) expect(refused(body({ build }))).toBe("the run doesn't say which build it tested: send build.id")
    for (const checks of [undefined, [], 'none']) expect(refused(body({ checks }))).toBe('the run has no checks, so it says nothing about the build: send at least one')
    expect(refused(null)).toBe('the body must be one QA run as a JSON object')
  })

  it('never quotes what was sent', () => {
    const secret = 'hunter2-not-to-be-echoed'
    for (const b of [check({ status: secret }), check({ [secret]: 1 }), check({ on: { [secret]: 'x' } }), body({ [secret]: 1 }), check({ log: `https://u:${secret}@x.example` }), body({ runId: `${secret} ${secret}` })]) {
      expect(refused(b)).not.toContain(secret)
    }
    expect(refused(check({ status: 'maybe' }))).toBe('checks[0].status must be one of pass, fail, unknown')
  })

  it('takes PASS and FAIL, and gives an unknown check a reason', () => {
    expect(run().checks.map((c) => c.status)).toEqual(['fail', 'pass'])
    expect(run().checks[0]!.note).toBe('the planner never opened')
    expect(run({ checks: [{ name: 'a', status: 'unknown' }] }).checks[0]!.reason).toBe('not-said')
    expect(run({ checks: [{ name: 'a', status: 'unknown', reason: 'stuck' }] }).checks[0]!.reason).toBe('stuck')
    expect(refused(check({ status: 'fail', reason: 'stuck' }))).toBe('checks[0].reason is only for an unknown check')
  })

  it('keeps only plain https links with no credential in them', () => {
    expect(externalLinkProblem('https://qa.example.com/runs/1?tab=log&author=me')).toBeNull()
    for (const link of [
      'http://qa.example.com/1',
      'javascript:alert(1)',
      'data:text/html,x',
      '//qa.example.com/1',
      'https:qa.example.com',
      'https://user:pw@qa.example.com/1',
      'https://user@qa.example.com/1',
      'https://b.s3.amazonaws.com/a.png?X-Amz-Credential=a&X-Amz-Signature=b',
      'https://qa.example.com/1?access_token=x',
      'https://qa.example.com/1?accessToken=x',
      'https://qa.example.com/1#token=x',
      'https://qa.example.com/#/run?sig=x',
      'https://qa.example.com/\u202Egnp.exe',
      'https://qa.example.com/a b',
      'java\nscript:alert(1)',
      `https://qa.example.com/${'a'.repeat(2100)}`,
    ]) {
      expect(externalLinkProblem(link), link).not.toBeNull()
      expect('refused' in parseExternalQaRun(check({ log: link })), link).toBe(true)
    }
    expect(refused(check({ log: `https://qa.example.com/ghp_${'a1'.repeat(20)}/log` }))).toContain('looks like a credential')
  })

  it('scrubs credentials and emails from text, and drops hidden characters from a note', () => {
    const r = run({ checks: [{ name: 'sign in as ana@example.com', status: 'fail', note: 'sent Bearer abc123def456ghi and \u202Epassword=hunter2x' }] })
    expect(JSON.stringify(r)).not.toMatch(/ana@example|abc123def456ghi|hunter2x|\u202E/)
    expect(refused(check({ name: 'a\u202Eb' }))).toContain('control or invisible')
  })

  it('refuses a time ahead of the clock, a repeated check name, and too many checks', () => {
    expect(refused(body({ ranAt: '2999-01-01T00:00:00Z' }))).toBe('ranAt is in the future')
    expect(refused(body({ ranAt: 'yesterday' }))).toContain('ISO 8601')
    for (const ranAt of ['2026-12-20T10:00:00', '2026-12-20T25:00Z', '2026-12-20']) expect(refused(body({ ranAt }))).toContain('ISO 8601')
    for (const ranAt of ['2026-12-20T10:00Z', '2026-12-20T10:00+01:00', '2026-12-20T10:00:00.5Z']) expect(parseExternalQaRun(body({ ranAt }))).toHaveProperty('run')
    expect(refused(body({ checks: [{ name: 'book' }] }))).toBe('checks[0].status is missing')
    expect(refused(body({ checks: [{ name: 'book', status: 'broken' }] }))).toBe('checks[0].status must be one of pass, fail, unknown')
    expect(refused(body({ source: 7 }))).toBe('source must be a string')
    expect(refused(body({ checks: [{ name: 'a', status: 'pass' }, { name: 'a', status: 'fail' }] }))).toContain('checks[1].name')
    expect(refused(body({ checks: Array.from({ length: 201 }, (_, i) => ({ name: `${i}`, status: 'pass' })) }))).toBe('checks must be at most 200')
  })
})

describe('placing a check on the graph', () => {
  const place = (on?: Record<string, string>) => placeExternalChecks(graph(), run({ checks: [{ name: 'a', status: 'pass', ...(on ? { on } : {}) }] }).checks)[0]!

  it('places a screen, a route and a service that resolve to exactly one node', () => {
    expect(place({ screen: 'Book' })).toEqual({ node: BOOK })
    expect(place({ screen: 'Planner' })).toEqual({ node: 'symbol:shop:src/screens/Book.tsx#Planner' })
    expect(place({ screen: 'Home', service: 'admin' })).toEqual({ node: 'file:admin:src/Home.tsx' })
    expect(place({ screen: 'Anything', file: './apps/admin/src/Home.tsx' })).toEqual({ node: 'file:admin:src/Home.tsx' })
    expect(place({ screen: 'Plan', file: 'src/planner.ts' })).toEqual({ node: 'file:shop:src/planner.ts' })
    expect(place({ route: '/bookings/{bookingId}/confirm', method: 'post' })).toEqual({ node: ROUTE })
    expect(place({ route: '/bookings/abc/confirm' })).toEqual({ node: ROUTE })
    expect(place({ service: 'shop' })).toEqual({ node: SVC })
  })

  it('says why a check has no node, and whose side that is, and never picks one of several', () => {
    expect(place()).toEqual({ node: null, reason: 'not-named', side: 'repo' })
    expect(place({ screen: 'Home' })).toEqual({ node: null, reason: 'ambiguous', side: 'repo' })
    expect(place({ route: '/slots' })).toEqual({ node: null, reason: 'ambiguous', side: 'repo' })
    // A server file of the same name is not a screen.
    expect(place({ screen: 'planner' })).toEqual({ node: null, reason: 'not-in-graph', side: 'neat' })
    expect(place({ route: '/slots', method: 'DELETE' })).toEqual({ node: null, reason: 'not-in-graph', side: 'neat' })
    expect(place({ service: 'nope' })).toEqual({ node: null, reason: 'not-in-graph', side: 'neat' })
  })

  it('lands on a declared page only when no other route matches', () => {
    const g = graph()
    const page = (id: string, service: string, pathTemplate: string) =>
      g.addNode(id, { id, type: NodeType.RouteNode, name: `GET ${pathTemplate}`, service, method: 'GET', pathTemplate, page: true } as never)
    page('route:web:GET /slots', 'web', '/slots')
    page('route:web:GET /about', 'web', '/about')
    const placed = (on: object) => placeExternalChecks(g, [{ id: 'c', status: 'pass', on } as never])[0]
    expect(placed({ route: '/slots', method: 'GET' })).toEqual({ node: 'route:shop:GET /slots' })
    expect(placed({ route: '/about' })).toEqual({ node: 'route:web:GET /about' })
  })
})

describe('the ledger', () => {
  let dir: string
  let ledger: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'neat-extqa-'))
    ledger = path.join(dir, 'neat-out', 'external-qa-runs.ndjson')
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('stores a run once however often it is posted, and never changes one', async () => {
    const all = await Promise.all(Array.from({ length: 5 }, () => storeExternalQaRun(ledger, run())))
    expect(all.filter((o) => o === 'stored')).toHaveLength(1)
    expect(all.filter((o) => o === 'same')).toHaveLength(4)
    expect(await storeExternalQaRun(ledger, run({ build: { id: 'other' } }))).toBe('conflict')
    expect(await storeExternalQaRun(ledger, run({ source: 'another runner' }))).toBe('stored')
    expect((await readExternalQaRuns(ledger)).rows).toHaveLength(2)
  })

  it('counts a damaged row instead of hiding it, and keeps a row written after a torn one', async () => {
    await storeExternalQaRun(ledger, run())
    await writeFile(ledger, (await readFile(ledger, 'utf8')) + '{"receivedAt":"2026')
    await storeExternalQaRun(ledger, run({ runId: 'sim-2' }))
    const read = await readExternalQaRuns(ledger)
    expect(read.rows.map((r) => r.run.runId)).toEqual(['sim-1', 'sim-2'])
    expect(read.unreadable).toBe(1)
  })

  it('drops the oldest past its bound', async () => {
    await storeExternalQaRun(ledger, run())
    const row = (await readFile(ledger, 'utf8')).trim()
    await writeFile(ledger, Array.from({ length: EXTERNAL_QA_MAX_ROWS }, (_, i) => row.replace('"sim-1"', `"old-${i}"`)).join('\n') + '\n')
    await storeExternalQaRun(ledger, run({ runId: 'newest' }))
    const ids = (await readExternalQaRuns(ledger)).rows.map((r) => r.run.runId)
    expect(ids).toHaveLength(EXTERNAL_QA_MAX_ROWS)
    expect(ids[0]).toBe('old-1')
    expect(ids.at(-1)).toBe('newest')
  })

  it('is served on both mounts, and the failing check is on the card of the screen it hit', async () => {
    const g = graph()
    const before = JSON.stringify(g.export())
    const app = await buildApi({ graph: g, errorsPath: path.join(dir, 'errors.ndjson'), externalQaRunsPath: ledger })
    try {
      expect((await app.inject({ method: 'GET', url: '/recon/external-runs' })).json()).toEqual({ project: 'default', count: 0, total: 0, runs: [] })
      const bad = await app.inject({ method: 'POST', url: '/recon/external-runs', payload: body({ build: {} }) })
      expect([bad.statusCode, bad.json().error]).toEqual([400, "the run doesn't say which build it tested: send build.id"])

      const post = (payload: unknown) => app.inject({ method: 'POST', url: '/recon/external-runs', payload: payload as object })
      const first = await post(body())
      expect([first.statusCode, first.json()]).toEqual([201, { stored: true, project: 'default', runId: 'sim-1', placed: 1, unplaced: 1 }])
      const again = await post(body())
      expect([again.statusCode, again.json().stored]).toEqual([200, false])
      expect((await post(body({ device: 'iPad' }))).statusCode).toBe(409)
      expect((await post(body({ device: 'x'.repeat(300 * 1024) }))).statusCode).toBe(413)

      const read = (await app.inject({ method: 'GET', url: '/projects/default/recon/external-runs?limit=1' })).json()
      expect(read).toMatchObject({ count: 1, total: 1, runs: [{ runId: 'sim-1', result: 'failed', counts: { pass: 1, fail: 1, unknown: 0 } }] })
      expect(read.runs[0].checks[0]).toMatchObject({ placed: { node: BOOK }, screenshot: 'https://qa.example.com/r/1/shot.png' })
      expect(read.runs[0].checks[1].placed).toEqual({ node: null, reason: 'not-named', side: 'repo' })
      expect((await app.inject({ method: 'GET', url: '/recon/external-runs?limit=0' })).statusCode).toBe(400)

      const card = (await app.inject({ method: 'GET', url: `/graph/incident-card/${encodeURIComponent(BOOK)}` })).json()
      expect(card.externalChecks.failing).toEqual([
        expect.objectContaining({ source: 'mobile runner', runId: 'sim-1', check: 'book a lesson', node: BOOK, note: 'the planner never opened', log: 'https://qa.example.com/r/1/log' }),
      ])
      expect(card.noIncident).toBeDefined()
      expect(JSON.stringify(g.export())).toBe(before)
    } finally {
      await app.close()
    }
  })

  it('is not served, or put on a card, by a public-read daemon', async () => {
    await storeExternalQaRun(ledger, run())
    const app = await buildApi({ graph: graph(), errorsPath: path.join(dir, 'errors.ndjson'), externalQaRunsPath: ledger, publicRead: true, authToken: 'a'.repeat(40) })
    try {
      expect((await app.inject({ method: 'GET', url: '/recon/external-runs' })).statusCode).toBe(403)
      const card = await app.inject({ method: 'GET', url: `/graph/incident-card/${encodeURIComponent(BOOK)}` })
      expect(card.statusCode).toBe(200)
      expect(card.json().externalChecks).toBeUndefined()
    } finally {
      await app.close()
    }
  })

  it('on a durable tenant answers only once the ledger is committed, a retry included', async () => {
    const graphCommit = vi.fn().mockResolvedValueOnce({ ok: false, reason: 'fenced' }).mockResolvedValueOnce({ ok: false, reason: 'fenced' }).mockResolvedValue({ ok: true })
    const app = await buildApi({ graph: graph(), errorsPath: path.join(dir, 'errors.ndjson'), externalQaRunsPath: ledger, graphCommit })
    try {
      const codes: number[] = []
      for (let i = 0; i < 3; i++) codes.push((await app.inject({ method: 'POST', url: '/recon/external-runs', payload: body() })).statusCode)
      expect(codes).toEqual([503, 503, 200])
      expect((await readExternalQaRuns(ledger)).rows).toHaveLength(1)
    } finally {
      await app.close()
    }
  })
})

describe('what reaches the incident card', () => {
  const row = (extra: Record<string, unknown>): ExternalQaRunRow => ({ receivedAt: '2026-12-20T10:01:00.000Z', run: run(extra) })
  const one = (runId: string, ranAt: string, status: string, extra: Record<string, unknown> = {}) =>
    row({ runId, ranAt, checks: [{ name: 'book', status, on: { screen: 'Book' } }], ...extra })
  const failing = (node: string, rows: ExternalQaRunRow[]) => composeNodeCard(graph(), node, [], [], undefined, rows).externalChecks

  it('is the newest judged result, so a later pass clears it and a later unknown does not', () => {
    const fail = one('a', '2026-12-20T10:00:00Z', 'fail')
    expect(failing(BOOK, [fail])!.failing).toHaveLength(1)
    expect(failing(BOOK, [one('b', '2026-12-20T11:00:00Z', 'pass'), fail])).toBeUndefined()
    expect(failing(BOOK, [fail, one('b', '2026-12-20T09:00:00Z', 'pass')])!.failing).toHaveLength(1)
    expect(failing(BOOK, [fail, one('b', '2026-12-20T11:00:00Z', 'unknown')])!.failing[0]!.runId).toBe('a')
    // Another platform's pass says nothing about this one.
    expect(failing(BOOK, [fail, one('b', '2026-12-20T11:00:00Z', 'pass', { build: { id: '9', app: 'com.example.app', platform: 'android' } })])!.failing).toHaveLength(1)
  })

  it('is on the node and its service, on no other card, and changes nothing else on the card', () => {
    const rows = [one('a', '2026-12-20T10:00:00Z', 'fail')]
    expect(failing(SVC, rows)!.failing[0]!.node).toBe(BOOK)
    expect(failing('service:admin', rows)).toBeUndefined()
    const { externalChecks, ...rest } = composeNodeCard(graph(), BOOK, [], [], undefined, rows)
    expect(externalChecks).toBeDefined()
    expect(rest).toEqual(composeNodeCard(graph(), BOOK, [], []))
    expect(IncidentCardSchema.safeParse({ ...rest, externalChecks }).success).toBe(true)
  })

  it('holds five and counts the rest', () => {
    const checks = Array.from({ length: 7 }, (_, i) => ({ name: `c${i}`, status: 'fail', on: { screen: 'Book' } }))
    const got = failing(BOOK, [row({ checks })])!
    expect([got.failing.length, got.more]).toEqual([5, 2])
  })

  it('reads a run with an unknown and no fail as unknown, never passed', () => {
    const [v] = viewExternalQaRuns(graph(), [row({ checks: [{ name: 'a', status: 'pass' }, { name: 'b', status: 'unknown' }] })], 5)
    expect([v!.result, v!.checks[1]!.side, v!.checks[1]!.reason]).toEqual(['unknown', 'repo', 'not-said'])
  })
})
