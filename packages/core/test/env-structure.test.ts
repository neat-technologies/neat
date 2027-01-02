import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, Provenance, type GraphEdge, type GraphNode, type Policy, type PolicyViolation } from '@neat.is/types'
import { buildApi } from '../src/api.js'
import { envView } from '../src/env-view.js'
import { eventBus } from '../src/events.js'
import { extractFromDirectory } from '../src/extract.js'
import type { NeatGraph } from '../src/graph.js'
import { handleSpan, resetParentSpanCache } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'
import { evaluateAllPolicies, PolicyViolationsLog } from '../src/policy.js'
import { evaluatePolicySet } from '../src/policy-union.js'
import { runtimeEnvironments } from '../src/runtime-env.js'
import { viewForEnvironment } from '../src/runtime-view.js'

// A part found from live traffic belongs to its service in every environment it is seen in (env-dimension.md
// section 7, #2744). The spans are fixtures/otel-node-named-calls, one real request whose `lib/work.js` calls a
// Postgres database in `listOrders`. The code is changed so that only the traffic knows that file, or that function.

const FIXTURE = path.join(__dirname, 'fixtures', 'otel-node-named-calls')
const SERVICE = 'service:shop'
const FILE = 'file:shop:lib/work.js'
const FUNCTION = 'symbol:shop:lib/work.js#listOrders'

describe('a part found from live traffic', () => {
  let root: string
  let shop: string
  let graph: NeatGraph
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-env-structure-')))
    shop = path.join(root, 'shop')
    await fs.cp(path.join(FIXTURE, 'shop'), shop, { recursive: true })
    await fs.rm(path.join(shop, 'lib', 'work.js'))
    await fs.writeFile(path.join(shop, 'server.js'), "const { Pool } = require('pg')\nmodule.exports = new Pool({ connectionString: process.env.DATABASE_URL })\n")
    await fs.writeFile(path.join(shop, 'package.json'), JSON.stringify({ name: 'shop', version: '1.0.0', dependencies: { pg: '8.23.1' } }))
    graph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    resetParentSpanCache()
  })
  afterEach(() => fs.rm(root, { recursive: true, force: true }))

  const extract = () => extractFromDirectory(graph, root)
  let sent = 0
  /** The captured request again, from `env`, with the database at `host`. */
  async function request(env: string, host = '127.0.0.1', change = (text: string) => text): Promise<void> {
    sent++
    const text = change(await fs.readFile(path.join(FIXTURE, 'healthy.otlp.ndjson'), 'utf8')).replaceAll('__SHOP__', shop).replaceAll('127.0.0.1', host)
    for (const line of text.trim().split('\n')) {
      const body = JSON.parse(line)
      for (const rs of body.resourceSpans) {
        rs.resource.attributes.push({ key: 'deployment.environment.name', value: { stringValue: env } })
        for (const ss of rs.scopeSpans) for (const s of ss.spans) s.traceId = sent.toString(16).padStart(32, '0')
      }
      for (const span of parseOtlpRequest(body)) await handleSpan({ graph, errorsPath: path.join(root, 'errors.ndjson'), scanPath: root }, span)
    }
  }
  async function divergences(query = ''): Promise<{ status: number; body: { env?: string; divergences?: Array<{ target: string; cannotTell?: boolean }> } }> {
    const api = await buildApi({ graph, scanPath: root, errorsPath: path.join(root, 'errors.ndjson') })
    try {
      const res = await api.inject({ method: 'GET', url: `/graph/divergences${query}` })
      return { status: res.statusCode, body: res.json() }
    } finally {
      await api.close()
    }
  }
  const databases = (body: { divergences?: Array<{ target: string; cannotTell?: boolean }> }) =>
    (body.divergences ?? []).filter((d) => d.target.startsWith('database:')).map((d) => `${d.target} ${d.cannotTell === true}`).sort()
  /** What owns what among the links ingest wrote, in both views of `env`. */
  function owned(env: string): string[] {
    const of = (view: NeatGraph) =>
      view.filterEdges((_id, e) => e.type === EdgeType.CONTAINS && e.provenance === Provenance.OBSERVED && e.lastObserved === undefined).map((id) => `${view.source(id)} > ${view.target(id)}`).sort()
    expect(of(viewForEnvironment(graph, env))).toEqual(of(envView(graph, env).graph))
    return of(envView(graph, env).graph)
  }
  const withOtherFunctions = () => fs.writeFile(path.join(shop, 'lib', 'work.js'), 'exports.other = () => 1\n')

  it.each([
    ['a file', async () => {}, FILE],
    ['a function of a file the code has', withOtherFunctions, FUNCTION],
  ])('keeps its service when it is %s, so its calls are counted', async (_what, prepare, part) => {
    await prepare()
    await extract()
    await request('production')
    await request('production', 'replica.example.net')
    expect(graph.hasNode(part)).toBe(true)
    const { status, body } = await divergences()
    expect(status).toBe(200)
    expect(databases(body)).toEqual(['database:postgresql:127.0.0.1 true', 'database:postgresql:replica.example.net true'])
  })

  it('is not an environment of its own', async () => {
    await extract()
    await request('staging')
    expect(runtimeEnvironments(graph)).toEqual(['staging'])
    const { status, body } = await divergences()
    expect({ status, env: body.env }).toEqual({ status: 200, env: 'staging' })
    expect(envView(graph, 'staging')).toEqual({ graph, otherEnvEdges: 0, unlabelledEdges: 0 })
  })

  it('does not come into an environment that has not seen it', async () => {
    await withOtherFunctions()
    await extract()
    await request('staging')
    await request('production', '127.0.0.1', (t) => t.replaceAll('lib/work.js', 'lib/live.js'))
    expect(owned('staging')).toContain(`${FILE} > ${FUNCTION}`)
    expect(owned('staging').join()).not.toContain('lib/live.js')
    expect(owned('production')).toEqual([`${SERVICE} > file:shop:lib/live.js`])
    expect(owned('nowhere')).toEqual([])
  })

  it('stays when only a part inside it is seen', async () => {
    await withOtherFunctions()
    await extract()
    await request('staging')
    await request('production')
    expect(owned('production')).toEqual([`${FILE} > ${FUNCTION}`, `${FILE} > symbol:shop:lib/work.js#rates`, `${SERVICE} > ${FILE}`])
    expect(owned('staging')).toEqual(owned('production'))
  })

  // A violation only production's traffic shows, as main recorded it: with `@production`, because the links counted
  // as a second environment.
  const POLICY = { id: 'calls-stay-inferred', name: 'calls stay inferred', severity: 'error', onViolation: 'alert', rule: { type: 'provenance', edgeType: EdgeType.CONNECTS_TO, targetNodeId: 'database:postgresql:127.0.0.1', requiredProvenance: Provenance.EXTRACTED } } as unknown as Policy
  const now = () => 0
  async function recorded(before: PolicyViolation[], after: PolicyViolation[]): Promise<{ announced: string[]; lines: number }> {
    const file = path.join(root, 'policy-violations.ndjson')
    await fs.writeFile(file, before.map((v) => JSON.stringify(v) + '\n').join(''))
    const announced: string[] = []
    const hear = (e: { type: string; payload: { violation: PolicyViolation } }) => {
      if (e.type === 'policy-violation') announced.push(e.payload.violation.id)
    }
    eventBus.on('event', hear)
    try {
      const log = new PolicyViolationsLog(file, 'shop')
      for (const v of after) await log.append(v)
      return { announced, lines: (await log.readAll()).length }
    } finally {
      eventBus.off('event', hear)
    }
  }
  const renamed = (v: PolicyViolation, repo = ''): PolicyViolation => ({ ...v, id: `${v.id.slice(0, v.id.length - repo.length)}@production${repo}` })

  it('leaves a known policy violation known, under either of its ids', async () => {
    await extract()
    await request('production')
    const current = evaluateAllPolicies(graph, [POLICY], { now })
    expect(current.length).toBeGreaterThan(0)
    expect(current.every((v) => v.env === 'production' && !v.id.endsWith('@production'))).toBe(true)
    expect(await recorded(current.map((v) => renamed(v)), current)).toEqual({ announced: [], lines: current.length })
    // A project that starts sending another environment gets the longer ids back.
    expect(await recorded(current, current.map((v) => renamed(v)))).toEqual({ announced: [], lines: current.length })
    // With each repo's own rule.
    const repo = { repo: 'acme/shop', policies: [POLICY], specs: new Map(), qualified: new Set([POLICY.id]) }
    const named = evaluatePolicySet(graph, { policies: [POLICY], units: [repo] } as never, { now })
    expect(named.every((v) => v.id.endsWith('#acme/shop'))).toBe(true)
    expect(await recorded(named.map((v) => renamed(v, '#acme/shop')), named)).toEqual({ announced: [], lines: named.length })
  })

  it('announces the same violation in another environment', async () => {
    await extract()
    await request('production')
    const before = evaluateAllPolicies(graph, [POLICY], { now }).map((v) => renamed(v))
    await request('staging')
    const staging = evaluateAllPolicies(graph, [POLICY], { now }, { env: 'staging' })
    expect(staging.length).toBeGreaterThan(0)
    expect((await recorded(before, staging)).announced).toEqual(staging.map((v) => v.id))
  })
})
