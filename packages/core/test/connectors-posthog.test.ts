import { describe, it, expect, beforeEach } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { mkdtempSync } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import { NodeType, fileId, serviceId, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { runConnectorPoll } from '../src/connectors/index.js'
import { readErrorEvents } from '../src/ingest.js'
import { incidentMatchesNode } from '../src/traverse.js'
import { resetJunctionRateLimiters } from '../src/connectors/junction.js'
import { createPosthogConnector, decodePosthogProjectRef, framePath } from '../src/connectors/posthog/index.js'

// The PostHog connector (connectors.md §10, neat#2243). Rows follow the query API's HogQL answer (`results`, one
// array per row in the selected column order: one row per issue, aggregated by the query) and PostHog's
// `$exception_list` shape.

const KEY = 'phx_' + 'k'.repeat(40)
const T = '2026-12-20T10:00:00.000Z'
const frames = (filename: string, extra: object[] = []) => JSON.stringify([
  { type: 'TypeError', value: "Cannot read property 'total' of undefined", stacktrace: { frames: [...extra, { filename, lineno: 42, function: 'CheckoutScreen', in_app: true }] } },
])
const row = (uuid: string, at: string, list: string, issue = 'iss_1', n = 1) => [issue, n, at, uuid, list, ['1.4.0'], 'iOS', 'Checkout', 'posthog-react-native']

function graph(extraFiles: string[] = []): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  g.addNode(serviceId('mobile'), { id: serviceId('mobile'), type: NodeType.ServiceNode, name: 'mobile', language: 'typescript' } as GraphNode)
  for (const [svc, rel] of [['mobile', 'src/screens/Checkout.tsx'], ...extraFiles.map((f) => f.split(':') as [string, string])]) {
    if (!g.hasNode(serviceId(svc!))) g.addNode(serviceId(svc!), { id: serviceId(svc!), type: NodeType.ServiceNode, name: svc, language: 'typescript' } as GraphNode)
    g.addNode(fileId(svc!, rel!), { id: fileId(svc!, rel!), type: NodeType.FileNode, path: rel } as unknown as GraphNode)
  }
  return g
}

function fakePosthog(results: unknown[][], seen: { url: string; body: { query: { kind: string; query: string } }; auth: string }[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), body: JSON.parse(String(init?.body)), auth: (init?.headers as Record<string, string>).Authorization ?? '' })
    expect(init?.method).toBe('POST')
    return Response.json({ results, columns: [], hasMore: false })
  }) as unknown as typeof fetch
}

async function poll(g: NeatGraph, results: unknown[][], serviceName?: string, seen?: Parameters<typeof fakePosthog>[1], made?: ReturnType<typeof createPosthogConnector>) {
  const { connector, resolveTarget } = made ?? createPosthogConnector(g, { host: 'https://eu.posthog.com', projectId: '123', ...(serviceName ? { serviceName } : {}) }, fakePosthog(results, seen))
  const errorsPath = path.join(mkdtempSync(path.join(os.tmpdir(), 'neat-posthog-')), 'errors.ndjson')
  await runConnectorPoll(connector, { projectDir: os.tmpdir(), credentials: { apiKey: KEY }, errorsPath, since: '2026-12-20T09:00:00.000Z', until: '2026-12-20T11:00:00.000Z' }, g, resolveTarget)
  return readErrorEvents(errorsPath)
}

describe('PostHog connector', () => {
  beforeEach(() => resetJunctionRateLimiters())

  it('counts every event in the window by grouping in the query, newest issues first, reaching back past the last poll', async () => {
    const seen: { url: string; body: { query: { kind: string; query: string } }; auth: string }[] = []
    await poll(graph(), [], undefined, seen)
    expect(seen[0]!.url).toBe('https://eu.posthog.com/api/projects/123/query/')
    expect(seen[0]!.auth).toBe(`Bearer ${KEY}`)
    const q = seen[0]!.body.query
    expect(q.kind).toBe('HogQLQuery')
    expect(q.query).toContain("event = '$exception'")
    // 15 minutes before the last poll, for events a phone sends late.
    expect(q.query).toContain("timestamp > toDateTime('2026-12-20 08:45:00', 'UTC')")
    expect(q.query).toContain('GROUP BY issue ORDER BY last DESC')
    expect(q.query).toContain('count() AS n')
    expect(q.query).toContain("timestamp <= toDateTime('2026-12-20 11:00:00', 'UTC')")
    expect(q.query).not.toMatch(/distinct_id|person/)
  })

  it('groups an issue into one incident on the file its deepest in-app frame names, under that file\'s service', async () => {
    const list = frames('app:///src/screens/Checkout.tsx', [{ filename: 'node_modules/react-native/Libraries/Renderer.js', lineno: 1, in_app: false }])
    const incidents = await poll(graph(), [row('u2', '2026-12-20T10:05:00.000Z', list, 'iss_1', 3)])
    expect(incidents).toHaveLength(1)
    const ev = incidents[0]!
    expect(ev).toMatchObject({
      id: 'posthog:exception:issue:iss_1:u2',
      service: 'mobile',
      errorType: 'posthog-exception',
      affectedNode: fileId('mobile', 'src/screens/Checkout.tsx'),
      attributes: { 'posthog.count': 3, 'posthog.appVersions': '1.4.0', 'posthog.os': 'iOS', 'posthog.frame': 'src/screens/Checkout.tsx:42 in CheckoutScreen' },
    })
    expect(ev.errorMessage).toContain("TypeError: Cannot read property 'total' of undefined (3 times)")
    expect(incidentMatchesNode(ev, serviceId('mobile'))).toBe(true)
  })

  it('lands on no file when two files end with the frame path, and drops without a configured service', async () => {
    const g = graph(['web:src/screens/Checkout.tsx'])
    expect(await poll(g, [row('u1', T, frames('src/screens/Checkout.tsx'))])).toEqual([])
    const [ev] = await poll(g, [row('u1', T, frames('src/screens/Checkout.tsx'))], 'mobile')
    expect(ev?.affectedNode).toBe(serviceId('mobile'))
  })

  it("stores the repo's relative path for the frame, never the device's raw filename", async () => {
    const [ev] = await poll(graph(), [row('u1', T, frames('/Users/someone/dev/shop/src/screens/Checkout.tsx'))])
    expect(ev?.attributes?.['posthog.frame']).toBe('src/screens/Checkout.tsx:42 in CheckoutScreen')
    expect(JSON.stringify(ev)).not.toContain('someone')
  })

  it('writes an issue once while the overlap keeps reading the same newest event', async () => {
    const g = graph()
    const made = createPosthogConnector(g, { host: 'https://eu.posthog.com', projectId: '123' }, fakePosthog([row('u1', T, frames('src/screens/Checkout.tsx'))]))
    expect(await poll(g, [], undefined, undefined, made)).toHaveLength(1)
    expect(await poll(g, [], undefined, undefined, made)).toHaveLength(0)
  })

  it('never lands on a service the graph does not hold', async () => {
    expect(await poll(graph(), [row('u1', T, frames('unknown/file.ts'))], 'ghost')).toEqual([])
  })

  it('scrubs a credential out of the exception text', async () => {
    // Built at runtime so the source holds no string shaped like a real key.
    const fakeKey = ['sk', 'live', 'abcdefghijklmnopqrstuvwx'].join('_')
    const list = JSON.stringify([{ type: 'Error', value: `fetch failed with Authorization: Bearer ${fakeKey}`, stacktrace: { frames: [{ filename: 'src/screens/Checkout.tsx', lineno: 1, in_app: true }] } }])
    const [ev] = await poll(graph(), [row('u1', T, list)])
    expect(ev?.errorMessage).not.toContain(fakeKey)
  })
})

describe('PostHog helpers', () => {
  it('strips schemes and prefixes from a frame path', () => {
    expect(framePath('app:///src/a.ts')).toBe('src/a.ts')
    expect(framePath('webpack:///./src/a.ts')).toBe('src/a.ts')
    expect(framePath('~/src/a.ts')).toBe('src/a.ts')
  })

  it('decodes a hosted projectRef to a PostHog Cloud host only', () => {
    expect(decodePosthogProjectRef('eu:123')).toEqual({ host: 'https://eu.posthog.com', projectId: '123' })
    expect(decodePosthogProjectRef('us:9')).toEqual({ host: 'https://us.posthog.com', projectId: '9' })
    for (const bad of ['evil.example.com:1', 'eu:abc', 'eu:', '']) expect(decodePosthogProjectRef(bad)).toBeNull()
  })
})
