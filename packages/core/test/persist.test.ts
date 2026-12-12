import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { resetGraph, getGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { handleSpan } from '../src/ingest.js'
import type { ParsedSpan } from '../src/otel.js'
import { saveGraphToDisk, loadGraphFromDisk, snapshotIsCurrent, startPersistLoop } from '../src/persist.js'

const __dirname = path.dirname(new URL(import.meta.url).pathname)
const DEMO_PATH = path.resolve(__dirname, '../../../demo')

describe('persistence', () => {
  let outPath: string

  beforeEach(async () => {
    resetGraph()
    outPath = path.join(
      await fs.mkdtemp(path.join(tmpdir(), 'neat-persist-')),
      'graph.json',
    )
  })

  afterEach(async () => {
    await fs.rm(path.dirname(outPath), { recursive: true, force: true })
  })

  it('saveGraphToDisk writes a valid JSON snapshot', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, DEMO_PATH)
    await saveGraphToDisk(graph, outPath)

    const raw = await fs.readFile(outPath, 'utf8')
    const parsed = JSON.parse(raw)
    expect(parsed.schemaVersion).toBe(13)
    expect(parsed.exportedAt).toBeTypeOf('string')
    expect(parsed.graph.nodes.length).toBeGreaterThanOrEqual(3)
    expect(parsed.graph.edges.length).toBeGreaterThanOrEqual(2)
  })

  it('round-trips a graph: save → load reproduces the same node and edge counts', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, DEMO_PATH)
    const orderBefore = graph.order
    const sizeBefore = graph.size

    await saveGraphToDisk(graph, outPath)
    resetGraph()
    const restored = getGraph()
    await loadGraphFromDisk(restored, outPath)

    expect(restored.order).toBe(orderBefore)
    expect(restored.size).toBe(sizeBefore)
    expect(restored.hasNode('service:service-b')).toBe(true)
    expect(restored.hasNode('database:postgresql:payments-db')).toBe(true)
  })

  it('round-trips node attributes (dependencies preserved)', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, DEMO_PATH)
    await saveGraphToDisk(graph, outPath)

    resetGraph()
    const restored = getGraph()
    await loadGraphFromDisk(restored, outPath)

    const serviceB = restored.getNodeAttributes('service:service-b') as {
      dependencies?: Record<string, string>
    }
    expect(serviceB.dependencies?.pg).toBe('7.4.0')
  })

  it('migrates a v1 snapshot on load — strips pgDriverVersion, leaves the rest intact', async () => {
    await fs.mkdir(path.dirname(outPath), { recursive: true })
    const v1Snapshot = {
      schemaVersion: 1,
      exportedAt: '2026-04-30T00:00:00.000Z',
      graph: {
        attributes: {},
        options: { allowSelfLoops: false, multi: true, type: 'directed' },
        nodes: [
          {
            key: 'service:service-b',
            attributes: {
              id: 'service:service-b',
              type: 'ServiceNode',
              name: 'service-b',
              language: 'javascript',
              pgDriverVersion: '7.4.0',
              dependencies: { pg: '7.4.0' },
            },
          },
        ],
        edges: [],
      },
    }
    await fs.writeFile(outPath, JSON.stringify(v1Snapshot))

    resetGraph()
    const restored = getGraph()
    await loadGraphFromDisk(restored, outPath)

    expect(restored.hasNode('service:service-b')).toBe(true)
    const attrs = restored.getNodeAttributes('service:service-b') as Record<string, unknown>
    expect(attrs.pgDriverVersion).toBeUndefined()
    expect((attrs.dependencies as Record<string, string>).pg).toBe('7.4.0')
  })

  it('migrates a v4 snapshot on load — version-only bump for the SymbolNode union growth (ADR-158)', async () => {
    // v4 predates symbol grain. The node union grew (SymbolNode), which is a
    // superset: a v4 snapshot simply carries no symbols and loads verbatim, with
    // re-extraction minting them on the next pass. There is nothing to rewrite.
    await fs.mkdir(path.dirname(outPath), { recursive: true })
    const v4Snapshot = {
      schemaVersion: 4,
      exportedAt: '2026-07-01T00:00:00.000Z',
      graph: {
        attributes: {},
        options: { allowSelfLoops: false, multi: true, type: 'directed' },
        nodes: [
          {
            key: 'file:svc:src/orders.ts',
            attributes: {
              id: 'file:svc:src/orders.ts',
              type: 'FileNode',
              service: 'svc',
              path: 'src/orders.ts',
              language: 'typescript',
              discoveredVia: 'static',
            },
          },
        ],
        edges: [],
      },
    }
    await fs.writeFile(outPath, JSON.stringify(v4Snapshot))

    resetGraph()
    const restored = getGraph()
    await loadGraphFromDisk(restored, outPath)

    // Loads without throwing; the file node survives; no symbols yet.
    expect(restored.hasNode('file:svc:src/orders.ts')).toBe(true)
    let symbolCount = 0
    restored.forEachNode((_id, attrs) => {
      if ((attrs as { type: string }).type === 'SymbolNode') symbolCount++
    })
    expect(symbolCount).toBe(0)
  })

  it('migrates a v5 snapshot on load — backfills columns:[] on a table InfraNode (ADR-157)', async () => {
    // v5 predates column grain. A table InfraNode carried no `columns`; the v6
    // shape adds the attribute list, backfilled empty so a loaded snapshot reads
    // present-and-empty rather than absent, with production statements landing
    // OBSERVED columns on the next ingest pass. A non-table InfraNode is untouched.
    await fs.mkdir(path.dirname(outPath), { recursive: true })
    const v5Snapshot = {
      schemaVersion: 5,
      exportedAt: '2026-07-15T00:00:00.000Z',
      graph: {
        attributes: {},
        options: { allowSelfLoops: false, multi: true, type: 'directed' },
        nodes: [
          {
            key: 'infra:sql-table:orders',
            attributes: {
              id: 'infra:sql-table:orders',
              type: 'InfraNode',
              name: 'orders',
              provider: 'self',
              kind: 'sql-table',
            },
          },
          {
            key: 'infra:kafka-topic:events',
            attributes: {
              id: 'infra:kafka-topic:events',
              type: 'InfraNode',
              name: 'events',
              provider: 'self',
              kind: 'kafka-topic',
            },
          },
        ],
        edges: [],
      },
    }
    await fs.writeFile(outPath, JSON.stringify(v5Snapshot))

    resetGraph()
    const restored = getGraph()
    await loadGraphFromDisk(restored, outPath)

    // The table node gains an empty columns list; the non-table node stays as-is.
    const table = restored.getNodeAttributes('infra:sql-table:orders') as {
      columns?: unknown[]
    }
    expect(table.columns).toEqual([])
    const topic = restored.getNodeAttributes('infra:kafka-topic:events') as {
      columns?: unknown[]
    }
    expect(topic.columns).toBeUndefined()
  })

  it('migrates a v6 snapshot on load — version-only bump for the ServerActionNode union growth (ADR-168)', async () => {
    // v6 predates Server Action grain. The node union grew (ServerActionNode),
    // which is a superset: a v6 snapshot simply carries no actions and loads
    // verbatim, with re-extraction minting them on the next pass. There is
    // nothing to rewrite — the same shape as the v4 → v5 SymbolNode migration.
    await fs.mkdir(path.dirname(outPath), { recursive: true })
    const v6Snapshot = {
      schemaVersion: 6,
      exportedAt: '2026-08-01T00:00:00.000Z',
      graph: {
        attributes: {},
        options: { allowSelfLoops: false, multi: true, type: 'directed' },
        nodes: [
          {
            key: 'file:svc:src/app/actions.ts',
            attributes: {
              id: 'file:svc:src/app/actions.ts',
              type: 'FileNode',
              service: 'svc',
              path: 'src/app/actions.ts',
              language: 'typescript',
              discoveredVia: 'static',
            },
          },
        ],
        edges: [],
      },
    }
    await fs.writeFile(outPath, JSON.stringify(v6Snapshot))

    resetGraph()
    const restored = getGraph()
    await loadGraphFromDisk(restored, outPath)

    // Loads without throwing; the file node survives; no actions yet.
    expect(restored.hasNode('file:svc:src/app/actions.ts')).toBe(true)
    let actionCount = 0
    restored.forEachNode((_id, attrs) => {
      if ((attrs as { type: string }).type === 'ServerActionNode') actionCount++
    })
    expect(actionCount).toBe(0)
  })

  it('writes atomically — only the final file lands, no .tmp leftover', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, DEMO_PATH)
    await saveGraphToDisk(graph, outPath)

    const dir = path.dirname(outPath)
    const entries = await fs.readdir(dir)
    expect(entries).toContain('graph.json')
    expect(entries.find((e) => e.endsWith('.tmp'))).toBeUndefined()
  })

  it('loadGraphFromDisk on a non-existent file is a no-op (no throw)', async () => {
    const graph = getGraph()
    await expect(loadGraphFromDisk(graph, outPath)).resolves.toBeUndefined()
    expect(graph.order).toBe(0)
  })

  it('loadGraphFromDisk rejects an unsupported schemaVersion', async () => {
    await fs.mkdir(path.dirname(outPath), { recursive: true })
    await fs.writeFile(
      outPath,
      JSON.stringify({ schemaVersion: 999, exportedAt: '', graph: { nodes: [], edges: [] } }),
    )
    await expect(loadGraphFromDisk(getGraph(), outPath)).rejects.toThrow(/schemaVersion/)
  })

  it('saveGraphToDisk creates the parent directory if missing', async () => {
    const nested = path.join(path.dirname(outPath), 'a', 'b', 'graph.json')
    const graph = getGraph()
    await extractFromDirectory(graph, DEMO_PATH)
    await expect(saveGraphToDisk(graph, nested)).resolves.toBeUndefined()
    await expect(fs.access(nested)).resolves.toBeUndefined()
  })

  it('startPersistLoop saves on its interval and the cleanup unhooks signals', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, DEMO_PATH)

    const sigtermBefore = process.listenerCount('SIGTERM')
    const sigintBefore = process.listenerCount('SIGINT')

    const stop = startPersistLoop(graph, outPath, { intervalMs: 50 })
    try {
      expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore + 1)
      expect(process.listenerCount('SIGINT')).toBe(sigintBefore + 1)

      await new Promise((r) => setTimeout(r, 120))
      const raw = await fs.readFile(outPath, 'utf8')
      expect(JSON.parse(raw).graph.nodes.length).toBeGreaterThan(0)
    } finally {
      stop()
    }

    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore)
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore)
  })

  it('startPersistLoop with exitOnSignal:false installs no signal handlers but still saves on its interval', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, DEMO_PATH)

    const sigtermBefore = process.listenerCount('SIGTERM')
    const sigintBefore = process.listenerCount('SIGINT')

    // The daemon owns shutdown, so its persist loops must not register a
    // process-exiting signal handler — that would race the daemon's teardown.
    const stop = startPersistLoop(graph, outPath, { intervalMs: 50, exitOnSignal: false })
    try {
      expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore)
      expect(process.listenerCount('SIGINT')).toBe(sigintBefore)

      await new Promise((r) => setTimeout(r, 120))
      const raw = await fs.readFile(outPath, 'utf8')
      expect(JSON.parse(raw).graph.nodes.length).toBeGreaterThan(0)
    } finally {
      stop()
    }

    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore)
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore)
  })
})

// The loop checks on its interval and writes only when there is something to
// write (#2011). Saves are counted as renames into the snapshot path, which is
// the one step every save ends with.
describe('persist loop: saves only what changed', () => {
  let outPath: string
  let stop: (() => void) | undefined
  const INTERVAL_MS = 15
  // Long enough for several ticks to have run and found nothing to do.
  const quiet = (): Promise<void> => new Promise((r) => setTimeout(r, INTERVAL_MS * 8))

  beforeEach(async () => {
    resetGraph()
    outPath = path.join(await fs.mkdtemp(path.join(tmpdir(), 'neat-persist-loop-')), 'graph.json')
  })

  afterEach(async () => {
    stop?.()
    stop = undefined
    vi.restoreAllMocks()
    await fs.rm(path.dirname(outPath), { recursive: true, force: true })
  })

  function countSaves(): () => number {
    const rename = vi.spyOn(fs, 'rename')
    return () => rename.mock.calls.filter(([, to]) => to === outPath).length
  }

  async function seeded(): Promise<ReturnType<typeof getGraph>> {
    const graph = getGraph()
    await extractFromDirectory(graph, DEMO_PATH)
    return graph
  }

  it('saves once, then leaves an unchanged graph alone', async () => {
    const graph = await seeded()
    const saves = countSaves()
    stop = startPersistLoop(graph, outPath, { intervalMs: INTERVAL_MS, exitOnSignal: false })

    await vi.waitFor(() => expect(saves()).toBe(1))
    const first = await fs.readFile(outPath, 'utf8')
    await quiet()

    expect(saves()).toBe(1)
    expect(await fs.readFile(outPath, 'utf8')).toBe(first)
    expect(await snapshotIsCurrent(graph, outPath)).toBe(true)
  })

  it('saves again after the graph changes, once per change', async () => {
    const graph = await seeded()
    const saves = countSaves()
    stop = startPersistLoop(graph, outPath, { intervalMs: INTERVAL_MS, exitOnSignal: false })
    await vi.waitFor(() => expect(saves()).toBe(1))

    graph.addNode('service:added-later', { id: 'service:added-later', type: 'ServiceNode', name: 'added-later' } as never)
    expect(await snapshotIsCurrent(graph, outPath)).toBe(false)
    await vi.waitFor(() => expect(saves()).toBe(2))
    const keys = (JSON.parse(await fs.readFile(outPath, 'utf8')) as { graph: { nodes: { key: string }[] } }).graph.nodes.map((n) => n.key)
    expect(keys).toContain('service:added-later')

    // An attribute written onto an existing node is a change too.
    graph.mergeNodeAttributes('service:added-later', { language: 'go' } as never)
    await vi.waitFor(() => expect(saves()).toBe(3))
    await quiet()
    expect(saves()).toBe(3)
  })

  it('saves what an ingested span changed, and again when a later span moves the same edge', async () => {
    const graph = await seeded()
    const saves = countSaves()
    const ctx = { graph, errorsPath: path.join(path.dirname(outPath), 'errors.ndjson') }
    const span = (spanId: string, atMs: number): ParsedSpan => ({
      service: 'service-a',
      traceId: 'trace-1',
      spanId,
      name: 'GET /query',
      kind: 3,
      startTimeUnixNano: `${atMs}000000`,
      endTimeUnixNano: `${atMs}000000`,
      startTimeIso: new Date(atMs).toISOString(),
      durationNanos: 0n,
      env: 'unknown',
      attributes: { 'http.method': 'GET', 'server.address': 'service-b', 'server.port': 3001 },
      statusCode: 0,
    })
    const observed = 'CALLS:OBSERVED:service:service-a->service:service-b'
    const savedEdge = async (): Promise<{ attributes: { lastObserved?: string } } | undefined> =>
      (JSON.parse(await fs.readFile(outPath, 'utf8')) as {
        graph: { edges: { key: string; attributes: { lastObserved?: string } }[] }
      }).graph.edges.find((e) => e.key === observed)

    stop = startPersistLoop(graph, outPath, { intervalMs: INTERVAL_MS, exitOnSignal: false })
    await vi.waitFor(() => expect(saves()).toBe(1))
    expect(await savedEdge()).toBeUndefined()

    // Ingest takes lastObserved from the span's own start time, so the saved value
    // says which span the snapshot holds.
    const first = Date.now() - 120_000
    await handleSpan(ctx, span('span-1', first))
    await vi.waitFor(async () =>
      expect((await savedEdge())?.attributes.lastObserved).toBe(new Date(first).toISOString()),
    )

    // The same call seen again adds no edge. It only moves the one already there,
    // which is the write a hosted daemon makes on every batch of telemetry.
    await handleSpan(ctx, span('span-2', first + 60_000))
    await vi.waitFor(async () =>
      expect((await savedEdge())?.attributes.lastObserved).toBe(new Date(first + 60_000).toISOString()),
    )
    await quiet()
    const settled = saves()
    await quiet()
    expect(saves()).toBe(settled)
    expect(await snapshotIsCurrent(graph, outPath)).toBe(true)
  })

  it('counts a save made outside the loop, so the next tick does not repeat it', async () => {
    const graph = await seeded()
    const saves = countSaves()
    stop = startPersistLoop(graph, outPath, { intervalMs: INTERVAL_MS, exitOnSignal: false })
    await vi.waitFor(() => expect(saves()).toBe(1))

    graph.addNode('service:pushed', { id: 'service:pushed', type: 'ServiceNode', name: 'pushed' } as never)
    await saveGraphToDisk(graph, outPath)
    const after = saves()
    await quiet()

    // The direct save may race one tick that had already seen the change; either
    // way nothing more is written once the snapshot holds it.
    expect(saves()).toBe(after)
    expect(after).toBeLessThanOrEqual(3)
    expect(await snapshotIsCurrent(graph, outPath)).toBe(true)
  })

  it('puts the snapshot back when it was removed or replaced from outside', async () => {
    const graph = await seeded()
    const saves = countSaves()
    stop = startPersistLoop(graph, outPath, { intervalMs: INTERVAL_MS, exitOnSignal: false })
    await vi.waitFor(() => expect(saves()).toBe(1))

    await fs.rm(outPath)
    await vi.waitFor(() => expect(saves()).toBe(2))
    expect(JSON.parse(await fs.readFile(outPath, 'utf8')).graph.nodes.length).toBe(graph.order)

    // Another process writing the same path, as `neat init` does.
    await fs.writeFile(outPath, '{"schemaVersion":13,"exportedAt":"x","graph":{"nodes":[],"edges":[]}}')
    await vi.waitFor(() => expect(saves()).toBe(3))
    expect(JSON.parse(await fs.readFile(outPath, 'utf8')).graph.nodes.length).toBe(graph.order)
  })

  it('tries again on the next tick after a save that failed', async () => {
    const graph = await seeded()
    const saves = countSaves()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    // A directory where the temp file goes makes the write fail before anything lands.
    await fs.mkdir(`${outPath}.tmp`)
    stop = startPersistLoop(graph, outPath, { intervalMs: INTERVAL_MS, exitOnSignal: false })

    await vi.waitFor(() => expect(errors).toHaveBeenCalled())
    expect(saves()).toBe(0)
    expect(await snapshotIsCurrent(graph, outPath)).toBe(false)

    await fs.rmdir(`${outPath}.tmp`)
    await vi.waitFor(() => expect(saves()).toBe(1))
    expect(JSON.parse(await fs.readFile(outPath, 'utf8')).graph.nodes.length).toBe(graph.order)
  })

  it('makes one save, not one per tick, when a save outlasts the interval', async () => {
    const graph = await seeded()
    const rename = fs.rename.bind(fs)
    let held = false
    // Hold the first save open across several ticks, as a slow disk would.
    const renames = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (!held && to === outPath) {
        held = true
        await new Promise((r) => setTimeout(r, INTERVAL_MS * 6))
      }
      return rename(from, to)
    })
    const saves = (): number => renames.mock.calls.filter(([, to]) => to === outPath).length
    stop = startPersistLoop(graph, outPath, { intervalMs: INTERVAL_MS, exitOnSignal: false })

    // A change made while that save is being written is not in it, so it needs a
    // second save: one, however many ticks fired in the meantime.
    await vi.waitFor(() => expect(held).toBe(true))
    graph.addNode('service:mid-save', { id: 'service:mid-save', type: 'ServiceNode', name: 'mid-save' } as never)

    await vi.waitFor(async () => expect(await snapshotIsCurrent(graph, outPath)).toBe(true))
    await quiet()
    expect(saves()).toBe(2)
    const keys = (JSON.parse(await fs.readFile(outPath, 'utf8')) as { graph: { nodes: { key: string }[] } }).graph.nodes.map((n) => n.key)
    expect(keys).toContain('service:mid-save')
  })

  it('waits for a save already under way from outside the loop, and does not repeat it', async () => {
    const graph = await seeded()
    const rename = fs.rename.bind(fs)
    let hold = false
    const renames = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (hold && to === outPath) {
        hold = false
        await new Promise((r) => setTimeout(r, INTERVAL_MS * 6))
      }
      return rename(from, to)
    })
    const saves = (): number => renames.mock.calls.filter(([, to]) => to === outPath).length
    stop = startPersistLoop(graph, outPath, { intervalMs: INTERVAL_MS, exitOnSignal: false })
    await vi.waitFor(async () => expect(await snapshotIsCurrent(graph, outPath)).toBe(true))
    expect(saves()).toBe(1)

    // What a durable graph write does: the graph changes and is saved at once. Here
    // that save stays open across several ticks, each of which finds the graph changed.
    hold = true
    graph.addNode('service:pushed-slowly', { id: 'service:pushed-slowly', type: 'ServiceNode', name: 'pushed-slowly' } as never)
    await saveGraphToDisk(graph, outPath)
    await quiet()

    expect(saves()).toBe(2)
    expect(await snapshotIsCurrent(graph, outPath)).toBe(true)
  })

  it('keeps each path its own: a save elsewhere does not make this snapshot current', async () => {
    const graph = await seeded()
    const elsewhere = path.join(path.dirname(outPath), 'copy.json')
    await saveGraphToDisk(graph, elsewhere)

    expect(await snapshotIsCurrent(graph, elsewhere)).toBe(true)
    expect(await snapshotIsCurrent(graph, outPath)).toBe(false)
  })
})
