import { afterEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildApi } from '../src/api.js'
import {
  CPU_HOLD_HELPER_PATH,
  CPU_HOLD_ID_HEADER,
  CPU_HOLD_KEY_HEADER,
  CPU_HOLD_PATH,
  configureCpuHold,
  cpuHold,
  cpuHoldOptionsFromEnv,
  createCpuHold,
  type CpuHold,
  type CpuHoldOptions,
} from '../src/cpu-hold.js'
import { makeGraph } from '../src/graph.js'
import { startPersistLoop } from '../src/persist.js'
import { Projects, pathsForProject } from '../src/projects.js'

// ADR-309: on a host that only runs the daemon while it is answering a request,
// the daemon keeps one request to itself open for as long as it has work between
// requests, and ends it when the work is done.

interface Seen {
  id: string
  openedAt: number
  closedAt?: number
  /** The daemon ended the response, as opposed to the caller going away. */
  endedByDaemon: boolean
}

/** Stands in for the host's front door: a listener the daemon's own request comes back in on. */
async function front(build: (url: string) => CpuHold, options: { refuse?: () => number | undefined } = {}) {
  const seen: Seen[] = []
  const sockets = new Set<import('node:net').Socket>()
  let hold: CpuHold
  const server = http.createServer((req, res) => {
    const refusal = options.refuse?.()
    if (refusal !== undefined) {
      res.statusCode = refusal
      res.end()
      return
    }
    if (req.method !== 'POST' || req.url !== CPU_HOLD_PATH || !hold.owns(req.headers[CPU_HOLD_KEY_HEADER])) {
      res.statusCode = 404
      res.end()
      return
    }
    const entry: Seen = { id: String(req.headers[CPU_HOLD_ID_HEADER]), openedAt: Date.now(), endedByDaemon: false }
    seen.push(entry)
    res.on('finish', () => {
      entry.endedByDaemon = true
    })
    res.on('close', () => {
      entry.closedAt = Date.now()
    })
    hold.attach(req.headers[CPU_HOLD_ID_HEADER], res)
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  hold = build(url)
  return {
    url,
    seen,
    hold,
    open: () => seen.filter((s) => s.closedAt === undefined),
    /** Cut every connection, as a host that gives up on a request would. */
    cut: () => {
      for (const socket of sockets) socket.destroy()
    },
    close: async () => {
      hold.stop()
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

const quiet = { log: () => {}, warn: () => {} }
const fast = (url: string, extra: Partial<CpuHoldOptions> = {}): CpuHold =>
  createCpuHold({ url, lingerMs: 20, ...quiet, ...extra })
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const closers: Array<() => Promise<void> | void> = []
afterEach(async () => {
  configureCpuHold(null)
  for (const close of closers.splice(0)) await close()
})

describe('the cpu hold is off unless the daemon is told its own address', () => {
  it('does nothing on a daemon that was not configured', async () => {
    expect(cpuHold.enabled).toBe(false)
    const end = cpuHold.begin('save')
    await end.ready
    end()
    expect(await cpuHold.run('save', () => 7)).toBe(7)
    expect(cpuHold.owns('anything')).toBe(false)
    expect(cpuHold.status()).toEqual({ enabled: false, holding: false, work: [], requests: 0, heldMs: 0, failures: 0 })
  })

  it('reads the address from NEAT_CPU_HOLD_URL and keeps only its origin', () => {
    expect(cpuHoldOptionsFromEnv({})).toBeNull()
    expect(cpuHoldOptionsFromEnv({ NEAT_CPU_HOLD_URL: '  ' })).toBeNull()
    expect(cpuHoldOptionsFromEnv({ NEAT_CPU_HOLD_URL: 'https://tenant.example/some/path?x=1' })).toEqual({
      url: 'https://tenant.example',
      verbose: false,
    })
    expect(cpuHoldOptionsFromEnv({ NEAT_CPU_HOLD_URL: 'https://tenant.example', NEAT_CPU_HOLD_LOG: '1' })?.verbose).toBe(true)
  })

  it('refuses an address that is not an http or https URL, out loud', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(cpuHoldOptionsFromEnv({ NEAT_CPU_HOLD_URL: 'tenant.example' })).toBeNull()
      expect(cpuHoldOptionsFromEnv({ NEAT_CPU_HOLD_URL: 'file:///etc/passwd' })).toBeNull()
      expect(warn).toHaveBeenCalledTimes(2)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('the daemon holds one request to itself while it has work', () => {
  it('opens a request when work starts and ends it itself when the work is done', async () => {
    const f = await front((url) => fast(url))
    closers.push(f.close)
    expect(f.seen).toHaveLength(0)

    const end = f.hold.begin('save')
    await end.ready
    expect(f.open()).toHaveLength(1)
    expect(f.hold.status()).toMatchObject({ enabled: true, holding: true, work: ['save'] })

    end()
    await vi.waitFor(() => expect(f.open()).toHaveLength(0))
    expect(f.seen).toHaveLength(1)
    // Ended from the daemon's side: a caller that hangs up instead leaves the host waiting on an answer.
    expect(f.seen[0]!.endedByDaemon).toBe(true)
    await vi.waitFor(() => expect(f.hold.status()).toMatchObject({ holding: false, work: [], requests: 1, failures: 0 }))
  })

  it('keeps the request for as long as any work is left', async () => {
    const f = await front((url) => fast(url))
    closers.push(f.close)
    const first = f.hold.begin('telemetry')
    const second = f.hold.begin('save')
    await second.ready
    first()
    await sleep(80)
    expect(f.open()).toHaveLength(1)
    second()
    await vi.waitFor(() => expect(f.open()).toHaveLength(0))
    expect(f.seen).toHaveLength(1)
  })

  it('lets work that follows straight on share the request', async () => {
    const f = await front((url) => fast(url, { lingerMs: 150 }))
    closers.push(f.close)
    for (let i = 0; i < 4; i++) {
      const end = f.hold.begin('telemetry')
      await end.ready
      end()
      await sleep(20)
    }
    expect(f.seen).toHaveLength(1)
    await vi.waitFor(() => expect(f.open()).toHaveLength(0))
    expect(f.seen).toHaveLength(1)
  })

  it('ending a piece of work twice counts once', async () => {
    const f = await front((url) => fast(url))
    closers.push(f.close)
    const a = f.hold.begin('a')
    const b = f.hold.begin('b')
    await b.ready
    a()
    a()
    await sleep(80)
    expect(f.hold.status().work).toEqual(['b'])
    expect(f.open()).toHaveLength(1)
    b()
  })

  it('starts a run only once the request has come back in', async () => {
    const f = await front((url) => fast(url))
    closers.push(f.close)
    let openWhenStarted = -1
    const result = await f.hold.run('repo-sync', async () => {
      openWhenStarted = f.open().length
      return 'done'
    })
    expect(result).toBe('done')
    expect(openWhenStarted).toBe(1)
    await vi.waitFor(() => expect(f.open()).toHaveLength(0))
  })

  it('ends the work when a run throws', async () => {
    const f = await front((url) => fast(url))
    closers.push(f.close)
    await expect(f.hold.run('save', async () => { throw new Error('disk full') })).rejects.toThrow('disk full')
    await vi.waitFor(() => expect(f.open()).toHaveLength(0))
    expect(f.hold.status().work).toEqual([])
  })

  it('replaces a request that has grown old without letting go in between', async () => {
    const f = await front((url) => fast(url, { maxRequestMs: 120 }))
    closers.push(f.close)
    const end = f.hold.begin('repo-sync')
    await end.ready
    let gaps = 0
    const watch = setInterval(() => {
      if (f.open().length === 0) gaps++
    }, 5)
    await vi.waitFor(() => expect(f.seen.length).toBeGreaterThanOrEqual(3), { timeout: 3000 })
    clearInterval(watch)
    expect(gaps).toBe(0)
    // The older ones were ended by the daemon once their replacement had arrived.
    expect(f.seen[0]!.endedByDaemon).toBe(true)
    expect(f.seen[1]!.openedAt).toBeLessThanOrEqual(f.seen[0]!.closedAt!)
    end()
    await vi.waitFor(() => expect(f.open()).toHaveLength(0))
  })

  it('lets go of work that outlives its cap, and says which', async () => {
    const warn = vi.fn()
    const f = await front((url) => createCpuHold({ url, lingerMs: 20, log: () => {}, warn }))
    closers.push(f.close)
    const end = f.hold.begin('stuck-loop', { maxMs: 60 })
    await end.ready
    await vi.waitFor(() => expect(f.open()).toHaveLength(0))
    expect(f.hold.status().work).toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"stuck-loop"'))
    end()
  })

  it('stop ends the request and counts no more work', async () => {
    const f = await front((url) => fast(url))
    closers.push(f.close)
    const end = f.hold.begin('save')
    await end.ready
    f.hold.stop()
    await vi.waitFor(() => expect(f.open()).toHaveLength(0))
    const later = f.hold.begin('save')
    await later.ready
    await sleep(60)
    expect(f.seen).toHaveLength(1)
    end()
    later()
  })
})

describe('work goes ahead when the hold cannot be had', () => {
  it('runs without waiting out the timeout when nothing answers, and says so once', async () => {
    // A port nothing listens on.
    const probe = http.createServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(probe.address() as AddressInfo).port}`
    await new Promise<void>((resolve) => probe.close(() => resolve()))

    const warn = vi.fn()
    const hold = createCpuHold({ url, lingerMs: 20, readyTimeoutMs: 5_000, log: () => {}, warn })
    closers.push(() => hold.stop())
    const started = Date.now()
    expect(await hold.run('save', () => 'saved')).toBe('saved')
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(await hold.run('save', () => 'again')).toBe('again')
    expect(hold.status().failures).toBeGreaterThanOrEqual(1)
    expect(hold.status().lastError).toBeTruthy()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toContain('cpu hold unavailable')
  })

  it('starts after the wait when the request is slow to come back', async () => {
    // A front door that accepts the request and never hands it to the daemon.
    const stuck = http.createServer(() => {})
    await new Promise<void>((resolve) => stuck.listen(0, '127.0.0.1', resolve))
    const sockets = new Set<import('node:net').Socket>()
    stuck.on('connection', (s) => sockets.add(s))
    const url = `http://127.0.0.1:${(stuck.address() as AddressInfo).port}`
    const hold = createCpuHold({ url, lingerMs: 20, readyTimeoutMs: 80, ...quiet })
    closers.push(async () => {
      hold.stop()
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolve) => stuck.close(() => resolve()))
    })
    const started = Date.now()
    expect(await hold.run('save', () => 'saved')).toBe('saved')
    const waited = Date.now() - started
    expect(waited).toBeGreaterThanOrEqual(70)
    expect(waited).toBeLessThan(1_500)
  })

  it('treats an answer other than 200 as no hold, then recovers when the front door does', async () => {
    let status: number | undefined = 503
    const log = vi.fn()
    const warn = vi.fn()
    const f = await front((url) => createCpuHold({ url, lingerMs: 20, log, warn }), { refuse: () => status })
    closers.push(f.close)
    expect(await f.hold.run('save', () => 1)).toBe(1)
    expect(f.hold.status().failures).toBe(1)
    expect(f.hold.status().lastError).toContain('answered 503')
    expect(f.seen).toHaveLength(0)

    status = undefined
    const end = f.hold.begin('save')
    // The retry is a second away: a hold that just failed is not hammered.
    await vi.waitFor(() => expect(f.open()).toHaveLength(1), { timeout: 4_000 })
    expect(log).toHaveBeenCalledWith(expect.stringContaining('available again'))
    end()
    await vi.waitFor(() => expect(f.open()).toHaveLength(0))
  })

  it('opens a new request when the host cuts the one it had while work remains', async () => {
    const f = await front((url) => fast(url))
    closers.push(f.close)
    const end = f.hold.begin('repo-sync')
    await end.ready
    f.cut()
    await vi.waitFor(() => expect(f.seen.length).toBe(2), { timeout: 4_000 })
    await vi.waitFor(() => expect(f.open()).toHaveLength(1))
    expect(f.seen[0]!.endedByDaemon).toBe(false)
    end()
    await vi.waitFor(() => expect(f.open()).toHaveLength(0))
  })
})

describe('only this process can hold its own CPU', () => {
  it('knows its key from any other', async () => {
    const f = await front((url) => fast(url))
    closers.push(f.close)
    expect(f.hold.owns(undefined)).toBe(false)
    expect(f.hold.owns('')).toBe(false)
    expect(f.hold.owns(['a', 'b'])).toBe(false)
    expect(f.hold.owns('x'.repeat(43))).toBe(false)
  })

  it('answers 410 to a request it did not send, and holds nothing for it', async () => {
    const f = await front((url) => fast(url))
    closers.push(f.close)
    const statusOf = (id: string | undefined) =>
      new Promise<number>((resolve) => {
        const res = new http.ServerResponse(new http.IncomingMessage(null as never))
        const end = res.end.bind(res)
        res.end = ((...args: never[]) => {
          resolve(res.statusCode)
          return end(...args)
        }) as typeof res.end
        f.hold.attach(id, res)
      })
    expect(await statusOf('not-one-of-mine')).toBe(410)
    expect(await statusOf(undefined)).toBe(410)
    expect(f.hold.status().holding).toBe(false)
  })
})

describe('the hold routes on the REST listener', () => {
  const TOKEN = 'graph-token-'.padEnd(40, 'g')
  const SIDECAR = 'sidecar-token-'.padEnd(40, 's')

  async function daemon(env: { sidecar?: boolean } = {}) {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-hold-'))
    const registry = new Projects()
    registry.set('shop', { graph: makeGraph(), paths: pathsForProject('shop', base) })
    const before = process.env.NEAT_INCIDENT_DURABLE_TOKEN
    if (env.sidecar) process.env.NEAT_INCIDENT_DURABLE_TOKEN = SIDECAR
    else delete process.env.NEAT_INCIDENT_DURABLE_TOKEN
    const app = await buildApi({ projects: registry, authToken: TOKEN, graphCommit: null })
    const address = await app.listen({ port: 0, host: '127.0.0.1' })
    closers.push(async () => {
      configureCpuHold(null)
      await app.close()
      if (before === undefined) delete process.env.NEAT_INCIDENT_DURABLE_TOKEN
      else process.env.NEAT_INCIDENT_DURABLE_TOKEN = before
      await fs.rm(base, { recursive: true, force: true })
    })
    return { app, address }
  }

  it('holds the daemon own request without the graph token, and ends it when the work is done', async () => {
    const d = await daemon()
    configureCpuHold({ url: d.address, lingerMs: 20, ...quiet })
    let held = false
    await cpuHold.run('save', async () => {
      held = cpuHold.status().holding
    })
    expect(held).toBe(true)
    await vi.waitFor(() => expect(cpuHold.status()).toMatchObject({ holding: false, requests: 1, failures: 0 }))
    // The rest of the surface still wants its bearer.
    expect((await fetch(`${d.address}/projects/shop/graph`)).status).toBe(401)
  })

  it('tells anyone without the process key there is nothing here', async () => {
    const d = await daemon()
    configureCpuHold({ url: d.address, lingerMs: 20, ...quiet })
    const none = await fetch(`${d.address}${CPU_HOLD_PATH}`, { method: 'POST' })
    expect(none.status).toBe(404)
    const wrong = await fetch(`${d.address}${CPU_HOLD_PATH}`, {
      method: 'POST',
      headers: { [CPU_HOLD_KEY_HEADER]: 'guess', authorization: `Bearer ${TOKEN}` },
    })
    expect(wrong.status).toBe(404)
    expect(cpuHold.status()).toMatchObject({ holding: false, work: [] })
  })

  it('answers 404 on both routes when the hold is off', async () => {
    const d = await daemon({ sidecar: true })
    expect((await fetch(`${d.address}${CPU_HOLD_PATH}`, { method: 'POST' })).status).toBe(404)
    const helper = await fetch(`${d.address}${CPU_HOLD_HELPER_PATH}`, { method: 'POST', headers: { authorization: `Bearer ${SIDECAR}` } })
    expect(helper.status).toBe(404)
  })

  it('holds the CPU for a helper for as long as the helper keeps its request open', async () => {
    const d = await daemon({ sidecar: true })
    configureCpuHold({ url: d.address, lingerMs: 20, ...quiet })
    // The helper is another process beside the daemon; a plain client stands in for it.
    const helper = http.request(`${d.address}${CPU_HOLD_HELPER_PATH}`, {
      method: 'POST',
      agent: false,
      headers: { authorization: `Bearer ${SIDECAR}`, 'content-length': '0' },
    })
    helper.on('error', () => {})
    const status = await new Promise<number>((resolve) => {
      helper.on('response', (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      helper.end()
    })
    // Answered only once the CPU is held.
    expect(status).toBe(200)
    expect(cpuHold.status()).toMatchObject({ holding: true, work: ['helper'] })
    await sleep(80)
    expect(cpuHold.status().holding).toBe(true)
    helper.destroy()
    await vi.waitFor(() => expect(cpuHold.status()).toMatchObject({ holding: false, work: [] }))
  })

  it('refuses a helper without the sidecar token, and any helper when there is no such token', async () => {
    const d = await daemon({ sidecar: true })
    configureCpuHold({ url: d.address, lingerMs: 20, ...quiet })
    const post = (headers: Record<string, string>) => fetch(`${d.address}${CPU_HOLD_HELPER_PATH}`, { method: 'POST', headers })
    expect((await post({})).status).toBe(404)
    expect((await post({ authorization: `Bearer ${TOKEN}` })).status).toBe(404)
    expect((await post({ authorization: `Bearer ${SIDECAR}x` })).status).toBe(404)
    expect(cpuHold.status().work).toEqual([])

    const bare = await daemon()
    configureCpuHold({ url: bare.address, lingerMs: 20, ...quiet })
    const res = await fetch(`${bare.address}${CPU_HOLD_HELPER_PATH}`, { method: 'POST', headers: { authorization: `Bearer ${SIDECAR}` } })
    expect(res.status).toBe(404)
  })
})

describe('the persist loop holds the CPU only for a tick that writes', () => {
  it('takes no hold while the graph is unchanged, and one for the save a change needs', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-hold-persist-'))
    const outPath = path.join(dir, 'graph.json')
    const f = await front((url) => {
      configureCpuHold({ url, lingerMs: 20, ...quiet })
      return cpuHold
    })
    closers.push(async () => {
      await f.close()
      await fs.rm(dir, { recursive: true, force: true })
    })
    const graph = makeGraph()
    graph.addNode('service:a', { id: 'service:a', type: 'ServiceNode', name: 'a', language: 'javascript', discoveredVia: 'static' })
    const stop = startPersistLoop(graph, outPath, { intervalMs: 25, exitOnSignal: false })
    try {
      // The first tick writes the snapshot that does not exist yet.
      await vi.waitFor(async () => expect((await fs.stat(outPath)).size).toBeGreaterThan(0))
      await vi.waitFor(() => expect(f.open()).toHaveLength(0))
      expect(f.seen).toHaveLength(1)
      const first = (await fs.stat(outPath)).mtimeMs

      await sleep(200)
      expect(f.seen).toHaveLength(1)
      expect((await fs.stat(outPath)).mtimeMs).toBe(first)

      graph.addNode('service:b', { id: 'service:b', type: 'ServiceNode', name: 'b', language: 'javascript', discoveredVia: 'static' })
      await vi.waitFor(() => expect(f.seen).toHaveLength(2))
      await vi.waitFor(async () => expect(JSON.parse(await fs.readFile(outPath, 'utf8')).graph.nodes).toHaveLength(2))
      await vi.waitFor(() => expect(f.open()).toHaveLength(0))
      await sleep(150)
      expect(f.seen).toHaveLength(2)
    } finally {
      stop()
    }
  })
})
