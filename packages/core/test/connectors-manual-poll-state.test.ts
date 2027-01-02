import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { getGraph, resetGraph, DEFAULT_PROJECT } from '../src/graph.js'
import { buildApi } from '../src/api.js'
import { projectConnectorsPath } from '../src/connectors-config.js'
import { getConnectorStatus, resetConnectorStatus } from '../src/connectors/status.js'
import { startConnectorPollLoop } from '../src/connectors/index.js'
import { createNeonConnector, type NeonStatementRow } from '../src/connectors/neon/index.js'

// A connector that keeps counts between polls (pg_stat_statements' calls are lifetime totals) needs a baseline
// before it can report anything. A manual poll that builds a fresh connector starts from nothing every time, so it
// can only ever report 0 signals. It must poll the running connector instead, with its state, and never count the
// same calls as the background loop.

describe('POST /connectors/:id/poll uses the running connector', () => {
  let app: FastifyInstance | undefined
  let scanPath: string
  let stop: (() => void) | undefined

  beforeEach(async () => {
    resetGraph()
    resetConnectorStatus()
    scanPath = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-manual-poll-')))
    const file = projectConnectorsPath(scanPath)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(
      file,
      JSON.stringify({ version: 1, connectors: [{ id: 'db', provider: 'neon', credential: '$NEON_TEST_URL', options: { projectId: 'p', serviceName: 'web' } }] }),
      { mode: 0o600 },
    )
    process.env.NEON_TEST_URL = 'postgres://127.0.0.1:1/unused'
  })

  afterEach(async () => {
    stop?.()
    stop = undefined
    await app?.close()
    app = undefined
    resetConnectorStatus()
    delete process.env.NEON_TEST_URL
    await fs.rm(scanPath, { recursive: true, force: true }).catch(() => {})
  })

  it('reports the calls since the running loop last read, and the loop does not count them again', async () => {
    let calls = 10
    let reads = 0
    const fetchStatements = async (): Promise<NeonStatementRow[]> => {
      reads++
      return [{ queryid: '1', query: 'SELECT id FROM users WHERE id = $1', calls: calls }]
    }
    const { connector, resolveTarget } = createNeonConnector({ projectId: 'p', serviceName: 'web' }, { fetchStatements })
    const handle = startConnectorPollLoop(
      connector,
      { projectDir: scanPath, project: DEFAULT_PROJECT, credentials: { connectionString: 'postgres://unused' } },
      getGraph(),
      resolveTarget,
      { connectorId: 'db', intervalMs: 3_600_000 },
    )
    stop = handle
    // The loop's first tick reads the baseline.
    for (let i = 0; i < 100 && reads === 0; i++) await new Promise((r) => setTimeout(r, 10))
    for (let i = 0; i < 100 && getConnectorStatus('db').lastPollAt === null; i++) await new Promise((r) => setTimeout(r, 10))
    expect(reads).toBe(1)

    app = await buildApi({ graph: getGraph(), scanPath })
    calls = 14
    const res = await app.inject({ method: 'POST', url: '/connectors/db/poll' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ id: 'db', outcome: 'ok', signalsLastPoll: 1 })
    expect(reads).toBe(2)

    // The next read finds nothing new: the manual poll moved the same baseline.
    const again = await app.inject({ method: 'POST', url: '/connectors/db/poll' })
    expect(again.json()).toMatchObject({ outcome: 'ok', signalsLastPoll: 0 })
    // It says why it counted nothing, as a note, and the connector stays healthy (#2637).
    expect(again.json().note).toMatch(/^no statement ran since the last read/)
    expect(again.json().status.state).toBe('healthy')
  })

  it('a poll that left a warning reads as warning, not healthy (#2637)', async () => {
    const { recordConnectorPoll } = await import('../src/connectors/status.js')
    recordConnectorPoll('w', { outcome: 'ok', at: new Date().toISOString(), signalsLastPoll: 0, warning: "connected, but pg_stat_statements has no statement from the app" })
    expect(getConnectorStatus('w').state).toBe('warning')
    recordConnectorPoll('w', { outcome: 'ok', at: new Date().toISOString(), signalsLastPoll: 3 })
    expect(getConnectorStatus('w').state).toBe('healthy')
  })

  it('gives up with a clear message when a background poll is stuck, and never reads after giving up', async () => {
    let release!: () => void
    const stuck = new Promise<void>((r) => (release = r))
    let reads = 0
    const fetchStatements = async (): Promise<NeonStatementRow[]> => {
      reads++
      if (reads === 1) await stuck
      return [{ queryid: '1', query: 'SELECT id FROM users', calls: 10 + reads }]
    }
    const { connector, resolveTarget } = createNeonConnector({ projectId: 'p', serviceName: 'web' }, { fetchStatements })
    stop = startConnectorPollLoop(
      connector,
      { projectDir: scanPath, project: DEFAULT_PROJECT, credentials: { connectionString: 'postgres://unused' } },
      getGraph(),
      resolveTarget,
      { connectorId: 'db', intervalMs: 3_600_000 },
    )
    for (let i = 0; i < 100 && reads === 0; i++) await new Promise((r) => setTimeout(r, 10))
    app = await buildApi({ graph: getGraph(), scanPath, manualPollWaitMs: 50 })
    const started = Date.now()
    const res = await app.inject({ method: 'POST', url: '/connectors/db/poll' })
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(res.statusCode).toBe(504)
    expect(res.json()).toMatchObject({ id: 'db', outcome: 'busy' })
    expect(res.json().error).toMatch(/still reading and did not finish in time/)
    release()
    await new Promise((r) => setTimeout(r, 50))
    // The stuck tick finished; the manual one it outlasted was dropped, not run late.
    expect(reads).toBe(1)
  })

  it('two projects with the same connector id keep their own loops', async () => {
    const reads: Record<string, number> = { a: 0, b: 0 }
    const loop = (project: string) => {
      const fetchStatements = async (): Promise<NeonStatementRow[]> => {
        reads[project]!++
        return [{ queryid: '1', query: 'SELECT id FROM users', calls: 10 * reads[project]! }]
      }
      const { connector, resolveTarget } = createNeonConnector({ projectId: project, serviceName: 'web' }, { fetchStatements })
      return startConnectorPollLoop(
        connector,
        { projectDir: scanPath, project, credentials: { connectionString: 'postgres://unused' } },
        getGraph(),
        resolveTarget,
        { connectorId: 'db', intervalMs: 3_600_000 },
      )
    }
    const stopA = loop('a')
    const stopB = loop('b')
    stop = () => (stopA(), stopB())
    for (let i = 0; i < 100 && (reads.a === 0 || reads.b === 0); i++) await new Promise((r) => setTimeout(r, 10))
    const { pollRunningConnector } = await import('../src/connectors/index.js')
    const tick = await pollRunningConnector('a', 'db')
    expect(tick).toMatchObject({ outcome: 'ok', signalCount: 1 })
    expect(reads).toEqual({ a: 2, b: 1 })
    expect(pollRunningConnector('c', 'db')).toBeUndefined()
    stopA()
    expect(pollRunningConnector('a', 'db')).toBeUndefined()
    expect(pollRunningConnector('b', 'db')).toBeDefined()
  })
  it('a poll slower than its interval builds no backlog: timer ticks are skipped while one is reading', async () => {
    let release!: () => void
    const slow = new Promise<void>((r) => (release = r))
    let reads = 0
    const fetchStatements = async (): Promise<NeonStatementRow[]> => {
      reads++
      if (reads === 1) await slow
      return [{ queryid: '1', query: 'SELECT id FROM users', calls: 10 + reads }]
    }
    const { connector, resolveTarget } = createNeonConnector({ projectId: 'p', serviceName: 'web' }, { fetchStatements })
    stop = startConnectorPollLoop(
      connector,
      { projectDir: scanPath, project: DEFAULT_PROJECT, credentials: { connectionString: 'postgres://unused' } },
      getGraph(),
      resolveTarget,
      { connectorId: 'db', intervalMs: 20 },
    )
    // About 15 intervals pass while the first read is stuck.
    await new Promise((r) => setTimeout(r, 300))
    expect(reads).toBe(1)
    release()
    // Right after it finishes, at most the next interval's tick has read: nothing queued up behind it.
    await new Promise((r) => setTimeout(r, 30))
    expect(reads).toBeLessThanOrEqual(3)
  })
})
