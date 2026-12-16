import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, Provenance, type GraphEdge, type GraphNode, type StubFixture } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { templateLiteralCount, templateMatchesPath, templatesOverlap } from '../src/ingest/route.js'
import { overlappingFaults, planStub, stubAnswer, STUB_DEFAULT_ANSWER } from '../src/sandbox/stub-plan.js'
import type { VendorPack } from '../src/sandbox/packs/index.js'
import { hasTiedFixtures, readStubFixtures, STUBS_PATH, STUBS_TIED_REASON } from '../src/sandbox/stubs.js'

// The stub's plan from the graph (sandbox-qa.md §8 and §9, neat#1987).

function graph(): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  const node = (id: string, type: string, extra: Record<string, unknown> = {}) =>
    g.addNode(id, { id, type, name: id, ...extra } as unknown as GraphNode)
  node('service:web', NodeType.ServiceNode)
  node('file:web:pay.js', NodeType.FileNode)
  node('service:other', NodeType.ServiceNode)
  for (const f of ['frontier:api.pay.test:443', 'frontier:api.mail.test', 'frontier:10.0.0.7:8080', 'frontier:db:5432', 'frontier:api.other.test']) {
    node(f, NodeType.FrontierNode)
  }
  g.addEdgeWithKey('c', 'service:web', 'file:web:pay.js', { id: 'c', source: 'service:web', target: 'file:web:pay.js', type: EdgeType.CONTAINS, provenance: Provenance.EXTRACTED } as GraphEdge)
  const call = (id: string, source: string, target: string, provenance: string, env: string, err?: { status: number; at: string }) =>
    g.addEdgeWithKey(id, source, target, {
      id, source, target, type: EdgeType.CALLS, provenance, env,
      ...(err ? { signal: { spanCount: 5, errorCount: 1, lastError: { httpStatusCode: err.status, at: err.at } } } : {}),
    } as unknown as GraphEdge)
  // The file's call to the payments host: an older 500 and a newer 429 in production, a 503 in staging.
  call('e1', 'file:web:pay.js', 'frontier:api.pay.test:443', Provenance.OBSERVED, 'production', { status: 500, at: '2026-12-01T00:00:00Z' })
  call('e2', 'service:web', 'frontier:api.pay.test:443', Provenance.STALE, 'production', { status: 429, at: '2026-12-10T00:00:00Z' })
  call('e3', 'service:web', 'frontier:api.pay.test:443', Provenance.OBSERVED, 'staging', { status: 503, at: '2026-12-12T00:00:00Z' })
  call('e4', 'service:web', 'frontier:api.mail.test', Provenance.OBSERVED, 'production')
  call('e5', 'service:web', 'frontier:10.0.0.7:8080', Provenance.OBSERVED, 'production')
  call('e6', 'service:web', 'frontier:db:5432', Provenance.OBSERVED, 'production')
  // Not booted, so not the run's.
  call('e7', 'service:other', 'frontier:api.other.test', Provenance.OBSERVED, 'production')
  return g
}

function plan(g: NeatGraph, input: Parameters<typeof planStub>[1]) {
  const r = planStub(g, input)
  if (!r.ok) throw new Error(r.reason)
  return r.plan
}

const fx = (path: string, status = 200, extra: Partial<StubFixture> = {}): StubFixture => ({ host: 'api.pay.test', method: 'GET', path, status, ...extra })

describe('the template matchers', () => {
  it('templatesOverlap is the two-template sibling of templateMatchesPath', () => {
    expect(templatesOverlap('/v1/items/{id}', '/v1/items/special')).toBe(true)
    expect(templatesOverlap('/V1/send', '/v1/send')).toBe(true)
    expect(templatesOverlap('/a/{x}', '/{y}/b')).toBe(true)
    expect(templatesOverlap('/v1/items/{id}', '/v1/orders/{id}')).toBe(false)
    expect(templatesOverlap('/v1/items', '/v1/items/{id}')).toBe(false)
    // Agrees with templateMatchesPath when one side is a concrete path.
    expect(templatesOverlap('/v1/items/{id}', '/v1/items/7')).toBe(templateMatchesPath('/v1/items/{id}', '/v1/items/7'))
    expect(templateLiteralCount('/v1/items/{id}')).toBe(2)
    expect(templateLiteralCount('/v1/items/special')).toBe(3)
  })
})

describe('planStub', () => {
  it("takes the booted services' frontier hosts, port stripped, booted aliases and IP literals left out", () => {
    const p = plan(graph(), { services: ['service:web'], aliases: ['web', 'DB'], fixtures: [] })
    expect(p.hosts.map((h) => h.host)).toEqual(['api.mail.test', 'api.pay.test'])
    expect(p.unservable).toEqual(['10.0.0.7'])
  })

  it("offers the newest OBSERVED production error status as the observed fault, never STALE or another environment's", () => {
    const p = plan(graph(), { services: ['service:web'], aliases: [], fixtures: [] })
    // e2's newer 429 is STALE and e3's 503 is staging, so e1's 500 answers.
    expect(p.hosts.find((h) => h.host === 'api.pay.test')?.observedErrorStatus).toBe(500)
    expect(p.hosts.find((h) => h.host === 'api.mail.test')?.observedErrorStatus).toBeUndefined()
  })

  it('offers no observed status when several environments and no production one make it ambiguous', () => {
    const g = graph()
    g.forEachEdge((id, a) => {
      if ((a as GraphEdge).env === 'production') g.setEdgeAttribute(id, 'env', 'qa')
    })
    const p = plan(g, { services: ['service:web'], aliases: [], fixtures: [] })
    expect(p.hosts.every((h) => h.observedErrorStatus === undefined)).toBe(true)
  })

  it('adds fixture hosts the graph has not seen, and sends an IP-literal fixture to unservable', () => {
    const p = plan(graph(), {
      services: ['service:web'],
      aliases: ['web', 'db'],
      fixtures: [fx('/x', 200, { host: 'api.new.test' }), fx('/y', 200, { host: '10.0.0.5' })],
    })
    expect(p.hosts.map((h) => h.host)).toEqual(['api.mail.test', 'api.new.test', 'api.pay.test'])
    expect(p.fixtures.map((f) => f.host)).toEqual(['api.new.test'])
    expect(p.unservable).toEqual(['10.0.0.5', '10.0.0.7'])
  })

  it('refuses a fixture for a booted service, naming the host', () => {
    const r = planStub(graph(), { services: ['service:web'], aliases: ['web'], fixtures: [fx('/y', 200, { host: 'WEB' })] })
    expect(r).toEqual({ ok: false, reason: `${STUBS_PATH} has a fixture for web, which a booted service answers` })
  })
})

describe('vendor answer packs in the plan (sandbox-qa.md section 10)', () => {
  const pack: VendorPack = {
    name: 'pay',
    vendor: 'Pay',
    version: 2,
    nodes: ['n8n-nodes-base.pay'],
    fixtures: [
      { host: 'api.pay.test', method: 'GET', path: '/v1/items/{id}', status: 200, body: { from: 'pack' } },
      { host: 'api.unseen.test', method: 'GET', path: '/v1/x', status: 200 },
    ],
  }

  it("keeps a pack's fixtures only for hosts the stub serves, each with the pack's reference", () => {
    const p = plan(graph(), { services: ['service:web'], aliases: [], fixtures: [], packs: [pack] })
    expect(p.packs).toEqual([{ ...pack.fixtures[0], pack: 'pay@2' }])
    expect(p.hosts.map((h) => h.host)).not.toContain('api.unseen.test')
    expect(plan(graph(), { services: ['service:web'], aliases: [], fixtures: [] }).packs).toBeUndefined()
  })

  it("answers from a pack below the repo's fixtures, and with {} when neither matches", () => {
    const packs = [{ ...pack.fixtures[0]!, pack: 'pay@2' }]
    const req = { host: 'api.pay.test', method: 'GET', path: '/v1/items/7' }
    expect(stubAnswer([], req, packs)).toEqual({ status: 200, body: { from: 'pack' }, template: '/v1/items/{id}', pack: 'pay@2' })
    // A repo fixture wins even when it is more general than the pack's.
    expect(stubAnswer([fx('/{a}/{b}/{c}', 202)], req, packs)).toEqual({ status: 202, body: {}, template: '/{a}/{b}/{c}' })
    expect(stubAnswer([], { ...req, method: 'POST' }, packs)).toEqual(STUB_DEFAULT_ANSWER)
  })
})

describe('stubAnswer', () => {
  const fixtures = [fx('/v1/items/{id}', 200, { body: { kind: 'any' } }), fx('/v1/items/special', 404), fx('/v1/send', 202, { method: 'post' })]

  it('answers with the most specific matching fixture', () => {
    expect(stubAnswer(fixtures, { host: 'API.pay.test', method: 'get', path: '/v1/items/special' })).toEqual({ status: 404, body: {}, template: '/v1/items/special' })
    expect(stubAnswer(fixtures, { host: 'api.pay.test', method: 'GET', path: '/v1/items/7' })).toEqual({ status: 200, body: { kind: 'any' }, template: '/v1/items/{id}' })
    expect(stubAnswer(fixtures, { host: 'api.pay.test', method: 'POST', path: '/V1/send' }).status).toBe(202)
  })

  it('answers 200 and {} when nothing matches', () => {
    expect(stubAnswer(fixtures, { host: 'api.pay.test', method: 'DELETE', path: '/v1/items/7' })).toEqual(STUB_DEFAULT_ANSWER)
    expect(stubAnswer(fixtures, { host: 'api.mail.test', method: 'GET', path: '/v1/items/7' })).toEqual(STUB_DEFAULT_ANSWER)
  })
})

describe('tied fixtures are refused when the file is read', () => {
  it('finds a tie only for the same host and method, overlapping templates and equal literal counts', () => {
    expect(hasTiedFixtures([fx('/v1/items/{id}'), fx('/v1/items/special')])).toBe(false)
    expect(hasTiedFixtures([fx('/a/{x}'), fx('/{y}/b')])).toBe(true)
    expect(hasTiedFixtures([fx('/a/{x}'), fx('/{y}/b', 200, { method: 'POST' })])).toBe(false)
    expect(hasTiedFixtures([fx('/a/{x}'), fx('/{y}/b', 200, { host: 'api.mail.test' })])).toBe(false)
  })

  let base: string
  let head: string
  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-stubplan-base-'))
    head = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-stubplan-head-'))
  })
  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true })
    await fs.rm(head, { recursive: true, force: true })
  })

  it('makes the file malformed with a fixed reason', async () => {
    await fs.mkdir(path.join(base, '.neat'), { recursive: true })
    await fs.writeFile(path.join(base, STUBS_PATH), JSON.stringify({ fixtures: [fx('/a/{x}'), fx('/{y}/b')] }))
    expect(await readStubFixtures(base, head)).toEqual({ ok: false, reason: STUBS_TIED_REASON, from: 'base' })
  })
})

describe('overlappingFaults', () => {
  it('pairs faults one request could match: same host, method unnamed or equal, templates unnamed or overlapping', () => {
    const f = (fault: string, extra: Record<string, string> = {}) => ({ host: 'api.mail.test', fault, ...extra }) as never
    expect(overlappingFaults([f('429', { method: 'POST', path: '/v1/send' }), f('500', { method: 'POST', path: '/V1/{op}' })])).toEqual([[0, 1]])
    expect(overlappingFaults([f('429'), f('500', { method: 'GET' })])).toEqual([[0, 1]])
    expect(overlappingFaults([f('429', { method: 'POST' }), f('500', { method: 'GET' })])).toEqual([])
    expect(overlappingFaults([f('429', { path: '/v1/send' }), f('500', { path: '/v1/list' })])).toEqual([])
    expect(overlappingFaults([f('429'), { host: 'api.pay.test', fault: '500' } as never])).toEqual([])
  })
})
