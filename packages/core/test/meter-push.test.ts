import { afterEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { createSpanMeter } from '../src/span-meter.js'
import {
  createMeterPush,
  meterPushFromEnv,
  PUSH_BACKOFF_MAX_MS,
  PUSH_BACKOFF_MIN_MS,
} from '../src/meter-push.js'

// ADR-318: a hosted daemon pushes its project's span meter to the control plane after each flush and at
// shutdown. A failure, a 404 from a control plane without the route, or a 401 backs off, doubling from a
// minute to 15, and counting goes on.

const T0 = Date.parse('2026-12-20T10:00:00Z')

interface Call { url: string; auth: string | undefined; body: unknown }
function fakeFetch(statuses: Array<number | 'throw'>): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, auth: (init.headers as Record<string, string>).authorization, body: JSON.parse(init.body as string) })
    const s = statuses.shift() ?? 204
    if (s === 'throw') throw new TypeError('fetch failed')
    return new Response(null, { status: s })
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

describe('the span meter push (ADR-318)', () => {
  it("sends every boot's days for the project, under the daemon token", async () => {
    const meter = createSpanMeter({ now: () => T0, bootId: 'b1' })
    for (let i = 0; i < 3; i++) meter.count('shop')
    meter.count('other')
    const { fetchImpl, calls } = fakeFetch([204])
    const push = createMeterPush({ meter, project: 'shop', cpUrl: 'https://cp.example/', projectId: 'prj_1', daemonToken: 'tok', fetchImpl, now: () => T0 })
    expect(await push.push()).toBe('sent')
    expect(calls).toEqual([{
      url: 'https://cp.example/internal/projects/prj_1/usage/spans',
      auth: 'Bearer tok',
      body: { boots: [{ bootId: 'b1', days: [{ day: '2026-12-20', spans: 3 }] }] },
    }])
  })

  it('backs off after a failure, doubling from a minute to 15, and a success resets it', async () => {
    let t = T0
    const meter = createSpanMeter({ now: () => t, bootId: 'b1' })
    const logs: string[] = []
    const { fetchImpl, calls } = fakeFetch(['throw', 500, 500, 500, 500, 500, 204, 204])
    const push = createMeterPush({ meter, project: 'p', cpUrl: 'https://cp', projectId: 'prj', daemonToken: 't', fetchImpl, now: () => t, log: (l) => logs.push(l) })
    expect(await push.push()).toBe('failed')
    t += PUSH_BACKOFF_MIN_MS - 1
    expect(await push.push()).toBe('backing-off')
    t += 1
    expect(await push.push()).toBe('failed')
    t += 2 * PUSH_BACKOFF_MIN_MS - 1
    expect(await push.push()).toBe('backing-off')
    t += 1
    expect(await push.push()).toBe('failed') // third failure: now 4 minutes
    t += 4 * PUSH_BACKOFF_MIN_MS
    expect(await push.push()).toBe('failed') // 8
    t += 8 * PUSH_BACKOFF_MIN_MS
    expect(await push.push()).toBe('failed') // capped at 15
    t += PUSH_BACKOFF_MAX_MS - 1
    expect(await push.push()).toBe('backing-off')
    t += 1
    expect(await push.push()).toBe('failed')
    t += PUSH_BACKOFF_MAX_MS
    expect(await push.push()).toBe('sent')
    expect(await push.push()).toBe('sent') // no backoff left after a success
    expect(calls).toHaveLength(8)
    expect(logs.every((l) => /counting goes on/.test(l))).toBe(true)
  })

  it('a 404 is a control plane without the route: said once, backed off; the shutdown push ignores the backoff', async () => {
    const meter = createSpanMeter({ now: () => T0, bootId: 'b1' })
    const logs: string[] = []
    let t = T0
    const { fetchImpl, calls } = fakeFetch([404, 404, 404, 204])
    const push = createMeterPush({ meter, project: 'p', cpUrl: 'https://cp', projectId: 'prj', daemonToken: 't', fetchImpl, now: () => t, log: (l) => logs.push(l) })
    expect(await push.push()).toBe('not-ready')
    expect(await push.push()).toBe('backing-off')
    expect(await push.push({ ignoreBackoff: true })).toBe('not-ready')
    t += PUSH_BACKOFF_MAX_MS
    expect(await push.push()).toBe('not-ready')
    expect(logs.filter((l) => /404/.test(l))).toHaveLength(1)
    t += PUSH_BACKOFF_MAX_MS
    expect(await push.push()).toBe('sent')
    expect(calls).toHaveLength(4)
  })

  it('a 401 is said and backed off', async () => {
    const meter = createSpanMeter({ now: () => T0, bootId: 'b1' })
    const logs: string[] = []
    const { fetchImpl } = fakeFetch([401])
    const push = createMeterPush({ meter, project: 'p', cpUrl: 'https://cp', projectId: 'prj', daemonToken: 't', fetchImpl, now: () => T0, log: (l) => logs.push(l) })
    expect(await push.push()).toBe('unauthorized')
    expect(await push.push()).toBe('backing-off')
    expect(logs[0]).toMatch(/401/)
  })

  it('pushes only with the hosted env and one project', () => {
    const meter = createSpanMeter()
    const env = { NEAT_CP_URL: 'https://cp', NEAT_CP_PROJECT_ID: 'prj', NEAT_AUTH_TOKEN: 't' }
    expect(meterPushFromEnv(meter, 'shop', env)).toBeDefined()
    expect(meterPushFromEnv(meter, null, env)).toBeUndefined()
    for (const k of Object.keys(env)) {
      expect(meterPushFromEnv(meter, 'shop', { ...env, [k]: undefined })).toBeUndefined()
    }
  })
})

describe('a hosted daemon pushes its meter at shutdown (ADR-318)', () => {
  const ENV_KEYS = ['NEAT_HOME', 'PORT', 'OTEL_PORT', 'HOST', 'NEAT_AUTH_TOKEN', 'NEAT_OTEL_TOKEN', 'NEAT_AUTH_PROXY', 'NEAT_PUBLIC_READ', 'NEAT_PROJECT', 'NEAT_PROJECT_PATH', 'NEAT_CP_URL', 'NEAT_CP_PROJECT_ID']
  const cleanup: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanup.length > 0) await cleanup.pop()!().catch(() => {})
  })

  it('posts the spans it counted to the control plane', async () => {
    const posts: { url: string; auth: string | undefined; body: { boots: { days: { spans: number }[] }[] } }[] = []
    const episodePosts: { url: string; body: { episodes: Array<{ state: string; rows: number }> } }[] = []
    const cp = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        // The daemon's other hosted loops (connectors, repo sync) read here too; only the meter push is recorded.
        if (req.method === 'POST' && req.url?.endsWith('/incidents/episodes')) {
          episodePosts.push({ url: req.url, body: JSON.parse(raw) })
          res.statusCode = 204
          return res.end()
        }
        if (req.method === 'POST' && req.url?.endsWith('/usage/spans')) {
          posts.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) })
          res.statusCode = 204
          return res.end()
        }
        res.statusCode = 404
        res.end('{}')
      })
    })
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', () => r()))
    cleanup.push(() => new Promise<void>((r) => cp.close(() => r())))

    const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]] as const))
    for (const k of ENV_KEYS) delete process.env[k]
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-meter-push-home-'))
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-meter-push-proj-')))
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'push-app', version: '0.0.0' }))
    process.env.NEAT_HOME = home
    process.env.HOST = '127.0.0.1'
    process.env.NEAT_CP_URL = `http://127.0.0.1:${(cp.address() as AddressInfo).port}`
    process.env.NEAT_CP_PROJECT_ID = 'prj_push'
    process.env.NEAT_AUTH_TOKEN = 'daemon-token-for-this-test-0123456789'
    cleanup.push(async () => {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      await fs.rm(home, { recursive: true, force: true })
      await fs.rm(dir, { recursive: true, force: true })
    })

    const { startDaemon } = await import('../src/daemon.js')
    const daemon = await startDaemon({ project: 'push-app', projectPath: dir, restPort: 0, otlpPort: 0 })
    let stopped = false
    cleanup.push(async () => { if (!stopped) await daemon.stop() })
    await daemon.initialBootstrap
    const span = (spanId: string) => JSON.stringify({
      resourceSpans: [{
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'push-app' } }] },
        scopeSpans: [{ spans: [{
          traceId: 'aabbccddeeff00112233445566778899', spanId, name: 'GET /upstream', kind: 3,
          startTimeUnixNano: '1770000000000000000', endTimeUnixNano: '1770000000050000000',
          attributes: [{ key: 'server.address', value: { stringValue: 'api.example.test' } }], status: { code: 0 },
        }] }],
      }],
    })
    const auth = { 'content-type': 'application/json', authorization: `Bearer ${process.env.NEAT_AUTH_TOKEN}` }
    for (const id of ['1111111111111111', '2222222222222222']) {
      await fetch(`${daemon.otlpAddress}/v1/traces`, { method: 'POST', headers: auth, body: span(id) })
    }
    // One failing call, so the ledger holds an incident and the project an open episode (ADR-319).
    await fetch(`${daemon.otlpAddress}/v1/traces`, { method: 'POST', headers: auth, body: span('3333333333333333').replace('"status":{"code":0}', '"status":{"code":2,"message":"upstream down"}') })
    const deadline = Date.now() + 10_000
    const counted = async () => {
      const r = await fetch(`${daemon.restAddress}/usage/spans`, { headers: auth })
      return r.ok ? ((await r.json()) as { days: { spans: number }[] }).days.reduce((n, d) => n + d.spans, 0) : 0
    }
    while ((await counted()) < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    expect(await counted()).toBe(3)
    const opened = async () => {
      const r = await fetch(`${daemon.restAddress}/incidents/episodes`, { headers: auth })
      return r.ok ? ((await r.json()) as { total: number }).total : 0
    }
    while ((await opened()) < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))

    await daemon.stop()
    stopped = true
    expect(posts.length).toBeGreaterThan(0)
    const last = posts.at(-1)!
    expect(last.url).toBe('/internal/projects/prj_push/usage/spans')
    expect(last.auth).toBe(`Bearer ${'daemon-token-for-this-test-0123456789'}`)
    expect(last.body.boots[0]!.days.reduce((n, d) => n + d.spans, 0)).toBe(3)
    expect(episodePosts).toHaveLength(1)
    expect(episodePosts[0]!.url).toBe('/internal/projects/prj_push/incidents/episodes')
    // The spans carry a fixed time long past, so the failure is quiet past H with no healthy calls after it.
    expect(episodePosts[0]!.body.episodes.map((e) => e.state)).toEqual(['unconfirmed'])
  }, 60_000)
})
