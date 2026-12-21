import { afterEach, describe, expect, it } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import type { ErrorEvent } from '@neat.is/types'
import { makeGraph } from '../src/graph.js'
import { createEpisodesPush, episodesPushFromEnv, episodeWire } from '../src/episodes-push.js'
import { MITIGATION_QUIET_MS } from '../src/incident-episodes.js'
import { PUSH_BACKOFF_MIN_MS } from '../src/meter-push.js'

// ADR-319, incident-mitigation.md §6: a hosted daemon posts its project's incident episodes that changed since its
// last accepted push, on the span meter's tick. The first push of a boot sends them all.

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})

const T = Date.parse('2026-12-20T10:00:00Z')
const row = (i: number, ms: number, over: Partial<ErrorEvent> = {}): ErrorEvent => ({
  id: `t${i}:s${i}`, timestamp: new Date(ms).toISOString(), service: 'api', traceId: `t${i}`, spanId: `s${i}`,
  errorMessage: 'boom', affectedNode: `service:api${i}`, ...over,
})

async function ledger(rows: ErrorEvent[]): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-episodes-push-'))
  dirs.push(dir)
  const file = path.join(dir, 'errors.ndjson')
  await fs.writeFile(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  return file
}

function fakeFetch(statuses: Array<number | 'throw'> = []) {
  const bodies: Array<{ episodes: Array<Record<string, unknown>> }> = []
  const urls: string[] = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    urls.push(url)
    bodies.push(JSON.parse(init.body as string))
    const s = statuses.shift() ?? 204
    if (s === 'throw') throw new TypeError('fetch failed')
    return new Response(null, { status: s })
  }) as unknown as typeof fetch
  return { fetchImpl, bodies, urls }
}

describe('the incident episodes push (ADR-319)', () => {
  it('sends every episode on the first push, nothing when nothing changed, and only what changed after', async () => {
    let now = T + 60_000
    const file = await ledger([row(1, T), row(2, T + 1000)])
    const graph = makeGraph()
    const { fetchImpl, bodies, urls } = fakeFetch()
    const push = createEpisodesPush({
      project: 'shop', cpUrl: 'https://cp/', projectId: 'prj_1', daemonToken: 't', fetchImpl,
      graph: () => graph, errorsPath: () => file, now: () => now, log: () => {},
    })
    expect(await push.push()).toBe('sent')
    expect(urls[0]).toBe('https://cp/internal/projects/prj_1/incidents/episodes')
    expect(bodies[0]!.episodes.map((e) => [e.id, e.state])).toEqual([['t2:s2', 'open'], ['t1:s1', 'open']])
    expect(await push.push()).toBe('unchanged')
    // Ten quiet minutes later both turn unconfirmed (no edge carries them): both are sent, with reason and side.
    now = T + MITIGATION_QUIET_MS + 2000
    expect(await push.push()).toBe('sent')
    expect(bodies[1]!.episodes.map((e) => [e.id, e.state, e.reason, e.side])).toEqual([
      ['t2:s2', 'unconfirmed', 'no-runtime-evidence', 'neat'],
      ['t1:s1', 'unconfirmed', 'no-runtime-evidence', 'neat'],
    ])
    // A new failure on one: only that episode goes.
    await fs.appendFile(file, JSON.stringify(row(3, now, { affectedNode: 'service:api1', traceId: 't3' })) + '\n')
    expect(await push.push()).toBe('sent')
    expect(bodies[2]!.episodes.map((e) => [e.id, e.rows, e.state])).toEqual([['t1:s1', 2, 'open']])
  })

  it('after a failed push, sends the same episodes again once the backoff has passed', async () => {
    let now = T + 60_000
    const file = await ledger([row(1, T)])
    const { fetchImpl, bodies } = fakeFetch(['throw', 404])
    const push = createEpisodesPush({
      project: 'shop', cpUrl: 'https://cp', projectId: 'prj_1', daemonToken: 't', fetchImpl,
      graph: () => makeGraph(), errorsPath: () => file, now: () => now, log: () => {},
    })
    expect(await push.push()).toBe('failed')
    expect(await push.push()).toBe('backing-off')
    now += PUSH_BACKOFF_MIN_MS
    expect(await push.push()).toBe('not-ready')
    expect(await push.push({ ignoreBackoff: true })).toBe('sent')
    expect(bodies.map((b) => b.episodes.length)).toEqual([1, 1, 1])
  })

  it('sends nothing while the slot is not up, and pushes only with the hosted env and one project', async () => {
    const { fetchImpl, bodies } = fakeFetch()
    const push = createEpisodesPush({ project: 'p', cpUrl: 'https://cp', projectId: 'prj', daemonToken: 't', fetchImpl, graph: () => undefined, errorsPath: () => undefined })
    expect(await push.push()).toBe('unchanged')
    expect(bodies).toEqual([])
    const env = { NEAT_CP_URL: 'https://cp', NEAT_CP_PROJECT_ID: 'prj', NEAT_AUTH_TOKEN: 't' }
    expect(episodesPushFromEnv('p', () => undefined, () => undefined, env)).toBeDefined()
    expect(episodesPushFromEnv(null, () => undefined, () => undefined, env)).toBeUndefined()
    expect(episodesPushFromEnv('p', () => undefined, () => undefined, { ...env, NEAT_CP_URL: undefined })).toBeUndefined()
  })

  it("splits 200 full episodes into posts under the control plane's 256 KiB limit, each accepted as it lands", async () => {
    // 200 episodes of 20 rows, each row id a real trace id and span id (49 bytes), on long node names: c7's
    // measure of a realistic worst case, about 289 KB in one body.
    const hex = (n: number, len: number) => n.toString(16).padStart(len, '0')
    const rows: ErrorEvent[] = []
    for (let e = 0; e < 200; e++) {
      for (let r = 0; r < 20; r++) {
        const n = e * 20 + r
        rows.push(row(n, T + n, {
          id: `${hex(n, 32)}:${hex(n, 16)}`, traceId: hex(n, 32), spanId: hex(n, 16),
          affectedNode: `file:checkout-service-${e}:src/handlers/payments/authorize-card-${e}.ts`,
          dependencyNode: `database:postgresql:orders-primary-${e}.internal.example.com`,
        }))
      }
    }
    const file = await ledger(rows)
    const sizes: number[] = []
    let failNext = false
    const sent: string[][] = []
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = init.body as string
      sizes.push(Buffer.byteLength(body, 'utf8'))
      if (Buffer.byteLength(body, 'utf8') > 256 * 1024) return new Response(null, { status: 413 })
      if (failNext) { failNext = false; return new Response(null, { status: 500 }) }
      sent.push((JSON.parse(body) as { episodes: { id: string }[] }).episodes.map((x) => x.id))
      return new Response(null, { status: 204 })
    }) as unknown as typeof fetch
    let now = T + 60_000
    const push = createEpisodesPush({
      project: 'shop', cpUrl: 'https://cp', projectId: 'prj', daemonToken: 't', fetchImpl,
      graph: () => makeGraph(), errorsPath: () => file, now: () => now, log: () => {},
    })
    expect(await push.push()).toBe('sent')
    expect(sizes.length).toBeGreaterThan(1)
    for (const size of sizes) expect(size).toBeLessThanOrEqual(200_000 + 100)
    expect(new Set(sent.flat()).size).toBe(200)
    expect(await push.push()).toBe('unchanged')

    // Everything turns unconfirmed; the second post fails: the first batch stays accepted, the rest go next time.
    now = T + MITIGATION_QUIET_MS + 10_000
    sent.length = 0
    let calls = 0
    const fetchFailingSecond = (async (url: string, init: RequestInit) => {
      calls++
      if (calls === 2) failNext = true
      return fetchImpl(url, init)
    }) as unknown as typeof fetch
    const push2 = createEpisodesPush({
      project: 'shop', cpUrl: 'https://cp', projectId: 'prj', daemonToken: 't', fetchImpl: fetchFailingSecond,
      graph: () => makeGraph(), errorsPath: () => file, now: () => now, log: () => {},
    })
    expect(await push2.push()).toBe('failed')
    const firstBatch = sent.flat()
    expect(firstBatch.length).toBeGreaterThan(0)
    expect(firstBatch.length).toBeLessThan(200)
    now += 60_000
    sent.length = 0
    expect(await push2.push()).toBe('sent')
    const rest = sent.flat()
    expect(rest.length).toBe(200 - firstBatch.length)
    expect(rest.some((id) => firstBatch.includes(id))).toBe(false)
  }, 60_000)

  it("keeps to the control plane's bounds and sends no evidence", () => {
    const wire = episodeWire({
      id: 'e', firstAt: 'a', lastAt: 'b', rows: 30, source: 'spans',
      nodes: Array.from({ length: 60 }, (_, i) => `n${i}`), services: Array.from({ length: 25 }, (_, i) => `s${i}`),
      rowIds: Array.from({ length: 20 }, (_, i) => `r${i}`), state: 'open',
      evidence: { quietMs: 0, edges: [{ id: 'x', okSinceError: 0, lastErrorAt: 'a' }] },
    })
    expect(wire.nodes).toHaveLength(50)
    expect(wire.services).toHaveLength(20)
    expect(wire.rowIds).toHaveLength(20)
    expect(Object.keys(wire).sort()).toEqual(['firstAt', 'id', 'lastAt', 'nodes', 'rowIds', 'rows', 'services', 'source', 'state'])
  })
})
