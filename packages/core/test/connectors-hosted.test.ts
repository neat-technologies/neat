import { describe, it, expect, vi } from 'vitest'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import {
  getPushProviderDispatch,
  type PushProviderDispatch,
  type ValidateInput,
} from '../src/connectors/registry.js'
import type { GraphEdge, GraphNode } from '@neat.is/types'
import {
  startConnectorPollLoop,
  type ConnectorContext,
  type ObservedConnector,
  type ObservedSignal,
  type ResolveConnectorTarget,
} from '../src/connectors/index.js'
import {
  createHostedCredentialSource,
  maybeStartHostedConnectors,
  parseFirebaseServiceMap,
  parseServiceNameMap,
  startHostedConnectors,
  type HostedConnectorDeps,
} from '../src/connectors/hosted.js'
import type { NeatGraph } from '../src/graph.js'
import { packCloudRunTargetName, CLOUD_RUN_TARGET_KIND } from '../src/connectors/cloud-run/types.js'
import { encodePlanetscaleTargetRef } from '../src/connectors/planetscale/target-ref.js'
import { packGcpLbTargetName, GCP_LB_TARGET_KIND } from '../src/connectors/gcp-lb/types.js'

const flush = () => new Promise((r) => setTimeout(r, 5))
const newGraph = (): NeatGraph => new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
const nullResolve: ResolveConnectorTarget = () => null

// A fake connector that records the credentials each poll() was handed — enough to prove the loop refreshed
// them, without any real provider call.
class RecordingConnector implements ObservedConnector {
  readonly provider = 'fake'
  readonly seen: Record<string, unknown>[] = []
  async poll(ctx: ConnectorContext): Promise<ObservedSignal[]> {
    this.seen.push(ctx.credentials)
    return []
  }
}

const deps = (fetchImpl: typeof fetch): HostedConnectorDeps => ({
  cpUrl: 'https://cp.example',
  projectId: 'prj_1',
  daemonToken: 'daemon-auth-token',
  fetchImpl,
})

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 })
}

describe('startConnectorPollLoop — refreshCredentials seam (hosted profile)', () => {
  it('polls with the freshly-resolved credential, not the static ctx.credentials', async () => {
    const connector = new RecordingConnector()
    const stop = startConnectorPollLoop(
      connector,
      { projectDir: '/repo', credentials: { stale: true } },
      newGraph(),
      nullResolve,
      { intervalMs: 3_600_000, refreshCredentials: async () => ({ managementToken: 'fresh-token' }) },
    )
    await flush()
    stop()
    expect(connector.seen).toEqual([{ managementToken: 'fresh-token' }])
  })

  it('skips the poll when the broker fails — never runs a poll on an absent credential', async () => {
    const connector = new RecordingConnector()
    const onError = vi.fn()
    const stop = startConnectorPollLoop(
      connector,
      { projectDir: '/repo', credentials: {} },
      newGraph(),
      nullResolve,
      {
        intervalMs: 3_600_000,
        onError,
        refreshCredentials: async () => {
          throw new Error('control plane 401')
        },
      },
    )
    await flush()
    stop()
    expect(connector.seen).toHaveLength(0)
    expect(onError).toHaveBeenCalledOnce()
  })

  it('leaves ctx.credentials untouched in the local profile (no refresher)', async () => {
    const connector = new RecordingConnector()
    const stop = startConnectorPollLoop(
      connector,
      { projectDir: '/repo', credentials: { local: 'creds' } },
      newGraph(),
      nullResolve,
      { intervalMs: 3_600_000 },
    )
    await flush()
    stop()
    expect(connector.seen).toEqual([{ local: 'creds' }])
  })
})

describe('createHostedCredentialSource', () => {
  it('maps a Supabase access token to managementToken and caches it until near expiry', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        provider: 'supabase',
        accessToken: 'at1',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    ) as unknown as typeof fetch
    const source = createHostedCredentialSource('supabase', deps(fetchImpl))

    expect(await source()).toEqual({ managementToken: 'at1' })
    expect(await source()).toEqual({ managementToken: 'at1' })
    // Cached — the second call didn't hit the control plane again.
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledOnce()
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://cp.example/internal/projects/prj_1/connections/supabase/credential')
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer daemon-auth-token')
  })

  it('refetches when the cached token is within the refresh skew of expiry', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ provider: 'supabase', accessToken: 'short', expiresAt: new Date(Date.now() + 1_000).toISOString() }),
    ) as unknown as typeof fetch
    const source = createHostedCredentialSource('supabase', deps(fetchImpl))
    await source()
    await source()
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(2)
  })

  it('treats a null expiry (token-paste) as non-expiring and fetches once', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ provider: 'railway', accessToken: 'rw_live', expiresAt: null }),
    ) as unknown as typeof fetch
    const source = createHostedCredentialSource('railway', deps(fetchImpl))
    expect(await source()).toEqual({ token: 'rw_live' })
    await source()
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledOnce()
  })

  it('maps a Cloudflare access token to apiToken, the key its connector reads', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        provider: 'cloudflare',
        accessToken: 'cf_at',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        projectRef: 'acc_1',
      }),
    ) as unknown as typeof fetch
    const source = createHostedCredentialSource('cloudflare', deps(fetchImpl))
    expect(await source()).toEqual({ apiToken: 'cf_at' })
    const [url] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string]
    expect(url).toBe('https://cp.example/internal/projects/prj_1/connections/cloudflare/credential')
  })

  it('maps a delivered Neon observer connection string to connectionString, fetched once', async () => {
    // The CP provisions a neat_observer role at the picker step and delivers its connection string with no
    // expiry (neat-infra NeonConnectDriver); the Postgres-backed connector reads it as `connectionString`.
    const uri = 'postgresql://neat_observer:pw@ep-x.neon.tech/neondb?sslmode=require'
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ provider: 'neon', accessToken: uri, expiresAt: null, projectRef: 'p-1' }),
    ) as unknown as typeof fetch
    const source = createHostedCredentialSource('neon', deps(fetchImpl))
    expect(await source()).toEqual({ connectionString: uri })
    await source()
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledOnce()
    const [url] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string]
    expect(url).toBe('https://cp.example/internal/projects/prj_1/connections/neon/credential')
  })

  it('maps a delivered PlanetScale OAuth token to accessToken (sent as Bearer, not id:token)', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        provider: 'planetscale',
        accessToken: 'pscale_oauth_abc',
        expiresAt: new Date(Date.now() + 30 * 24 * 3_600_000).toISOString(),
      }),
    ) as unknown as typeof fetch
    const source = createHostedCredentialSource('planetscale', deps(fetchImpl))
    expect(await source()).toEqual({ accessToken: 'pscale_oauth_abc' })
  })

  it('maps a delivered Stripe restricted key to apiKey', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ provider: 'stripe', accessToken: 'rk_test_abc', expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
    ) as unknown as typeof fetch
    const source = createHostedCredentialSource('stripe', deps(fetchImpl))
    expect(await source()).toEqual({ apiKey: 'rk_test_abc' })
  })

  it('maps a delivered PostHog personal key to apiKey', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ provider: 'posthog', accessToken: 'phx_abc', expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
    ) as unknown as typeof fetch
    expect(await createHostedCredentialSource('posthog', deps(fetchImpl))()).toEqual({ apiKey: 'phx_abc' })
  })
})

describe('startHostedConnectors — discovery + wiring', () => {
  function cpFetch(connections: unknown): typeof fetch {
    return (async (url: string | URL | Request) => {
      const u = String(url)
      if (u.endsWith('/connections')) return jsonResponse(connections)
      if (u.endsWith('/supabase/credential')) {
        return jsonResponse({
          provider: 'supabase',
          accessToken: 'at1',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch
  }

  it('starts one loop for a project-bound Supabase connection and skips the rest', async () => {
    const started: { provider: string; refreshCredentials?: () => Promise<Record<string, unknown>> }[] = []
    const startLoop = ((connector, _ctx, _graph, _resolve, options) => {
      started.push({ provider: connector.provider, refreshCredentials: options?.refreshCredentials })
      return () => {}
    }) as typeof startConnectorPollLoop
    const skips: string[] = []

    const stop = await startHostedConnectors({
      deps: deps(
        cpFetch([
          { provider: 'supabase', projectRef: 'abcdefghijklmnopqrst' },
          { provider: 'railway', needsProjectSelection: true },
          { provider: 'mystery', projectRef: 'x' },
          { provider: 'eas', needsProjectSelection: true },
        ]),
      ),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'orders-api',
      onSkip: (provider) => skips.push(provider),
      startLoop,
    })

    expect(started.map((s) => s.provider)).toEqual(['supabase'])
    expect(skips).toContain('railway') // no project picked
    expect(skips).toContain('mystery') // no pull connector
    expect(skips).toContain('eas') // no Expo app picked

    // The wired credential source pulls a live token from the control plane.
    expect(await started[0]!.refreshCredentials!()).toEqual({ managementToken: 'at1' })
    stop()
  })

  it('starts a Railway loop for a picked composite ref, and skips a malformed one', async () => {
    // The picker packs (environmentId, serviceId, serviceName) into projectRef as a base64url composite; the
    // daemon decodes it into the connector's pull options (connectors/railway/target-ref.ts).
    const goodRef = Buffer.from(
      JSON.stringify({ environmentId: 'env_1', serviceId: 'svc_9', serviceName: 'api' }),
    ).toString('base64url')
    const started: string[] = []
    const startLoop = ((connector) => {
      started.push(connector.provider)
      return () => {}
    }) as typeof startConnectorPollLoop
    const skips: string[] = []
    const fetchImpl = (async (url: string | URL | Request) => {
      const u = String(url)
      if (u.endsWith('/connections')) {
        return jsonResponse([
          { provider: 'railway', projectRef: goodRef },
          { provider: 'railway', projectRef: 'not-a-real-ref' },
        ])
      }
      if (u.endsWith('/railway/credential')) {
        return jsonResponse({ provider: 'railway', accessToken: 'rw_live', expiresAt: null })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    const stop = await startHostedConnectors({
      deps: deps(fetchImpl),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'orders-api',
      onSkip: (provider) => skips.push(provider),
      startLoop,
    })

    // The valid ref decodes into runnable options and starts a loop; the malformed one drops honestly.
    expect(started).toEqual(['railway'])
    expect(skips).toContain('railway')
    stop()
  })

  it('starts a Cloudflare loop for a picked account, and skips a connection with no account yet', async () => {
    // A Cloudflare connection is bound to one account; its id arrives as projectRef and becomes the
    // connector's accountId.
    const started: Array<{ provider: string; accountId: unknown }> = []
    const startLoop = ((connector) => {
      started.push({
        provider: connector.provider,
        accountId: (connector as unknown as { config?: { accountId?: unknown } }).config?.accountId,
      })
      return () => {}
    }) as typeof startConnectorPollLoop
    const skips: Array<[string, string]> = []
    const fetchImpl = (async (url: string | URL | Request) => {
      const u = String(url)
      if (u.endsWith('/connections')) {
        return jsonResponse([
          { provider: 'cloudflare', projectRef: 'acc_1' },
          { provider: 'cloudflare', needsProjectSelection: true },
        ])
      }
      if (u.endsWith('/cloudflare/credential')) {
        return jsonResponse({ provider: 'cloudflare', accessToken: 'cf_at', expiresAt: null, projectRef: 'acc_1' })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    const stop = await startHostedConnectors({
      deps: deps(fetchImpl),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'orders-api',
      onSkip: (provider, reason) => skips.push([provider, reason]),
      startLoop,
    })

    expect(started.map((s) => s.provider)).toEqual(['cloudflare'])
    // The unpicked connection is the only skip, and for the right reason: the picked one had a mapping.
    expect(skips).toEqual([['cloudflare', expect.stringMatching(/no project selected/)]])
    stop()
  })

  it('starts a Neon loop for a picked project, and skips one still waiting on a pick', async () => {
    const started: { provider: string; refreshCredentials?: () => Promise<Record<string, unknown>> }[] = []
    const startLoop = ((connector, _ctx, _graph, _resolve, options) => {
      started.push({ provider: connector.provider, refreshCredentials: options?.refreshCredentials })
      return () => {}
    }) as typeof startConnectorPollLoop
    const skips: string[] = []
    const uri = 'postgresql://neat_observer:pw@ep-x.neon.tech/neondb?sslmode=require'
    const fetchImpl = (async (url: string | URL | Request) => {
      const u = String(url)
      if (u.endsWith('/connections')) {
        return jsonResponse([
          { provider: 'neon', projectRef: 'p-1' },
          { provider: 'neon', needsProjectSelection: true },
        ])
      }
      if (u.endsWith('/neon/credential')) {
        return jsonResponse({ provider: 'neon', accessToken: uri, expiresAt: null, projectRef: 'p-1' })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    const stop = await startHostedConnectors({
      deps: deps(fetchImpl),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'orders-api',
      onSkip: (provider) => skips.push(provider),
      startLoop,
    })

    expect(started.map((s) => s.provider)).toEqual(['neon'])
    expect(skips).toContain('neon') // the one with no project picked yet
    expect(await started[0]!.refreshCredentials!()).toEqual({ connectionString: uri })
    stop()
  })

  it('starts a PlanetScale loop for a picked (org, database, branch) ref, and skips a malformed one', async () => {
    const goodRef = encodePlanetscaleTargetRef({ organization: 'acme', database: 'shop', branch: 'main' })
    const started: { provider: string; refreshCredentials?: () => Promise<Record<string, unknown>> }[] = []
    const startLoop = ((connector, _ctx, _graph, _resolve, options) => {
      started.push({ provider: connector.provider, refreshCredentials: options?.refreshCredentials })
      return () => {}
    }) as typeof startConnectorPollLoop
    const skips: string[] = []
    const fetchImpl = (async (url: string | URL | Request) => {
      const u = String(url)
      if (u.endsWith('/connections')) {
        return jsonResponse([
          { provider: 'planetscale', projectRef: goodRef },
          { provider: 'planetscale', projectRef: 'not-a-real-ref' },
        ])
      }
      if (u.endsWith('/planetscale/credential')) {
        return jsonResponse({
          provider: 'planetscale',
          accessToken: 'pscale_oauth_abc',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    const stop = await startHostedConnectors({
      deps: deps(fetchImpl),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'orders-api',
      onSkip: (provider) => skips.push(provider),
      startLoop,
    })

    expect(started.map((s) => s.provider)).toEqual(['planetscale'])
    expect(skips).toContain('planetscale')
    expect(await started[0]!.refreshCredentials!()).toEqual({ accessToken: 'pscale_oauth_abc' })
    stop()
  })

  it('starts nothing and reports a skip when the control plane connection list is unreachable', async () => {
    const failing = (async () => new Response('nope', { status: 503 })) as unknown as typeof fetch
    const skips: string[] = []
    const startLoop = vi.fn(() => () => {}) as unknown as typeof startConnectorPollLoop
    const stop = await startHostedConnectors({
      deps: deps(failing),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'orders-api',
      onSkip: (provider) => skips.push(provider),
      startLoop,
    })
    expect((startLoop as unknown as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled()
    expect(skips).toEqual(['(all)'])
    stop()
  })
})

describe('startHostedConnectors — periodic re-list (#1217)', () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const SUPA = { provider: 'supabase', projectRef: 'abcdefghijklmnopqrst' }

  /** A fetch double whose /connections answer is read fresh from `get()` each call, so a test can change the
   *  connected set between passes. Serves the supabase credential too. `failFirstList` 503s the first list. */
  function dynFetch(get: () => unknown[], opts: { failFirstList?: boolean } = {}): typeof fetch {
    let listCalls = 0
    return (async (url: string | URL | Request) => {
      const u = String(url)
      if (u.endsWith('/connections')) {
        listCalls += 1
        if (opts.failFirstList && listCalls === 1) return new Response('nope', { status: 503 })
        return jsonResponse(get())
      }
      if (u.endsWith('/supabase/credential')) {
        return jsonResponse({ provider: 'supabase', accessToken: 'at1', expiresAt: new Date(Date.now() + 3_600_000).toISOString() })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch
  }

  const recordingStartLoop = (started: string[], stops: ReturnType<typeof vi.fn>[]) =>
    ((connector) => {
      started.push(connector.provider)
      const stop = vi.fn()
      stops.push(stop)
      return stop
    }) as typeof startConnectorPollLoop

  it('picks up a provider connected after boot on the next re-list', async () => {
    let conns: unknown[] = []
    const started: string[] = []
    const stops: ReturnType<typeof vi.fn>[] = []
    const stop = await startHostedConnectors({
      deps: deps(dynFetch(() => conns)),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'orders-api',
      startLoop: recordingStartLoop(started, stops),
      intervalMs: 15,
    })
    expect(started).toEqual([]) // nothing connected at boot
    conns = [SUPA] // customer connects Supabase while the daemon runs
    await wait(45)
    expect(started).toEqual(['supabase'])
    stop()
  })

  it('stops the loops for a connection removed from the control plane', async () => {
    let conns: unknown[] = [SUPA]
    const started: string[] = []
    const stops: ReturnType<typeof vi.fn>[] = []
    const stop = await startHostedConnectors({
      deps: deps(dynFetch(() => conns)),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'orders-api',
      startLoop: recordingStartLoop(started, stops),
      intervalMs: 15,
    })
    expect(started).toEqual(['supabase'])
    conns = [] // disconnected
    await wait(45)
    expect(stops[0]).toHaveBeenCalled()
    stop()
  })

  it('leaves an unchanged connection running — no teardown, no restart, across re-lists', async () => {
    const conns: unknown[] = [SUPA]
    const started: string[] = []
    const stops: ReturnType<typeof vi.fn>[] = []
    const stop = await startHostedConnectors({
      deps: deps(dynFetch(() => conns)),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'orders-api',
      startLoop: recordingStartLoop(started, stops),
      intervalMs: 15,
    })
    await wait(50) // several re-list passes
    expect(started).toEqual(['supabase']) // started once, never restarted
    expect(stops[0]).not.toHaveBeenCalled() // never torn down
    stop()
  })

  it('restarts a connection when its project selection changes (pending -> picked)', async () => {
    let conns: unknown[] = [{ provider: 'gcp', needsProjectSelection: true }]
    const started: string[] = []
    const stops: ReturnType<typeof vi.fn>[] = []
    const stop = await startHostedConnectors({
      deps: deps(dynFetch(() => conns)),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'rheos-backend',
      startLoop: recordingStartLoop(started, stops),
      intervalMs: 15,
    })
    expect(started).toEqual([]) // pending selection: no runnable loops yet
    conns = [{ provider: 'gcp', projectRef: 'rheoswebapp' }] // project picked
    await wait(45)
    expect(started).toEqual(['firebase', 'cloud-run', 'gcp-lb']) // fans out on the re-list
    stop()
  })

  it('stop() tears every loop down and halts the schedule', async () => {
    const conns: unknown[] = [SUPA]
    const started: string[] = []
    const stops: ReturnType<typeof vi.fn>[] = []
    const stop = await startHostedConnectors({
      deps: deps(dynFetch(() => conns)),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'orders-api',
      startLoop: recordingStartLoop(started, stops),
      intervalMs: 15,
    })
    expect(started).toHaveLength(1)
    stop()
    expect(stops[0]).toHaveBeenCalled()
    await wait(45)
    expect(started).toHaveLength(1) // no further passes after stop
  })

  it('recovers on the next re-list when the control plane is down at boot', async () => {
    const conns: unknown[] = [SUPA]
    const started: string[] = []
    const stops: ReturnType<typeof vi.fn>[] = []
    const skips: string[] = []
    const stop = await startHostedConnectors({
      deps: deps(dynFetch(() => conns, { failFirstList: true })),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'orders-api',
      onSkip: (provider) => skips.push(provider),
      startLoop: recordingStartLoop(started, stops),
      intervalMs: 15,
    })
    expect(skips).toContain('(all)') // boot list read failed
    expect(started).toEqual([])
    await wait(45)
    expect(started).toEqual(['supabase']) // the recovering pass starts it
    stop()
  })
})

describe('maybeStartHostedConnectors — env gate', () => {
  it('is a no-op when the hosted env is absent (local daemon), touching no control plane', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const stop = await maybeStartHostedConnectors({
      graph: newGraph(),
      projectDir: '/repo',
      project: 'orders-api',
      env: {}, // no NEAT_CP_URL / NEAT_CP_PROJECT_ID / NEAT_AUTH_TOKEN
      fetchImpl,
    })
    expect(typeof stop).toBe('function')
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled()
    stop()
  })

  it('starts discovery when the hosted env is present', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse([])) as unknown as typeof fetch
    const stop = await maybeStartHostedConnectors({
      graph: newGraph(),
      projectDir: '/repo',
      project: 'orders-api',
      env: { NEAT_CP_URL: 'https://cp.example', NEAT_CP_PROJECT_ID: 'prj_1', NEAT_AUTH_TOKEN: 'daemon-auth-token' },
      fetchImpl,
    })
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledOnce()
    stop()
  })
})

describe('Firebase hosted delivery', () => {
  const future = () => new Date(Date.now() + 3_600_000).toISOString()

  it('maps the delivered gcp token and the picked project ref into the connector credential', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ provider: 'gcp', accessToken: 'ya29.at', expiresAt: future(), projectRef: 'rheoswebapp' }),
    ) as unknown as typeof fetch
    const source = createHostedCredentialSource('gcp', deps(fetchImpl))
    expect(await source()).toEqual({ projectId: 'rheoswebapp', accessToken: 'ya29.at' })
  })

  it('fails the tick when a Firebase credential arrives without a project ref', async () => {
    const fetchImpl = (async () =>
      jsonResponse({ provider: 'gcp', accessToken: 'ya29.at', expiresAt: future() })) as unknown as typeof fetch
    await expect(createHostedCredentialSource('gcp', deps(fetchImpl))()).rejects.toThrow(/project ref/)
  })

  function cpFetch(): typeof fetch {
    return (async (url: string | URL | Request) => {
      if (String(url).endsWith('/connections')) {
        return jsonResponse([{ provider: 'gcp', projectRef: 'rheoswebapp' }])
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch
  }

  it('fans a gcp connection out to Firebase, Cloud Run and gcp-lb loops', async () => {
    const started: string[] = []
    const startLoop = ((connector) => {
      started.push(connector.provider)
      return () => {}
    }) as typeof startConnectorPollLoop
    const stop = await startHostedConnectors({
      deps: deps(cpFetch()),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'rheos-backend',
      firebaseServiceMap: { cloudRun: { 'generate-post': 'rheos-backend' } },
      startLoop,
    })
    expect(started).toEqual(['firebase', 'cloud-run', 'gcp-lb'])
    stop()
  })

  it('shares one gcp credential fetch across every connector the connection drives', async () => {
    const urls: string[] = []
    const fetchImpl = (async (url: string | URL | Request) => {
      urls.push(String(url))
      if (String(url).endsWith('/connections')) return jsonResponse([{ provider: 'gcp', projectRef: 'rheoswebapp' }])
      return jsonResponse({ provider: 'gcp', accessToken: 'ya29.at', expiresAt: future(), projectRef: 'rheoswebapp' })
    }) as unknown as typeof fetch
    const refreshers: (() => Promise<Record<string, unknown>>)[] = []
    const startLoop = ((_c, _ctx, _g, _r, options) => {
      refreshers.push(options!.refreshCredentials!)
      return () => {}
    }) as typeof startConnectorPollLoop
    await startHostedConnectors({
      deps: deps(fetchImpl),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'rheos-backend',
      firebaseServiceMap: { cloudRun: { 'generate-post': 'rheos-backend' } },
      startLoop,
    })
    expect(refreshers).toHaveLength(3)
    for (const refresh of refreshers) {
      expect(await refresh()).toEqual({ projectId: 'rheoswebapp', accessToken: 'ya29.at' })
    }
    expect(urls).toContain('https://cp.example/internal/projects/prj_1/connections/gcp/credential')
    // Three connectors, one shared source: the control plane is asked once, not three times.
    expect(urls.filter((u) => u.endsWith('/gcp/credential'))).toHaveLength(1)
    expect(urls.some((u) => u.includes('/connections/firebase/'))).toBe(false)
  })

  it('starts Firebase with no service map at all — the mapping is inferred, not configured', async () => {
    const started: string[] = []
    const skips: string[] = []
    const startLoop = ((connector) => {
      started.push(connector.provider)
      return () => {}
    }) as typeof startConnectorPollLoop
    await startHostedConnectors({
      deps: deps(cpFetch()),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'orders-api',
      onSkip: (provider) => skips.push(provider),
      startLoop,
    })
    expect(started).toEqual(['firebase', 'cloud-run', 'gcp-lb'])
    expect(skips).toEqual([])
  })

  describe('parseFirebaseServiceMap', () => {
    it('parses a valid map', () => {
      expect(
        parseFirebaseServiceMap(JSON.stringify({ cloudRun: { a: 'svc-a' }, hosting: { site: 'web' } })),
      ).toEqual({ cloudRun: { a: 'svc-a' }, hosting: { site: 'web' } })
    })

    it.each([
      ['absent', undefined],
      ['empty string', ''],
      ['not JSON', '{nope'],
      ['an array', '[]'],
      ['an empty object', '{}'],
      ['a non-string value', JSON.stringify({ cloudRun: { a: 1 } })],
      ['an empty service name', JSON.stringify({ cloudRun: { a: '' } })],
      ['a non-object group', JSON.stringify({ functions: 'x' })],
      ['an empty group', JSON.stringify({ functions: {} })],
    ])('returns undefined for %s', (_label, raw) => {
      expect(parseFirebaseServiceMap(raw as string | undefined)).toBeUndefined()
    })
  })
})

describe('startHostedConnectors — push providers (a Vercel drain, ADR-146)', () => {
  // The CP reports one Vercel connection whose projectRef is the team the token can act for, and delivers a
  // long-lived (token-paste) credential for it.
  function vercelCpFetch(connections: unknown = [{ provider: 'vercel', projectRef: 'team_abc' }]): typeof fetch {
    return (async (url: string | URL | Request) => {
      const u = String(url)
      if (u.endsWith('/connections')) return jsonResponse(connections)
      if (u.endsWith('/vercel/credential')) {
        return jsonResponse({ provider: 'vercel', accessToken: 'vc_token', expiresAt: null })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch
  }

  // A fake push dispatch standing in for PUSH_PROVIDER_DISPATCH.vercel — records what validate/provision
  // were handed, so the hosted path is asserted without a Drains API.
  function fakePush(validation: { ok: true } | { ok: false; reason: string } = { ok: true }) {
    const validate = vi.fn(async () => validation)
    const provision = vi.fn(async () => ({ ok: true as const, options: { drainId: 'drn_1' } }))
    const deprovision = vi.fn(async () => ({ ok: true as const }))
    const dispatch = { validate, provision, deprovision } as unknown as PushProviderDispatch
    const lookup = ((provider: string) => (provider === 'vercel' ? dispatch : undefined)) as typeof getPushProviderDispatch
    return { validate, provision, lookup }
  }

  it('runs validate → provision once with the brokered token, the daemon OTLP bearer, the team id and the public endpoint; a restart re-validates only', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'neat-hosted-push-'))
    const push = fakePush()
    const provisioned: string[] = []
    const startLoop = vi.fn(() => () => {}) as unknown as typeof startConnectorPollLoop
    const run = () =>
      startHostedConnectors({
        deps: { ...deps(vercelCpFetch()), publicUrl: 'https://neat-default.run.app/', otelToken: 'otel-bearer' },
        graph: newGraph(),
        projectDir,
        project: 'orders-api',
        onProvisioned: (provider) => provisioned.push(provider),
        startLoop,
        pushDispatch: push.lookup,
      })

    await run()
    expect(push.validate).toHaveBeenCalledOnce()
    expect(push.provision).toHaveBeenCalledOnce()
    const [call] = push.provision.mock.calls[0] as unknown as [ValidateInput]
    expect(call.credentials).toEqual({ token: 'vc_token', otelToken: 'otel-bearer' })
    expect(call.options).toEqual({ teamId: 'team_abc', endpoint: 'https://neat-default.run.app/v1/traces' })
    // A drain is provisioned, not polled.
    expect(startLoop).not.toHaveBeenCalled()

    // The handle lands beside the snapshot and carries no credential.
    const raw = await readFile(join(projectDir, 'neat-out', 'connectors-hosted.json'), 'utf8')
    expect(JSON.parse(raw).vercel.options).toEqual({ drainId: 'drn_1' })
    expect(raw).not.toContain('vc_token')
    expect(raw).not.toContain('otel-bearer')

    // Restart: delivery is re-validated, no second drain is created.
    await run()
    expect(push.validate).toHaveBeenCalledTimes(2)
    expect(push.provision).toHaveBeenCalledOnce()
    expect(provisioned).toEqual(['vercel', 'vercel'])
  })

  it('skips with the reason when this daemon has no public URL — nothing is validated or provisioned', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'neat-hosted-push-'))
    const push = fakePush()
    const skips: string[] = []
    await startHostedConnectors({
      deps: deps(vercelCpFetch()), // no publicUrl
      graph: newGraph(),
      projectDir,
      project: 'orders-api',
      onSkip: (_provider, reason) => skips.push(reason),
      pushDispatch: push.lookup,
    })
    expect(skips).toEqual(['no public URL for this daemon (NEAT_PUBLIC_URL) — a drain has nowhere to deliver'])
    expect(push.validate).not.toHaveBeenCalled()
    expect(push.provision).not.toHaveBeenCalled()
  })

  it('skips when the CP has not captured a team id — drains are team-scoped', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'neat-hosted-push-'))
    const push = fakePush()
    const skips: string[] = []
    await startHostedConnectors({
      deps: { ...deps(vercelCpFetch([{ provider: 'vercel' }])), publicUrl: 'https://neat-default.run.app' },
      graph: newGraph(),
      projectDir,
      project: 'orders-api',
      onSkip: (_provider, reason) => skips.push(reason),
      pushDispatch: push.lookup,
    })
    expect(skips).toEqual(['no Vercel team selected yet — drains are team-scoped'])
    expect(push.provision).not.toHaveBeenCalled()
  })

  it('does not provision when the delivery test fails, and says why', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'neat-hosted-push-'))
    const push = fakePush({ ok: false, reason: 'vercel rejected the token (401)' })
    const skips: string[] = []
    const provisioned: string[] = []
    await startHostedConnectors({
      deps: { ...deps(vercelCpFetch()), publicUrl: 'https://neat-default.run.app' },
      graph: newGraph(),
      projectDir,
      project: 'orders-api',
      onSkip: (_provider, reason) => skips.push(reason),
      onProvisioned: (provider) => provisioned.push(provider),
      pushDispatch: push.lookup,
    })
    expect(skips).toEqual(['drain delivery test failed — vercel rejected the token (401)'])
    expect(push.provision).not.toHaveBeenCalled()
    expect(provisioned).toEqual([])
  })
})

describe('Cloud Run and gcp-lb service-map overrides (#1212)', () => {
  const future = () => new Date(Date.now() + 3_600_000).toISOString()
  const fetchImpl = (async (url: string | URL | Request) => {
    if (String(url).endsWith('/connections')) return jsonResponse([{ provider: 'gcp', projectRef: 'rheos-prod' }])
    return jsonResponse({ provider: 'gcp', accessToken: 'ya29.at', expiresAt: future(), projectRef: 'rheos-prod' })
  }) as unknown as typeof fetch

  // The maps go through parseServiceNameMap, as maybeStartHostedConnectors reads them from the env.
  async function resolversFor(env: Record<string, string>): Promise<Record<string, ResolveConnectorTarget>> {
    const cloudRunServiceMap = parseServiceNameMap(env.NEAT_CLOUD_RUN_SERVICE_MAP)
    const gcpLbBackendServiceMap = parseServiceNameMap(env.NEAT_GCP_LB_BACKEND_SERVICE_MAP)
    const resolvers: Record<string, ResolveConnectorTarget> = {}
    const startLoop = ((connector, _ctx, _g, resolve) => {
      resolvers[connector.provider] = resolve
      return () => {}
    }) as typeof startConnectorPollLoop
    await startHostedConnectors({
      deps: deps(fetchImpl),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'rheos-backend',
      ...(cloudRunServiceMap ? { cloudRunServiceMap } : {}),
      ...(gcpLbBackendServiceMap ? { gcpLbBackendServiceMap } : {}),
      startLoop,
    })
    return resolvers
  }

  const runSignal = {
    targetKind: CLOUD_RUN_TARGET_KIND,
    targetName: packCloudRunTargetName({ serviceName: 'generatepost', method: 'GET', path: '/posts/7' }),
  } as unknown as ObservedSignal
  const lbSignal = {
    targetKind: GCP_LB_TARGET_KIND,
    targetName: packGcpLbTargetName({ backendServiceName: 'be-1', method: 'GET', path: '/posts/7' }),
  } as unknown as ObservedSignal

  it('hands each connector its own map, so a mapped resource names the configured service', async () => {
    const r = await resolversFor({
      NEAT_CLOUD_RUN_SERVICE_MAP: JSON.stringify({ generatepost: 'posts' }),
      NEAT_GCP_LB_BACKEND_SERVICE_MAP: JSON.stringify({ 'be-1': 'edge' }),
    })
    expect(r['cloud-run']!(runSignal, {} as ConnectorContext)).toMatchObject({ serviceName: 'posts' })
    expect(r['gcp-lb']!(lbSignal, {} as ConnectorContext)).toMatchObject({ serviceName: 'edge' })
  })

  it('ignores a malformed override and keeps inferring', async () => {
    const r = await resolversFor({ NEAT_CLOUD_RUN_SERVICE_MAP: '{nope', NEAT_GCP_LB_BACKEND_SERVICE_MAP: '[]' })
    expect(r['cloud-run']!(runSignal, {} as ConnectorContext)).not.toMatchObject({ serviceName: 'posts' })
    expect(Object.keys(r).sort()).toEqual(['cloud-run', 'firebase', 'gcp-lb'])
  })

  describe('parseServiceNameMap', () => {
    it('parses a flat name -> service map', () => {
      expect(parseServiceNameMap(JSON.stringify({ a: 'svc-a', b: 'svc-b' }))).toEqual({ a: 'svc-a', b: 'svc-b' })
    })

    it.each([
      ['absent', undefined],
      ['empty string', ''],
      ['not JSON', '{nope'],
      ['an array', '[]'],
      ['an empty object', '{}'],
      ['a non-string value', JSON.stringify({ a: 1 })],
      ['an empty service name', JSON.stringify({ a: '' })],
    ])('returns undefined for %s', (_label, raw) => {
      expect(parseServiceNameMap(raw as string | undefined)).toBeUndefined()
    })
  })
})

describe('one grant, several connectors — the GCP fan-out (#1207)', () => {
  const future = () => new Date(Date.now() + 3_600_000).toISOString()

  function gcpFetch(connections: unknown[], credential?: Record<string, unknown>): typeof fetch {
    return (async (url: string | URL | Request) => {
      const u = String(url)
      if (u.endsWith('/connections')) return jsonResponse(connections)
      if (u.endsWith('/gcp/credential')) {
        return jsonResponse(
          credential ?? { provider: 'gcp', accessToken: 'ya29.at', expiresAt: future(), projectRef: 'rheos-prod' },
        )
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch
  }

  type Started = { provider: string; connectorId?: string; refresh?: () => Promise<Record<string, unknown>> }

  function recorder(started: Started[]): typeof startConnectorPollLoop {
    return ((connector, _ctx, _graph, _resolve, options) => {
      started.push({
        provider: connector.provider,
        ...(options?.connectorId ? { connectorId: options.connectorId } : {}),
        ...(options?.refreshCredentials ? { refresh: options.refreshCredentials } : {}),
      })
      return () => {}
    }) as typeof startConnectorPollLoop
  }

  const withMap = {
    provider: 'gcp',
    projectRef: 'rheos-prod',
    options: { firebase: { cloudRun: { 'generate-post': 'rheos-backend' } } },
  }

  it('expands one gcp connection into every connector that reads the grant', async () => {
    const started: Started[] = []
    const stop = await startHostedConnectors({
      deps: deps(gcpFetch([withMap])),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'rheos-backend',
      startLoop: recorder(started),
    })
    expect(started.map((s) => s.provider).sort()).toEqual(['cloud-run', 'firebase', 'gcp-lb'])
    stop()
  })

  it('names each loop for its connector, not the grant, so their ticks stay distinct', async () => {
    const started: Started[] = []
    const stop = await startHostedConnectors({
      deps: deps(gcpFetch([withMap])),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'rheos-backend',
      startLoop: recorder(started),
    })
    expect(started.map((s) => s.connectorId).sort()).toEqual([
      'hosted:cloud-run',
      'hosted:firebase',
      'hosted:gcp-lb',
    ])
    stop()
  })

  it('maps the grant to the credential every GCP connector declares', async () => {
    const started: Started[] = []
    const stop = await startHostedConnectors({
      deps: deps(gcpFetch([withMap])),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'rheos-backend',
      startLoop: recorder(started),
    })
    expect(await started[0]!.refresh!()).toEqual({ projectId: 'rheos-prod', accessToken: 'ya29.at' })
    stop()
  })

  it('shares one credential source across the connectors, so the CP is asked once', async () => {
    const started: Started[] = []
    const fetchImpl = vi.fn(gcpFetch([withMap])) as unknown as typeof fetch
    const stop = await startHostedConnectors({
      deps: deps(fetchImpl),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'rheos-backend',
      startLoop: recorder(started),
    })
    // All three hold the same source object rather than one apiece.
    expect(started).toHaveLength(3)
    expect(started[1]!.refresh).toBe(started[0]!.refresh)
    expect(started[2]!.refresh).toBe(started[0]!.refresh)

    // So once one has pulled a live token the others read the cache, not the control plane. A
    // simultaneous first call would still race — the source caches on resolve and doesn't dedupe
    // in-flight requests — but the loops tick on their own schedules and the cache is warm after one.
    for (const s of started) await s.refresh!()
    const credentialCalls = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c: unknown[]) => String(c[0]).endsWith('/gcp/credential'),
    )
    expect(credentialCalls).toHaveLength(1)
    stop()
  })

  it('runs Firebase without a map — service names are inferred from the graph — beside its siblings', async () => {
    const started: Started[] = []
    const skips: string[] = []
    const stop = await startHostedConnectors({
      deps: deps(gcpFetch([{ provider: 'gcp', projectRef: 'rheos-prod' }])),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'rheos-backend',
      onSkip: (id) => skips.push(id),
      startLoop: recorder(started),
    })
    expect(started.map((s) => s.provider).sort()).toEqual(['cloud-run', 'firebase', 'gcp-lb'])
    expect(skips).not.toContain('firebase')
    stop()
  })

  it('treats an empty map as no map', async () => {
    const started: Started[] = []
    const skips: string[] = []
    const stop = await startHostedConnectors({
      deps: deps(gcpFetch([{ provider: 'gcp', projectRef: 'rheos-prod', options: { firebase: {} } }])),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'rheos-backend',
      onSkip: (id) => skips.push(id),
      startLoop: recorder(started),
    })
    expect(started.map((s) => s.provider)).toContain('firebase')
    expect(skips).not.toContain('firebase')
    stop()
  })

  it('fails the tick when the grant arrives without a picked project', async () => {
    const started: Started[] = []
    const stop = await startHostedConnectors({
      deps: deps(
        gcpFetch([withMap], { provider: 'gcp', accessToken: 'ya29.at', expiresAt: future() }),
      ),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'rheos-backend',
      startLoop: recorder(started),
    })
    await expect(started[0]!.refresh!()).rejects.toThrow(/project ref/)
    stop()
  })

  it('leaves a one-to-one provider exactly as it was', async () => {
    const started: Started[] = []
    const skips: string[] = []
    const fetchImpl = (async (url: string | URL | Request) => {
      const u = String(url)
      if (u.endsWith('/connections')) return jsonResponse([{ provider: 'mystery', projectRef: 'x' }])
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch
    const stop = await startHostedConnectors({
      deps: deps(fetchImpl),
      graph: newGraph(),
      projectDir: '/repo',
      project: 'orders-api',
      onSkip: (id) => skips.push(id),
      startLoop: recorder(started),
    })
    expect(started).toHaveLength(0)
    expect(skips).toContain('mystery')
    stop()
  })
})
