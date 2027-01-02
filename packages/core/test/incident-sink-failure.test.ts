import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EdgeType, NodeType, type ErrorEvent, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { buildOtelReceiver, type OtlpTracesRequest } from '../src/otel.js'
import { handleSpan, makeErrorSpanWriter, readErrorEvents, type IngestContext } from '../src/ingest.js'
import { IncidentRetryQueue, incidentRetry } from '../src/incident-retry.js'
import { startConnectorPollLoop, type ConnectorContext } from '../src/connectors/index.js'
import type { ObservedConnector, ObservedSignal } from '../src/connectors/types.js'

// #1678, ruled by Deniz 2026-11-15: when an incident can't be stored, everything
// else is kept and the lost incident is counted. The sink here fails for real: the
// ledger's parent directory is a regular file, so every append is ENOTDIR until
// the test turns it back into a directory.

const PROJECT = 'sink-test'
let dir: string
let blocker: string
let errorsPath: string

function newGraph(): NeatGraph {
  return new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
}

async function failSink(): Promise<void> {
  await fs.writeFile(blocker, 'not a directory')
}

async function healSink(): Promise<void> {
  await fs.rm(blocker, { force: true })
  await fs.mkdir(blocker, { recursive: true })
}

beforeEach(async () => {
  incidentRetry.reset()
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sink-'))
  blocker = path.join(dir, 'neat-out')
  errorsPath = path.join(blocker, 'errors.ndjson')
  await failSink()
})

afterEach(async () => {
  incidentRetry.reset()
  await fs.rm(dir, { recursive: true, force: true })
})

// One healthy CLIENT span from checkout to payments, and one ERROR span.
const BATCH: OtlpTracesRequest = {
  resourceSpans: [{
    resource: { attributes: [{ key: 'service.name', value: { stringValue: 'checkout' } }] },
    scopeSpans: [{
      spans: [
        {
          traceId: 'aabbccddeeff00112233445566778899', spanId: '1111111111111111', name: 'POST /charge', kind: 3,
          startTimeUnixNano: '1763200000000000000', endTimeUnixNano: '1763200000050000000',
          attributes: [{ key: 'server.address', value: { stringValue: 'payments' } }],
          status: { code: 0 },
        },
        {
          traceId: 'aabbccddeeff00112233445566778899', spanId: '2222222222222222', name: 'GET /cart', kind: 2,
          startTimeUnixNano: '1763200000000000000', endTimeUnixNano: '1763200000050000000',
          attributes: [],
          status: { code: 2, message: 'boom' },
          events: [{
            name: 'exception', timeUnixNano: '1763200000040000000',
            attributes: [{ key: 'exception.message', value: { stringValue: 'cart lookup failed' } }],
          }],
        },
      ],
    }],
  }],
}

describe('a failing incident sink keeps everything else (#1678)', () => {
  it('accepts a batch with an error span, lands its healthy spans and edges, and stores the incident once the sink recovers', async () => {
    const graph = newGraph()
    const ctx: IngestContext = { graph, errorsPath, project: PROJECT, writeErrorEventInline: false }
    const app = await buildOtelReceiver({
      onSpan: (span) => handleSpan(ctx, span),
      onErrorSpanSync: makeErrorSpanWriter(errorsPath, graph, undefined, PROJECT),
    })
    try {
      const res = await app.inject({
        method: 'POST', url: '/v1/traces', headers: { 'content-type': 'application/json' }, payload: BATCH,
      })
      expect(res.statusCode).toBe(200)
      await (app as unknown as { flushPending: () => Promise<void> }).flushPending()

      // The healthy span's edge landed although the batch's incident didn't.
      expect(graph.hasNode('service:checkout')).toBe(true)
      expect(graph.outboundEdges('service:checkout').length).toBeGreaterThan(0)
      expect(incidentRetry.health(PROJECT)).toEqual({ pending: 1, dropped: 0, failing: true })

      await healSink()
      await incidentRetry.retryNow()
      const stored = await readErrorEvents(errorsPath)
      expect(stored).toHaveLength(1)
      expect(stored[0]!.errorMessage).toBe('cart lookup failed')
      expect(incidentRetry.health(PROJECT)).toEqual({ pending: 0, dropped: 0, failing: false })
    } finally {
      await app.close()
    }
  })

  it('runs the rest of handleSpan when the queued incident write fails', async () => {
    const graph = newGraph()
    let policyRuns = 0
    const ctx: IngestContext = {
      graph, errorsPath, project: PROJECT,
      onPolicyTrigger: async () => { policyRuns++ },
    }
    const app = await buildOtelReceiver({ onSpan: (span) => handleSpan(ctx, span) })
    try {
      await app.inject({
        method: 'POST', url: '/v1/traces', headers: { 'content-type': 'application/json' }, payload: BATCH,
      })
      await (app as unknown as { flushPending: () => Promise<void> }).flushPending()
      // Both spans reached the post-ingest policy trigger; the incident is held.
      expect(policyRuns).toBe(2)
      expect(incidentRetry.health(PROJECT).pending).toBe(1)
    } finally {
      await app.close()
    }
  })

  it("advances a connector's cursor past a poll whose incident could not be stored", async () => {
    const graph = newGraph()
    graph.addNode('service:web', { id: 'service:web', type: NodeType.ServiceNode, name: 'web', language: 'javascript' })
    graph.addNode('service:api', { id: 'service:api', type: NodeType.ServiceNode, name: 'api', language: 'javascript' })
    const sinces: Array<string | undefined> = []
    const at = new Date().toISOString()
    const incident: ObservedSignal = {
      targetKind: 'service', targetName: 'web', callCount: 0, errorCount: 1, lastObservedIso: at,
      incident: {
        id: 'test:deploy:1', timestamp: at, service: 'web',
        errorType: 'deploy-failure', errorMessage: 'rollout failed',
      },
    }
    const traffic: ObservedSignal = {
      targetKind: 'service', targetName: 'api', callCount: 3, errorCount: 0, lastObservedIso: at,
    }
    const connector: ObservedConnector = {
      provider: 'test',
      poll: async (pollCtx) => {
        sinces.push(pollCtx.since)
        return [incident, traffic]
      },
    }
    const ctx: ConnectorContext = { projectDir: dir, credentials: {}, errorsPath, project: PROJECT }
    const errors: unknown[] = []
    const stop = startConnectorPollLoop(
      connector, ctx, graph,
      (signal) => ({
        targetNodeId: `service:${signal.targetName}`, serviceName: 'web', edgeType: EdgeType.CALLS,
      }),
      { intervalMs: 20, onError: (err) => errors.push(err) },
    )
    try {
      await expect.poll(() => sinces.length, { timeout: 2_000 }).toBeGreaterThanOrEqual(2)
    } finally {
      stop()
    }
    expect(errors).toEqual([])
    expect(sinces[0]).toBeUndefined()
    // The second tick asked for "since the first tick", not the same window again.
    expect(sinces[1]).toBeDefined()
    // The traffic signal after the incident still minted its edge.
    expect(graph.outboundEdges('service:web').length).toBeGreaterThan(0)
    expect(incidentRetry.health(PROJECT).pending).toBeGreaterThan(0)
  })
})

describe('the incident retry queue', () => {
  const event = (id: string): ErrorEvent => ({
    id, timestamp: '2026-11-15T00:00:00.000Z', service: 's', traceId: id, spanId: id,
    errorMessage: 'failed', affectedNode: 'service:s',
  })

  it('drops the oldest held incident at the cap, counts it, and logs once per state change', async () => {
    let up = false
    const written: string[] = []
    const lines: string[] = []
    const stored: string[] = []
    const queue = new IncidentRetryQueue({
      cap: 2,
      retryMs: 60_000,
      log: (line) => lines.push(line),
      write: async (_p, _project, ev) => {
        if (!up) throw new Error('sink down')
        written.push(ev.id)
      },
    })
    try {
      for (const id of ['a', 'b', 'c', 'd']) {
        expect(await queue.store('/x', 'p', event(id), (ev) => stored.push(ev.id))).toBe(false)
      }
      expect(queue.health('p')).toEqual({ pending: 2, dropped: 2, failing: true })
      // One line for "failing", one for "dropping"; not one per incident.
      expect(lines).toHaveLength(2)
      expect(lines[0]).toContain('failing')
      expect(lines[1]).toContain('dropping the oldest')

      // Still down: a retry stores nothing and logs nothing.
      await queue.retryNow()
      expect(lines).toHaveLength(2)

      up = true
      await queue.retryNow()
      // The two newest survived and were stored in order; the bus hook fired for them only.
      expect(written).toEqual(['c', 'd'])
      expect(stored).toEqual(['c', 'd'])
      expect(queue.health('p')).toEqual({ pending: 0, dropped: 2, failing: false })
      expect(lines).toHaveLength(3)
      expect(lines[2]).toContain('recovered')
      expect(lines[2]).toContain('stored 2')
      expect(lines[2]).toContain('2 dropped')

      // A healthy sink stores straight through.
      expect(await queue.store('/x', 'p', event('e'))).toBe(true)
      expect(written).toEqual(['c', 'd', 'e'])
    } finally {
      queue.reset()
    }
  })

  it('holds a new incident behind older held ones, so the ledger keeps arrival order', async () => {
    let up = false
    const written: string[] = []
    const queue = new IncidentRetryQueue({
      retryMs: 60_000,
      log: () => {},
      write: async (_p, _project, ev) => {
        if (!up) throw new Error('sink down')
        written.push(ev.id)
      },
    })
    try {
      await queue.store('/x', 'p', event('a'))
      up = true
      // The sink is back, but 'a' is still held, so 'b' waits behind it.
      expect(await queue.store('/x', 'p', event('b'))).toBe(false)
      await queue.retryNow()
      expect(written).toEqual(['a', 'b'])
    } finally {
      queue.reset()
    }
  })

  it('logs held incidents as lost on shutdown, with their count, instead of dropping them silently', async () => {
    const lines: string[] = []
    const queue = new IncidentRetryQueue({
      retryMs: 60_000,
      log: (line) => lines.push(line),
      write: async () => { throw new Error('sink down') },
    })
    await queue.store('/x', 'p', event('a'))
    await queue.store('/x', 'p', event('b'))
    await queue.shutdown()
    expect(queue.health('p')).toEqual({ pending: 0, dropped: 2, failing: true })
    expect(lines.at(-1)).toContain('2 held incident(s) for project p not stored')
  })

  it('stores held incidents on shutdown, in order, when the sink has come back (#2677)', async () => {
    let up = false
    const written: string[] = []
    const stored: string[] = []
    const lines: string[] = []
    const queue = new IncidentRetryQueue({
      retryMs: 60_000,
      log: (line) => lines.push(line),
      write: async (_p, project, ev) => {
        if (!up) throw new Error('sink down')
        written.push(`${project}:${ev.id}`)
      },
    })
    await queue.store('/x', 'p', event('a'), (ev) => stored.push(ev.id))
    await queue.store('/x', 'p', event('b'), (ev) => stored.push(ev.id))
    await queue.store('/x', 'q', event('c'), (ev) => stored.push(ev.id))
    up = true
    await queue.shutdown()
    // Each project keeps its own order; the projects are tried side by side.
    expect(written.filter((w) => w.startsWith('p:'))).toEqual(['p:a', 'p:b'])
    expect(written).toContain('q:c')
    expect([...stored].sort()).toEqual(['a', 'b', 'c'])
    expect(queue.health()).toEqual({ pending: 0, dropped: 0, failing: false })
    expect(lines.some((line) => line.includes('lost'))).toBe(false)
  })

  it('tries again on shutdown when the retry already running meets a sink that was still down (#2677)', async () => {
    let writes = 0
    let refuse = (): void => {}
    const queue = new IncidentRetryQueue({
      retryMs: 60_000,
      log: () => {},
      write: async () => {
        writes++
        if (writes === 1) throw new Error('sink down')
        if (writes === 2) await new Promise<void>((_resolve, reject) => { refuse = () => reject(new Error('sink down')) })
      },
    })
    await queue.store('/x', 'p', event('a'))
    void queue.retryNow()
    const stopping = queue.shutdown()
    refuse()
    await stopping
    expect(writes).toBe(3)
    expect(queue.health('p')).toEqual({ pending: 0, dropped: 0, failing: false })
  })

  it('gives up the last try at its limit when the sink hangs, and logs what is left as lost (#2677)', async () => {
    let hang = false
    const lines: string[] = []
    const queue = new IncidentRetryQueue({
      retryMs: 60_000,
      log: (line) => lines.push(line),
      write: () => hang ? new Promise<void>(() => {}) : Promise.reject(new Error('sink down')),
    })
    await queue.store('/x', 'p', event('a'))
    await queue.store('/x', 'p', event('b'))
    hang = true
    const started = Date.now()
    await queue.shutdown(50)
    expect(Date.now() - started).toBeLessThan(1_000)
    // The write that hangs isn't known to be lost; the one behind it is.
    expect(queue.health('p')).toEqual({ pending: 1, dropped: 1, failing: true })
    expect(lines.at(-2)).toContain('1 held incident for project p is still being written')
    expect(lines.at(-1)).toContain('1 held incident(s) for project p not stored')
  })

  it.each([
    ['takes it', true, 0],
    ['refuses it', false, 1],
  ])('writes nothing more after the limit when the sink answers late and %s (#2677)', async (_what, takes, lateDropped) => {
    let down = true
    const written: string[] = []
    const stored: string[] = []
    const lines: string[] = []
    let answer = (): void => {}
    const queue = new IncidentRetryQueue({
      retryMs: 60_000,
      log: (line) => lines.push(line),
      write: async (_p, _project, ev) => {
        if (down) throw new Error('sink down')
        await new Promise<void>((resolve, reject) => { answer = () => takes ? resolve() : reject(new Error('sink down')) })
        written.push(ev.id)
      },
    })
    for (const id of ['a', 'b', 'c']) await queue.store('/x', 'p', event(id), (ev) => stored.push(ev.id))
    down = false
    await queue.shutdown(50)
    expect(written).toEqual([])
    expect(queue.health('p')).toEqual({ pending: 1, dropped: 2, failing: true })
    const logged = lines.length

    answer()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(written).toEqual(takes ? ['a'] : [])
    expect(stored).toEqual([])
    expect(queue.health('p')).toEqual({ pending: 0, dropped: 2 + lateDropped, failing: true })
    expect(written.length + queue.health('p').dropped).toBe(3)
    expect(lines.length).toBe(logged)
  })

  it('stores a healthy project\'s incidents on shutdown while another project\'s sink hangs (#2677)', async () => {
    let down = true
    const written: string[] = []
    const queue = new IncidentRetryQueue({
      retryMs: 60_000,
      log: () => {},
      write: async (_p, project, ev) => {
        if (down) throw new Error('sink down')
        if (project === 'hangs') await new Promise<void>(() => {})
        written.push(`${project}:${ev.id}`)
      },
    })
    await queue.store('/x', 'hangs', event('a'))
    await queue.store('/x', 'healthy', event('b'))
    await queue.store('/x', 'healthy', event('c'))
    down = false
    await queue.shutdown(50)
    expect(written).toEqual(['healthy:b', 'healthy:c'])
    expect(queue.health('healthy')).toEqual({ pending: 0, dropped: 0, failing: false })
    expect(queue.health('hangs')).toEqual({ pending: 1, dropped: 0, failing: true })
  })

  it('doesn\'t report a recovery for a project whose retry outlasts the limit (#2677)', async () => {
    let writes = 0
    let refuse = (): void => {}
    const lines: string[] = []
    const queue = new IncidentRetryQueue({
      retryMs: 60_000,
      log: (line) => lines.push(line),
      write: async () => {
        if (++writes === 1) throw new Error('sink down')
        await new Promise<void>((_resolve, reject) => { refuse = () => reject(new Error('sink down')) })
      },
    })
    await queue.store('/x', 'p', event('a'))
    void queue.retryNow()
    await queue.shutdown(50)
    refuse()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(writes).toBe(2)
    expect(queue.health('p')).toEqual({ pending: 0, dropped: 1, failing: true })
    expect(lines.some((line) => line.includes('recovered'))).toBe(false)
  })

  it('writes nothing on shutdown when nothing is held (#2677)', async () => {
    let writes = 0
    const queue = new IncidentRetryQueue({ log: () => {}, write: async () => { writes++ } })
    await queue.store('/x', 'p', event('a'))
    await queue.shutdown()
    expect(writes).toBe(1)
  })

  it('counts an incident lost before it reached the sink', () => {
    const lines: string[] = []
    const queue = new IncidentRetryQueue({ log: (line) => lines.push(line) })
    queue.lost('p', new Error('no slot'))
    queue.lost('p', new Error('no slot'))
    expect(queue.health('p')).toEqual({ pending: 0, dropped: 2, failing: false })
    expect(lines).toHaveLength(1)
  })
})
