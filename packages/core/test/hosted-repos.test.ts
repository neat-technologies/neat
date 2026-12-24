import { describe, it, expect, vi } from 'vitest'
import { existsSync, promises as fsp } from 'node:fs'
import path from 'node:path'
import type { NeatGraph } from '../src/graph.js'
import type { DirectoryPolicySources } from '../src/policy-sources.js'
import {
  runRepoSyncPass,
  startRepoSync,
  maybeStartRepoSync,
  repoSyncConfigured,
  type HostedRepoSyncDeps,
  type CloneRepo,
  FIRST_LIST_RETRY_MS,
} from '../src/connectors/hosted-repos.js'

// A graph sentinel — every pass injects the extractor, so the real graph is never touched; identity is all
// the assertions need.
const graph = { sentinel: 'graph' } as unknown as NeatGraph

const deps = (fetchImpl: typeof fetch): HostedRepoSyncDeps => ({
  cpUrl: 'https://cp.example',
  projectId: 'prj_1',
  daemonToken: 'daemon-token',
  fetchImpl,
})

interface RepoRow {
  owner: string
  name: string
  defaultBranch: string
  cloneUrl: string
  expiresAt?: string | null
  syncStatus?: string
}

const repo = (over: Partial<RepoRow> = {}): RepoRow => ({
  owner: 'octo',
  name: 'app',
  defaultBranch: 'main',
  cloneUrl: `https://x-access-token:tok-123@github.com/octo/${over.name ?? 'app'}.git`,
  syncStatus: 'syncing',
  ...over,
})

/** A fetch double that answers the two /internal routes and records every status POST. */
function makeFetch(repos: RepoRow[], opts: { listFails?: boolean } = {}) {
  const statusPosts: Array<{ url: string; body: Record<string, unknown>; auth?: string }> = []
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization
    if (method === 'GET' && url.endsWith('/repos')) {
      if (opts.listFails) return new Response('boom', { status: 500 })
      return new Response(JSON.stringify(repos), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (method === 'POST' && url.includes('/repos/') && url.endsWith('/status')) {
      statusPosts.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown>, auth })
      return new Response('{}', { status: 200 })
    }
    return new Response('unexpected', { status: 404 })
  }) as unknown as typeof fetch
  return { fetchImpl, statusPosts }
}

describe('runRepoSyncPass — clone + extract + report', () => {
  it('clones each bound repo, extracts it into the graph, and reports synced', async () => {
    const { fetchImpl, statusPosts } = makeFetch([repo()])
    const cloneRepo = vi.fn<Parameters<CloneRepo>, ReturnType<CloneRepo>>(async () => {})
    const extract = vi.fn(async () => ({ nodesAdded: 42, edgesAdded: 17 }) as never)

    await runRepoSyncPass({
      deps: deps(fetchImpl),
      graph,
      project: 'default',
      cloneRepo,
      extract,
      now: () => 1_000,
    })

    // cloned with the CP's tokenized URL + default branch, into a temp dir
    expect(cloneRepo).toHaveBeenCalledOnce()
    const [url, ref, dir] = cloneRepo.mock.calls[0]
    expect(url).toBe('https://x-access-token:tok-123@github.com/octo/app.git')
    expect(ref).toBe('main')
    expect(typeof dir).toBe('string')
    // extracted the SAME dir into the SAME graph, naming the repo as the source
    // so the retire sweep stays inside it (ADR-233). The clone dir can't be that
    // token: it's mkdtemp'd per pass and removed afterwards, so by the next
    // pass's sweep it doesn't exist.
    // The sync clones the default branch, so its pass graduates proposals (ADR-310).
    expect(extract).toHaveBeenCalledWith(graph, dir, { source: 'octo/app', defaultBranch: true })
    // reported syncing while it ran, then synced with a lastSyncAt from the injected clock (#1215)
    expect(statusPosts).toHaveLength(2)
    expect(statusPosts[0].body).toEqual({ syncStatus: 'syncing', detail: 'cloning' })
    expect(statusPosts[1].url).toBe('https://cp.example/internal/projects/prj_1/repos/octo/app/status')
    expect(statusPosts[1].body).toEqual({
      syncStatus: 'synced',
      detail: 'extracted 42 nodes, 17 edges',
      lastSyncAt: new Date(1_000).toISOString(),
    })
  })

  it('pulls the repo list from the right URL, daemon-authed', async () => {
    const { fetchImpl } = makeFetch([])
    await runRepoSyncPass({ deps: deps(fetchImpl), graph, project: 'default' })
    const getCall = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.find((c) =>
      String(c[0]).endsWith('/repos'),
    )!
    expect(getCall[0]).toBe('https://cp.example/internal/projects/prj_1/repos')
    expect((getCall[1].headers as Record<string, string>).authorization).toBe('Bearer daemon-token')
  })

  it('reports failed with a token-scrubbed detail when the clone fails — and never extracts', async () => {
    const { fetchImpl, statusPosts } = makeFetch([repo()])
    const cloneRepo = vi.fn<Parameters<CloneRepo>, ReturnType<CloneRepo>>(async () => {
      throw new Error('fatal: could not read from https://x-access-token:tok-123@github.com/octo/app.git')
    })
    const extract = vi.fn(async () => ({}) as never)
    const onError = vi.fn()

    await runRepoSyncPass({ deps: deps(fetchImpl), graph, project: 'default', cloneRepo, extract, onError })

    expect(extract).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledOnce()
    // syncing first (best-effort), then failed with a token-scrubbed detail (#1215)
    expect(statusPosts).toHaveLength(2)
    expect(statusPosts[0].body.syncStatus).toBe('syncing')
    expect(statusPosts[1].body.syncStatus).toBe('failed')
    const detail = String(statusPosts[1].body.detail)
    expect(detail).toContain('x-access-token:***@')
    expect(detail).not.toContain('tok-123')
  })

  it('syncs only repos still awaiting a pass — skips terminal synced/failed', async () => {
    const { fetchImpl, statusPosts } = makeFetch([
      repo({ name: 'a', syncStatus: 'syncing' }),
      repo({ name: 'b', syncStatus: 'synced' }),
      repo({ name: 'c', syncStatus: 'failed' }),
      repo({ name: 'd', syncStatus: undefined }),
    ])
    const cloneRepo = vi.fn<Parameters<CloneRepo>, ReturnType<CloneRepo>>(async () => {})
    const extract = vi.fn(async () => ({}) as never)

    await runRepoSyncPass({ deps: deps(fetchImpl), graph, project: 'default', cloneRepo, extract })

    // a (syncing) + d (absent) only — b (synced) + c (failed) are terminal for a non-boot pass.
    expect(cloneRepo).toHaveBeenCalledTimes(2)
    // Each synced repo posts syncing→terminal now; the distinct repos touched are still just a and d.
    const touched = [...new Set(statusPosts.map((p) => p.url))]
    expect(touched).toEqual([
      'https://cp.example/internal/projects/prj_1/repos/octo/a/status',
      'https://cp.example/internal/projects/prj_1/repos/octo/d/status',
    ])
  })

  it('the boot pass (forceResync) re-extracts a repo the CP still calls synced (#1215)', async () => {
    // The reported bug: a fresh instance reads the CP's `synced` (from a past instance) and skips the repo,
    // so the tenant stays at 0 nodes. The boot pass must clone + extract it anyway.
    const { fetchImpl, statusPosts } = makeFetch([repo({ syncStatus: 'synced' })])
    const cloneRepo = vi.fn<Parameters<CloneRepo>, ReturnType<CloneRepo>>(async () => {})
    const extract = vi.fn(async () => ({ nodesAdded: 5, edgesAdded: 2 }) as never)

    await runRepoSyncPass({ deps: deps(fetchImpl), graph, project: 'default', cloneRepo, extract, forceResync: true })

    expect(cloneRepo).toHaveBeenCalledOnce()
    expect(extract).toHaveBeenCalledOnce()
    expect(statusPosts.at(-1)!.body.syncStatus).toBe('synced')
  })

  it('without forceResync a CP-synced repo is left alone — the steady-state rule still holds', async () => {
    const { fetchImpl, statusPosts } = makeFetch([repo({ syncStatus: 'synced' })])
    const cloneRepo = vi.fn<Parameters<CloneRepo>, ReturnType<CloneRepo>>(async () => {})
    await runRepoSyncPass({ deps: deps(fetchImpl), graph, project: 'default', cloneRepo })
    expect(cloneRepo).not.toHaveBeenCalled()
    expect(statusPosts).toHaveLength(0)
  })

  it('reports whether it reached the CP, so the boot resync can hold open past a list failure (#1215)', async () => {
    const ok = makeFetch([repo({ syncStatus: 'synced' })]).fetchImpl
    expect(
      await runRepoSyncPass({
        deps: deps(ok),
        graph,
        project: 'default',
        cloneRepo: vi.fn<Parameters<CloneRepo>, ReturnType<CloneRepo>>(async () => {}),
        extract: vi.fn(async () => ({}) as never),
        forceResync: true,
      }),
    ).toBe(true)
    const failed = makeFetch([repo()], { listFails: true }).fetchImpl
    expect(await runRepoSyncPass({ deps: deps(failed), graph, project: 'default' })).toBe(false)
  })

  it('clones the default branch when the CP omits defaultBranch (ref undefined)', async () => {
    const { fetchImpl } = makeFetch([repo({ defaultBranch: undefined })])
    const cloneRepo = vi.fn<Parameters<CloneRepo>, ReturnType<CloneRepo>>(async () => {})
    const extract = vi.fn(async () => ({}) as never)
    await runRepoSyncPass({ deps: deps(fetchImpl), graph, project: 'default', cloneRepo, extract })
    expect(cloneRepo.mock.calls[0][1]).toBeUndefined()
    expect(extract).toHaveBeenCalledOnce()
  })

  it('a control-plane list failure skips the pass without cloning', async () => {
    const { fetchImpl, statusPosts } = makeFetch([repo()], { listFails: true })
    const cloneRepo = vi.fn<Parameters<CloneRepo>, ReturnType<CloneRepo>>(async () => {})
    const onSkip = vi.fn()

    await runRepoSyncPass({ deps: deps(fetchImpl), graph, project: 'default', cloneRepo, onSkip })

    expect(cloneRepo).not.toHaveBeenCalled()
    expect(statusPosts).toHaveLength(0)
    expect(onSkip).toHaveBeenCalledWith('(all)', expect.stringContaining('repo list unreadable'))
  })
})

describe('startRepoSync / maybeStartRepoSync', () => {
  it('keeps boot resync pending after a failed clone even when CP changes status to failed', async () => {
    const rows = [repo({ syncStatus: 'synced' })]
    const { fetchImpl } = makeFetch(rows)
    let attempts = 0
    const cloneRepo: CloneRepo = async () => {
      attempts++
      if (attempts === 1) throw new Error('transient clone failure')
    }
    const sync = await startRepoSync({
      deps: deps(fetchImpl),
      graph,
      project: 'default',
      cloneRepo,
      extract: vi.fn(async () => ({}) as never),
      intervalMs: 60_000,
    })
    try {
      await sync.settled()
      rows[0]!.syncStatus = 'failed'
      expect(sync.syncNow().lastPass).toMatchObject({ listed: true, synced: 0, failed: 1 })
      await sync.settled()
      expect(attempts).toBe(2)
      sync.syncNow()
      await sync.settled()
      expect(attempts).toBe(2)
    } finally {
      sync()
    }
  })

  it('a row it does not recognise never holds the boot resync open for the others', async () => {
    const rows = [repo({ syncStatus: 'synced' }), { ...repo({ name: 'web' }), syncStatus: 'paused' }]
    const { fetchImpl } = makeFetch(rows as never)
    const cloneRepo = vi.fn<Parameters<CloneRepo>, ReturnType<CloneRepo>>(async () => {})
    const sync = await startRepoSync({
      deps: deps(fetchImpl),
      graph,
      project: 'default',
      cloneRepo,
      extract: vi.fn(async () => ({}) as never),
      intervalMs: 60_000,
    })
    try {
      await sync.settled()
      for (let pass = 0; pass < 3; pass++) {
        sync.syncNow()
        await sync.settled()
      }
      expect(cloneRepo).toHaveBeenCalledTimes(1)
    } finally {
      sync()
    }
  })

  it('retries a failed clone alone, not every repo', async () => {
    const rows = [repo({ syncStatus: 'synced' }), repo({ name: 'web', syncStatus: 'synced' })]
    const { fetchImpl } = makeFetch(rows)
    const cloned: string[] = []
    const cloneRepo: CloneRepo = async (url) => {
      cloned.push(url.includes('/web.git') ? 'web' : 'app')
      if (url.includes('/web.git')) throw new Error('gone')
    }
    const sync = await startRepoSync({
      deps: deps(fetchImpl),
      graph,
      project: 'default',
      cloneRepo,
      extract: vi.fn(async () => ({}) as never),
      intervalMs: 60_000,
    })
    try {
      await sync.settled()
      sync.syncNow()
      await sync.settled()
      expect(cloned).toEqual(['app', 'web', 'web'])
    } finally {
      sync()
    }
  })

  // neat-infra#706: a daemon minutes old was refused by the control plane (401), skipped its boot pass, and
  // would have waited five minutes for the timer.
  describe('the first read of the bound-repo list', () => {
    /** A control plane that refuses the list `refusals` times, then serves it. */
    function refusing(refusals: number) {
      let lists = 0
      const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if ((init?.method ?? 'GET').toUpperCase() === 'GET' && url.endsWith('/repos')) {
          lists++
          if (lists <= refusals) return new Response('unauthorized', { status: 401 })
          return new Response(JSON.stringify([repo()]), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 200 })
      }) as unknown as typeof fetch
      return { fetchImpl, lists: () => lists }
    }

    it('is tried again soon after a refusal, and the repo is synced without waiting for the timer', async () => {
      const { fetchImpl, lists } = refusing(2)
      const cloneRepo = vi.fn<Parameters<CloneRepo>, ReturnType<CloneRepo>>(async () => {})
      const skipped: string[] = []
      const stop = await startRepoSync({
        deps: deps(fetchImpl), graph, project: 'default', cloneRepo, extract: vi.fn(async () => ({}) as never),
        intervalMs: 60_000, firstListRetryMs: [10, 10, 10, 10, 10],
        onSkip: (_repo, reason) => skipped.push(reason),
      })
      try {
        await vi.waitFor(() => expect(cloneRepo).toHaveBeenCalledOnce(), { timeout: 5_000 })
        expect(lists()).toBe(3)
        expect(skipped).toHaveLength(2)
        // Once the list has been read, the early retries are over: only the timer and a trigger run a pass.
        await new Promise((r) => setTimeout(r, 100))
        await stop.settled()
        expect(lists()).toBe(3)
      } finally {
        stop()
      }
    })

    it('stops trying early after the last wait, and leaves the rest to the timer', async () => {
      const { fetchImpl, lists } = refusing(Number.POSITIVE_INFINITY)
      const stop = await startRepoSync({
        deps: deps(fetchImpl), graph, project: 'default', cloneRepo: vi.fn(async () => {}), extract: vi.fn(async () => ({}) as never),
        intervalMs: 60_000, firstListRetryMs: [5, 5, 5],
      })
      try {
        await vi.waitFor(() => expect(lists()).toBe(4), { timeout: 5_000 })
        await new Promise((r) => setTimeout(r, 100))
        await stop.settled()
        expect(lists()).toBe(4)
      } finally {
        stop()
      }
    })

    it('is not tried again after the loop is stopped', async () => {
      const { fetchImpl, lists } = refusing(Number.POSITIVE_INFINITY)
      const stop = await startRepoSync({
        deps: deps(fetchImpl), graph, project: 'default', cloneRepo: vi.fn(async () => {}), extract: vi.fn(async () => ({}) as never),
        intervalMs: 60_000, firstListRetryMs: [30, 30],
      })
      await stop.settled()
      stop()
      await new Promise((r) => setTimeout(r, 120))
      expect(lists()).toBe(1)
    })

    it('waits 5, 15, 30, 60 and 120 seconds by default', () => {
      expect(FIRST_LIST_RETRY_MS).toEqual([5_000, 15_000, 30_000, 60_000, 120_000])
    })
  })

  it('runs a boot pass and stops cleanly', async () => {
    const { fetchImpl } = makeFetch([repo()])
    const cloneRepo = vi.fn<Parameters<CloneRepo>, ReturnType<CloneRepo>>(async () => {})
    const extract = vi.fn(async () => ({}) as never)

    const stop = await startRepoSync({
      deps: deps(fetchImpl),
      graph,
      project: 'default',
      cloneRepo,
      extract,
      intervalMs: 60_000,
    })
    await vi.waitFor(() => expect(cloneRepo).toHaveBeenCalledOnce())
    stop()
  })

  it('is a no-op on a local daemon (hosted env absent) — never touches the control plane', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const stop = await maybeStartRepoSync({ graph, project: 'default', env: {}, fetchImpl })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(typeof stop).toBe('function')
    stop()
  })
})

// #1293 — the loop ran at boot and every five minutes and nothing could ask it to go sooner, so a bind, a
// Resync or a push waited for the timer — or forever on a tenant that had scaled to zero. `syncNow` is the
// trigger the daemon's `repo-sync` route calls.
describe('startRepoSync — syncNow', () => {
  const named = (name: string): RepoRow =>
    repo({ name, cloneUrl: `https://x-access-token:tok-123@github.com/octo/${name}.git` })

  /** A clone that blocks until released, so a test can act while a pass is in flight. */
  function gatedClone() {
    const gates: Array<() => void> = []
    const cloned: string[] = []
    const cloneRepo: CloneRepo = (url) =>
      new Promise<void>((resolve) => {
        cloned.push(url.replace(/^.*github\.com\//, ''))
        gates.push(resolve)
      })
    return { cloneRepo, cloned, releaseNext: () => gates.shift()?.() }
  }
  const listCalls = (fetchImpl: typeof fetch): number =>
    (fetchImpl as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(
      ([url, init]) => String(url).endsWith('/repos') && ((init as RequestInit | undefined)?.method ?? 'GET') === 'GET',
    ).length

  it('starts a pass straight away when none is running, and reports the last one', async () => {
    const { fetchImpl } = makeFetch([repo()])
    const cloneRepo = vi.fn<Parameters<CloneRepo>, ReturnType<CloneRepo>>(async () => {})
    const extract = vi.fn(async () => ({ nodesAdded: 3, edgesAdded: 2 }) as never)
    const sync = await startRepoSync({
      deps: deps(fetchImpl),
      graph,
      project: 'default',
      cloneRepo,
      extract,
      intervalMs: 60_000,
    })
    await sync.settled()
    expect(listCalls(fetchImpl)).toBe(1)

    const res = sync.syncNow()
    expect(res.status).toBe('started')
    expect(res.lastPass).toMatchObject({ listed: true, synced: 1, failed: 0 })
    await sync.settled()
    // The timer is a minute out — the second list read is the trigger's.
    expect(listCalls(fetchImpl)).toBe(2)
    sync()
  })

  it('queues one follow-up behind a running pass, and the follow-up re-reads the list', async () => {
    const repos = [named('first')]
    const { fetchImpl } = makeFetch(repos)
    const { cloneRepo, cloned, releaseNext } = gatedClone()
    const extract = vi.fn(async () => ({}) as never)
    const sync = await startRepoSync({
      deps: deps(fetchImpl),
      graph,
      project: 'default',
      cloneRepo,
      extract,
      intervalMs: 60_000,
    })
    await vi.waitFor(() => expect(cloned).toEqual(['octo/first.git']))

    // A repo is bound while the boot pass is mid-clone. The running pass has already read the list, so it
    // can't see it — joining that pass would miss the repo the request was about.
    repos.push(named('second'))
    expect(sync.syncNow().status).toBe('queued')
    expect(sync.syncNow().status).toBe('queued')
    expect(sync.syncNow().status).toBe('queued')

    // Let each clone through as it comes. The follow-up takes `first` again (the fake control plane still
    // lists it as syncing) and then the repo bound mid-pass.
    const drain = setInterval(releaseNext, 5)
    try {
      await vi.waitFor(() => expect(cloned).toContain('octo/second.git'))
      await sync.settled()
    } finally {
      clearInterval(drain)
    }
    expect(cloned).toEqual(['octo/first.git', 'octo/first.git', 'octo/second.git'])
    // Three requests during one pass made one follow-up, not three.
    expect(listCalls(fetchImpl)).toBe(2)
    sync()
  })

  it('counts a failed repo without stopping the pass', async () => {
    const { fetchImpl } = makeFetch([named('bad'), named('good')])
    const cloneRepo: CloneRepo = async (url) => {
      if (url.includes('/bad.git')) throw new Error('clone refused')
    }
    const sync = await startRepoSync({
      deps: deps(fetchImpl),
      graph,
      project: 'default',
      cloneRepo,
      extract: vi.fn(async () => ({}) as never),
      intervalMs: 60_000,
    })
    await sync.settled()
    expect(sync.syncNow().lastPass).toMatchObject({ listed: true, synced: 1, failed: 1 })
    await sync.settled()
    sync()
  })

  it('has no trigger on a local daemon', async () => {
    const stop = await maybeStartRepoSync({ graph, project: 'default', env: {} })
    expect(stop.syncNow).toBeUndefined()
  })
})

// #2230, policy-evaluation.md "A hosted project's policy set": each pass reads the repo's
// policy.json and the specs it names from the clone, after extracting it and before
// removing it, and hands them out; nothing keeps the clone directory.
describe('runRepoSyncPass reads each clone\'s policy sources', () => {
  const SPEC = 'openapi: 3.0.3\ninfo: { title: t, version: "1" }\npaths:\n  /users:\n    get:\n      responses:\n        \'200\': { description: ok }\n'
  // A clone that writes a repo with a policy.json naming a spec into the destination.
  const cloneWithPolicies = (files: Record<string, string>): CloneRepo => async (_url, _ref, dir) => {
    for (const [name, body] of Object.entries(files)) {
      await fsp.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
      await fsp.writeFile(path.join(dir, name), body)
    }
  }
  const policyJson = JSON.stringify({
    version: 1,
    policies: [{ id: 'users-api', name: 'users', severity: 'error', rule: { type: 'openapi', spec: 'api/openapi.yaml', service: 'users' } }],
  })

  it('hands out the policies and the parsed specs, after extraction, and removes the clone', async () => {
    const { fetchImpl } = makeFetch([repo()])
    const order: string[] = []
    const seen: Array<{ repo: string; sources: DirectoryPolicySources; dirExisted: boolean }> = []
    let cloneDir = ''
    const extract = vi.fn(async (_g: unknown, dir: string) => {
      cloneDir = dir
      order.push('extract')
      return {} as never
    })
    await runRepoSyncPass({
      deps: deps(fetchImpl),
      graph,
      project: 'default',
      cloneRepo: cloneWithPolicies({ 'policy.json': policyJson, 'api/openapi.yaml': SPEC }),
      extract: extract as never,
      onPolicySources: (r, sources) => {
        order.push('policies')
        seen.push({ repo: r, sources, dirExisted: existsSync(cloneDir) })
      },
      onExtracted: () => order.push('extracted'),
    })
    expect(order).toEqual(['extract', 'policies', 'extracted'])
    expect(seen).toHaveLength(1)
    expect(seen[0]!.repo).toBe('octo/app')
    expect(seen[0]!.dirExisted).toBe(true)
    const s = seen[0]!.sources
    expect(s.status).toBe('loaded')
    if (s.status !== 'loaded') return
    expect(s.policies.map((p) => p.id)).toEqual(['users-api'])
    expect([...s.specs.keys()]).toEqual(['api/openapi.yaml'])
    expect(s.specs.get('api/openapi.yaml')!.operations.map((o) => `${o.method} ${o.template}`)).toEqual(['GET /users'])
    // What was handed out names nothing under the clone, and the clone is gone.
    expect(JSON.stringify({ ...s, specs: [...s.specs.values()] })).not.toContain(cloneDir)
    expect(existsSync(cloneDir)).toBe(false)
  })

  it('hands out a policy.json that fails to parse as that error', async () => {
    const { fetchImpl } = makeFetch([repo()])
    const onPolicySources = vi.fn()
    await runRepoSyncPass({
      deps: deps(fetchImpl),
      graph,
      project: 'default',
      cloneRepo: cloneWithPolicies({ 'policy.json': '{ nope' }),
      extract: vi.fn(async () => ({}) as never),
      onPolicySources,
    })
    expect(onPolicySources).toHaveBeenCalledOnce()
    expect(onPolicySources.mock.calls[0]![1]).toMatchObject({ status: 'invalid' })
    expect(String(onPolicySources.mock.calls[0]![1].error)).toMatch(/^policy\.json failed to parse: /)
  })

  it('hands out nothing for a repo whose clone or extraction failed, so its last read stands', async () => {
    const { fetchImpl } = makeFetch([repo({ name: 'clonefails' }), repo({ name: 'extractfails' })])
    const onPolicySources = vi.fn()
    await runRepoSyncPass({
      deps: deps(fetchImpl),
      graph,
      project: 'default',
      cloneRepo: async (url, _ref, dir) => {
        if (url.includes('clonefails')) throw new Error('clone refused')
        await fsp.writeFile(path.join(dir, 'policy.json'), policyJson)
      },
      extract: vi.fn(async () => {
        throw new Error('extract blew up')
      }),
      onPolicySources,
      onError: () => {},
    })
    expect(onPolicySources).not.toHaveBeenCalled()
  })

  it('names every bound repo each time the list is read', async () => {
    const { fetchImpl } = makeFetch([repo({ name: 'a', syncStatus: 'synced' }), repo({ name: 'b' }), { owner: 'bad owner!', name: 'x', defaultBranch: 'main', cloneUrl: 'https://evil.example/x.git' }])
    const onBoundRepos = vi.fn()
    await runRepoSyncPass({
      deps: deps(fetchImpl),
      graph,
      project: 'default',
      cloneRepo: async () => {},
      extract: vi.fn(async () => ({}) as never),
      onBoundRepos,
      onSkip: () => {},
    })
    // A synced repo that this pass doesn't take is still bound; an invalid row is not a repo.
    expect(onBoundRepos).toHaveBeenCalledWith(['octo/a', 'octo/b'])
  })

  it('passes the policy callbacks through the loop maybeStartRepoSync starts', async () => {
    const { fetchImpl } = makeFetch([repo()])
    const onPolicySources = vi.fn()
    const onBoundRepos = vi.fn()
    const env = { NEAT_CP_URL: 'https://cp.example', NEAT_CP_PROJECT_ID: 'prj_1', NEAT_AUTH_TOKEN: 't' }
    expect(repoSyncConfigured(env)).toBe(true)
    expect(repoSyncConfigured({ NEAT_CP_URL: 'https://cp.example' })).toBe(false)
    const stop = await maybeStartRepoSync({
      graph,
      project: 'default',
      env,
      fetchImpl,
      cloneRepo: cloneWithPolicies({ 'policy.json': policyJson }),
      extract: vi.fn(async () => ({}) as never),
      intervalMs: 60_000,
      onPolicySources,
      onBoundRepos,
    })
    await stop.settled!()
    stop()
    expect(onBoundRepos).toHaveBeenCalledWith(['octo/app'])
    expect(onPolicySources).toHaveBeenCalledWith('octo/app', expect.objectContaining({ status: 'loaded' }))
  })
})
