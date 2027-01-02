import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import { ConnectorsStatusResponseSchema, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { getPushProviderDispatch, PushProviderDispatch } from '../src/connectors/registry.js'
import type { startConnectorPollLoop } from '../src/connectors/index.js'
import { listHostedConnectorStatus, startHostedConnectors, type HostedConnectorDeps } from '../src/connectors/hosted.js'
import {
  CONNECTOR_STALE_THRESHOLD_MS,
  getConnectorStatus,
  recordConnectorPoll,
  resetConnectorStatus,
} from '../src/connectors/status.js'
import { DEFAULT_PROJECT, getGraph, resetGraph, type NeatGraph } from '../src/graph.js'
import { buildApi } from '../src/api.js'

// connectors.md §8.2 (#2105): a hosted daemon lists the connectors its brokered connections drive on
// GET /connectors, each with the status the tracker records, so the control plane and an end-to-end run can
// tell a connection that is polling from one that is only stored.

const newGraph = (): NeatGraph => new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const IDLE = { state: 'idle', lastPollAt: null, lastOutcome: null, lastError: null, signalsLastPoll: 0 }
const SECRET = 'delivered-access-token-never-listed'

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 })
}

/** A control plane whose connection list is read fresh each pass, and which delivers a credential per provider. */
function cpFetch(get: () => unknown[]): typeof fetch {
  return (async (url: string | URL | Request) => {
    const u = String(url)
    if (u.endsWith('/connections')) return jsonResponse(get())
    const m = /\/connections\/([^/]+)\/credential$/.exec(u)
    if (m) return jsonResponse({ provider: m[1], accessToken: SECRET, expiresAt: null })
    return new Response('not found', { status: 404 })
  }) as unknown as typeof fetch
}

const deps = (fetchImpl: typeof fetch, extra: Partial<HostedConnectorDeps> = {}): HostedConnectorDeps => ({
  cpUrl: 'https://cp.example',
  projectId: 'prj_1',
  daemonToken: 'daemon-auth-token',
  fetchImpl,
  ...extra,
})

/** Starts no real poll: records which connectors were started, so the tracker holds only what hosted.ts wrote. */
const fakeStartLoop = (started: string[] = []) =>
  ((connector) => {
    started.push(connector.provider)
    return vi.fn()
  }) as typeof startConnectorPollLoop

function fakePush(validation: { ok: true } | { ok: false; reason: string } = { ok: true }) {
  const dispatch = {
    validate: vi.fn(async () => validation),
    provision: vi.fn(async () => ({ ok: true as const, options: { drainId: 'drn_1' } })),
    deprovision: vi.fn(async () => ({ ok: true as const })),
  } as unknown as PushProviderDispatch
  return ((provider: string) => (provider === 'vercel' ? dispatch : undefined)) as typeof getPushProviderDispatch
}

const SUPA = { provider: 'supabase', projectRef: 'abcdefghijklmnopqrst' }

describe('listHostedConnectorStatus (connectors.md §8.2)', () => {
  const stops: Array<() => void> = []
  beforeEach(() => resetConnectorStatus())
  afterEach(() => {
    for (const stop of stops.splice(0)) stop()
    resetConnectorStatus()
  })

  it('is empty for a project with no hosted connectors running (a local daemon)', () => {
    expect(listHostedConnectorStatus('orders-api')).toEqual([])
  })

  it('lists a running pull connection, idle until its first tick, then with the tick the loop records', async () => {
    stops.push(
      await startHostedConnectors({
        deps: deps(cpFetch(() => [SUPA])),
        graph: newGraph(),
        projectDir: '/repo',
        project: 'orders-api',
        startLoop: fakeStartLoop(),
      }),
    )
    expect(listHostedConnectorStatus('orders-api')).toEqual([
      { provider: 'supabase', connector: 'supabase', kind: 'pull', status: IDLE },
    ])
    const at = new Date().toISOString()
    recordConnectorPoll('hosted:supabase', { outcome: 'ok', at, signalsLastPoll: 4 })
    expect(listHostedConnectorStatus('orders-api')[0]!.status).toEqual({
      state: 'healthy',
      lastPollAt: at,
      lastOutcome: 'ok',
      lastError: null,
      signalsLastPoll: 4,
    })
    // Another project on the same daemon sees none of it.
    expect(listHostedConnectorStatus('billing')).toEqual([])
  })

  it('lists each connector a fanned-out grant drives, as a skip with the reason while no project is picked', async () => {
    stops.push(
      await startHostedConnectors({
        deps: deps(cpFetch(() => [{ provider: 'gcp', needsProjectSelection: true }])),
        graph: newGraph(),
        projectDir: '/repo',
        project: 'rheos-backend',
        startLoop: fakeStartLoop(),
      }),
    )
    const listed = listHostedConnectorStatus('rheos-backend')
    expect(listed.map((e) => `${e.provider}/${e.connector}`)).toEqual(['gcp/cloud-run', 'gcp/firebase', 'gcp/gcp-lb'])
    for (const e of listed) {
      expect(e.kind).toBe('pull')
      expect(e.status.state).toBe('error')
      expect(e.status.lastPollAt).toBeNull()
      expect(e.status.lastError).toContain('no project selected yet')
    }
  })

  it('reads idle again when a project pick restarts the connection, not the old skip', async () => {
    let conns: unknown[] = [{ provider: 'gcp', needsProjectSelection: true }]
    const started: string[] = []
    stops.push(
      await startHostedConnectors({
        deps: deps(cpFetch(() => conns)),
        graph: newGraph(),
        projectDir: '/repo',
        project: 'rheos-backend',
        startLoop: fakeStartLoop(started),
        intervalMs: 15,
      }),
    )
    conns = [{ provider: 'gcp', projectRef: 'rheoswebapp' }]
    await wait(45)
    expect(started).toEqual(['firebase', 'cloud-run', 'gcp-lb'])
    expect(listHostedConnectorStatus('rheos-backend').map((e) => e.status)).toEqual([IDLE, IDLE, IDLE])
  })

  it('drops a disconnected provider from the list and from the tracker', async () => {
    let conns: unknown[] = [SUPA]
    stops.push(
      await startHostedConnectors({
        deps: deps(cpFetch(() => conns)),
        graph: newGraph(),
        projectDir: '/repo',
        project: 'orders-api',
        startLoop: fakeStartLoop(),
        intervalMs: 15,
      }),
    )
    recordConnectorPoll('hosted:supabase', { outcome: 'ok', at: new Date().toISOString(), signalsLastPoll: 1 })
    conns = []
    await wait(45)
    expect(listHostedConnectorStatus('orders-api')).toEqual([])
    expect(getConnectorStatus('hosted:supabase')).toEqual(IDLE)
  })

  it('empties the list when the hosted plane stops', async () => {
    const stop = await startHostedConnectors({
      deps: deps(cpFetch(() => [SUPA])),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'orders-api',
      startLoop: fakeStartLoop(),
    })
    expect(listHostedConnectorStatus('orders-api')).toHaveLength(1)
    stop()
    expect(listHostedConnectorStatus('orders-api')).toEqual([])
  })

  it('lists a confirmed push drain as healthy, and never as stale, since a drain has no poll cadence', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'neat-hosted-status-'))
    stops.push(
      await startHostedConnectors({
        deps: deps(cpFetch(() => [{ provider: 'vercel', projectRef: 'team_abc' }]), {
          publicUrl: 'https://neat-default.run.app',
        }),
        graph: newGraph(),
        projectDir,
        project: 'orders-api',
        startLoop: fakeStartLoop(),
        pushDispatch: fakePush(),
      }),
    )
    const [entry] = listHostedConnectorStatus('orders-api')
    expect(entry).toMatchObject({ provider: 'vercel', connector: 'vercel', kind: 'push' })
    expect(entry!.status).toMatchObject({ state: 'healthy', lastOutcome: 'ok', signalsLastPoll: 0 })
    const later = Date.now() + 10 * CONNECTOR_STALE_THRESHOLD_MS
    expect(listHostedConnectorStatus('orders-api', later)[0]!.status.state).toBe('healthy')
  })

  it('lists a drain whose delivery test failed as an error with the reason', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'neat-hosted-status-'))
    stops.push(
      await startHostedConnectors({
        deps: deps(cpFetch(() => [{ provider: 'vercel', projectRef: 'team_abc' }]), {
          publicUrl: 'https://neat-default.run.app',
        }),
        graph: newGraph(),
        projectDir,
        project: 'orders-api',
        startLoop: fakeStartLoop(),
        pushDispatch: fakePush({ ok: false, reason: 'vercel rejected the token (401)' }),
      }),
    )
    const [entry] = listHostedConnectorStatus('orders-api')
    expect(entry!.status.state).toBe('error')
    expect(entry!.status.lastPollAt).not.toBeNull()
    expect(entry!.status.lastError).toContain('vercel rejected the token (401)')
  })

  it('lists a drain that could not be checked as a skip', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'neat-hosted-status-'))
    stops.push(
      await startHostedConnectors({
        deps: deps(cpFetch(() => [{ provider: 'vercel', projectRef: 'team_abc' }])), // no public URL
        graph: newGraph(),
        projectDir,
        project: 'orders-api',
        startLoop: fakeStartLoop(),
        pushDispatch: fakePush(),
      }),
    )
    const [entry] = listHostedConnectorStatus('orders-api')
    expect(entry!.status).toMatchObject({ state: 'error', lastPollAt: null })
    expect(entry!.status.lastError).toContain('no public URL')
  })
})

describe('GET /connectors on a hosted daemon (connectors.md §8.2)', () => {
  let stop: (() => void) | undefined
  beforeEach(() => {
    resetGraph()
    resetConnectorStatus()
  })
  afterEach(() => {
    stop?.()
    stop = undefined
    resetConnectorStatus()
  })

  it('answers the hosted list beside an empty connectors list, with no credential in the body', async () => {
    stop = await startHostedConnectors({
      deps: deps(cpFetch(() => [SUPA, { provider: 'gcp', needsProjectSelection: true }])),
      graph: getGraph(),
      projectDir: '/repo',
      project: DEFAULT_PROJECT,
      startLoop: fakeStartLoop(),
    })
    recordConnectorPoll('hosted:supabase', { outcome: 'error', at: new Date().toISOString(), error: 'control plane → HTTP 409' })
    const app = await buildApi({ graph: getGraph() })
    try {
      const res = await app.inject({ method: 'GET', url: '/connectors' })
      expect(res.statusCode).toBe(200)
      const body = res.json()
      expect(body.connectors).toEqual([])
      expect(body.hosted.map((e: { connector: string }) => e.connector)).toEqual([
        'cloud-run',
        'firebase',
        'gcp-lb',
        'supabase',
      ])
      expect(body.hosted[3].status).toMatchObject({ state: 'error', lastError: 'control plane → HTTP 409' })
      expect(res.payload).not.toContain(SECRET)
      expect(res.payload).not.toContain(SUPA.projectRef)
      const parsed = ConnectorsStatusResponseSchema.safeParse(body)
      expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.format())).toBe(true)
    } finally {
      await app.close()
    }
  })

  it('tells a Railway connection refused its request logs from one with no traffic yet, on the same route', async () => {
    const ref = (serviceId: string) =>
      Buffer.from(JSON.stringify({ environmentId: `env-${serviceId}`, serviceId })).toString('base64url')
    const realFetch = globalThis.fetch
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, string> }
      if (query.includes('LatestDeployment')) {
        const node = { id: `dep-${variables.serviceId}`, status: 'SUCCESS', createdAt: '2026-07-03T09:00:00.000Z' }
        return jsonResponse({ data: { deployments: { edges: [{ node }] } } })
      }
      if (query.includes('httpLogs')) {
        return variables.deploymentId === 'dep-refused'
          ? jsonResponse({ data: null, errors: [{ message: 'Not Authorized' }] })
          : jsonResponse({ data: { httpLogs: [] } })
      }
      return jsonResponse({ data: { networkFlowLogs: [] } })
    }) as typeof fetch
    const app = await buildApi({ graph: getGraph() })
    try {
      stop = await startHostedConnectors({
        deps: deps((async (url: string | URL | Request) => {
          const u = String(url)
          if (u.endsWith('/connections')) {
            return jsonResponse([
              { provider: 'railway', connectionId: 'production:acct', projectRef: ref('refused') },
              { provider: 'railway', connectionId: 'staging:acct', projectRef: ref('quiet') },
            ])
          }
          return jsonResponse({ provider: 'railway', accessToken: SECRET, expiresAt: null })
        }) as typeof fetch),
        graph: getGraph(),
        projectDir: '/repo',
        project: DEFAULT_PROJECT,
      })
      const read = async () => (await app.inject({ method: 'GET', url: '/connectors' })).json().hosted as Array<{ connectionId: string; status: Record<string, unknown> }>
      await vi.waitFor(async () => expect((await read()).every((e) => e.status.lastPollAt !== null)).toBe(true))
      const [production, staging] = await read()
      expect(production).toMatchObject({
        connectionId: 'production:acct',
        // A poll that left a warning isn't healthy (#2637).
        status: { state: 'warning', signalsLastPoll: 0, lastWarning: 'request logs not read: Railway GraphQL errors: Not Authorized' },
      })
      expect(staging).toMatchObject({ connectionId: 'staging:acct', status: { state: 'healthy', signalsLastPoll: 0 } })
      expect(staging!.status.lastWarning).toBeUndefined()
    } finally {
      globalThis.fetch = realFetch
      warn.mockRestore()
      await app.close()
    }
  })
})
