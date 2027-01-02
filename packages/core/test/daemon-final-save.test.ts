import { afterEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import type { AddressInfo } from 'node:net'
import Fastify from 'fastify'
import {
  clearFinalSaveMarker,
  closeWithin,
  finalSaveMarkerEnabled,
  finalSaveMarkerPath,
  saveThenMarkFinal,
  writeFinalSaveMarker,
} from '../src/final-save.js'
import { incidentRetry, storeRuntimeIncident } from '../src/incident-retry.js'

// The shutdown save and its marker (persistence.md §Final save; neat-infra#686). On a hosted tenant the
// sidecar's last backup waits for the marker, so the marker has to mean the graph file is final, and it has
// to land before the slow parts of a stop.

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!().catch(() => {})
})

describe('the final-save marker', () => {
  it('is written whole beside the graph file, and cleared when a daemon starts on it', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-final-save-'))
    cleanup.push(() => fs.rm(dir, { recursive: true, force: true }))
    const outPath = path.join(dir, 'graph.json')

    expect(finalSaveMarkerPath(outPath)).toBe(`${outPath}.final-save`)
    await clearFinalSaveMarker(outPath) // nothing there yet: not an error
    await writeFinalSaveMarker(outPath, () => Date.parse('2026-12-23T18:00:00.000Z'))
    expect(JSON.parse(await fs.readFile(`${outPath}.final-save`, 'utf8'))).toEqual({
      at: '2026-12-23T18:00:00.000Z', pid: process.pid,
    })
    expect(await fs.readdir(dir)).toEqual(['graph.json.final-save'])
    await clearFinalSaveMarker(outPath)
    expect(await fs.readdir(dir)).toEqual([])
  })

  it('is only written beside a sidecar', () => {
    expect(finalSaveMarkerEnabled({})).toBe(false)
    expect(finalSaveMarkerEnabled({ NEAT_INCIDENT_DURABLE_TOKEN: '' })).toBe(false)
    expect(finalSaveMarkerEnabled({ NEAT_INCIDENT_DURABLE_TOKEN: 'sidecar-token' })).toBe(true)
  })
})

describe('a shutdown save that fails', () => {
  it('writes no marker and logs one line naming the graph file and the save', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-final-save-'))
    cleanup.push(() => fs.rm(dir, { recursive: true, force: true }))
    const outPath = path.join(dir, 'graph.json')
    const lines: string[] = []

    await saveThenMarkFinal(async () => { throw new Error('ENOSPC: no space left on device') }, outPath, true, (l) => lines.push(l))

    expect(await fs.readdir(dir)).toEqual([])
    expect(lines).toEqual([
      `neatd: shutdown save of ${outPath} failed; no final-save marker written (ENOSPC: no space left on device)`,
    ])
  })

  it('logs one line naming the marker when the save landed but the marker write failed', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-final-save-'))
    cleanup.push(() => fs.rm(dir, { recursive: true, force: true }))
    const outPath = path.join(dir, 'graph.json')
    // A directory where the marker's temporary file goes, so writing it fails.
    await fs.mkdir(`${finalSaveMarkerPath(outPath)}.tmp`)
    const lines: string[] = []

    await saveThenMarkFinal(() => fs.writeFile(outPath, '{}'), outPath, true, (l) => lines.push(l))

    await expect(fs.stat(finalSaveMarkerPath(outPath))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(`shutdown save of ${outPath} landed but writing its final-save marker failed`)
  })

  it('logs nothing and marks the save final when both land', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-final-save-'))
    cleanup.push(() => fs.rm(dir, { recursive: true, force: true }))
    const outPath = path.join(dir, 'graph.json')
    const lines: string[] = []

    await saveThenMarkFinal(() => fs.writeFile(outPath, '{}'), outPath, true, (l) => lines.push(l))

    expect((await fs.readdir(dir)).sort()).toEqual(['graph.json', 'graph.json.final-save'])
    expect(lines).toEqual([])
  })
})

describe('closing a listener at shutdown', () => {
  it('ends a response that is still open at the deadline instead of waiting for it', async () => {
    const app = Fastify({ logger: false })
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    app.get('/slow', async () => {
      await held
      return { ok: true }
    })
    app.get('/fast', async () => ({ ok: true }))
    await app.listen({ port: 0, host: '127.0.0.1' })
    cleanup.push(async () => release())
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`

    const slow = fetch(`${base}/slow`).then(() => 'answered', () => 'ended')
    // The request is in the handler before the close starts.
    await new Promise((r) => setTimeout(r, 100))
    const started = Date.now()
    expect(await closeWithin(app, Date.now() + 300)).toBe(false)
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(await slow).toBe('ended')
  })

  it('says a listener with nothing open closed in time', async () => {
    const app = Fastify({ logger: false })
    await app.listen({ port: 0, host: '127.0.0.1' })
    expect(await closeWithin(app, Date.now() + 2_000)).toBe(true)
  })
})

describe('a hosted daemon stopping', () => {
  const ENV_KEYS = [
    'NEAT_HOME', 'PORT', 'OTEL_PORT', 'HOST', 'NEAT_AUTH_TOKEN', 'NEAT_OTEL_TOKEN', 'NEAT_AUTH_PROXY', 'NEAT_PUBLIC_READ',
    'NEAT_PROJECT', 'NEAT_PROJECT_PATH', 'NEAT_CP_URL', 'NEAT_CP_PROJECT_ID', 'NEAT_INCIDENT_DURABLE_TOKEN', 'NEAT_GRAPH_DURABLE',
  ]
  const TOKEN = 'daemon-token-for-this-test-0123456789'

  async function project(name: string): Promise<{ home: string; dir: string }> {
    const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]] as const))
    for (const k of ENV_KEYS) delete process.env[k]
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-final-save-home-'))
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-final-save-proj-')))
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name, version: '0.0.0' }))
    process.env.NEAT_HOME = home
    process.env.HOST = '127.0.0.1'
    process.env.NEAT_AUTH_TOKEN = TOKEN
    cleanup.push(async () => {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      await fs.rm(home, { recursive: true, force: true })
      await fs.rm(dir, { recursive: true, force: true })
    })
    return { home, dir }
  }

  const span = (service: string, spanId: string, host: string) => JSON.stringify({
    resourceSpans: [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }] },
      scopeSpans: [{ spans: [{
        traceId: 'aabbccddeeff00112233445566778899', spanId, name: 'GET /upstream', kind: 3,
        startTimeUnixNano: '1770000000000000000', endTimeUnixNano: '1770000000050000000',
        attributes: [{ key: 'server.address', value: { stringValue: host } }], status: { code: 0 },
      }] }],
    }],
  })
  const auth = { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }

  it('saves the last write and marks it final before a slow control-plane push', async () => {
    // A control plane that takes three seconds to answer each push: the slow shutdown the issue describes.
    const pushes: { url: string; at: number }[] = []
    const cp = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        if (req.method === 'POST' && (req.url?.endsWith('/usage/spans') || req.url?.endsWith('/incidents/episodes'))) {
          pushes.push({ url: req.url, at: Date.now() })
          setTimeout(() => {
            res.statusCode = 204
            res.end()
          }, 3_000)
          return
        }
        res.statusCode = 404
        res.end('{}')
      })
    })
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', () => r()))
    cleanup.push(() => new Promise<void>((r) => {
      cp.closeAllConnections()
      cp.close(() => r())
    }))

    const { dir } = await project('final-app')
    process.env.NEAT_CP_URL = `http://127.0.0.1:${(cp.address() as AddressInfo).port}`
    process.env.NEAT_CP_PROJECT_ID = 'prj_final'
    // Beside a sidecar. Nothing answers as the sidecar here; the daemon only needs to know one is there.
    process.env.NEAT_INCIDENT_DURABLE_TOKEN = 'sidecar-token'

    // A marker the last daemon left: this one starting means the graph file is no longer final.
    // A named project's graph file (the sidecar's daemonSnapshotFiles has the same rule).
    const outPath = path.join(dir, 'neat-out', 'final-app.json')
    const marker = finalSaveMarkerPath(outPath)
    await fs.mkdir(path.dirname(outPath), { recursive: true })
    await fs.writeFile(marker, '{"at":"2026-01-01T00:00:00.000Z","pid":1}\n')

    const { startDaemon } = await import('../src/daemon.js')
    const daemon = await startDaemon({ project: 'final-app', projectPath: dir, restPort: 0, otlpPort: 0 })
    let stopped = false
    cleanup.push(async () => { if (!stopped) await daemon.stop() })
    await daemon.initialBootstrap
    expect(daemon.slots.get('final-app')?.outPath).toBe(outPath)
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: 'ENOENT' })

    // The last write before the stop: a call the graph has never seen.
    await fetch(`${daemon.otlpAddress}/v1/traces`, { method: 'POST', headers: auth, body: span('final-app', '1111111111111111', 'last-write.example.test') })
    const deadline = Date.now() + 10_000
    const counted = async () => {
      const r = await fetch(`${daemon.restAddress}/usage/spans`, { headers: auth })
      return r.ok ? ((await r.json()) as { days: { spans: number }[] }).days.reduce((n, d) => n + d.spans, 0) : 0
    }
    while ((await counted()) < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    expect(await counted()).toBe(1)
    const onDisk = async () => fs.readFile(outPath, 'utf8').catch(() => '')
    expect(await onDisk()).not.toContain('last-write.example.test')

    const before = pushes.length
    const stopStarted = Date.now()
    const stopping = daemon.stop().then(() => { stopped = true })
    // What the sidecar does: wait for the marker, then read the graph file.
    while (!(await fs.stat(marker).catch(() => undefined)) && Date.now() - stopStarted < 10_000) {
      await new Promise((r) => setTimeout(r, 20))
    }
    const markedAfter = Date.now() - stopStarted
    const stillStopping = !stopped
    const backedUp = await onDisk()
    const written = JSON.parse(await fs.readFile(marker, 'utf8')) as { at: string; pid: number }

    expect(backedUp).toContain('last-write.example.test')
    expect(written.pid).toBe(process.pid)
    // The marker landed while the stop was still waiting on the control plane.
    expect(stillStopping).toBe(true)
    await stopping
    const shutdownPushes = pushes.slice(before)
    expect(shutdownPushes.length).toBeGreaterThan(0)
    for (const push of shutdownPushes) expect(push.at).toBeGreaterThanOrEqual(Date.parse(written.at))
    // The pushes held the stop for seconds; the marker did not wait for them.
    expect(Date.now() - stopStarted).toBeGreaterThanOrEqual(2_500)
    expect(markedAfter).toBeLessThan(Date.now() - stopStarted - 2_000)
  }, 60_000)

  it('leaves no marker when there is no sidecar', async () => {
    const { dir } = await project('local-app')
    const { startDaemon } = await import('../src/daemon.js')
    const daemon = await startDaemon({ project: 'local-app', projectPath: dir, restPort: 0, otlpPort: 0 })
    await daemon.initialBootstrap
    await daemon.stop()
    const left = await fs.readdir(path.join(dir, 'neat-out'))
    expect(left).toContain('local-app.json')
    expect(left.filter((f) => f.includes('final-save'))).toEqual([])
  }, 60_000)

  it('stores a held incident on the way down when the ledger can be written again (#2677)', async () => {
    incidentRetry.reset()
    cleanup.push(async () => incidentRetry.reset())
    const { dir } = await project('held-app')
    const { startDaemon } = await import('../src/daemon.js')
    const daemon = await startDaemon({ project: 'held-app', projectPath: dir, restPort: 0, otlpPort: 0 })
    let stopped = false
    cleanup.push(async () => { if (!stopped) await daemon.stop() })
    await daemon.initialBootstrap

    // The ledger's folder is a regular file, so the append fails and the incident is held.
    const ledgerDir = path.join(dir, 'ledger')
    const errorsPath = path.join(ledgerDir, 'errors.ndjson')
    await fs.writeFile(ledgerDir, 'not a directory')
    await storeRuntimeIncident(errorsPath, 'held-app', {
      id: 'held-1', timestamp: '2026-12-31T00:00:00.000Z', service: 'held-app', traceId: 't1', spanId: 's1',
      errorMessage: 'cart lookup failed', affectedNode: 'service:held-app',
    })
    expect(incidentRetry.health('held-app').pending).toBe(1)
    await fs.rm(ledgerDir)
    await fs.mkdir(ledgerDir)

    await daemon.stop()
    stopped = true
    expect(await fs.readFile(errorsPath, 'utf8')).toContain('cart lookup failed')
    expect(incidentRetry.health('held-app')).toEqual({ pending: 0, dropped: 0, failing: false })
  }, 60_000)
})
