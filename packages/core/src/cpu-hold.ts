/**
 * CPU for the work the daemon does between requests (ADR-309, daemon.md §Work
 * between requests).
 *
 * Some hosts run a process only while it is answering a request and all but stop
 * it the rest of the time. The daemon does a good deal after it has answered:
 * spans are applied once the exporter has its 200, the graph is saved on a
 * timer, repositories are synced and providers polled. On such a host that work
 * crawls, and anything in it with a deadline fails.
 *
 * So the daemon keeps one request to itself open for as long as it has work, and
 * ends it when the work is done. The request goes out to the address the host
 * routes to this daemon and comes back in on the daemon's own listener, where it
 * is held without an answer. The host sees a request in flight and keeps the
 * process running; when the daemon ends the response the host stops charging.
 *
 * Off unless `NEAT_CPU_HOLD_URL` names that address. A local or self-hosted
 * daemon never sets it, and every call here is then a no-op.
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import type { ServerResponse } from 'node:http'

/** The path the daemon's own request comes back in on. */
export const CPU_HOLD_PATH = '/cpu-hold'
/** The path a helper beside the daemon holds a request open on while it works. */
export const CPU_HOLD_HELPER_PATH = '/cpu-hold/helper'
/** Carries the key only this process knows, so nobody else can keep it running. */
export const CPU_HOLD_KEY_HEADER = 'x-neat-cpu-hold'
/** Names the one request a held response belongs to. */
export const CPU_HOLD_ID_HEADER = 'x-neat-cpu-hold-id'

const DEFAULT_LINGER_MS = 250
const DEFAULT_MAX_REQUEST_MS = 240_000
const DEFAULT_READY_TIMEOUT_MS = 5_000
const DEFAULT_OPEN_TIMEOUT_MS = 15_000
const DEFAULT_MAX_WORK_MS = 15 * 60_000
const DEFAULT_HELPER_MAX_MS = 5 * 60_000
const RETRY_FIRST_MS = 1_000
const RETRY_MAX_MS = 30_000
const STALE_SOCKET_RETRIES = 2

/** Ends one piece of work. Safe to call twice. `ready` settles once the CPU is held, or was given up on. */
export type WorkEnd = (() => void) & { ready: Promise<void> }

export interface WorkOptions {
  /** How long this work may keep the CPU before it is let go with a warning. */
  maxMs?: number
}

export interface CpuHoldStatus {
  enabled: boolean
  /** A request is open right now. */
  holding: boolean
  /** Labels of the work in progress. */
  work: string[]
  /** Requests opened and ended since the daemon started. */
  requests: number
  /** Milliseconds those requests were open in all. */
  heldMs: number
  /** Requests that could not be opened, or closed before the daemon ended them. */
  failures: number
  lastError?: string
}

export interface CpuHold {
  readonly enabled: boolean
  /** Count a piece of work in. Never throws and never waits. */
  begin(label: string, options?: WorkOptions): WorkEnd
  /** Run `fn` as a piece of work, starting it once the CPU is held. */
  run<T>(label: string, fn: () => T | Promise<T>, options?: WorkOptions): Promise<T>
  /** Whether `key` is this process's own. */
  owns(key: unknown): boolean
  /** Take the response of the daemon's own request. It is ended here, when the work is. */
  attach(id: unknown, response: ServerResponse): void
  /** Keep the CPU while a helper's request stays open. */
  attachHelper(response: ServerResponse, label?: string): void
  status(): CpuHoldStatus
  /** End every request and stop counting work. */
  stop(): void
}

export interface CpuHoldOptions {
  /** The daemon's own address as its host routes it, without a path. */
  url: string
  /** How long after the last work ends the request stays open, so back-to-back work shares one. */
  lingerMs?: number
  /** A request this old is replaced by a fresh one while work goes on. Keep it under the host's request timeout. */
  maxRequestMs?: number
  /** How long `run` waits for the CPU before starting anyway. */
  readyTimeoutMs?: number
  /** How long a request may take to arrive back before it is abandoned. */
  openTimeoutMs?: number
  /** The default cap on one piece of work. */
  maxWorkMs?: number
  /** Say each request's length and what it covered. */
  verbose?: boolean
  log?: (line: string) => void
  warn?: (line: string) => void
}

const inertEnd: WorkEnd = Object.assign(() => {}, { ready: Promise.resolve() })

const inert: CpuHold = {
  enabled: false,
  begin: () => inertEnd,
  run: async (_label, fn) => fn(),
  owns: () => false,
  attach: (_id, response) => {
    response.statusCode = 404
    response.end()
  },
  attachHelper: (response) => {
    response.statusCode = 404
    response.end()
  },
  status: () => ({ enabled: false, holding: false, work: [], requests: 0, heldMs: 0, failures: 0 }),
  stop: () => {},
}

interface OpenRequest {
  id: string
  startedAt: number
  /** Set once the request has arrived back at this process. */
  response?: ServerResponse
  /** The daemon ended it, so its close is not a failure. */
  ended: boolean
  /** Asked to end before it arrived; ended the moment it does. */
  cancelled: boolean
  labels: Map<string, number>
  client: http.ClientRequest
  openTimer: ReturnType<typeof setTimeout>
  ageTimer?: ReturnType<typeof setTimeout>
}

export function createCpuHold(options: CpuHoldOptions): CpuHold {
  const target = new URL(CPU_HOLD_PATH, options.url)
  const lib = target.protocol === 'https:' ? https : http
  // One warm connection to the front door, so a hold taken from a standing start
  // costs a request and not a handshake as well.
  const agent = new lib.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 4 })
  const key = randomBytes(32).toString('base64url')
  const keyBytes = Buffer.from(key, 'utf8')
  const lingerMs = options.lingerMs ?? DEFAULT_LINGER_MS
  const maxRequestMs = options.maxRequestMs ?? DEFAULT_MAX_REQUEST_MS
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
  const openTimeoutMs = options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS
  const maxWorkMs = options.maxWorkMs ?? DEFAULT_MAX_WORK_MS
  const log = options.log ?? ((line: string) => console.log(line))
  const warn = options.warn ?? ((line: string) => console.warn(line))

  const work = new Map<number, { label: string; timer: ReturnType<typeof setTimeout> }>()
  const requests = new Map<string, OpenRequest>()
  let seq = 0
  let stopped = false
  let lingerTimer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryMs = RETRY_FIRST_MS
  let failing = false
  let waiters: Array<() => void> = []
  const totals = { requests: 0, heldMs: 0, failures: 0 }
  let lastError: string | undefined

  const arrived = (): boolean => {
    for (const r of requests.values()) if (r.response && !r.ended) return true
    return false
  }
  const settleWaiters = (): void => {
    const settled = waiters
    waiters = []
    for (const settle of settled) settle()
  }

  const endRequest = (r: OpenRequest): void => {
    if (r.ended) return
    if (!r.response) {
      // Still on its way out and back. Ending it from this side would leave the
      // host waiting on an answer, so it is ended when it arrives.
      r.cancelled = true
      return
    }
    r.ended = true
    r.response.end()
  }

  const closed = (r: OpenRequest, error: Error | undefined): void => {
    if (!requests.delete(r.id)) return
    clearTimeout(r.openTimer)
    if (r.ageTimer) clearTimeout(r.ageTimer)
    const heldMs = Date.now() - r.startedAt
    totals.requests += 1
    totals.heldMs += heldMs
    const expected = r.ended || r.cancelled || stopped
    if (!expected || (error && !r.response)) {
      totals.failures += 1
      lastError = error ? error.message : 'closed before the work was done'
      if (!failing) {
        failing = true
        warn(`neatd: cpu hold unavailable (${lastError}); background work runs on whatever CPU the host leaves`)
      }
      // Nobody waits on a hold that is not coming.
      settleWaiters()
      if (!stopped && !retryTimer) {
        retryTimer = setTimeout(() => {
          retryTimer = undefined
          sync()
        }, retryMs)
        retryTimer.unref?.()
        retryMs = Math.min(retryMs * 2, RETRY_MAX_MS)
      }
      return
    }
    if (options.verbose) {
      const covered = [...r.labels].map(([label, n]) => (n > 1 ? `${label} x${n}` : label)).join(', ')
      log(`neatd: cpu held ${heldMs}ms (${covered || 'nothing'})`)
    }
    sync()
  }

  const open = (attempt = 0): void => {
    const id = randomUUID()
    const client = lib.request(target, {
      method: 'POST',
      agent,
      headers: { [CPU_HOLD_KEY_HEADER]: key, [CPU_HOLD_ID_HEADER]: id, 'content-length': '0' },
    })
    const r: OpenRequest = {
      id,
      startedAt: Date.now(),
      ended: false,
      cancelled: false,
      labels: new Map(),
      client,
      openTimer: setTimeout(() => {
        if (!r.response) client.destroy(new Error(`no answer from ${target.origin} in ${openTimeoutMs}ms`))
      }, openTimeoutMs),
    }
    r.openTimer.unref?.()
    for (const w of work.values()) r.labels.set(w.label, (r.labels.get(w.label) ?? 0) + 1)
    requests.set(id, r)
    client.on('response', (response) => {
      if (response.statusCode !== 200) {
        response.resume()
        closed(r, new Error(`${target.origin}${CPU_HOLD_PATH} answered ${response.statusCode}`))
        return
      }
      response.resume()
      response.on('end', () => closed(r, undefined))
      response.on('error', (error) => closed(r, error))
      response.on('close', () => closed(r, undefined))
    })
    client.on('error', (error) => {
      // A kept connection the far end had already dropped: the request never left.
      // Send it again on a fresh one instead of calling the hold broken.
      if (client.reusedSocket && !r.response && attempt < STALE_SOCKET_RETRIES && requests.delete(id)) {
        clearTimeout(r.openTimer)
        if (!stopped && !r.cancelled) open(attempt + 1)
        return
      }
      closed(r, error)
    })
    client.end()
  }

  /** Bring the open requests in line with whether there is work. */
  function sync(): void {
    if (stopped) return
    if (work.size > 0) {
      if (lingerTimer) {
        clearTimeout(lingerTimer)
        lingerTimer = undefined
      }
      let live = false
      for (const r of requests.values()) {
        if (r.ended) continue
        // Work that started while this one was about to end keeps it.
        r.cancelled = false
        live = true
      }
      if (!live && !retryTimer) open()
      return
    }
    if (requests.size === 0 || lingerTimer) return
    lingerTimer = setTimeout(() => {
      lingerTimer = undefined
      if (work.size > 0) return
      for (const r of requests.values()) endRequest(r)
    }, lingerMs)
    lingerTimer.unref?.()
  }

  const ready = (): Promise<void> => {
    if (stopped || failing || arrived()) return Promise.resolve()
    return new Promise<void>((resolve) => {
      let done = false
      const settle = (): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(settle, readyTimeoutMs)
      timer.unref?.()
      waiters.push(settle)
    })
  }

  const begin = (label: string, workOptions: WorkOptions = {}): WorkEnd => {
    if (stopped) return inertEnd
    const n = ++seq
    const cap = workOptions.maxMs ?? maxWorkMs
    const end = (): void => {
      const entry = work.get(n)
      if (!entry) return
      clearTimeout(entry.timer)
      work.delete(n)
      sync()
    }
    const timer = setTimeout(() => {
      if (!work.has(n)) return
      warn(`neatd: "${label}" has held the CPU for ${cap}ms; letting it go`)
      end()
    }, cap)
    timer.unref?.()
    work.set(n, { label, timer })
    for (const r of requests.values()) if (!r.ended) r.labels.set(label, (r.labels.get(label) ?? 0) + 1)
    sync()
    return Object.assign(end, { ready: ready() })
  }

  return {
    enabled: true,
    begin,
    run: async (label, fn, workOptions) => {
      const end = begin(label, workOptions)
      try {
        await end.ready
        return await fn()
      } finally {
        end()
      }
    },
    owns: (candidate) => {
      if (typeof candidate !== 'string') return false
      const given = Buffer.from(candidate, 'utf8')
      return given.length === keyBytes.length && timingSafeEqual(given, keyBytes)
    },
    attach: (id, response) => {
      const r = typeof id === 'string' ? requests.get(id) : undefined
      if (!r || r.response) {
        response.statusCode = 410
        response.end()
        return
      }
      r.response = response
      clearTimeout(r.openTimer)
      // Headers now, body never: the caller learns the request is being held.
      response.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' })
      response.flushHeaders()
      if (failing) {
        failing = false
        log(`neatd: cpu hold available again through ${target.origin}`)
      }
      retryMs = RETRY_FIRST_MS
      if (r.cancelled || work.size === 0) {
        endRequest(r)
        // A request that arrived with nothing left to cover still shows waiters the way.
        settleWaiters()
        return
      }
      // The newest request carries the hold; an older one it replaces is done.
      for (const other of requests.values()) if (other !== r) endRequest(other)
      r.ageTimer = setTimeout(() => {
        if (r.ended) return
        if (work.size > 0) open()
        else endRequest(r)
      }, maxRequestMs)
      r.ageTimer.unref?.()
      settleWaiters()
    },
    attachHelper: (response, label = 'helper') => {
      const end = begin(label, { maxMs: DEFAULT_HELPER_MAX_MS })
      let over = false
      const finish = (): void => {
        if (over) return
        over = true
        clearTimeout(cap)
        end()
        if (!response.writableEnded) response.end()
      }
      const cap = setTimeout(finish, DEFAULT_HELPER_MAX_MS)
      cap.unref?.()
      response.on('close', finish)
      void end.ready.then(() => {
        if (over) return
        // Answered once the CPU is held, so the helper can wait for that before it starts.
        response.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' })
        response.flushHeaders()
      })
    },
    status: () => ({
      enabled: true,
      holding: arrived(),
      work: [...work.values()].map((w) => w.label),
      requests: totals.requests,
      heldMs: totals.heldMs,
      failures: totals.failures,
      ...(lastError !== undefined ? { lastError } : {}),
    }),
    stop: () => {
      if (stopped) return
      for (const entry of work.values()) clearTimeout(entry.timer)
      work.clear()
      if (lingerTimer) clearTimeout(lingerTimer)
      if (retryTimer) clearTimeout(retryTimer)
      lingerTimer = undefined
      retryTimer = undefined
      for (const r of requests.values()) {
        if (r.response) endRequest(r)
        else r.client.destroy()
      }
      stopped = true
      settleWaiters()
      agent.destroy()
    },
  }
}

let current: CpuHold = inert

/**
 * The process's hold. Inert until `configureCpuHold` turns it on, so the places
 * that count their work in can do so on every daemon.
 */
export const cpuHold: CpuHold = {
  get enabled() {
    return current.enabled
  },
  begin: (label, options) => current.begin(label, options),
  run: (label, fn, options) => current.run(label, fn, options),
  owns: (key) => current.owns(key),
  attach: (id, response) => current.attach(id, response),
  attachHelper: (response, label) => current.attachHelper(response, label),
  status: () => current.status(),
  stop: () => current.stop(),
}

/** Turn the process's hold on, or off with `null`. The one it replaces is stopped. */
export function configureCpuHold(options: CpuHoldOptions | null): void {
  current.stop()
  current = options ? createCpuHold(options) : inert
}

/**
 * The hold a daemon should run with, from its environment. `NEAT_CPU_HOLD_URL`
 * is the address the host routes to this daemon. A value that is not an http or
 * https URL is refused out loud and leaves the hold off.
 */
export function cpuHoldOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): CpuHoldOptions | null {
  const raw = env.NEAT_CPU_HOLD_URL?.trim()
  if (!raw) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    console.warn('neatd: NEAT_CPU_HOLD_URL is not a URL; the cpu hold stays off')
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    console.warn('neatd: NEAT_CPU_HOLD_URL must be http or https; the cpu hold stays off')
    return null
  }
  return { url: url.origin, verbose: env.NEAT_CPU_HOLD_LOG === '1' }
}
