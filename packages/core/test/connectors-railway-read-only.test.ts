// The Railway connector only reads (connectors.md section 2, neat#2473). A member-access sign-in can write, so this
// drives the real connector, its poll and its connection check, against a stub GraphQL server and fails if any request
// is not a query, holds a mutation or a subscription, or asks for environment variables or for configuration, which can
// carry them.
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { MultiDirectedGraph } from 'graphology'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { GraphEdge, GraphNode } from '@neat.is/types'
import { createRailwayConnector, type RailwayConnectorConfig } from '../src/connectors/railway/index.js'
import { __resetRailwayAuthStyleCache } from '../src/connectors/railway/client.js'
import { resetJunctionRateLimiters } from '../src/connectors/junction.js'
import { getProviderDispatch } from '../src/connectors/registry.js'
import type { NeatGraph } from '../src/graph.js'

/** Why a GraphQL request body isn't a plain read, or null when it is one. */
function notAReadOnlyQuery(raw: string): string | null {
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return 'the body is not JSON'
  }
  const query = (body as { query?: unknown }).query
  if (typeof query !== 'string') return 'the body carries no query'
  // Strings and comments can't hold an operation, so they're dropped before the document is read.
  const doc = query.replace(/"""[\s\S]*?"""/g, '""').replace(/"(?:\\.|[^"\\])*"/g, '""').replace(/#[^\n]*/g, '')
  if (/\b(mutation|subscription)\b/i.test(doc)) return 'it holds a mutation or a subscription'
  if (/variable/i.test(doc)) return 'it asks for variables'
  // An environment's or a service's config can carry its variables, so no field named for config is read either.
  if (/config/i.test(doc)) return 'it asks for configuration'
  // Every top-level definition is a named query: no shorthand, and no fragment that could stand in for another kind.
  const keywords: string[] = []
  let depth = 0
  let atStart = true
  for (const token of doc.match(/[{}()]|[A-Za-z_][A-Za-z0-9_]*/g) ?? []) {
    if (token === '{' || token === '(') depth++
    else if (token === '}' || token === ')') {
      depth--
      if (depth === 0 && token === '}') atStart = true
    } else if (depth === 0 && atStart) {
      keywords.push(token)
      atStart = false
    }
  }
  if (atStart && keywords.length === 0) return 'it opens with a bare selection'
  if (/^\s*\{/.test(doc) || /}\s*\{/.test(doc)) return 'it holds a bare selection'
  if (keywords.length === 0 || keywords.some((k) => k !== 'query')) return `it opens with ${keywords.join(', ') || 'nothing'}`
  return null
}

const ENV = 'env-read-only'
const SERVICE = 'svc-read-only'

let server: Server
let apiUrl = ''
let bodies: string[] = []
// Bearer is refused once, so the connector's fallback to the project-token header is exercised too.
let refuseBearer = true

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => resolve(b))
  })
}

function answer(query: string): unknown {
  if (query.includes('deployments(')) {
    return { deployments: { edges: [{ node: { id: 'dep-1', status: 'SUCCESS', createdAt: '2026-12-27T00:00:00Z' } }] } }
  }
  if (query.includes('httpLogs(')) {
    return { httpLogs: [{ timestamp: '2026-12-27T00:00:01Z', method: 'GET', path: '/x', httpStatus: 200, totalDuration: 3, requestId: 'r1', deploymentId: 'dep-1', edgeRegion: 'eu' }] }
  }
  if (query.includes('networkFlowLogs(')) return { networkFlowLogs: [] }
  return null
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const raw = await readBody(req)
    bodies.push(raw)
    res.writeHead(200, { 'content-type': 'application/json' })
    if (refuseBearer && req.headers.authorization) {
      refuseBearer = false
      res.end(JSON.stringify({ errors: [{ message: 'Not Authorized' }] }))
      return
    }
    let query = ''
    try {
      query = String((JSON.parse(raw) as { query?: unknown }).query ?? '')
    } catch {
      // Answered as unknown below.
    }
    const data = answer(query)
    res.end(JSON.stringify(data ? { data } : { errors: [{ message: 'unknown field' }] }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql/v2`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

beforeEach(() => {
  bodies = []
  refuseBearer = true
  __resetRailwayAuthStyleCache()
  resetJunctionRateLimiters()
})

function config(): RailwayConnectorConfig {
  return { environmentId: ENV, serviceId: SERVICE, serviceNameById: { [SERVICE]: 'orders' }, apiUrl }
}

function graph(): NeatGraph {
  return new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
}

describe('the Railway connector only reads (connectors.md section 2)', () => {
  it('the check catches a mutation, a subscription, a variables or config read and a shorthand, and passes a plain query', () => {
    const q = (query: string) => JSON.stringify({ query, variables: {} })
    expect(notAReadOnlyQuery(q('query A { me { id } }'))).toBeNull()
    expect(notAReadOnlyQuery(q('query A($v: String) { me(note: "mutation") { id } } # mutation'))).toBeNull()
    expect(notAReadOnlyQuery(q('mutation A { serviceDelete(id: "1") }'))).not.toBeNull()
    expect(notAReadOnlyQuery(q('query A { me { id } } mutation B { x }'))).not.toBeNull()
    expect(notAReadOnlyQuery(q('subscription S { logs }'))).not.toBeNull()
    expect(notAReadOnlyQuery(q('query A { variables(environmentId: "e", serviceId: "s") }'))).not.toBeNull()
    expect(notAReadOnlyQuery(q('query A { environment(id: "e") { config } }'))).not.toBeNull()
    expect(notAReadOnlyQuery(q('query A { environment(id: "e") { id config(decryptVariables: true) } }'))).not.toBeNull()
    expect(notAReadOnlyQuery(q('query A { serviceInstance(id: "s") { rawConfig } }'))).not.toBeNull()
    expect(notAReadOnlyQuery(q('query A { a { b { c } } d }'))).toBeNull()
    expect(notAReadOnlyQuery(q('{ me { id } }'))).not.toBeNull()
    expect(notAReadOnlyQuery(q('query A { me { ...F } } fragment F on User { id }'))).not.toBeNull()
    expect(notAReadOnlyQuery('not json')).not.toBeNull()
  })

  it('every request a poll sends is a named query, with no mutation and no variables or config read', async () => {
    const connector = createRailwayConnector(graph(), config())
    const ctx = { projectDir: '/repo', credentials: { token: 'railway-test-token-not-real' } }
    await connector.poll(ctx)
    await connector.poll({ ...ctx, since: new Date(Date.now() - 60_000).toISOString() })
    // The positive control: the poll reached all three of its reads, and the refused first try was recorded too.
    const all = bodies.join('\n')
    for (const field of ['deployments(', 'httpLogs(', 'networkFlowLogs(']) expect(all).toContain(field)
    expect(bodies.length).toBeGreaterThanOrEqual(6)
    expect(bodies.map(notAReadOnlyQuery).filter(Boolean)).toEqual([])
  })

  it('the connection check sends only a query too', async () => {
    const result = await getProviderDispatch('railway')!.validate({
      credentials: { token: 'railway-test-token-not-real' },
      options: { environmentId: ENV, serviceId: SERVICE, apiUrl },
    })
    expect(result).toEqual({ ok: true })
    expect(bodies.length).toBeGreaterThan(0)
    expect(bodies.map(notAReadOnlyQuery).filter(Boolean)).toEqual([])
  })
})
