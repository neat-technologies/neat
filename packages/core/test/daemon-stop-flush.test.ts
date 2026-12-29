import { afterEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildOtelReceiver } from '../src/otel.js'
import { DEFAULT_STOP_FLUSH_TIMEOUT_MS, flushReceiverBounded, stopFlushTimeoutMs } from '../src/daemon.js'

// daemon.md, `neatd stop`: stop() applies the spans the receiver already accepted,
// for at most NEAT_STOP_FLUSH_TIMEOUT_MS, then drops the rest with one log line.

function body(service: string, n: number): string {
  const spans = Array.from({ length: n }, (_, i) => ({
    traceId: 'aabbccddeeff00112233445566778899',
    spanId: String(i + 1).padStart(16, '0'),
    name: 'op',
    startTimeUnixNano: '0',
    endTimeUnixNano: '0',
  }))
  return JSON.stringify({
    resourceSpans: [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }] },
      scopeSpans: [{ spans }],
    }],
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('the bounded flush', () => {
  it('returns within the timeout when a handler never settles (300.0 to 302.6 ms for a 300 ms bound over 10 local runs), and logs how many spans it dropped', async () => {
    let entered = 0
    const app = await buildOtelReceiver({
      onSpan: () => {
        entered++
        return new Promise<void>(() => {})
      },
    })
    try {
      const res = await app.inject({ method: 'POST', url: '/v1/traces', headers: { 'content-type': 'application/json' }, payload: body('svc', 3) })
      expect(res.statusCode).toBe(200)
      // One span stuck in its handler, two queued behind it.
      await vi.waitFor(() => expect(entered).toBe(1))
      expect(app.pendingCount()).toBe(3)

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const timeoutMs = 300
      const started = performance.now()
      const dropped = await flushReceiverBounded(app, timeoutMs)
      const took = performance.now() - started

      expect(dropped).toBe(3)
      expect(took).toBeGreaterThanOrEqual(timeoutMs - 5)
      // The margin only absorbs timer lateness on a loaded runner; a hang would blow straight through it.
      expect(took).toBeLessThan(timeoutMs + 500)
      const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('stop:'))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('3 span(s) still pending after 300ms were dropped')
      // The queued spans are gone; only the stuck handler is left.
      expect(app.pendingCount()).toBe(1)
      expect(entered).toBe(1)
    } finally {
      await app.close()
    }
  })

  it('applies a normal pending batch and logs nothing', async () => {
    const applied: string[] = []
    const app = await buildOtelReceiver({
      onSpan: async (s) => {
        await new Promise((r) => setTimeout(r, 20))
        applied.push(s.spanId)
      },
    })
    try {
      await app.inject({ method: 'POST', url: '/v1/traces', headers: { 'content-type': 'application/json' }, payload: body('svc', 5) })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      expect(await flushReceiverBounded(app, 2_000)).toBe(0)
      expect(applied).toHaveLength(5)
      expect(app.pendingCount()).toBe(0)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      await app.close()
    }
  })

  it('reads its timeout from NEAT_STOP_FLUSH_TIMEOUT_MS, else 2000 ms', () => {
    const prev = process.env.NEAT_STOP_FLUSH_TIMEOUT_MS
    try {
      delete process.env.NEAT_STOP_FLUSH_TIMEOUT_MS
      expect(stopFlushTimeoutMs()).toBe(DEFAULT_STOP_FLUSH_TIMEOUT_MS)
      expect(DEFAULT_STOP_FLUSH_TIMEOUT_MS).toBe(2_000)
      process.env.NEAT_STOP_FLUSH_TIMEOUT_MS = '750'
      expect(stopFlushTimeoutMs()).toBe(750)
      process.env.NEAT_STOP_FLUSH_TIMEOUT_MS = 'soon'
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      expect(stopFlushTimeoutMs()).toBe(DEFAULT_STOP_FLUSH_TIMEOUT_MS)
    } finally {
      if (prev === undefined) delete process.env.NEAT_STOP_FLUSH_TIMEOUT_MS
      else process.env.NEAT_STOP_FLUSH_TIMEOUT_MS = prev
    }
  })
})

describe('stop() on a real daemon', () => {
  const saved: Record<string, string | undefined> = {}
  const dirs: string[] = []
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
  })

  // A registered project whose path is gone: a span for it runs a recovery that
  // rewrites the registry, then logs the drop warning. That warning is the
  // observable sign the span was applied.
  async function brokenProjectDaemon() {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'neatd-stop-home-'))
    dirs.push(home)
    for (const k of ['NEAT_HOME', 'PORT', 'OTEL_PORT', 'HOST', 'NEAT_STOP_FLUSH_TIMEOUT_MS']) saved[k] = process.env[k]
    process.env.NEAT_HOME = home
    process.env.PORT = '0'
    process.env.OTEL_PORT = '0'
    process.env.HOST = '127.0.0.1'
    delete process.env.NEAT_STOP_FLUSH_TIMEOUT_MS
    const { addProject } = await import('../src/registry.js')
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neatd-stop-project-')))
    await fs.writeFile(path.join(dir, 'package.json'), '{"name":"gone"}')
    await addProject({ name: 'gone', path: dir, languages: ['javascript'] })
    await fs.rm(dir, { recursive: true, force: true })
    const { startDaemon } = await import('../src/daemon.js')
    const handle = await startDaemon()
    await handle.initialBootstrap
    return { home, handle }
  }

  it('applies a span posted just before stop() before it resolves (6.8 to 9.6 ms over 10 local runs)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { handle } = await brokenProjectDaemon()
    const res = await fetch(`${handle.otlpAddress}/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body('gone', 1) })
    expect(res.status).toBe(200)
    await handle.stop()
    const lines = warn.mock.calls.map((c) => String(c[0]))
    expect(lines.some((l) => l.includes('dropping span for project "gone"'))).toBe(true)
    expect(lines.some((l) => l.includes('stop:'))).toBe(false)
  })

  it('returns promptly with nothing pending (0.3 to 1.2 ms over 10 local runs)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { handle } = await brokenProjectDaemon()
    const started = performance.now()
    await handle.stop()
    const took = performance.now() - started
    // Far below the 2000 ms flush bound: an idle stop never waits on it.
    expect(took).toBeLessThan(1_000)
    expect(warn.mock.calls.some((c) => String(c[0]).includes('stop:'))).toBe(false)
  })
})
