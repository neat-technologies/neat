import { describe, expect, it } from 'vitest'
import { EdgeType, NodeType, Provenance } from '@neat.is/types'
import { HttpError, ProjectNotFoundError, type HttpClient } from '../src/client.js'
import {
  checkPolicies,
  expandNode,
  getBlastRadius,
  getDependencies,
  getDivergences,
  getGraphDiff,
  getIncidentCard,
  getIncidentHistory,
  getObservedDependencies,
  getRecentStaleEdges,
  getRootCause,
  investigate,
  relate,
  neatApplyExtension,
  neatDescribeProjectInstrumentation,
  neatDryRunExtension,
  neatListUninstrumented,
  neatLookupInstrumentation,
  neatRollbackExtension,
  semanticSearch,
  sessionIncidentLead,
} from '../src/tools.js'

interface Capture {
  paths: string[]
}

// Decoded lookup so test keys can read like '/incidents/database:payments-db'
// instead of '/incidents/database%3Apayments-db'. Capture records the raw,
// pre-decode path so tests can assert on actual encoding.
function decodePath(p: string): string {
  const [base, ...rest] = p.split('?')
  return decodeURIComponent(base) + (rest.length ? '?' + rest.join('?') : '')
}

function clientFor(map: Record<string, unknown>, capture: Capture = { paths: [] }): {
  client: HttpClient
  capture: Capture
} {
  return {
    capture,
    client: {
      async get<T>(path: string): Promise<T> {
        capture.paths.push(path)
        const decoded = decodePath(path)
        if (decoded in map) return map[decoded] as T
        if (path in map) return map[path] as T
        throw new HttpError(404, `404 on ${path}`)
      },
    },
  }
}

function errorClient(err: Error): HttpClient {
  return {
    async get<T>(): Promise<T> {
      throw err
    },
  }
}

// A client whose POST rejects — the transport-error stub for the wrappers that
// go through HttpClient.post (check_policies dry-run, apply, dry-run, rollback).
// GET also rejects so it doubles for any path.
function postErrorClient(err: Error): HttpClient {
  return {
    async get<T>(): Promise<T> {
      throw err
    },
    async post<T>(): Promise<T> {
      throw err
    },
  }
}

interface PostCapture {
  // Each POST records its path and the body it was handed so tests can assert
  // both routing and the JSON the wrapper forwarded.
  calls: { path: string; body: unknown }[]
}

// Like clientFor but also wires a POST handler. check_policies' dry-run and the
// three operative extend wrappers (apply / dry-run / rollback) go through
// HttpClient.post; the GET-only stub above can't exercise them.
function postClientFor(
  getMap: Record<string, unknown>,
  postMap: Record<string, unknown>,
  capture: PostCapture = { calls: [] },
): { client: HttpClient; capture: PostCapture; getCapture: Capture } {
  const getCapture: Capture = { paths: [] }
  return {
    capture,
    getCapture,
    client: {
      async get<T>(path: string): Promise<T> {
        getCapture.paths.push(path)
        const decoded = decodePath(path)
        if (decoded in getMap) return getMap[decoded] as T
        if (path in getMap) return getMap[path] as T
        throw new HttpError(404, `404 on GET ${path}`)
      },
      async post<T>(path: string, body: unknown): Promise<T> {
        capture.calls.push({ path, body })
        const decoded = decodePath(path)
        if (decoded in postMap) return postMap[decoded] as T
        if (path in postMap) return postMap[path] as T
        throw new HttpError(404, `404 on POST ${path}`)
      },
    },
  }
}

describe('getRootCause', () => {
  it('formats RootCauseResult as natural language with arrow path', async () => {
    const { client, capture } = clientFor({
      '/graph/root-cause/database:payments-db': {
        rootCauseNode: 'service:service-b',
        rootCauseReason:
          'PostgreSQL 14+ requires scram-sha-256; pg < 8.0.0 only speaks md5.',
        traversalPath: ['database:payments-db', 'service:service-b', 'service:service-a'],
        edgeProvenances: [Provenance.OBSERVED, Provenance.OBSERVED],
        confidence: 1,
        fixRecommendation: 'Upgrade service-b pg driver to >= 8.0.0',
      },
    })
    const res = await getRootCause(client, { errorNode: 'database:payments-db' })
    expect(res.isError).toBeFalsy()
    const text = res.content[0].text
    // Three-part response per ADR-039: summary + block + footer.
    expect(text).toContain('Root cause for database:payments-db is service:service-b')
    expect(text).toContain('database:payments-db ← service:service-b ← service:service-a')
    expect(text).toContain('OBSERVED, OBSERVED')
    expect(text).toContain('Recommended fix: Upgrade service-b pg driver to >= 8.0.0')
    // Footer: confidence as decimal, provenance unique values.
    expect(text).toMatch(/confidence: 1\.00 · provenance: OBSERVED/)
    expect(capture.paths).toEqual(['/graph/root-cause/database%3Apayments-db'])
  })

  it('threads errorId through as a query parameter', async () => {
    const { client, capture } = clientFor({
      '/graph/root-cause/database:payments-db?errorId=trace-1%3Aspan-b': {
        rootCauseNode: 'service:service-b',
        rootCauseReason: 'reason',
        traversalPath: ['database:payments-db', 'service:service-b'],
        edgeProvenances: [Provenance.EXTRACTED],
        confidence: 0.5,
      },
    })
    await getRootCause(client, { errorNode: 'database:payments-db', errorId: 'trace-1:span-b' })
    expect(capture.paths[0]).toBe(
      '/graph/root-cause/database%3Apayments-db?errorId=trace-1%3Aspan-b',
    )
  })

  it('returns a friendly message on 404', async () => {
    const { client } = clientFor({})
    const res = await getRootCause(client, { errorNode: 'database:nope' })
    expect(res.isError).toBeFalsy()
    expect(res.content[0].text).toContain('No root cause found')
  })

  it('reports a non-404 error as isError', async () => {
    const res = await getRootCause(errorClient(new Error('connect ECONNREFUSED')), {
      errorNode: 'database:payments-db',
    })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('ECONNREFUSED')
  })

  it('surfaces a project-not-found 404 as an error, not a confident empty (#884)', async () => {
    const res = await getRootCause(
      errorClient(new ProjectNotFoundError('EdgeCase', 'GET /projects/EdgeCase/graph/root-cause/x')),
      { errorNode: 'file:EdgeCase:src/x.ts' },
    )
    // The core doesn't serve this project — this must NOT read as "no root cause
    // found" (a confident answer about a codebase the core isn't even serving).
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('does not serve project "EdgeCase"')
    expect(res.content[0].text).not.toContain('No root cause found')
  })
})

describe('getBlastRadius', () => {
  it('lists affected nodes sorted by distance with provenance tags', async () => {
    const { client } = clientFor({
      '/graph/blast-radius/service:service-a': {
        origin: 'service:service-a',
        totalAffected: 2,
        affectedNodes: [
          {
            nodeId: 'database:payments-db',
            distance: 2,
            edgeProvenance: Provenance.OBSERVED,
          },
          {
            nodeId: 'service:service-b',
            distance: 1,
            edgeProvenance: Provenance.OBSERVED,
          },
        ],
      },
    })
    const res = await getBlastRadius(client, { nodeId: 'service:service-a' })
    const text = res.content[0].text
    expect(text).toContain('Blast radius for service:service-a: 2 dependent nodes would break')
    // service-b at distance 1 should appear before payments-db at distance 2
    const lines = text.split('\n')
    const bIdx = lines.findIndex((l) => l.includes('service:service-b'))
    const dbIdx = lines.findIndex((l) => l.includes('database:payments-db'))
    expect(bIdx).toBeGreaterThan(0)
    expect(dbIdx).toBeGreaterThan(bIdx)
    expect(text).toMatch(/provenance: OBSERVED/)
  })

  it('flags STALE edges explicitly', async () => {
    const { client } = clientFor({
      '/graph/blast-radius/service:service-a': {
        origin: 'service:service-a',
        totalAffected: 1,
        affectedNodes: [
          {
            nodeId: 'service:service-b',
            distance: 1,
            edgeProvenance: Provenance.STALE,
          },
        ],
      },
    })
    const res = await getBlastRadius(client, { nodeId: 'service:service-a' })
    expect(res.content[0].text).toContain('[STALE')
  })

  it('handles a node with no dependents', async () => {
    const { client } = clientFor({
      '/graph/blast-radius/database:payments-db': {
        origin: 'database:payments-db',
        totalAffected: 0,
        affectedNodes: [],
      },
    })
    const res = await getBlastRadius(client, { nodeId: 'database:payments-db' })
    expect(res.content[0].text).toContain('no dependents')
  })

  it('passes depth as a query parameter', async () => {
    const { client, capture } = clientFor({
      '/graph/blast-radius/service:service-a?depth=1': {
        origin: 'service:service-a',
        totalAffected: 0,
        affectedNodes: [],
      },
    })
    await getBlastRadius(client, { nodeId: 'service:service-a', depth: 1 })
    expect(capture.paths[0]).toBe('/graph/blast-radius/service%3Aservice-a?depth=1')
  })

  it('surfaces file-grained nodes in the formatted output (#392)', async () => {
    // A file-first graph returns file node ids in affectedNodes; the formatter
    // is node-type agnostic and must surface them verbatim.
    const { client } = clientFor({
      '/graph/blast-radius/service:service-a': {
        origin: 'service:service-a',
        totalAffected: 2,
        affectedNodes: [
          { nodeId: 'file:service-a:index.js', distance: 1, edgeProvenance: Provenance.EXTRACTED },
          { nodeId: 'service:service-b', distance: 2, edgeProvenance: Provenance.EXTRACTED },
        ],
      },
    })
    const res = await getBlastRadius(client, { nodeId: 'service:service-a' })
    expect(res.content[0].text).toContain('file:service-a:index.js')
  })
})

describe('getDependencies', () => {
  it('returns transitive dependencies grouped by distance with best provenance per pair (#144)', async () => {
    const { client } = clientFor({
      '/graph/dependencies/service:service-a?depth=3': {
        origin: 'service:service-a',
        depth: 3,
        total: 2,
        dependencies: [
          {
            nodeId: 'service:service-b',
            distance: 1,
            edgeType: EdgeType.CALLS,
            provenance: Provenance.OBSERVED,
          },
          {
            nodeId: 'database:payments-db',
            distance: 2,
            edgeType: EdgeType.CONNECTS_TO,
            provenance: Provenance.EXTRACTED,
          },
        ],
      },
    })
    const res = await getDependencies(client, { nodeId: 'service:service-a' })
    const text = res.content[0].text
    expect(text).toContain('service:service-a has 2 dependencies reachable to depth 3 (1 direct)')
    expect(text).toContain('Direct (distance 1):')
    expect(text).toContain('service:service-b — CALLS (OBSERVED)')
    expect(text).toContain('Distance 2:')
    expect(text).toContain('database:payments-db — CONNECTS_TO (EXTRACTED)')
    expect(text).toMatch(/provenance: OBSERVED, EXTRACTED|provenance: EXTRACTED, OBSERVED/)
  })

  it('returns a friendly message when there are no dependencies', async () => {
    const { client } = clientFor({
      '/graph/dependencies/database:payments-db?depth=3': {
        origin: 'database:payments-db',
        depth: 3,
        total: 0,
        dependencies: [],
      },
    })
    const res = await getDependencies(client, { nodeId: 'database:payments-db' })
    expect(res.content[0].text).toContain('no dependencies')
  })

  it('depth=1 returns direct dependencies only', async () => {
    const { client, capture } = clientFor({
      '/graph/dependencies/service:service-a?depth=1': {
        origin: 'service:service-a',
        depth: 1,
        total: 1,
        dependencies: [
          {
            nodeId: 'service:service-b',
            distance: 1,
            edgeType: EdgeType.CALLS,
            provenance: Provenance.OBSERVED,
          },
        ],
      },
    })
    const res = await getDependencies(client, { nodeId: 'service:service-a', depth: 1 })
    expect(capture.paths[0]).toBe('/graph/dependencies/service%3Aservice-a?depth=1')
    expect(res.content[0].text).toContain('service:service-a has 1 direct dependency')
  })
})

describe('getObservedDependencies', () => {
  it('reads /graph/observed-dependencies and reports the runtime deps', async () => {
    const { client, capture } = clientFor({
      '/graph/observed-dependencies/service:service-a': {
        origin: 'service:service-a',
        dependencies: [
          {
            id: 'CALLS:OBSERVED:file:service-a:src/pay.ts->service:service-b',
            source: 'file:service-a:src/pay.ts',
            target: 'service:service-b',
            type: EdgeType.CALLS,
            provenance: Provenance.OBSERVED,
            confidence: 1,
            callCount: 11,
            lastObserved: '2026-05-01T15:51:11.967Z',
          },
        ],
        observed: true,
        inboundObservedCount: 0,
        hasExtractedOutbound: true,
      },
    })
    const res = await getObservedDependencies(client, { nodeId: 'service:service-a' })
    const text = res.content[0].text
    expect(capture.paths[0]).toBe('/graph/observed-dependencies/service%3Aservice-a')
    expect(text).toContain('service:service-a has 1 runtime dependency confirmed by OTel')
    expect(text).toContain('service:service-b')
    // The originating file is named so a service answer stays file-first.
    expect(text).toContain('via file:service-a:src/pay.ts')
    expect(text).toContain('lastObserved=2026-05-01T15:51:11.967Z')
    expect(text).toMatch(/provenance: OBSERVED/)
  })

  it('does not strip signal.lastError — the exemplar rides to the surface (ADR-236)', async () => {
    const { client } = clientFor({
      '/graph/observed-dependencies/service:service-a': {
        origin: 'service:service-a',
        dependencies: [
          {
            id: 'CALLS:OBSERVED:file:service-a:src/pay.ts->service:service-b',
            source: 'file:service-a:src/pay.ts',
            target: 'service:service-b',
            type: EdgeType.CALLS,
            provenance: Provenance.OBSERVED,
            confidence: 0.8,
            callCount: 50,
            lastObserved: '2026-05-01T15:51:11.967Z',
            signal: {
              spanCount: 50,
              errorCount: 12,
              lastError: {
                exceptionType: 'DeadlineExceeded',
                message: 'context deadline exceeded',
                at: '2026-05-01T15:51:11.967Z',
              },
            },
          },
        ],
        observed: true,
        inboundObservedCount: 0,
        hasExtractedOutbound: true,
      },
    })
    const res = await getObservedDependencies(client, { nodeId: 'service:service-a' })
    const text = res.content[0].text
    // errorCount alone would read "errors=12" and drop WHAT failed; the
    // exemplar names it. The guard: the field is not stripped on the way out.
    expect(text).toContain('errors=12')
    expect(text).toContain('lastError=DeadlineExceeded')
  })

  it('surfaces per-edge latency p50/p95 (ADR-190)', async () => {
    const { client } = clientFor({
      '/graph/observed-dependencies/service:service-a': {
        origin: 'service:service-a',
        dependencies: [
          {
            id: 'CALLS:OBSERVED:file:service-a:src/pay.ts->service:service-b',
            source: 'file:service-a:src/pay.ts',
            target: 'service:service-b',
            type: EdgeType.CALLS,
            provenance: Provenance.OBSERVED,
            confidence: 0.9,
            callCount: 50,
            signal: { spanCount: 50, errorCount: 0, latencyMs: { p50: 12, p95: 340 } },
          },
        ],
        observed: true,
        inboundObservedCount: 0,
        hasExtractedOutbound: true,
      },
    })
    const text = (await getObservedDependencies(client, { nodeId: 'service:service-a' })).content[0].text
    expect(text).toContain('latency=p50 12ms/p95 340ms')
  })

  it('keeps a message-only lastError on one bounded line', async () => {
    const message = 'connect failed\n    at Socket.<anonymous> (net.js:1:1)\n' + 'x'.repeat(400)
    const { client } = clientFor({
      '/graph/observed-dependencies/service:service-a': {
        origin: 'service:service-a',
        dependencies: [
          {
            id: 'CALLS:OBSERVED:service:service-a->service:service-b',
            source: 'service:service-a',
            target: 'service:service-b',
            type: EdgeType.CALLS,
            provenance: Provenance.OBSERVED,
            confidence: 0.8,
            lastObserved: '2026-05-01T15:51:11.967Z',
            signal: { spanCount: 5, errorCount: 5, lastError: { message } },
          },
        ],
        observed: true,
        inboundObservedCount: 0,
        hasExtractedOutbound: true,
      },
    })
    const text = (await getObservedDependencies(client, { nodeId: 'service:service-a' })).content[0].text
    const line = text.split('\n').find((l) => l.includes('lastError='))!
    const label = line.slice(line.indexOf('lastError=') + 'lastError='.length).split(/[,)\]]/)[0]!
    expect(label.startsWith('connect failed at Socket.<anonymous>')).toBe(true)
    expect(label.length).toBeLessThanOrEqual(80)
    expect(text).not.toContain('x'.repeat(100))
  })

  it('explains the OTel-down case when only EXTRACTED edges exist', async () => {
    const { client } = clientFor({
      '/graph/observed-dependencies/service:service-a': {
        origin: 'service:service-a',
        dependencies: [],
        observed: false,
        inboundObservedCount: 0,
        hasExtractedOutbound: true,
      },
    })
    const res = await getObservedDependencies(client, { nodeId: 'service:service-a' })
    expect(res.content[0].text).toContain('OTel running')
  })

  it('calls a pure receiver a pure receiver, not an OTel-down case', async () => {
    const { client } = clientFor({
      '/graph/observed-dependencies/service:ledger': {
        origin: 'service:ledger',
        dependencies: [],
        observed: true,
        inboundObservedCount: 3,
        hasExtractedOutbound: false,
      },
    })
    const res = await getObservedDependencies(client, { nodeId: 'service:ledger' })
    const text = res.content[0].text
    expect(text).toContain('pure receiver')
    expect(text).toContain('3 inbound call paths')
    expect(text).not.toContain('OTel running')
  })
})

describe('getIncidentHistory', () => {
  it('returns events newest first with trace and span ids', async () => {
    const { client } = clientFor({
      '/incidents/database:payments-db?limit=20': {
        count: 2,
        total: 2,
        // The route answers newest first (api.ts, incidentHistoryHandler).
        events: [
          {
            id: 'trace-2:span-2',
            timestamp: '2026-05-01T15:30:00.000Z',
            service: 'service-b',
            traceId: 'trace-2',
            spanId: 'span-2',
            errorMessage: 'SCRAM-SERVER-FIRST-MESSAGE',
            affectedNode: 'database:payments-db',
          },
          {
            id: 'trace-1:span-1',
            timestamp: '2026-05-01T15:00:00.000Z',
            service: 'service-b',
            traceId: 'trace-1',
            spanId: 'span-1',
            errorMessage: 'older',
            affectedNode: 'database:payments-db',
          },
        ],
      },
    })
    const res = await getIncidentHistory(client, { nodeId: 'database:payments-db' })
    const text = res.content[0].text
    expect(text).toContain('database:payments-db has 2 recorded incidents')
    expect(text).toContain('showing the 2 most recent')
    const newerIdx = text.indexOf('SCRAM')
    const olderIdx = text.indexOf('older')
    expect(newerIdx).toBeGreaterThan(0)
    expect(newerIdx).toBeLessThan(olderIdx)
    expect(text).toContain('trace=trace-2 span=span-2')
  })

  it('surfaces exceptionType and the fused deploy context, in parity with `neat incidents` (ADR-237/240/241)', async () => {
    const { client } = clientFor({
      '/incidents/service:recommendation?limit=20': {
        count: 1,
        total: 1,
        events: [
          {
            id: 'trace-9:span-9',
            timestamp: '2026-05-01T16:00:00.000Z',
            service: 'recommendation',
            traceId: 'trace-9',
            spanId: 'span-9',
            errorMessage: 'ServiceUnavailable: could not reach neo4j',
            exceptionType: 'ServiceUnavailable',
            affectedNode: 'service:recommendation',
          },
        ],
      },
      // The context lives on the workload node (ADR-243), not the incident.
      '/graph/node/service:recommendation': {
        node: {
          id: 'service:recommendation',
          observedDeployContext: {
            incidentId: 'trace-9:span-9',
            observedAt: '2026-05-01T16:00:00.000Z',
            fault: 'crash-loop',
            containerEnv: ['NEO4J_PRODUCT_DATABASE_ENDPOINT=master-neo4j-productdb:7979'],
          },
        },
      },
    })
    const text = (await getIncidentHistory(client, { nodeId: 'service:recommendation' })).content[0].text
    expect(text).toContain('exception: ServiceUnavailable')
    expect(text).toContain('deploy: crash-loop')
    expect(text).toContain('NEO4J_PRODUCT_DATABASE_ENDPOINT=master-neo4j-productdb:7979')
  })

  it('honours limit', async () => {
    const events = Array.from({ length: 5 }, (_, i) => ({
      id: `t:${i}`,
      timestamp: `2026-05-01T15:0${i}:00.000Z`,
      service: 's',
      traceId: `trace-${i}`,
      spanId: `span-${i}`,
      errorMessage: `e${i}`,
      affectedNode: 'database:payments-db',
    }))
    const { client } = clientFor({
      '/incidents/database:payments-db?limit=2': { count: 5, total: 5, events },
    })
    const res = await getIncidentHistory(client, { nodeId: 'database:payments-db', limit: 2 })
    expect(res.content[0].text).toContain('has 5 recorded incidents')
    expect(res.content[0].text).toContain('showing the 2 most recent')
  })

  it('keeps the route order, so limit 5 lists the five newest, newest first (#1976)', async () => {
    // What the route returns for ?limit=5 out of nine: the five newest, newest first.
    const events = [8, 7, 6, 5, 4].map((i) => ({
      id: `t:${i}`,
      timestamp: `2026-05-01T15:0${i}:00.000Z`,
      service: 's',
      traceId: `trace-${i}`,
      spanId: `span-${i}`,
      errorMessage: `e${i}`,
      affectedNode: 'service:s',
    }))
    const { client, capture } = clientFor({
      '/incidents/service:s?limit=5': { count: 5, total: 9, events, omitted: 4 },
    })
    const text = (await getIncidentHistory(client, { nodeId: 'service:s', limit: 5 })).content[0].text
    expect(capture.paths).toContain('/incidents/service%3As?limit=5')
    expect(text).toContain('has 9 recorded incidents; showing the 5 most recent')
    const order = ['e8', 'e7', 'e6', 'e5', 'e4'].map((m) => text.indexOf(`: ${m}`))
    expect(order.every((at) => at > 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })

  it('returns a friendly message for an empty list', async () => {
    const { client } = clientFor({
      '/incidents/service:service-a?limit=20': { count: 0, total: 0, events: [] },
    })
    const res = await getIncidentHistory(client, { nodeId: 'service:service-a' })
    expect(res.content[0].text).toContain('No incidents recorded')
  })
})

describe('semanticSearch', () => {
  it('formats matches with id, type, and name', async () => {
    const { client } = clientFor({
      '/search?q=service-b': {
        query: 'service-b',
        matches: [
          {
            id: 'service:service-b',
            type: NodeType.ServiceNode,
            name: 'service-b',
            language: 'javascript',
          },
        ],
      },
    })
    const res = await semanticSearch(client, { query: 'service-b' })
    expect(res.content[0].text).toContain('service:service-b (ServiceNode) — service-b')
  })

  it('returns a friendly message when there are no matches', async () => {
    const { client } = clientFor({
      '/search?q=nothing': { query: 'nothing', matches: [] },
    })
    const res = await semanticSearch(client, { query: 'nothing' })
    expect(res.content[0].text).toContain('No matches')
  })
})

describe('getGraphDiff', () => {
  const baseExportedAt = '2026-04-25T10:00:00.000Z'
  const currentExportedAt = '2026-05-02T10:00:00.000Z'

  it('formats added/removed/changed sections', async () => {
    const { client, capture } = clientFor({
      '/graph/diff?against=.%2Fsnapshots%2Flast-week.json': {
        base: { exportedAt: baseExportedAt },
        current: { exportedAt: currentExportedAt },
        added: {
          nodes: [
            {
              id: 'service:checkout',
              type: NodeType.ServiceNode,
              name: 'checkout',
              language: 'javascript',
            },
          ],
          edges: [
            {
              id: 'CALLS:OBSERVED:service:service-a->service:checkout',
              source: 'service:service-a',
              target: 'service:checkout',
              type: EdgeType.CALLS,
              provenance: Provenance.OBSERVED,
            },
          ],
        },
        removed: { nodes: [], edges: [] },
        changed: {
          nodes: [],
          edges: [
            {
              id: 'CONNECTS_TO:OBSERVED:service:service-b->database:payments-db',
              before: {
                id: 'CONNECTS_TO:OBSERVED:service:service-b->database:payments-db',
                source: 'service:service-b',
                target: 'database:payments-db',
                type: EdgeType.CONNECTS_TO,
                provenance: Provenance.OBSERVED,
                callCount: 12,
              },
              after: {
                id: 'CONNECTS_TO:OBSERVED:service:service-b->database:payments-db',
                source: 'service:service-b',
                target: 'database:payments-db',
                type: EdgeType.CONNECTS_TO,
                provenance: Provenance.STALE,
                callCount: 12,
                confidence: 0.3,
              },
            },
          ],
        },
      },
    })
    const res = await getGraphDiff(client, { againstSnapshot: './snapshots/last-week.json' })
    expect(res.isError).toBeFalsy()
    const out = res.content[0].text
    expect(out).toContain('Diff against ./snapshots/last-week.json')
    expect(out).toContain(`base exportedAt:    ${baseExportedAt}`)
    expect(out).toContain(`current exportedAt: ${currentExportedAt}`)
    expect(out).toContain('+ node service:checkout')
    expect(out).toContain('+ edge CALLS:OBSERVED:service:service-a->service:checkout')
    expect(out).toContain(
      '~ edge CONNECTS_TO:OBSERVED:service:service-b->database:payments-db — provenance OBSERVED → STALE',
    )
    expect(capture.paths).toEqual([
      '/graph/diff?against=.%2Fsnapshots%2Flast-week.json',
    ])
  })

  it('reports an empty diff with both timestamps', async () => {
    const { client } = clientFor({
      '/graph/diff?against=.%2Fsame.json': {
        base: { exportedAt: baseExportedAt },
        current: { exportedAt: currentExportedAt },
        added: { nodes: [], edges: [] },
        removed: { nodes: [], edges: [] },
        changed: { nodes: [], edges: [] },
      },
    })
    const res = await getGraphDiff(client, { againstSnapshot: './same.json' })
    expect(res.content[0].text).toContain('No differences')
    expect(res.content[0].text).toContain(baseExportedAt)
  })

  it('surfaces a friendly error when the snapshot cannot be loaded', async () => {
    const client: HttpClient = {
      async get<T>(): Promise<T> {
        throw new HttpError(400, '400 on /graph/diff?against=oops')
      },
    }
    const res = await getGraphDiff(client, { againstSnapshot: 'oops' })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('Could not load snapshot oops')
  })
})

describe('getRecentStaleEdges', () => {
  it('formats a list of stale-edge transitions newest-first', async () => {
    const { client, capture } = clientFor({
      '/stale-events': {
        count: 2,
        total: 2,
        events: [
          {
            edgeId: 'CONNECTS_TO:OBSERVED:service:b->database:c',
            source: 'service:b',
            target: 'database:c',
            edgeType: 'CONNECTS_TO',
            thresholdMs: 14400000,
            ageMs: 15000000,
            lastObserved: '2026-05-02T07:00:00.000Z',
            transitionedAt: '2026-05-02T11:10:00.000Z',
          },
          {
            edgeId: 'CALLS:OBSERVED:service:a->service:b',
            source: 'service:a',
            target: 'service:b',
            edgeType: 'CALLS',
            thresholdMs: 3600000,
            ageMs: 5400000,
            lastObserved: '2026-05-02T10:00:00.000Z',
            transitionedAt: '2026-05-02T11:30:00.000Z',
          },
        ],
      },
    })
    const res = await getRecentStaleEdges(client, {})
    const out = res.content[0].text
    expect(out).toContain('2 stale-edge transitions recorded')
    expect(out).toContain('service:b -[CONNECTS_TO]-> database:c')
    expect(out).toContain('service:a -[CALLS]-> service:b')
    expect(out).toMatch(/provenance: STALE/)
    expect(capture.paths[0]).toBe('/stale-events')
  })

  it('returns a friendly empty message', async () => {
    const { client } = clientFor({
      '/stale-events': { count: 0, total: 0, events: [] },
    })
    const res = await getRecentStaleEdges(client, {})
    expect(res.content[0].text).toContain('No stale-edge transitions')
  })

  it('passes edgeType + limit query params', async () => {
    const { client, capture } = clientFor({
      '/stale-events?limit=10&edgeType=CALLS': { count: 0, total: 0, events: [] },
    })
    await getRecentStaleEdges(client, { limit: 10, edgeType: 'CALLS' })
    expect(capture.paths[0]).toContain('limit=10')
    expect(capture.paths[0]).toContain('edgeType=CALLS')
  })
})

describe('project routing', () => {
  it('threads project through every tool URL when set', async () => {
    const { client, capture } = clientFor({
      '/projects/alpha/graph/root-cause/database:payments-db': {
        rootCauseNode: 'service:service-b',
        rootCauseReason: 'reason',
        traversalPath: ['database:payments-db', 'service:service-b'],
        edgeProvenances: [Provenance.OBSERVED],
        confidence: 0.9,
      },
      '/projects/alpha/graph/blast-radius/service:a': {
        origin: 'service:a',
        totalAffected: 0,
        affectedNodes: [],
      },
      '/projects/alpha/graph/observed-dependencies/service:a': {
        origin: 'service:a',
        dependencies: [],
        observed: false,
        inboundObservedCount: 0,
        hasExtractedOutbound: false,
      },
      '/projects/alpha/graph/dependencies/service:a?depth=3': {
        origin: 'service:a',
        depth: 3,
        total: 0,
        dependencies: [],
      },
      '/projects/alpha/incidents/service:a?limit=20': { count: 0, total: 0, events: [] },
      '/projects/alpha/search?q=foo': { query: 'foo', provider: 'substring', matches: [] },
      '/projects/alpha/graph/diff?against=snap.json': {
        base: { exportedAt: '2026-01-01' },
        current: { exportedAt: '2026-02-01' },
        added: { nodes: [], edges: [] },
        removed: { nodes: [], edges: [] },
        changed: { nodes: [], edges: [] },
      },
      '/projects/alpha/stale-events': { count: 0, total: 0, events: [] },
    })

    await getRootCause(client, { errorNode: 'database:payments-db', project: 'alpha' })
    await getBlastRadius(client, { nodeId: 'service:a', project: 'alpha' })
    await getDependencies(client, { nodeId: 'service:a', project: 'alpha' })
    await getObservedDependencies(client, { nodeId: 'service:a', project: 'alpha' })
    await getIncidentHistory(client, { nodeId: 'service:a', project: 'alpha' })
    await semanticSearch(client, { query: 'foo', project: 'alpha' })
    await getGraphDiff(client, { againstSnapshot: 'snap.json', project: 'alpha' })
    await getRecentStaleEdges(client, { project: 'alpha' })

    for (const p of capture.paths) {
      expect(p.startsWith('/projects/alpha/')).toBe(true)
    }
  })

  it('falls back to legacy unprefixed URLs when project is omitted', async () => {
    const { client, capture } = clientFor({
      '/graph/root-cause/database:payments-db': {
        rootCauseNode: 'service:b',
        rootCauseReason: 'r',
        traversalPath: ['database:payments-db'],
        edgeProvenances: [],
        confidence: 1,
      },
    })
    await getRootCause(client, { errorNode: 'database:payments-db' })
    expect(capture.paths[0]).toBe('/graph/root-cause/database%3Apayments-db')
  })
})

describe('checkPolicies', () => {
  // A representative violation. The fields the formatter actually reads are
  // severity, onViolation, policyName, message, and the subject's nodeId.
  function violation(over: Partial<Record<string, unknown>> = {}): unknown {
    return {
      id: 'no-frontier-calls:service:checkout',
      policyId: 'no-frontier-calls',
      policyName: 'No FRONTIER calls into prod',
      severity: 'high',
      onViolation: 'block',
      ruleType: 'provenance',
      subject: { nodeId: 'service:checkout' },
      message: 'service:checkout has an unresolved FRONTIER dependency',
      observedAt: '2026-05-02T11:00:00.000Z',
      ...over,
    }
  }

  it('reads current violations from GET /policies/violations and formats them', async () => {
    const { client, getCapture } = postClientFor(
      { '/policies/violations': { violations: [violation()] } },
      {},
    )
    const res = await checkPolicies(client, {})
    expect(res.isError).toBeFalsy()
    const text = res.content[0].text
    expect(text).toContain('1 policy violation on the graph now')
    expect(text).toContain('1 of which block')
    expect(text).toContain('[high/block] No FRONTIER calls into prod')
    expect(text).toContain('service:checkout')
    // Confirmed (non-hypothetical) violations report confidence 1.00.
    expect(text).toMatch(/confidence: 1\.00 · provenance: high/)
    expect(getCapture.paths[0]).toBe('/policies/violations')
  })

  it('narrows to a single policy via the scope.policyId query param', async () => {
    const { client, getCapture } = postClientFor(
      { '/policies/violations?policyId=no-frontier-calls': { violations: [] } },
      {},
    )
    const res = await checkPolicies(client, { scope: { policyId: 'no-frontier-calls' } })
    expect(getCapture.paths[0]).toBe('/policies/violations?policyId=no-frontier-calls')
    expect(res.content[0].text).toContain('No current policy violations')
  })

  // ADR-297: the state read is the live graph's violations, with a line per policy.
  function statusRow(over: Partial<Record<string, unknown>> = {}): unknown {
    return {
      policyId: 'no-frontier-calls',
      name: 'No FRONTIER calls into prod',
      ruleType: 'provenance',
      onViolation: 'block',
      source: 'policy.json',
      status: 'pass',
      violations: 0,
      evaluatedAt: '2026-12-14T10:00:00.000Z',
      ...over,
    }
  }

  it('says a clean graph is clean across its policies, with a status line per policy', async () => {
    const { client, getCapture } = postClientFor(
      {
        '/policies/violations': { violations: [] },
        '/policies/status': {
          evaluatedAt: '2026-12-14T10:00:00.000Z',
          policies: [statusRow({ proof: 'proven' }), statusRow({ policyId: 'owners', ruleType: 'ownership', onViolation: 'alert' })],
        },
      },
      {},
    )
    const res = await checkPolicies(client, {})
    const text = res.content[0].text
    expect(res.isError).toBeFalsy()
    expect(text).toContain('No current policy violations across 2 policies.')
    expect(text).toContain('no-frontier-calls [provenance/block]: pass, last gate: proven')
    expect(text).toContain('owners [ownership/alert]: pass')
    expect(text).not.toContain('recorded')
    expect(getCapture.paths).toEqual(['/policies/violations', '/policies/status'])
  })

  it('lists each failing policy with its count beside the violations', async () => {
    const { client } = postClientFor(
      {
        '/policies/violations': { violations: [violation()] },
        '/policies/status': { evaluatedAt: '2026-12-14T10:00:00.000Z', policies: [statusRow({ status: 'fail', violations: 1, proof: 'refuted' })] },
      },
      {},
    )
    const text = (await checkPolicies(client, {})).content[0].text
    expect(text).toContain('[high/block] No FRONTIER calls into prod')
    expect(text).toContain('no-frontier-calls [provenance/block]: fail (1), last gate: refuted')
  })

  it('says when no policy is configured, rather than calling the code clean', async () => {
    const { client } = postClientFor(
      { '/policies/violations': { violations: [] }, '/policies/status': { evaluatedAt: '2026-12-14T10:00:00.000Z', policies: [] } },
      {},
    )
    expect((await checkPolicies(client, {})).content[0].text).toContain('No policies are configured')
  })

  it('reports a policy file that cannot be read as an error, never as no violations', async () => {
    const client: HttpClient = {
      async get<T>(): Promise<T> {
        throw new HttpError(400, '400 Bad Request on GET /policies/violations: {"error":"policy.json failed to parse"}')
      },
      async post<T>(): Promise<T> {
        throw new Error('unused')
      },
    }
    const res = await checkPolicies(client, {})
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain("No policy was checked, because the policy file can't be read")
    expect(res.content[0].text).toContain('policy.json failed to parse')
  })

  it('dry-runs a hypothetical action via POST /policies/check', async () => {
    const { client, capture } = postClientFor(
      {},
      {
        '/policies/check': {
          allowed: false,
          hypotheticalAction: { kind: 'add-edge', source: 'service:a', target: 'service:b', edgeType: EdgeType.CALLS, provenance: Provenance.OBSERVED },
          violations: [violation({ severity: 'critical' })],
        },
      },
    )
    const action = {
      kind: 'add-edge' as const,
      source: 'service:a',
      target: 'service:b',
      edgeType: EdgeType.CALLS,
      provenance: Provenance.OBSERVED,
    }
    const res = await checkPolicies(client, { hypotheticalAction: action })
    const text = res.content[0].text
    expect(capture.calls[0].path).toBe('/policies/check')
    // The wrapper forwards the action under hypotheticalAction in the body.
    expect(capture.calls[0].body).toEqual({ hypotheticalAction: action })
    expect(text).toContain('Hypothetical add-edge would surface 1 violation')
    expect(text).toContain('action denied')
    // Hypothetical results are capped at 0.7 confidence.
    expect(text).toMatch(/confidence: 0\.70/)
  })

  it('reports no violations would result from a clean hypothetical', async () => {
    const { client } = postClientFor(
      {},
      {
        '/policies/check': {
          allowed: true,
          hypotheticalAction: { kind: 'promote-frontier', frontierId: 'frontier:api:8080' },
          violations: [],
        },
      },
    )
    const res = await checkPolicies(client, {
      hypotheticalAction: { kind: 'promote-frontier', frontierId: 'frontier:api:8080' },
    })
    expect(res.content[0].text).toContain(
      'No violations would result from the hypothetical action (promote-frontier)',
    )
  })

  it('threads project into both the GET and the POST path', async () => {
    const { client, getCapture, capture } = postClientFor(
      { '/projects/alpha/policies/violations': { violations: [] } },
      {
        '/projects/alpha/policies/check': {
          allowed: true,
          hypotheticalAction: { kind: 'promote-frontier', frontierId: 'frontier:x:1' },
          violations: [],
        },
      },
    )
    await checkPolicies(client, { project: 'alpha' })
    await checkPolicies(client, {
      project: 'alpha',
      hypotheticalAction: { kind: 'promote-frontier', frontierId: 'frontier:x:1' },
    })
    expect(getCapture.paths[0]).toBe('/projects/alpha/policies/violations')
    expect(capture.calls[0].path).toBe('/projects/alpha/policies/check')
  })

  it('surfaces a transport error as isError', async () => {
    const res = await checkPolicies(errorClient(new Error('connect ECONNREFUSED')), {})
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('ECONNREFUSED')
  })
})

describe('checkPolicies — soft guardrail (applicableTo, ADR-108)', () => {
  function applicable(over: Partial<Record<string, unknown>> = {}): unknown {
    return {
      policyId: 'service-owner',
      policyName: 'services must declare an owner',
      severity: 'critical',
      onViolation: 'block',
      ruleType: 'ownership',
      match: 'subject',
      reason: 'every ServiceNode must declare a non-empty "owner" field',
      ...over,
    }
  }

  it('reads applicable policies from GET /policies/applicable and labels them as context', async () => {
    const { client, capture } = clientFor({
      [`/policies/applicable?node=${encodeURIComponent('service:checkout')}`]: {
        node: 'service:checkout',
        applicable: [applicable()],
      },
    })
    const res = await checkPolicies(client, { applicableTo: 'service:checkout' })
    expect(res.isError).toBeFalsy()
    const text = res.content[0].text
    expect(text).toContain('APPLICABLE POLICIES')
    expect(text).toContain('service:checkout')
    expect(text).toContain('services must declare an owner')
    expect(capture.paths[0]).toBe(
      `/policies/applicable?node=${encodeURIComponent('service:checkout')}`,
    )
  })

  it('informs, never blocks — no denial language even when an applicable policy carries a block action', async () => {
    const { client } = clientFor({
      [`/policies/applicable?node=${encodeURIComponent('service:checkout')}`]: {
        node: 'service:checkout',
        applicable: [applicable({ onViolation: 'block' })],
      },
    })
    const res = await checkPolicies(client, { applicableTo: 'service:checkout' })
    const text = res.content[0].text.toLowerCase()
    expect(text).toContain('they do not block')
    // The soft guardrail must never speak the gate's language.
    expect(text).not.toContain('action denied')
    expect(text).not.toContain('refuse')
    expect(res.isError).toBeFalsy()
  })

  it('marks a region (nearby) match distinctly from a direct subject match', async () => {
    const { client } = clientFor({
      [`/policies/applicable?node=${encodeURIComponent('service:checkout')}`]: {
        node: 'service:checkout',
        applicable: [
          applicable({
            policyId: 'payments-observed',
            policyName: 'calls into payments must be observed',
            severity: 'error',
            onViolation: 'alert',
            ruleType: 'provenance',
            match: 'region',
            reason: 'this node sits on a CALLS edge to service:payments',
          }),
        ],
      },
    })
    const res = await checkPolicies(client, { applicableTo: 'service:checkout' })
    expect(res.content[0].text).toContain('[nearby]')
  })

  it('says so plainly when no policy governs the node', async () => {
    const { client } = clientFor({
      [`/policies/applicable?node=${encodeURIComponent('service:lonely')}`]: {
        node: 'service:lonely',
        applicable: [],
      },
    })
    const res = await checkPolicies(client, { applicableTo: 'service:lonely' })
    expect(res.content[0].text).toContain('No policies apply to service:lonely')
  })

  it('threads project into the applicable path', async () => {
    const { client, capture } = clientFor({
      [`/projects/alpha/policies/applicable?node=${encodeURIComponent('service:x')}`]: {
        node: 'service:x',
        applicable: [],
      },
    })
    await checkPolicies(client, { project: 'alpha', applicableTo: 'service:x' })
    expect(capture.paths[0]).toBe(
      `/projects/alpha/policies/applicable?node=${encodeURIComponent('service:x')}`,
    )
  })

  it('surfaces a transport error as isError', async () => {
    const res = await checkPolicies(errorClient(new Error('connect ECONNREFUSED')), {
      applicableTo: 'service:checkout',
    })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('ECONNREFUSED')
  })
})

// One policy tool (ADR-297 decision 8, policy-tools.md): authored: true reads the authored
// policy set and its sources from GET /policies, in place of the old policy_read.
describe('checkPolicies with authored (the authored set and its sources)', () => {
  const owners = { id: 'svc-owner', name: 'services declare an owner', severity: 'critical', onViolation: 'block', rule: { type: 'ownership', nodeType: 'ServiceNode', field: 'owner' } }
  const usersApi = { id: 'users-api', name: 'users implements its spec', severity: 'error', rule: { type: 'openapi', spec: 'services/users/openapi.yaml' } }
  const billingApi = { id: 'billing-api', name: 'billing implements its spec', severity: 'warning', rule: { type: 'openapi', spec: 'billing.yaml' } }
  const noSources = { specs: [], errors: [], skipped: [] }

  it('lists each authored policy from GET /policies and points violations and node rules elsewhere', async () => {
    const { client, capture } = clientFor({ '/policies': { version: 1, policies: [owners], sources: noSources } })
    const res = await checkPolicies(client, { authored: true })
    expect(res.isError).toBeFalsy()
    const text = res.content[0].text
    expect(text).toContain('1 authored policy (policy.json)')
    expect(text).toContain('[critical/block] svc-owner (ownership): services declare an owner')
    expect(text).toContain('check_policies with no argument')
    expect(text).toContain('applicableTo')
    expect(text).not.toContain('Sources:')
    expect(capture.paths).toEqual(['/policies'])
  })

  it('lists the sources: each named spec with its owner, operation count and the rules naming it', async () => {
    const { client } = clientFor({
      '/policies': {
        version: 1,
        policies: [owners, usersApi],
        sources: { specs: [{ file: 'services/users/openapi.yaml', service: 'users', policies: ['users-api'], loaded: true, operations: 2 }], errors: [], skipped: [{ file: 'services/users/openapi.yaml', message: 'remote $ref skipped' }] },
      },
    })
    const text = (await checkPolicies(client, { authored: true })).content[0].text
    expect(text).toContain('2 authored policies (policy.json).')
    expect(text).toContain('users-api (openapi spec services/users/openapi.yaml)')
    expect(text).toContain('Sources:\n  • services/users/openapi.yaml, owned by users: loaded, 2 operations; named by users-api')
    expect(text).toContain('Skipped parts:\n  • services/users/openapi.yaml: remote $ref skipped')
    expect(text).not.toContain('failed to load')
  })

  it('names a spec that failed to load as an error, never leaves it out', async () => {
    const { client } = clientFor({
      '/policies': {
        version: 1,
        policies: [usersApi],
        sources: { specs: [{ file: 'services/users/openapi.yaml', policies: ['users-api'], loaded: false }], errors: [{ file: 'services/users/openapi.yaml', message: 'services/users/openapi.yaml: no such file' }], skipped: [] },
      },
    })
    const text = (await checkPolicies(client, { authored: true })).content[0].text
    expect(text).toContain('1 OpenAPI spec a policy names failed to load')
    expect(text).toContain('services/users/openapi.yaml: FAILED TO LOAD; named by users-api')
    expect(text).toContain('Load errors:\n  • services/users/openapi.yaml: services/users/openapi.yaml: no such file')
  })

  it('lists a discovered spec no rule names as not evaluated, and does not count it as a failed policy spec', async () => {
    const { client } = clientFor({
      '/policies': {
        version: 1,
        policies: [usersApi],
        sources: {
          specs: [
            { file: 'services/users/openapi.yaml', service: 'users', policies: ['users-api'], loaded: true, operations: 2 },
            { file: 'services/users/admin.yaml', service: 'users', policies: [], loaded: true, operations: 1 },
            { file: 'legacy/api.yaml', policies: [], loaded: false },
          ],
          errors: [{ file: 'legacy/api.yaml', message: 'legacy/api.yaml: swagger 2.0 is not read; only OpenAPI 3.0 and 3.1 are read' }],
          skipped: [],
        },
      },
    })
    const text = (await checkPolicies(client, { authored: true })).content[0].text
    expect(text).toContain('1 authored policy (policy.json).')
    expect(text).toContain('2 discovered OpenAPI specs no rule names are listed and not evaluated')
    expect(text).not.toContain('failed to load, so')
    expect(text).toContain('  • services/users/admin.yaml, owned by users: loaded, 1 operation; discovered, named by no rule, so not evaluated')
    expect(text).toContain('  • legacy/api.yaml: FAILED TO LOAD; discovered, named by no rule, so not evaluated')
    expect(text).toContain('Load errors:\n  • legacy/api.yaml: legacy/api.yaml: swagger 2.0 is not read')
    expect(text).not.toContain('named by \n')
    expect(text).not.toMatch(/named by ;|named by $/m)
  })

  it('lists the discovered specs when no policy is authored, and leaves them out of a one-policy read', async () => {
    const { client } = clientFor({
      '/policies': {
        version: 1,
        policies: [],
        sources: { specs: [{ file: 'openapi.yaml', policies: [], loaded: true, operations: 3 }], errors: [], skipped: [] },
      },
    })
    const text = (await checkPolicies(client, { authored: true })).content[0].text
    expect(text).toContain('No policies are authored for this project')
    expect(text).toContain('1 discovered OpenAPI spec no rule names is listed and not evaluated')
    expect(text).toContain('Sources:\n  • openapi.yaml: loaded, 3 operations; discovered, named by no rule, so not evaluated')
    const one = (await checkPolicies(client, { authored: true, scope: { policyId: 'users-api' } })).content[0].text
    expect(one).toContain('No authored policy has the id users-api')
    expect(one).not.toContain('openapi.yaml')
  })

  it('reports a policy file the daemon cannot parse as an error, never as an empty set', async () => {
    const client: HttpClient = {
      async get<T>(): Promise<T> {
        throw new HttpError(400, 'policy.json failed to parse')
      },
    }
    const res = await checkPolicies(client, { authored: true })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain("No policy was read, because the policy file can't be read: policy.json failed to parse")
    expect(res.content[0].text).not.toContain('No policies are authored')
  })

  it('says when no policies are authored', async () => {
    const { client } = clientFor({ '/policies': { version: 1, policies: [], sources: noSources } })
    expect((await checkPolicies(client, { authored: true })).content[0].text).toContain('No policies are authored')
  })

  it('narrows to one policy, and only its sources, with scope { policyId }', async () => {
    const { client } = clientFor({
      '/policies': {
        version: 1,
        policies: [owners, usersApi, billingApi],
        sources: {
          specs: [
            { file: 'services/users/openapi.yaml', service: 'users', policies: ['users-api'], loaded: true, operations: 1 },
            { file: 'billing.yaml', policies: ['billing-api'], loaded: false },
          ],
          errors: [{ file: 'billing.yaml', message: 'billing.yaml: no such file' }],
          skipped: [],
        },
      },
    })
    const text = (await checkPolicies(client, { authored: true, scope: { policyId: 'users-api' } })).content[0].text
    expect(text).toContain('1 authored policy')
    expect(text).toContain('users-api')
    expect(text).toContain('loaded, 1 operation;')
    expect(text).not.toContain('billing')
    expect(text).not.toContain('svc-owner')
    const missing = (await checkPolicies(client, { authored: true, scope: { policyId: 'nope' } })).content[0].text
    expect(missing).toContain('No authored policy has the id nope')
  })

  it('reads an older daemon that serves the file without its sources', async () => {
    const { client } = clientFor({ '/policies': { version: 1, policies: [owners] } })
    const res = await checkPolicies(client, { authored: true })
    expect(res.isError).toBeFalsy()
    expect(res.content[0].text).toContain('svc-owner')
  })

  it('takes precedence over the violation read and the dry-run, and yields to applicableTo', async () => {
    const { client, capture } = postClientFor(
      {
        '/projects/alpha/policies': { version: 1, policies: [owners], sources: noSources },
        [`/projects/alpha/policies/applicable?node=${encodeURIComponent('service:x')}`]: { node: 'service:x', applicable: [] },
      },
      {},
    )
    const authored = await checkPolicies(client, {
      project: 'alpha',
      authored: true,
      hypotheticalAction: { kind: 'promote-frontier', frontierId: 'frontier:x:1' },
    })
    expect(authored.content[0].text).toContain('svc-owner')
    expect(capture.calls).toEqual([])
    const applicable = await checkPolicies(client, { project: 'alpha', authored: true, applicableTo: 'service:x' })
    expect(applicable.content[0].text).toContain('No policies apply to service:x')
  })

  it('surfaces a transport error as isError', async () => {
    const res = await checkPolicies(errorClient(new Error('connect ECONNREFUSED')), { authored: true })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('ECONNREFUSED')
  })
})

describe('neatListUninstrumented', () => {
  it('lists libraries needing instrumentation with their registry package', async () => {
    const { client, getCapture } = postClientFor(
      {
        '/extend/list-uninstrumented': {
          libraries: [
            {
              library: '@prisma/client',
              coverage: 'registry',
              instrumentation_package: '@prisma/instrumentation',
              package_version: '^6.0.0',
              notes: 'needs PrismaInstrumentation()',
            },
            { library: 'left-pad', coverage: 'none' },
          ],
        },
      },
      {},
    )
    const res = await neatListUninstrumented(client, {})
    const text = res.content[0].text
    expect(text).toContain('2 libraries need instrumentation')
    expect(text).toContain('@prisma/client [registry] → @prisma/instrumentation@^6.0.0')
    expect(text).toContain('needs PrismaInstrumentation()')
    expect(text).toContain('left-pad [none] → no registry entry')
    expect(getCapture.paths[0]).toBe('/extend/list-uninstrumented')
  })

  it('names the service a library comes from in a monorepo (#1972)', async () => {
    const { client } = postClientFor(
      { '/extend/list-uninstrumented': { libraries: [{ library: '@prisma/client', coverage: 'first-party', service: 'service-b' }] } },
      {},
    )
    const text = (await neatListUninstrumented(client, {})).content[0].text
    expect(text).toContain('@prisma/client (service-b) [first-party]')
  })

  it('returns a friendly message when everything is covered', async () => {
    const { client } = postClientFor({ '/extend/list-uninstrumented': { libraries: [] } }, {})
    const res = await neatListUninstrumented(client, {})
    expect(res.content[0].text).toContain('All detected libraries are covered')
  })

  it('routes through the project prefix', async () => {
    const { client, getCapture } = postClientFor(
      { '/projects/alpha/extend/list-uninstrumented': { libraries: [] } },
      {},
    )
    await neatListUninstrumented(client, { project: 'alpha' })
    expect(getCapture.paths[0]).toBe('/projects/alpha/extend/list-uninstrumented')
  })

  it('surfaces a transport error as isError', async () => {
    const res = await neatListUninstrumented(errorClient(new Error('boom')), {})
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('boom')
  })
})

describe('neatLookupInstrumentation', () => {
  it('formats a registry hit with package, registration, and notes', async () => {
    const { client, getCapture } = postClientFor(
      {
        '/extend/lookup?library=%40prisma%2Fclient': {
          library: '@prisma/client',
          coverage: 'registry',
          instrumentation_package: '@prisma/instrumentation',
          package_version: '^6.0.0',
          registration: 'instrumentations.push(new PrismaInstrumentation())',
          notes: 'supported since 5.x',
        },
      },
      {},
    )
    const res = await neatLookupInstrumentation(client, { library: '@prisma/client' })
    const text = res.content[0].text
    expect(text).toContain('Registry entry for @prisma/client: coverage is registry')
    expect(text).toContain('instrumentation_package: @prisma/instrumentation@^6.0.0')
    expect(text).toContain('registration: instrumentations.push(new PrismaInstrumentation())')
    expect(text).toContain('notes: supported since 5.x')
    expect(getCapture.paths[0]).toBe('/extend/lookup?library=%40prisma%2Fclient')
  })

  it('threads installedVersion through as a version query param', async () => {
    const { client, getCapture } = postClientFor(
      {
        '/extend/lookup?library=%40prisma%2Fclient&version=6.2.0': {
          library: '@prisma/client',
          coverage: 'registry',
        },
      },
      {},
    )
    await neatLookupInstrumentation(client, { library: '@prisma/client', installedVersion: '6.2.0' })
    expect(getCapture.paths[0]).toBe(
      '/extend/lookup?library=%40prisma%2Fclient&version=6.2.0',
    )
  })

  it('returns a friendly not-in-registry message on 404', async () => {
    const { client } = postClientFor({}, {})
    const res = await neatLookupInstrumentation(client, { library: 'nope' })
    expect(res.isError).toBeFalsy()
    expect(res.content[0].text).toContain('nope is not in the instrumentation registry')
  })

  it('surfaces a non-404 transport error as isError', async () => {
    const res = await neatLookupInstrumentation(errorClient(new Error('ECONNREFUSED')), {
      library: 'x',
    })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('ECONNREFUSED')
  })
})

describe('neatDescribeProjectInstrumentation', () => {
  it('describes hook files, .env.neat, and installed deps when ready', async () => {
    const { client, getCapture } = postClientFor(
      {
        '/extend/describe': {
          hookFiles: ['neat-out/otel-init.cjs'],
          envNeat: true,
          installedDeps: { '@opentelemetry/sdk-node': '^0.50.0' },
        },
      },
      {},
    )
    const res = await neatDescribeProjectInstrumentation(client, {})
    const text = res.content[0].text
    expect(text).toContain('Project has 1 instrumentation hook file and is ready')
    expect(text).toContain('neat-out/otel-init.cjs')
    expect(text).toContain('.env.neat:      present')
    expect(text).toContain('@opentelemetry/sdk-node@^0.50.0')
    expect(getCapture.paths[0]).toBe('/extend/describe')
  })

  it("lists each service's OTel deps in a monorepo (#1972)", async () => {
    const { client } = postClientFor(
      {
        '/extend/describe': {
          hookFiles: ['service-a/otel-init.cjs'],
          envNeat: false,
          installedDeps: { '@opentelemetry/api': '^1.9.0' },
          byService: { 'service-a': { '@opentelemetry/api': '^1.9.0' }, 'service-b': {} },
        },
      },
      {},
    )
    const text = (await neatDescribeProjectInstrumentation(client, {})).content[0].text
    expect(text).toContain('service-a: @opentelemetry/api@^1.9.0')
    expect(text).toContain('service-b: (no OTel deps)')
  })

  it('never sends a wired project back to neat init (#2663)', async () => {
    const describe = async (services: unknown[]) => {
      const { client } = postClientFor({ '/extend/describe': { hookFiles: [], envNeat: true, installedDeps: {}, services } }, {})
      return (await neatDescribeProjectInstrumentation(client, {})).content[0].text
    }
    const wired = await describe([{ service: 'api', wired: true }])
    expect(wired).toContain('Tracking is in for every service')
    expect(wired).not.toContain('neat init')
    const unknown = await describe([{ service: 'api', wired: true }, { service: 'job', wired: null, reason: 'a chained script' }])
    expect(unknown).toContain("tracking is in for job can't be told")
    expect(unknown).toContain("job: can't tell (a chained script)")
    expect(unknown).not.toContain('neat init')
    const missing = await describe([{ service: 'api', wired: true }, { service: 'job', wired: false, reason: 'x' }])
    expect(missing).toContain("Tracking isn't in for job. Run neat init --apply.")
    for (const text of [wired, unknown]) expect(text).toContain('start the app and use it')
  })

  it("leads with the service that isn't wired when another one has a hook file (#2663)", async () => {
    const describe = async (api: boolean) => {
      const services = [{ service: 'web', wired: true }, api ? { service: 'api', wired: true } : { service: 'api', wired: false, reason: 'x' }]
      const { client } = postClientFor({ '/extend/describe': { hookFiles: ['web/instrumentation.js'], envNeat: false, installedDeps: {}, services } }, {})
      return (await neatDescribeProjectInstrumentation(client, {})).content[0].text
    }
    const missing = await describe(false)
    expect(missing).toMatch(/^Tracking isn't in for api\. Run neat init --apply\./)
    expect(missing).not.toContain('ready for neat_apply_extension')
    expect(await describe(true)).toContain('ready for neat_apply_extension')
  })

  it('tells the agent to run neat init when no hook files exist', async () => {
    const { client } = postClientFor(
      {
        '/extend/describe': { hookFiles: [], envNeat: false, installedDeps: {} },
      },
      {},
    )
    const res = await neatDescribeProjectInstrumentation(client, {})
    const text = res.content[0].text
    expect(text).toContain('Run neat init --apply before extending')
    expect(text).toContain('installed OTel deps: (none)')
  })

  it('surfaces a transport error as isError', async () => {
    const res = await neatDescribeProjectInstrumentation(errorClient(new Error('down')), {})
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('down')
  })
})

describe('neatApplyExtension', () => {
  const applyInput = {
    library: '@prisma/client',
    instrumentation_package: '@prisma/instrumentation',
    version: '^6.0.0',
    registration_snippet: 'instrumentations.push(new PrismaInstrumentation())',
  }

  it('POSTs to /extend/apply and formats the applied result', async () => {
    const { client, capture } = postClientFor(
      {},
      {
        '/extend/apply': {
          library: '@prisma/client',
          filesTouched: ['neat-out/otel-init.cjs', 'package.json'],
          depsAdded: ['@prisma/instrumentation@^6.0.0'],
          installOutput: 'added 1 package',
          alreadyApplied: false,
        },
      },
    )
    const res = await neatApplyExtension(client, applyInput)
    const text = res.content[0].text
    expect(capture.calls[0].path).toBe('/extend/apply')
    // The wrapper forwards exactly the four registry fields, no project.
    expect(capture.calls[0].body).toEqual({
      library: '@prisma/client',
      instrumentation_package: '@prisma/instrumentation',
      version: '^6.0.0',
      registration_snippet: 'instrumentations.push(new PrismaInstrumentation())',
    })
    expect(text).toContain('Applied @prisma/instrumentation for @prisma/client. 2 files touched')
    expect(text).toContain('neat-out/otel-init.cjs, package.json')
    expect(text).toContain('@prisma/instrumentation@^6.0.0')
  })

  it('reports an idempotent no-op when already applied', async () => {
    const { client } = postClientFor(
      {},
      {
        '/extend/apply': {
          library: '@prisma/client',
          filesTouched: [],
          depsAdded: [],
          installOutput: '',
          alreadyApplied: true,
        },
      },
    )
    const res = await neatApplyExtension(client, applyInput)
    expect(res.content[0].text).toContain('already applied — no changes made')
  })

  it('routes through the project prefix', async () => {
    const { client, capture } = postClientFor(
      {},
      {
        '/projects/alpha/extend/apply': {
          library: '@prisma/client',
          filesTouched: ['x'],
          depsAdded: [],
          installOutput: '',
          alreadyApplied: false,
        },
      },
    )
    await neatApplyExtension(client, { ...applyInput, project: 'alpha' })
    expect(capture.calls[0].path).toBe('/projects/alpha/extend/apply')
  })

  it('surfaces a transport error as isError', async () => {
    const res = await neatApplyExtension(postErrorClient(new Error('install failed')), applyInput)
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('install failed')
  })
})

describe('neatDryRunExtension', () => {
  const dryInput = {
    library: '@prisma/client',
    instrumentation_package: '@prisma/instrumentation',
    version: '^6.0.0',
    registration_snippet: 'instrumentations.push(new PrismaInstrumentation())',
  }

  it('POSTs to /extend/dry-run and formats the preview without applying', async () => {
    const { client, capture } = postClientFor(
      {},
      {
        '/extend/dry-run': {
          library: '@prisma/client',
          filesTouched: ['neat-out/otel-init.cjs'],
          depsToAdd: ['@prisma/instrumentation@^6.0.0'],
          packageJsonPatch: { dependencies: { '@prisma/instrumentation': '^6.0.0' } },
          templatePatch: '+ instrumentations.push(new PrismaInstrumentation())',
        },
      },
    )
    const res = await neatDryRunExtension(client, dryInput)
    const text = res.content[0].text
    expect(capture.calls[0].path).toBe('/extend/dry-run')
    expect(capture.calls[0].body).toEqual(dryInput)
    expect(text).toContain('Dry run for @prisma/client: 1 file would be touched. No changes made.')
    expect(text).toContain('deps to add:                 @prisma/instrumentation@^6.0.0')
    expect(text).toContain('+ instrumentations.push(new PrismaInstrumentation())')
  })

  it('surfaces a transport error as isError', async () => {
    const res = await neatDryRunExtension(postErrorClient(new Error('nope')), dryInput)
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('nope')
  })
})

describe('neatRollbackExtension', () => {
  it('POSTs to /extend/rollback and confirms the undo', async () => {
    const { client, capture } = postClientFor(
      {},
      {
        '/extend/rollback': {
          undone: true,
          message: 'removed @prisma/instrumentation and its registration',
        },
      },
    )
    const res = await neatRollbackExtension(client, { library: '@prisma/client' })
    const text = res.content[0].text
    expect(capture.calls[0].path).toBe('/extend/rollback')
    expect(capture.calls[0].body).toEqual({ library: '@prisma/client' })
    expect(text).toContain('Rolled back instrumentation for @prisma/client')
    expect(text).toContain('removed @prisma/instrumentation and its registration')
  })

  it('reports nothing to roll back when no prior apply exists', async () => {
    const { client } = postClientFor(
      {},
      { '/extend/rollback': { undone: false, message: 'no log entry' } },
    )
    const res = await neatRollbackExtension(client, { library: '@prisma/client' })
    expect(res.content[0].text).toContain('No prior apply found for @prisma/client')
  })

  it('routes through the project prefix', async () => {
    const { client, capture } = postClientFor(
      {},
      { '/projects/alpha/extend/rollback': { undone: true, message: 'done' } },
    )
    await neatRollbackExtension(client, { library: '@prisma/client', project: 'alpha' })
    expect(capture.calls[0].path).toBe('/projects/alpha/extend/rollback')
  })

  it('surfaces a transport error as isError', async () => {
    const res = await neatRollbackExtension(postErrorClient(new Error('kaboom')), {
      library: 'x',
    })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('kaboom')
  })
})

describe('expandNode (ADR-189)', () => {
  const emptyCtx = {
    errorsEmittedHere: 0,
    errorsFromCallers: 0,
    callCount: 0,
    outboundVolume: 0,
    stale: false,
  }
  it('walks up and surfaces classified neighbours', async () => {
    const { client } = clientFor({
      '/graph/expand/service:frontend?direction=up': {
        origin: 'service:frontend',
        direction: 'up',
        node: {
          id: 'service:frontend',
          classification: 'symptom-only',
          context: { ...emptyCtx, errorsFromCallers: 8, callCount: 1000 },
        },
        neighbours: [
          {
            node: 'service:load-generator',
            edgeType: EdgeType.CALLS,
            provenance: Provenance.OBSERVED,
            classification: 'unrelated',
            context: { ...emptyCtx, outboundVolume: 1000 },
          },
        ],
      },
    })
    const res = await expandNode(client, { nodeId: 'service:frontend', direction: 'up' })
    const text = res.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n')
    expect(text).toContain('service:load-generator')
    expect(text).toContain('symptom-only')
  })

  it('names the owned file a service neighbour is reached through (#1971)', async () => {
    const { client } = clientFor({
      '/graph/expand/service:service-b?direction=down': {
        origin: 'service:service-b',
        direction: 'down',
        node: { id: 'service:service-b', classification: 'primary-failure', context: emptyCtx },
        neighbours: [
          {
            node: 'database:postgresql:localhost',
            edgeType: EdgeType.CONNECTS_TO,
            provenance: Provenance.OBSERVED,
            classification: 'symptom-only',
            context: { ...emptyCtx, errorsFromCallers: 40, callCount: 40 },
            via: 'file:service-b:index.js',
          },
        ],
      },
    })
    const res = await expandNode(client, { nodeId: 'service:service-b', direction: 'down' })
    const text = res.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n')
    expect(text).toContain('database:postgresql:localhost: symptom-only via CONNECTS_TO (OBSERVED) from file:service-b:index.js')
  })

  it('degrades a missing node to a friendly message', async () => {
    const res = await expandNode(errorClient(new HttpError(404, '404')), {
      nodeId: 'service:ghost',
      direction: 'down',
    })
    const text = res.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n')
    expect(text).toMatch(/not found/i)
  })
})

describe('relate (ADR-189)', () => {
  it('confirms a directed signal-carrying link', async () => {
    const { client } = clientFor({
      '/graph/relate?a=service%3Acheckout&b=service%3Ashipping': {
        a: 'service:checkout',
        b: 'service:shipping',
        related: true,
        direction: 'a->b',
        paths: [
          {
            nodes: ['service:checkout', 'service:shipping'],
            edgeTypes: [EdgeType.CALLS],
            provenance: [Provenance.STALE],
            grain: ['service', 'service'],
            carriesSignal: true,
          },
        ],
      },
    })
    const res = await relate(client, { a: 'service:checkout', b: 'service:shipping' })
    const text = res.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n')
    expect(text).toContain('service:checkout → service:shipping')
    expect(text).toContain('carries the failure end to end')
  })

  it('reads an inbound path the way the header arrow does (#1971)', async () => {
    const { client } = clientFor({
      '/graph/relate?a=database%3Apostgresql%3Alocalhost&b=service%3Aservice-a': {
        a: 'database:postgresql:localhost',
        b: 'service:service-a',
        related: true,
        direction: 'b->a',
        paths: [
          {
            nodes: ['database:postgresql:localhost', 'file:service-b:index.js', 'service:service-b', 'file:service-a:index.js', 'service:service-a'],
            edgeTypes: [EdgeType.CONNECTS_TO, EdgeType.CONTAINS, EdgeType.CALLS, EdgeType.CONTAINS],
            provenance: [Provenance.OBSERVED, Provenance.OBSERVED, Provenance.OBSERVED, Provenance.OBSERVED],
            grain: ['DatabaseNode', 'file', 'service', 'file', 'service'],
            carriesSignal: true,
          },
        ],
      },
    })
    const res = await relate(client, { a: 'database:postgresql:localhost', b: 'service:service-a' })
    const text = res.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n')
    expect(text).toContain('service:service-a → database:postgresql:localhost: a path exists and the path carries the failure end to end')
    expect(text).toContain(
      'service:service-a → file:service-a:index.js → service:service-b → file:service-b:index.js → database:postgresql:localhost  [CONTAINS, CALLS, CONTAINS, CONNECTS_TO]',
    )
  })

  it('reports an unreachable pair with the honest label', async () => {
    const { client } = clientFor({
      '/graph/relate?a=service%3Afrontend&b=service%3Aisland': {
        a: 'service:frontend',
        b: 'service:island',
        related: false,
        direction: null,
        paths: [],
        note: 'no path within 5 hops',
      },
    })
    const res = await relate(client, { a: 'service:frontend', b: 'service:island' })
    const text = res.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n')
    expect(text).toMatch(/not related/i)
    expect(text).toContain('no path within 5 hops')
  })
})

describe('empty-result readiness (#1101)', () => {
  // Shared shape: a blast-radius result with no dependents is the simplest
  // in-band empty branch to exercise the /health readiness probe against.
  const noDependents = (origin: string) => ({
    origin,
    totalAffected: 0,
    affectedNodes: [],
  })
  const coverage = (skippedFiles: number) => ({
    skippedFiles,
    byProducer: skippedFiles > 0 ? { imports: skippedFiles } : {},
    files: skippedFiles > 0 ? ['src/broken.ts'] : [],
    updatedAt: '2026-08-25T00:00:00.000Z',
  })

  it('marks an empty result still-building when no pass has recorded coverage', async () => {
    const { client } = clientFor({
      '/graph/blast-radius/service:fresh': noDependents('service:fresh'),
      // A reachable daemon mid-first-scan: /health answers, but no coverage yet.
      // Unset project resolves to 'default' on the per-project /health mount.
      '/projects/default/health': { ok: true, project: 'default', uptimeMs: 10 },
    })
    const res = await getBlastRadius(client, { nodeId: 'service:fresh' })
    const text = res.content[0].text
    expect(text).toContain('no dependents')
    expect(text).toContain('index still building')
  })

  it('calls an empty result real when the last pass parsed everything', async () => {
    const { client } = clientFor({
      '/graph/blast-radius/service:done': noDependents('service:done'),
      '/projects/default/health': {
        ok: true,
        project: 'default',
        uptimeMs: 10,
        coverage: coverage(0),
      },
    })
    const res = await getBlastRadius(client, { nodeId: 'service:done' })
    const text = res.content[0].text
    expect(text).toContain('graph is current')
    expect(text).not.toContain('still building')
  })

  it('marks an empty result partial when files failed to parse in the last pass', async () => {
    const { client } = clientFor({
      '/graph/blast-radius/service:partial': noDependents('service:partial'),
      '/projects/default/health': {
        ok: true,
        project: 'default',
        uptimeMs: 10,
        coverage: coverage(3),
      },
    })
    const res = await getBlastRadius(client, { nodeId: 'service:partial' })
    const text = res.content[0].text
    expect(text).toContain('index partial')
    expect(text).toContain('3 files')
  })

  it('leaves a populated result untouched and never probes /health', async () => {
    const { client, capture } = clientFor({
      '/graph/blast-radius/service:hot': {
        origin: 'service:hot',
        totalAffected: 1,
        affectedNodes: [
          {
            nodeId: 'service:downstream',
            distance: 1,
            confidence: 0.9,
            edgeProvenance: Provenance.OBSERVED,
          },
        ],
      },
    })
    const res = await getBlastRadius(client, { nodeId: 'service:hot' })
    const text = res.content[0].text
    expect(text).toContain('1 dependent node')
    expect(text).not.toContain('still building')
    expect(text).not.toContain('graph is current')
    // A populated answer never probes readiness at all.
    expect(capture.paths.some((p) => p.includes('health'))).toBe(false)
  })

  it('disambiguates a node-not-found 404 with the readiness clause', async () => {
    // No blast-radius entry → the tool sees a 404 (node missing); /health says
    // the first scan is still running, so "not found" means "not indexed yet".
    const { client } = clientFor({
      '/projects/default/health': { ok: true, project: 'default', uptimeMs: 10 },
    })
    const res = await getBlastRadius(client, { nodeId: 'service:ghost' })
    const text = res.content[0].text
    expect(text).toContain('not found in the graph')
    expect(text).toContain('index still building')
  })

  it('annotates an empty get_divergences result too', async () => {
    const { client } = clientFor({
      '/graph/divergences': { totalAffected: 0, divergences: [] },
      '/projects/default/health': {
        ok: true,
        project: 'default',
        uptimeMs: 10,
        coverage: coverage(0),
      },
    })
    const res = await getDivergences(client, {})
    const text = res.content[0].text
    expect(text).toContain('No divergences found')
    expect(text).toContain('graph is current')
  })

  // #1528 — with no OBSERVED edge in the graph, a divergence is declared-only
  // evidence, and the result says so instead of claiming EXTRACTED + OBSERVED.
  it('says get_divergences had no telemetry when the graph holds no OBSERVED edge', async () => {
    const d = {
      type: 'missing-observed',
      source: 'service:api',
      target: 'database:pg',
      edgeType: EdgeType.CONNECTS_TO,
      confidence: 0.85,
      reason: 'Code declares service:api → database:pg (CONNECTS_TO) but no production traffic has been observed for this edge.',
      recommendation: 'check',
    }
    const health = { '/projects/default/health': { ok: true, project: 'default', uptimeMs: 10, coverage: coverage(0) } }
    const none = clientFor({ '/graph/divergences': { totalAffected: 1, divergences: [d], observedEdges: 0 }, ...health })
    const text = (await getDivergences(none.client, {})).content[0].text
    expect(text).toContain('no runtime telemetry for this project yet (0 OBSERVED edges)')
    expect(text).toContain('not seen yet, not that production never runs it')
    expect(text).toContain('EXTRACTED only (0 OBSERVED edges)')
    expect(text).not.toContain('composite (EXTRACTED + OBSERVED)')
    expect(text).not.toContain('between code and production')

    const some = clientFor({ '/graph/divergences': { totalAffected: 1, divergences: [d], observedEdges: 12 }, ...health })
    const withTelemetry = (await getDivergences(some.client, {})).content[0].text
    expect(withTelemetry).toContain('between code and production')
    expect(withTelemetry).toContain('composite (EXTRACTED + OBSERVED)')

    const empty = clientFor({ '/graph/divergences': { totalAffected: 0, divergences: [], observedEdges: 0 }, ...health })
    expect((await getDivergences(empty.client, {})).content[0].text).toContain('only the declared (EXTRACTED) view was checked')
  })

  it('routes the /health probe through the project prefix when set', async () => {
    const { client, capture } = clientFor({
      '/projects/alpha/graph/blast-radius/service:x': noDependents('service:x'),
      '/projects/alpha/health': {
        ok: true,
        project: 'alpha',
        uptimeMs: 10,
        coverage: coverage(0),
      },
    })
    const res = await getBlastRadius(client, { nodeId: 'service:x', project: 'alpha' })
    expect(res.content[0].text).toContain('graph is current')
    expect(capture.paths).toContain('/projects/alpha/health')
  })

  it('falls back to the plain empty message when /health cannot be reached', async () => {
    // No /health entry — the stub 404s it; readiness degrades to silence
    // rather than turning an empty answer into an error.
    const { client } = clientFor({
      '/graph/blast-radius/service:noh': noDependents('service:noh'),
    })
    const res = await getBlastRadius(client, { nodeId: 'service:noh' })
    const text = res.content[0].text
    expect(text).toContain('no dependents')
    expect(text).not.toContain('still building')
    expect(text).not.toContain('graph is current')
  })
})

describe('get_divergences block lines (#1156)', () => {
  function divergenceResult(d: Record<string, unknown>) {
    return {
      '/graph/divergences': {
        totalAffected: 1,
        divergences: [d],
        computedAt: '2026-09-22T00:00:00.000Z',
      },
    }
  }

  function deployMismatch(over: Record<string, unknown> = {}) {
    return {
      type: 'deploy-mismatch',
      source: 'service:checkout',
      target: 'service:checkout',
      confidence: 0.9,
      reason: 'The manifest declares an image the running pods do not report.',
      recommendation: 'Check the rollout — the old ReplicaSet is still serving.',
      kind: 'image',
      declaredImage: 'checkout:v2',
      observedImage: 'checkout:v1',
      ...over,
    }
  }

  // The bug: with no case for the type, the formatter returned undefined and
  // join() rendered it as an empty line, so the divergence arrived unnamed with
  // its reason and recommendation dangling under a blank.
  function lineAboveReason(text: string): string {
    const lines = text.split('\n')
    const at = lines.findIndex((l) => l.trim().startsWith('reason:'))
    expect(at).toBeGreaterThan(0)
    return lines[at - 1]!
  }

  it('names the flag, the committed and running variant, and the reader on a flag-mismatch (ADR-242)', async () => {
    const { client } = clientFor(
      divergenceResult({
        type: 'flag-mismatch',
        source: 'service:cart',
        target: 'infra:flag-store:flagd',
        confidence: 0.9,
        reason: 'Flag cartFailure is committed with defaultVariant "off" but the store is serving "on".',
        recommendation: 'Restore the committed definition in the store.',
        flagKey: 'cartFailure',
        changed: ['defaultVariant'],
        declaredVariant: 'off',
        observedVariant: 'on',
        readers: ['src/services/CartService.cs:5'],
      }),
    )
    const text = (await getDivergences(client, {})).content[0].text
    expect(lineAboveReason(text)).toContain(
      '[flag-mismatch] service:cart — flag cartFailure: committed off, running on (read at src/services/CartService.cs:5)',
    )
  })

  it('names a deploy-mismatch instead of emitting a blank line', async () => {
    const { client } = clientFor(divergenceResult(deployMismatch()))
    const text = (await getDivergences(client, {})).content[0].text
    expect(lineAboveReason(text).trim()).not.toBe('')
    expect(text).toContain('[deploy-mismatch] service:checkout')
    expect(text).toContain('declared image checkout:v2')
    expect(text).toContain('observed image checkout:v1')
    expect(text).toContain('confidence 0.90')
  })

  it('reads the replica locus off the same type', async () => {
    const { client } = clientFor(
      divergenceResult(
        deployMismatch({
          kind: 'replicas',
          declaredImage: undefined,
          observedImage: undefined,
          declaredReplicas: 3,
          observedReplicas: 1,
        }),
      ),
    )
    const text = (await getDivergences(client, {})).content[0].text
    expect(text).toContain('declared 3 replicas, observed 1 ready')
  })

  it('names the operation, where the spec declares it and each side\'s provenance on the OpenAPI types (ADR-297)', async () => {
    const common = {
      source: 'service:users',
      reason: 'r',
      recommendation: 'rec',
      specFile: 'services/users/openapi.yaml',
      specProvenance: 'declared',
    }
    const { client } = clientFor({
      '/graph/divergences': {
        totalAffected: 3,
        computedAt: '2026-12-14T00:00:00.000Z',
        divergences: [
          {
            ...common,
            type: 'spec-violated',
            target: 'route:users:GET /v1/users/:id',
            confidence: 0.9,
            operation: { method: 'GET', template: '/v1/users/{id}', operationId: 'getUser' },
            specLine: 6,
            routeProvenance: 'OBSERVED',
            statusCode: 418,
            count: 2,
          },
          {
            ...common,
            type: 'spec-unimplemented',
            target: 'service:users',
            confidence: 0.8,
            operation: { method: 'DELETE', template: '/v1/users/{id}' },
            specLine: 11,
          },
          {
            ...common,
            type: 'spec-undeclared',
            target: 'route:users:POST /v1/admin/reset',
            confidence: 0.7,
            operation: { method: 'POST', template: '/v1/admin/reset' },
            specLine: 4,
            routeProvenance: 'EXTRACTED',
          },
        ],
      },
    })
    const text = (await getDivergences(client, {})).content[0].text
    expect(text).toContain(
      '[spec-violated] service:users — GET /v1/users/{id} (getUser) answered 418 2x (OBSERVED), not declared at services/users/openapi.yaml:6 — confidence 0.90',
    )
    expect(text).toContain(
      '[spec-unimplemented] service:users — DELETE /v1/users/{id} declared at services/users/openapi.yaml:11, no route serves it — confidence 0.80',
    )
    expect(text).toContain(
      '[spec-undeclared] service:users — route POST /v1/admin/reset (EXTRACTED) is not declared in services/users/openapi.yaml (paths at line 4) — confidence 0.70',
    )
  })

  it('still names a divergence type the switch has no case for', async () => {
    // Stands in for the next DivergenceType added to the union. The default
    // arm keeps it visible to an agent rather than silently blank.
    const { client } = clientFor(
      divergenceResult({
        type: 'some-later-type',
        source: 'service:a',
        target: 'service:b',
        confidence: 0.5,
        reason: 'A type this build does not know about.',
        recommendation: 'Upgrade the MCP server.',
      }),
    )
    const text = (await getDivergences(client, {})).content[0].text
    expect(lineAboveReason(text).trim()).not.toBe('')
    expect(text).toContain('[some-later-type] service:a → service:b')
  })
})

describe('getIncidentCard', () => {
  it('prints the grade and every factor in plain words so the number can be audited (ADR-238, #1976)', async () => {
    const factor = (value: number | null, weight: number) => ({ value, weight, evidence: ['x'] })
    const { client } = clientFor({
      '/graph/incident-card/symbol:api/auth.ts#validateSession': {
        kind: 'incident', id: 't1:s1', at: '2026-08-29T14:03:11.482Z', incidentKind: 'exception',
        service: 'api', affectedNode: 'symbol:api/auth.ts#validateSession', message: 'TypeError',
        locus: null, rootCause: null, headline: 'SERVICE api raised TypeError',
        grade: {
          G: 0, gamma: 0, C: 0.6123, band: 'out', priorsVersion: 'p1',
          gates: {
            policyNotBlock: { passed: true, evidence: [] },
            notSymptomOnly: { passed: true, evidence: [] },
            locusResolves: { passed: false, evidence: ['locus'] },
          },
          factors: {
            evidence: factor(null, 3), locus: factor(null, 2), tests: factor(null, 2), reach: factor(null, 1.5),
            kind: factor(1, 1.5), chain: factor(null, 1), recur: factor(0.289, 1), div: factor(0.7, 1),
          },
          urgency: { value: null, reason: 'no freshness' },
        },
      },
    })
    const res = await getIncidentCard(client, { nodeId: 'symbol:api/auth.ts#validateSession' })
    const text = res.content[0].text
    expect(text).toContain(
      'fix-readiness: 0.00, not enough evidence to act on, held at zero because no code location resolved. Weighted score 0.61 from',
    )
    expect(text).toContain('kind 1.00')
    expect(text).toContain('tests n/a')
    // The prior-set version and the formula symbols stay on the card, off the reader's line.
    expect(text).not.toContain('priors')
    expect(text).not.toContain('p1')
    expect(text).not.toContain('Γ')
  })

  it('renders a node-composed card without printing null for the incident fields (ADR-244)', async () => {
    const reason = 'composed from the graph; no recorded incident for this node'
    const { client } = clientFor({
      '/graph/incident-card/service:cart': {
        kind: 'incident', id: null, at: null, incidentKind: null, service: 'cart',
        affectedNode: 'service:cart', message: null, noIncident: { reason },
        locus: null,
        rootCause: {
          node: 'database:cart-db', reason: 'cart depends on cart-db', confidence: 0.5,
          chain: [
            { node: 'service:cart', grain: 'service', provenance: 'EXTRACTED' },
            { node: 'database:cart-db', grain: 'database', provenance: 'EXTRACTED' },
          ],
        },
        headline: 'SERVICE cart has no recorded incident → root cause cart-db',
      },
    })
    const text = (await getIncidentCard(client, { nodeId: 'service:cart' })).content[0].text
    // Said plainly, not as the card's reason string (#2271).
    expect(text).toContain('no failure recorded for service:cart yet; what follows is what the graph says about it')
    expect(text).not.toContain(reason)
    expect(text).toContain('root cause: database:cart-db')
    expect(text).not.toMatch(/\bnull\b/)
    // It claims only its chain's provenance, never an observed incident.
    expect(text).toContain('provenance: EXTRACTED')
    expect(text).not.toContain('OBSERVED')
  })
})

describe('deploy context from the workload node (ADR-243)', () => {
  const svc = 'service:recommendation'
  const crash = {
    id: 'k8s:deploy:otel-demo:recommendation:crash-loop', timestamp: '2026-10-11T10:00:00.000Z',
    service: 'recommendation', traceId: '', spanId: '', errorType: 'k8s-deploy-failure',
    errorMessage: 'Deployment recommendation is crashlooping (restarts: 6)', affectedNode: svc,
  }
  const ctx = {
    fault: 'crash-loop', waitingReason: 'CrashLoopBackOff', restartCount: 6,
    containerEnv: ['NEO4J_PRODUCT_DATABASE_ENDPOINT=master-neo4j-productdb:7979'],
  }

  it('get_incident_history shows the context read off the node, on its incident', async () => {
    const { client } = clientFor({
      [`/incidents/${svc}?limit=20`]: { count: 1, total: 1, events: [crash] },
      [`/graph/node/${svc}`]: { node: { id: svc, type: 'ServiceNode', name: 'recommendation',
        observedDeployContext: { ...ctx, incidentId: crash.id, observedAt: crash.timestamp } } },
    })
    const text = (await getIncidentHistory(client, { nodeId: svc })).content[0].text
    expect(text).toContain('deploy: crash-loop CrashLoopBackOff restarts=6')
    expect(text).toContain('NEO4J_PRODUCT_DATABASE_ENDPOINT=master-neo4j-productdb:7979')
  })

  it('get_incident_history and get_incident_card quote what the failing system said, on one line', async () => {
    const errorDetail = 'HTTP 500: no quantity\nin order'
    const { client } = clientFor({
      [`/incidents/${svc}?limit=20`]: { count: 1, total: 1, events: [{ ...crash, errorDetail }] },
      [`/graph/node/${svc}`]: { node: { id: svc, type: 'ServiceNode', name: 'recommendation' } },
      [`/graph/incident-card/${svc}`]: {
        kind: 'incident', id: crash.id, at: crash.timestamp, incidentKind: 'connector', service: 'recommendation',
        affectedNode: svc, message: crash.errorMessage, detail: errorDetail, locus: null, rootCause: null, headline: 'h',
      },
    })
    const line = 'the failing system said: "HTTP 500: no quantity in order"'
    expect((await getIncidentHistory(client, { nodeId: svc })).content[0].text).toContain(line)
    expect((await getIncidentCard(client, { nodeId: svc })).content[0].text).toContain(line)
  })

  it('get_incident_card renders the card deployContext it used to drop', async () => {
    const { client } = clientFor({
      [`/graph/incident-card/${svc}`]: {
        kind: 'incident', id: crash.id, at: crash.timestamp, incidentKind: 'connector', service: 'recommendation',
        affectedNode: svc, message: crash.errorMessage, locus: null, rootCause: null,
        headline: 'SERVICE recommendation crashlooping', deployContext: ctx,
      },
    })
    const text = (await getIncidentCard(client, { nodeId: svc })).content[0].text
    expect(text).toContain('deploy: crash-loop CrashLoopBackOff restarts=6')
    expect(text).toContain('NEO4J_PRODUCT_DATABASE_ENDPOINT=master-neo4j-productdb:7979')
  })
})

describe('the card leads with what changed since healthy (ADR-270)', () => {
  it('renders the section right after the incident line, nearest change first', async () => {
    const { client } = clientFor({
      '/graph/incident-card/service:frontend-proxy': {
        kind: 'incident',
        id: 'i1',
        at: '2026-10-18T12:07:20.000Z',
        incidentKind: '5xx',
        service: 'frontend-proxy',
        affectedNode: 'service:frontend-proxy',
        message: 'HTTP 502',
        locus: null,
        rootCause: null,
        changedSinceHealthy: {
          at: '2026-10-18T12:07:10.000Z',
          base: { takenAt: '2026-10-18T12:06:00.000Z' },
          from: 'service:frontend-proxy',
          provenance: 'OBSERVED',
          changes: [
            {
              id: 'k8s:k8s-deployment/astronomy-shop/frontend',
              kind: 'object',
              node: 'infra:k8s-deployment:frontend',
              change: 'modified',
              distance: 2,
              fields: [{ path: '/containers/frontend/env/CART_ADDR', before: {} }],
            },
          ],
        },
        headline: 'SERVICE frontend-proxy HTTP 502 — changed since healthy: k8s-deployment frontend: containers/frontend/env/CART_ADDR removed',
      },
    })
    const text = (await getIncidentCard(client, { nodeId: 'service:frontend-proxy' })).content[0].text
    const lines = text.split('\n')
    const i = lines.findIndex((l) => l.includes('changed since healthy (baseline 2026-10-18T12:06:00.000Z) [OBSERVED]:'))
    expect(i).toBeGreaterThan(0)
    expect(lines[i + 1]).toBe('    k8s-deployment frontend: containers/frontend/env/CART_ADDR removed · 2 hops away')
    expect(lines.findIndex((l) => l.includes('locus:'))).toBeGreaterThan(i)
  })
})

describe('investigate (ADR-258)', () => {
  const nodeCard = (affectedNode: string) => ({
    kind: 'incident',
    id: null,
    at: null,
    incidentKind: null,
    service: affectedNode.replace(/^service:/, ''),
    affectedNode,
    message: null,
    noIncident: { reason: 'composed from the graph; no recorded incident for this node' },
    locus: null,
    rootCause: null,
    headline: `SERVICE ${affectedNode.replace(/^service:/, '')} has no recorded incident`,
  })

  it('composes the card directly when the target is already a node id', async () => {
    const { client, capture } = clientFor({
      '/graph/incident-card/service:cart': nodeCard('service:cart'),
    })
    const text = (await investigate(client, { target: 'service:cart' })).content[0].text
    expect(text).toContain('SERVICE cart has no recorded incident')
    // A node id is used as-is: no resolution note, and no search round trip.
    expect(text).not.toContain('resolved "')
    expect(capture.paths.some((p) => p.includes('/search'))).toBe(false)
  })

  it('resolves a bare name to service:<name> and notes what it resolved', async () => {
    const { client, capture } = clientFor({
      '/graph/incident-card/service:cart': nodeCard('service:cart'),
    })
    const text = (await investigate(client, { target: 'cart' })).content[0].text
    expect(text).toContain('resolved "cart" → service:cart')
    expect(text).toContain('SERVICE cart has no recorded incident')
    // The service node resolved, so it never fell through to search.
    expect(capture.paths.some((p) => p.includes('/search'))).toBe(false)
  })

  it('falls back to semantic resolution when no service node matches', async () => {
    const { client, capture } = clientFor({
      // No service:"checkout flow" node — the service: attempt 404s and it searches.
      // clientFor leaves query params URL-encoded, so key on the encoded space.
      '/search?q=checkout%20flow': {
        query: 'checkout flow',
        matches: [
          { id: 'service:checkout', type: NodeType.ServiceNode, name: 'checkout' },
          { id: 'service:cart', type: NodeType.ServiceNode, name: 'cart' },
        ],
      },
      '/graph/incident-card/service:checkout': nodeCard('service:checkout'),
    })
    const text = (await investigate(client, { target: 'checkout flow' })).content[0].text
    expect(text).toContain('resolved "checkout flow" → service:checkout')
    expect(text).toContain('other matches: service:cart')
    expect(text).toContain('SERVICE checkout has no recorded incident')
    expect(capture.paths.some((p) => p.includes('/search'))).toBe(true)
  })

  // #1481 — the bench's vague targets resolved by text to nodes with no incident,
  // while frontend and frontend-proxy were failing: "why is the astronomy shop
  // failing" → symbol:shipping:src/telemetry_conf.rs#init_otel, "what is failing in
  // astronomy-shop" → infra:k8s-deployment:otel-collector.
  const benchLead = {
    window: { from: '2026-10-17T19:00:00.000Z', to: '2026-10-17T19:10:00.000Z', ms: 600000 },
    total: 367,
    ranked: [
      { node: 'service:frontend', count: 140, windowCount: 140, firstSeen: 'a', latest: 'b', message: 'gRPC UNAVAILABLE', onset: 'new' },
      { node: 'service:frontend-proxy', count: 76, windowCount: 76, firstSeen: 'a', latest: 'b', message: 'HTTP 504', onset: 'new' },
    ],
    trafficSources: [],
  }
  const failingCard = (affectedNode: string) => ({ ...nodeCard(affectedNode), noIncident: undefined, id: 'i1', at: 'b', incidentKind: '5xx', message: 'gRPC UNAVAILABLE', headline: `SERVICE ${affectedNode.replace(/^service:/, '')} gRPC UNAVAILABLE` })

  it('a vague target whose matches are not failing starts from the lead culprit (#1481)', async () => {
    const { client } = clientFor({
      '/search?q=what%20is%20failing%20in%20astronomy-shop': {
        query: 'what is failing in astronomy-shop',
        matches: [
          { id: 'infra:k8s-deployment:otel-collector', type: NodeType.InfraNode, name: 'otel-collector' },
          { id: 'symbol:shipping:src/telemetry_conf.rs#init_otel', type: NodeType.SymbolNode, name: 'init_otel' },
        ],
      },
      '/incidents/lead': benchLead,
      '/graph/incident-card/service:frontend': failingCard('service:frontend'),
    })
    const text = (await investigate(client, { target: 'what is failing in astronomy-shop' })).content[0].text
    expect(text).toContain(`"what is failing in astronomy-shop" names no failing node (closest text match: infra:k8s-deployment:otel-collector, no incidents); starting from NEAT's lead culprit service:frontend`)
    expect(text).toContain('other failing nodes: service:frontend-proxy')
    expect(text).toContain('SERVICE frontend gRPC UNAVAILABLE')
    expect(text).not.toContain('resolved "what is failing')
  })

  it('a failing node among the top matches wins over a better text match', async () => {
    const { client } = clientFor({
      '/search?q=proxy%20timeouts': {
        query: 'proxy timeouts',
        matches: [
          { id: 'infra:container:frontend-proxy', type: NodeType.InfraNode, name: 'frontend-proxy' },
          { id: 'service:frontend-proxy', type: NodeType.ServiceNode, name: 'frontend-proxy' },
        ],
      },
      '/incidents/lead': benchLead,
      '/graph/incident-card/service:frontend-proxy': failingCard('service:frontend-proxy'),
    })
    const text = (await investigate(client, { target: 'proxy timeouts' })).content[0].text
    expect(text).toContain('resolved "proxy timeouts" → service:frontend-proxy (other matches: infra:container:frontend-proxy)')
  })

  it('resolves a symptom the search index misses through ask (#1970)', async () => {
    const q = 'why is /data returning 500s'
    const { client, capture } = clientFor({
      [`/search?q=${encodeURIComponent(q)}`]: { query: q, matches: [] },
      [`/graph/ask?q=${encodeURIComponent(q)}`]: {
        matched: [{ nodeId: 'route:service-a:GET /data', label: 'GET /data', via: 'token', score: 0.65 }],
      },
      '/graph/incident-card/route:service-a:GET /data': nodeCard('route:service-a:GET /data'),
    })
    const text = (await investigate(client, { target: q })).content[0].text
    expect(text).not.toContain("Couldn't resolve")
    expect(text).toContain(`resolved "${q}" → route:service-a:GET /data`)
    expect(capture.paths.some((p) => p.startsWith('/graph/ask'))).toBe(true)
  })

  it('a symptom nothing resolves still starts from the lead culprit when something is failing (#1970)', async () => {
    const q = 'why is everything returning 500s'
    const { client } = clientFor({
      [`/search?q=${encodeURIComponent(q)}`]: { query: q, matches: [] },
      [`/graph/ask?q=${encodeURIComponent(q)}`]: { matched: [] },
      '/incidents/lead': benchLead,
      '/graph/incident-card/service:frontend': failingCard('service:frontend'),
    })
    const text = (await investigate(client, { target: q })).content[0].text
    expect(text).not.toContain("Couldn't resolve")
    expect(text).toContain(`"${q}" names no failing node (no text match); starting from NEAT's lead culprit service:frontend`)
    expect(text).toContain('SERVICE frontend gRPC UNAVAILABLE')
  })

  it('reports an unresolved target instead of erroring the agent to the shell', async () => {
    const { client } = clientFor({
      '/search?q=nonexistent': { query: 'nonexistent', matches: [] },
    })
    const text = (await investigate(client, { target: 'nonexistent' })).content[0].text
    expect(text).toContain(`Couldn't resolve "nonexistent"`)
  })

  it('surfaces a project-not-found as a real error, not a resolution miss', async () => {
    const client = errorClient(new ProjectNotFoundError('ghost', 'GET /graph/incident-card/service:cart'))
    const text = (await investigate(client, { target: 'cart' })).content[0].text
    expect(text).toContain('ghost')
    expect(text).not.toContain('resolved "cart"')
  })
})

describe('sessionIncidentLead (ADR-260, ranked by core ADR-264)', () => {
  const row = (node: string, over: Record<string, unknown> = {}) => ({
    node,
    count: 2,
    windowCount: 2,
    firstSeen: '2026-10-17T10:00:00.000Z',
    latest: '2026-10-17T10:01:00.000Z',
    message: 'boom',
    kind: 'exception',
    onset: 'new',
    ...over,
  })
  const lead = (ranked: unknown[], trafficSources: unknown[] = []) => ({
    window: { from: '2026-10-17T09:51:00.000Z', to: '2026-10-17T10:01:00.000Z', ms: 600000 },
    total: 3,
    ranked,
    trafficSources,
  })

  it("names core's lead culprit and routes to investigate", async () => {
    const { client } = clientFor({
      '/incidents/lead': lead([row('service:cart'), row('service:pay', { onset: 'steady' })]),
    })
    const text = await sessionIncidentLead(client, undefined)
    expect(text).toContain('service:cart')
    expect(text).toContain('investigate("service:cart")')
    expect(text).toContain('2 nodes have open incidents')
  })

  it('a traffic source alone is no lead', async () => {
    const { client } = clientFor({
      '/incidents/lead': lead([], [{ node: 'service:load-generator', count: 91, latest: 'x', message: 'HTTP 500', callees: ['service:flagd'] }]),
    })
    expect(await sessionIncidentLead(client, undefined)).toBeUndefined()
  })

  it('returns undefined when nothing is failing', async () => {
    const { client } = clientFor({ '/incidents/lead': lead([]) })
    expect(await sessionIncidentLead(client, undefined)).toBeUndefined()
  })

  it('swallows a daemon error so an unreachable daemon costs the session nothing', async () => {
    const client = errorClient(new Error('ECONNREFUSED'))
    expect(await sessionIncidentLead(client, undefined)).toBeUndefined()
  })

  it('scopes the read to the named project', async () => {
    const capture = { paths: [] as string[] }
    const { client } = clientFor({ '/projects/alpha/incidents/lead': lead([]) }, capture)
    await sessionIncidentLead(client, 'alpha')
    expect(capture.paths).toContain('/projects/alpha/incidents/lead')
  })
})

describe('staged proposals are listed apart from the settled answer (ADR-310)', () => {
  const staged = [
    { edge: 'CALLS:FRONTIER:file:shop:src/pay.ts->service:ledger', type: 'CALLS', source: 'file:shop:src/pay.ts', target: 'service:ledger', proposer: 'sniper' as const, runId: 'run_1', candidateId: 'cand_1', pr: { repo: 'acme/shop', number: 42 } },
  ]
  const stagedHeader = 'staged, not settled (1): proposed by Sniper or Recon and not part of the answer above'
  const stagedLine = '• CALLS file:shop:src/pay.ts → service:ledger [sniper run run_1, acme/shop#42]'

  it('blast radius prints them after the settled dependents', async () => {
    const { client } = clientFor({
      '/graph/blast-radius/service:shop': {
        origin: 'service:shop',
        totalAffected: 1,
        affectedNodes: [{ nodeId: 'service:web', distance: 1, edgeProvenance: Provenance.OBSERVED, confidence: 0.9 }],
        staged,
      },
    })
    const text = (await getBlastRadius(client, { nodeId: 'service:shop' })).content[0].text
    expect(text).toContain(stagedHeader)
    expect(text).toContain(stagedLine)
    expect(text.indexOf('service:web')).toBeLessThan(text.indexOf(stagedHeader))
    expect(text).toContain('1 dependent node would break')
  })

  it('blast radius with no settled dependents still shows what is staged', async () => {
    const { client } = clientFor({
      '/graph/blast-radius/service:shop': { origin: 'service:shop', totalAffected: 0, affectedNodes: [], staged },
    })
    const text = (await getBlastRadius(client, { nodeId: 'service:shop' })).content[0].text
    expect(text).toContain('service:shop has no settled dependents')
    expect(text).toContain(stagedLine)
  })

  it('divergences print them after the divergences, and alone when there are none', async () => {
    const d = {
      type: 'missing-observed', source: 'service:shop', target: 'service:ledger', edgeType: 'CALLS',
      extracted: { provenance: Provenance.EXTRACTED }, confidence: 0.8, reason: 'r', recommendation: 'x',
    }
    const some = clientFor({ '/graph/divergences': { totalAffected: 1, divergences: [d], observedEdges: 5, staged } })
    const text = (await getDivergences(some.client, {})).content[0].text
    expect(text.indexOf('recommendation: x')).toBeLessThan(text.indexOf(stagedHeader))
    const none = clientFor({ '/graph/divergences': { totalAffected: 0, divergences: [], observedEdges: 5, staged } })
    const alone = (await getDivergences(none.client, {})).content[0].text
    expect(alone).toContain('No divergences found. Proposals are staged against these nodes')
    expect(alone).toContain(stagedLine)
  })

  it('the incident card prints them after its settled fields', async () => {
    const { client } = clientFor({
      '/graph/incident-card/service:shop': {
        kind: 'incident', id: 't:s', at: '2026-12-13T00:00:00.000Z', incidentKind: '5xx', service: 'shop',
        affectedNode: 'service:shop', message: '500', locus: null, rootCause: null, headline: 'SERVICE shop 500', staged,
      },
    })
    const text = (await getIncidentCard(client, { nodeId: 'service:shop' })).content[0].text
    expect(text).toContain(stagedHeader)
    expect(text).toContain(stagedLine)
  })

  it('the incident card puts them after every settled line, the grade included', async () => {
    const factor = (value: number | null, weight: number) => ({ value, weight, evidence: ['x'] })
    const { client } = clientFor({
      '/graph/incident-card/service:shop': {
        kind: 'incident', id: 't:s', at: '2026-12-13T00:00:00.000Z', incidentKind: '5xx', service: 'shop',
        affectedNode: 'service:shop', message: '500', locus: null, rootCause: null, headline: 'SERVICE shop 500', staged,
        deployContext: { fault: 'crash-loop', waitingReason: 'CrashLoopBackOff', restartCount: 3 },
        grade: {
          G: 0, gamma: 0, C: 0.5, band: 'out', priorsVersion: 'p1',
          gates: { policyNotBlock: { passed: true, evidence: [] }, notSymptomOnly: { passed: true, evidence: [] }, locusResolves: { passed: false, evidence: ['locus'] } },
          factors: { evidence: factor(null, 3), locus: factor(null, 2), tests: factor(null, 2), reach: factor(null, 1.5), kind: factor(1, 1.5), chain: factor(null, 1), recur: factor(null, 1), div: factor(null, 1) },
          urgency: { value: null, reason: 'r' },
        },
      },
    })
    const text = (await getIncidentCard(client, { nodeId: 'service:shop' })).content[0].text
    expect(text.indexOf('fix-readiness')).toBeLessThan(text.indexOf(stagedHeader))
    expect(text.indexOf('crash-loop')).toBeLessThan(text.indexOf(stagedHeader))
  })

  it('lists the first ten and counts the rest, with the full count in the header', async () => {
    const many = Array.from({ length: 23 }, (_, i) => ({ ...staged[0]!, edge: `e${i}`, target: `service:t${i}` }))
    const { client } = clientFor({
      '/graph/blast-radius/service:shop': { origin: 'service:shop', totalAffected: 0, affectedNodes: [], staged: many },
    })
    const text = (await getBlastRadius(client, { nodeId: 'service:shop' })).content[0].text
    expect(text).toContain('staged, not settled (23)')
    expect(text).toContain('service:t9 [')
    expect(text).not.toContain('service:t10 [')
    expect(text).toContain('and 13 more')
  })

  it('divergences with no telemetry keep the EXTRACTED-only provenance when only staged edges remain', async () => {
    const { client } = clientFor({ '/graph/divergences': { totalAffected: 0, divergences: [], observedEdges: 0, staged } })
    const text = (await getDivergences(client, {})).content[0].text
    expect(text).toContain('EXTRACTED only (0 OBSERVED edges)')
    expect(text).toContain(stagedLine)
  })

  it('prints nothing when a read carries no staged list', async () => {
    const { client } = clientFor({
      '/graph/blast-radius/service:shop': {
        origin: 'service:shop',
        totalAffected: 1,
        affectedNodes: [{ nodeId: 'service:web', distance: 1, edgeProvenance: Provenance.OBSERVED, confidence: 0.9 }],
      },
    })
    expect((await getBlastRadius(client, { nodeId: 'service:shop' })).content[0].text).not.toContain('staged')
  })
})
